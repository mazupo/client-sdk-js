import { Packet } from "../../src/proto/packet";
import { FakeChannel } from "./webrtc";

/** The device's DeliveryInbox. */
export class FakeInbox {
  packets: Packet[] = [];
  viewers = new Set<string>();
  private last = 0;
  private held = new Map<number, Packet>();
  private session?: string;

  /** Returns the device's reply. */
  take(packet: Packet): Packet {
    const { session, number, oldest, viewer, packet: inner } = packet.delivery!;
    if (number === 0 && this.session !== session) {
      this.session = session;
      this.last = 0;
      this.held.clear();
    }
    if (this.session !== session) {
      return Packet.fromPartial({ confirm: { session, unknown: true } });
    }
    this.viewers.add(viewer);
    if (oldest > this.last + 1) {
      this.last = oldest - 1;
    }
    if (number > this.last && number <= this.last + 64) {
      this.held.set(number, inner!);
    }
    for (let next; (next = this.held.get(this.last + 1)); ) {
      this.held.delete(++this.last);
      this.packets.push(next);
    }
    const held = [...this.held.keys()].filter((held) => held > this.last).sort((a, b) => a - b);
    return Packet.fromPartial({ confirm: { session, number: this.last, held } });
  }

  forget() {
    this.session = undefined;
  }

  texts() {
    return this.packets.map((packet) => new TextDecoder().decode(packet.raw));
  }
}

/** Answers what goes out on a fake `_lossy`, as the device does. */
export function confirmOn(lossy: FakeChannel, inbox = new FakeInbox()): FakeInbox {
  lossy.onSend = (data) => {
    const packet = Packet.decode(data);
    if (packet.delivery) {
      const reply = Packet.encode(inbox.take(packet)).finish();
      queueMicrotask(() => lossy.receive(reply));
    }
  };
  return inbox;
}
