import type { ChannelMode } from '../peer/rtc-peer';
import { Confirm, Packet } from '../proto/packet';
import { generateRequestId } from '../utils/rtc-tools';
import { PartWindow } from './part-window';

const TICK_MS = 100;
/** As `kWindow` on the device. */
const WINDOW = 64;
/** So many without a Confirm: an older device. */
const MAX_HELLOS = 20;
const SLOW_HELLO_MS = 1000;
const REORDER_MS = 20;

/** One request or IPC message. */
export interface Message {
  packets: Packet[];
  /** Part of it went out. */
  started: boolean;
}

export interface OutboxLink {
  ready(): boolean;
  send(packet: Uint8Array<ArrayBuffer>, mode: ChannelMode): boolean;
  /** A new name needs a new session. */
  viewer(): string;
  onLost(messages: Message[]): void;
}

interface Entry {
  message: Message;
  packet: Packet;
  sentAt?: number;
  resent?: boolean;
  arrived?: boolean;
}

/** Sends messages on `_lossy` until the device confirms them. An older device gets them once, on `_reliable`. */
export class Outbox {
  private session = generateRequestId();
  private viewer = '';
  private state: 'opening' | 'open' | 'old' = 'opening';
  private known = false;
  private active = false;
  private hellos = 0;
  /** `_reliable` until what went on it has arrived. */
  private helloOn: ChannelMode = 'lossy';

  private next = 1;
  private confirmed = 0;
  private readonly queue = new Map<number, Entry>();
  /** For messages in parts: the gamepad waits behind them. */
  private readonly window = new PartWindow();
  /** Send time of the last packet that arrived. */
  private arrivedAt = 0;
  private lastSentAt = -Infinity;
  private timer?: ReturnType<typeof setInterval>;

  constructor(private readonly link: OutboxLink) {
  }

  start(): void {
    this.active = true;
    this.tick();
  }

  /** Returns what may not have arrived. */
  stop(): Message[] {
    const messages = this.empty();
    this.renew();
    this.active = false;
    this.updateTimer();
    return messages;
  }

  send(packets: Packet[]): void {
    this.enqueue({ packets, started: false });
    if (this.state === 'old') {
      this.hello();
    }
    this.flush();
    this.updateTimer();
  }

  forget(requestId: string): void {
    this.queue.forEach((entry, number) => {
      if (entry.packet.requestId === requestId) {
        this.queue.delete(number);
      }
    });
    this.updateTimer();
  }

  receive(confirm: Confirm): void {
    if (confirm.session !== this.session) {
      return;
    }
    if (confirm.unknown) {
      this.reopen();
      return;
    }
    this.known = true;
    if (this.state === 'old') {
      if (this.queue.size > 0) {
        return;
      }
      this.state = 'opening';
      this.helloOn = 'reliable';
      this.renew();
      this.hello();
      this.updateTimer();
      return;
    }
    this.state = 'open';
    this.helloOn = 'lossy';
    // Confirms can arrive out of order.
    if (confirm.number >= this.confirmed) {
      this.settle(confirm);
      this.repair();
    }
    this.flush();
    this.updateTimer();
  }

  private settle(confirm: Confirm): void {
    for (const [number, entry] of this.queue) {
      if (entry.sentAt === undefined) {
        break;
      }
      const arrived = number <= confirm.number || confirm.held.includes(number);
      if (arrived && !entry.arrived) {
        this.arrivedAt = Math.max(this.arrivedAt, entry.sentAt);
        if (entry.message.packets.length > 1 && !entry.resent) {
          this.window.measure(performance.now() - entry.sentAt);
        }
      }
      entry.arrived = arrived;
      if (number <= confirm.number) {
        this.queue.delete(number);
      }
    }
    this.confirmed = confirm.number;
  }

  /** Resends what is missing before a packet that arrived. */
  private repair(): void {
    for (const [number, entry] of this.inWindow()) {
      if (entry.sentAt !== undefined && entry.sentAt < this.arrivedAt - REORDER_MS) {
        this.write(number, entry);
      }
    }
    if (this.queue.size > 0 && this.oldest() > this.confirmed + 1) {
      this.writeOldest();
    }
  }

  private flush(): void {
    if (!this.link.ready()) {
      return;
    }
    if (this.link.viewer() !== this.viewer) {
      this.reopen();
    }
    if (this.state === 'old') {
      this.flushOld();
      return;
    }
    if (this.state !== 'open') {
      return;
    }
    for (const [number, entry] of this.inWindow()) {
      if (entry.sentAt === undefined && !this.write(number, entry)) {
        return;
      }
    }
  }

  private flushOld(): void {
    for (const [number, { packet, message }] of this.queue) {
      if (!this.link.send(Packet.encode(packet).finish(), 'reliable')) {
        return;
      }
      message.started = true;
      this.queue.delete(number);
    }
  }

  /** Resends only the oldest: all would jam the SFU. */
  private tick(): void {
    this.flush();
    if (this.state === 'opening') {
      if (!this.known && this.hellos >= MAX_HELLOS) {
        this.state = 'old';
        this.flushOld();
      } else {
        this.hello();
      }
    } else if (this.state === 'open' && this.queue.size > 0 && this.link.ready() && performance.now() - this.lastSentAt >= TICK_MS) {
      const [missing] = this.inWindow();
      if (missing) {
        this.write(...missing);
      } else {
        this.writeOldest();
      }
    }
    this.updateTimer();
  }

  private *inWindow(): Iterable<[number, Entry]> {
    const oldest = this.oldest();
    for (const [number, entry] of this.queue) {
      if (number >= oldest + (entry.message.packets.length > 1 ? this.window.parts : WINDOW)) {
        return;
      }
      if (!entry.arrived) {
        yield [number, entry];
      }
    }
  }

  /** Only tells the device what was given up. A restarted device must not take it for a hello. */
  private writeOldest(): void {
    const [oldest] = this.queue;
    this.write(...oldest);
  }

  private write(number: number, entry?: Entry, mode: ChannelMode = 'lossy'): boolean {
    const delivery = { session: this.session, number, oldest: this.oldest(), viewer: this.viewer, packet: entry?.packet };
    if (!this.link.send(Packet.encode(Packet.create({ delivery })).finish(), mode)) {
      return false;
    }
    this.lastSentAt = performance.now();
    if (entry) {
      entry.resent = entry.sentAt !== undefined;
      entry.sentAt = this.lastSentAt;
      entry.message.started = true;
    }
    return true;
  }

  private oldest(): number {
    const [first] = this.queue.keys();
    return first ?? this.next;
  }

  private hello(): void {
    const wait = this.state === 'old' || this.helloOn === 'reliable' ? SLOW_HELLO_MS : TICK_MS / 2;
    if (!this.link.ready() || performance.now() - this.lastSentAt < wait) {
      return;
    }
    this.viewer = this.link.viewer();
    if (this.write(0, undefined, this.helloOn)) {
      this.hellos++;
    }
  }

  private empty(): Message[] {
    const messages = new Set([...this.queue.values()].map(({ message }) => message));
    this.queue.clear();
    return [...messages];
  }

  /** What may have run is not sent again. */
  private reopen(): void {
    const lost = new Set<Message>();
    const waiting = new Set<Message>();
    for (const { message } of this.queue.values()) {
      (message.started ? lost : waiting).add(message);
    }
    this.queue.clear();
    this.renew();
    waiting.forEach((message) => this.enqueue(message));
    this.hello();
    this.updateTimer();
    if (lost.size > 0) {
      this.link.onLost([...lost]);
    }
  }

  private renew(): void {
    if (this.state === 'open') {
      this.state = 'opening';
    }
    this.hellos = 0;
    this.session = generateRequestId();
    this.viewer = this.link.viewer();
    this.next = 1;
    this.confirmed = 0;
    this.lastSentAt = -Infinity;
  }

  private enqueue(message: Message): void {
    message.packets.forEach((packet) => this.queue.set(this.next++, { message, packet }));
  }

  private updateTimer(): void {
    const busy = this.queue.size > 0 || (this.active && this.state === 'opening');
    if (busy && this.timer === undefined) {
      this.timer = setInterval(() => this.tick(), TICK_MS);
    } else if (!busy) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}
