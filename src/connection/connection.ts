import { GamepadSampler } from '../gamepad/sampler';
import { ChannelMode, IpcMode, IpcOptions, PeerOptions, RequestType, RtcPeer, requiredChannel } from '../peer/rtc-peer';
import { ipcPackets, refuses } from '../rtc/ipc-sender';
import { Message, Outbox } from '../rtc/outbox';
import { PacketReader } from '../rtc/packet-reader';
import { Requests } from '../rtc/requests';
import { clampJitterBufferTarget } from '../utils/rtc-tools';
import { ConnectionError, ConnectionOptions, ConnectionStatus, GamepadOptions } from './types';

export interface Wire {
  /** Undefined if the device can be asked. */
  blocked(): { code: string; message: string } | undefined;
  send(packet: Uint8Array<ArrayBuffer>, mode: ChannelMode): boolean;
  /** Empty without an SFU. */
  viewer(): string;
}

/** IPC waits apart, so requests need not wait for it. */
interface Line {
  requests: Requests;
  asked: Outbox;
  ipc: Outbox;
}

/** What every connection shares: status, errors, IPC, requests, gamepad, audio and the jitter buffer. */
export abstract class Connection {
  onStatus?: (status: ConnectionStatus) => void;
  /** Something went wrong. If the connection gave up, `onStatus('closed')` follows. */
  onError?: (error: ConnectionError) => void;
  /** An IPC message from a device. */
  onMessage?: (data: Uint8Array, deviceId: string) => void;
  /** How much of a snapshot, list, file or large IPC message from a device arrived. */
  onProgress?: (received: number, total: number, type: RequestType, deviceId: string) => void;
  /** A device's media arrived or changed. `id` is the device in a room, or the stream's id over MQTT. */
  onStream?: (stream: MediaStream, id: string) => void;

  private currentStatus: ConnectionStatus = 'closed';
  private connectTimer?: ReturnType<typeof setTimeout>;
  private readonly timeout: number;
  private micOn: boolean;
  private speakerOn: boolean;
  private jitterBufferTarget?: number | null;
  private sampler?: GamepadSampler;
  /** By device id. */
  private readonly lines = new Map<string, Line>();
  /** The way to the devices is down: no request times out. */
  private requestsPaused = false;

  protected constructor(options: ConnectionOptions, defaults: { timeout: number; isMicOn: boolean }) {
    this.timeout = options.timeout ?? defaults.timeout;
    this.micOn = options.isMicOn ?? defaults.isMicOn;
    this.speakerOn = options.isSpeakerOn ?? true;
    if (options.jitterBufferTarget !== undefined) {
      this.jitterBufferTarget = clampJitterBufferTarget(options.jitterBufferTarget);
    }
  }

  get status(): ConnectionStatus {
    return this.currentStatus;
  }

  get isMicOn(): boolean {
    return this.micOn;
  }

  get isSpeakerOn(): boolean {
    return this.speakerOn;
  }

  /** Starts connecting. A closed connection can connect again. */
  connect(): void {
    if (this.currentStatus !== 'closed') {
      console.warn(`${this.constructor.name} is already connected or connecting; ignoring connect().`);
      return;
    }
    this.setStatus('connecting');
    this.startTimeout();
    this.open();
  }

  /** Closes everything. The gamepad stops sending; `gamepad()` starts it again. */
  disconnect(): void {
    if (this.currentStatus === 'closed') {
      return;
    }
    this.close();
    this.closed();
  }

  /** Sends text to the device, or in a room to the devices you control. False if it went nowhere. */
  sendText(text: string, mode: IpcMode = 'resend'): boolean {
    return this.sendData(new TextEncoder().encode(text), mode);
  }

  /** Sends bytes to the device, or in a room to the devices you control. False if it went nowhere. */
  sendData(data: Uint8Array, mode: IpcMode = 'resend'): boolean {
    return this.route(data, mode);
  }

  /** Whether `sendText()` or `sendData()` would reach a device right now. */
  canSend(mode: IpcMode = 'resend'): boolean {
    return this.targets(requiredChannel(mode)).length > 0;
  }

  /** @internal Addressed send, for a named endpoint. */
  sendToEndpoint(data: Uint8Array, mode: IpcMode = 'resend', options?: IpcOptions): boolean {
    return this.route(data, mode, options);
  }

  /** Sends a gamepad to the device, 60 times a second by default. One per connection: calling again returns it, started. */
  gamepad(options: GamepadOptions = {}): GamepadSampler {
    this.sampler ??= new GamepadSampler({ ...options, connection: this });
    this.sampler.start();
    return this.sampler;
  }

  /** Mutes or unmutes this viewer's microphone. Without an argument, flips it. */
  toggleMic(enabled: boolean = !this.micOn): void {
    this.micOn = enabled;
    this.peers().forEach((peer) => peer.toggleMic(enabled));
  }

  /** Plays or silences everything received. Without an argument, flips it. */
  toggleSpeaker(enabled: boolean = !this.speakerOn): void {
    this.speakerOn = enabled;
    this.peers().forEach((peer) => peer.toggleSpeaker(enabled));
  }

  /** The receiving PeerConnection's `RTCStatsReport`, or `undefined` before there is one. */
  getStats(selector?: MediaStreamTrack | null): Promise<RTCStatsReport> | undefined {
    return this.receivingPeer()?.getStats(selector);
  }

  /** Retunes the jitter buffer of every track received. Same meaning as the option. */
  setJitterBufferTarget(target: number | null): void {
    const clamped = clampJitterBufferTarget(target);
    this.jitterBufferTarget = clamped;
    this.peers().forEach((peer) => peer.setJitterBufferTarget(clamped));
  }

  /** The target last asked for, not the one the browser settled on. `undefined`: none. */
  getJitterBufferTarget(): number | null | undefined {
    return this.jitterBufferTarget;
  }

  /** Opens the signaling and the peers. The status is already `connecting`. */
  protected abstract open(): void;

  /** Closes the signaling and the peers. */
  protected abstract close(): void;

  /** The PeerConnections in use, for the microphone, speaker and jitter buffer. */
  protected abstract peers(): RtcPeer[];

  /** The devices that the channel reaches. */
  protected abstract targets(mode: ChannelMode, deviceIds?: string[]): string[];

  protected abstract deliver(deviceIds: string[], data: Uint8Array, mode: ChannelMode, options?: IpcOptions): boolean;

  protected abstract wire(deviceId: string): Wire;

  protected route(data: Uint8Array, mode: IpcMode, options?: IpcOptions, deviceIds?: string[]): boolean {
    const targets = this.targets(requiredChannel(mode), deviceIds);
    if (targets.length === 0) {
      return false;
    }
    if (mode !== 'resend') {
      return this.deliver(targets, data, mode, options);
    }
    if (refuses(data, mode, options)) {
      return false;
    }
    // The app may reuse its buffer.
    const packets = ipcPackets(data.slice(), options);
    targets.forEach((deviceId) => this.line(deviceId).ipc.send(packets));
    return true;
  }

  /** The requests to one device. */
  protected requests(deviceId: string): Requests {
    return this.line(deviceId).requests;
  }

  private line(deviceId: string): Line {
    let line = this.lines.get(deviceId);
    if (!line) {
      line = this.createLine(deviceId);
      this.lines.set(deviceId, line);
      if (this.requestsPaused) {
        line.requests.pause();
      }
    }
    return line;
  }

  private createLine(deviceId: string): Line {
    const wire = this.wire(deviceId);
    const outbox = () => new Outbox({
      ready: () => this.targets('lossy', [deviceId]).length > 0,
      send: (packet, mode) => wire.send(packet, mode),
      viewer: () => wire.viewer(),
      onLost: (messages) => this.lost(deviceId, messages),
    });
    const asked = outbox();
    const requests = new Requests(deviceId, {
      blocked: () => wire.blocked(),
      send: (packet) => asked.send([packet]),
      forget: (requestId) => asked.forget(requestId),
    });
    requests.onProgress = (received, total, type) => this.onProgress?.(received, total, type, deviceId);
    return { requests, asked, ipc: outbox() };
  }

  private lost(deviceId: string, messages: Message[]): void {
    const count = messages.filter(({ packets: [{ requestId }] }) => !this.requests(deviceId).lost(requestId)).length;
    if (count > 0) {
      this.emitError({ code: 'not_delivered', message: `${deviceId} may not have got ${count} message(s).`, deviceId });
    }
  }

  protected openLine(deviceId: string): void {
    const { asked, ipc } = this.line(deviceId);
    asked.start();
    ipc.start();
  }

  /**
   * The way to the devices dropped, or came back. While it is down no request times out, and new ones
   * wait to go out. An answer lost meanwhile is asked for once more after it is back.
   */
  protected pauseRequests(paused: boolean): void {
    if (this.requestsPaused === paused) {
      return;
    }
    this.requestsPaused = paused;
    this.lines.forEach(({ requests }) => (paused ? requests.pause() : requests.resume()));
  }

  protected closeLine(deviceId: string, code: string, message: string): void {
    const line = this.lines.get(deviceId);
    if (line) {
      line.requests.cancel(code, message);
      this.lost(deviceId, line.asked.stop());
      this.lost(deviceId, line.ipc.stop());
    }
  }

  /** Reads one channel from one device: its IPC, and its answers to our requests. */
  protected packetReader(deviceId: string): PacketReader {
    return new PacketReader(
      () => this.requests(deviceId),
      (body) => this.onMessage?.(body, deviceId),
      (confirm) => {
        const line = this.lines.get(deviceId);
        line?.asked.receive(confirm);
        line?.ipc.receive(confirm);
      },
      (received, total) => this.onProgress?.(received, total, RequestType.Ipc, deviceId),
    );
  }

  /** The peer `getStats()` reads. */
  protected receivingPeer(): RtcPeer | undefined {
    return this.peers()[0];
  }

  /** What a new peer starts with. A fresh object: each peer keeps its own. */
  protected peerOptions(): PeerOptions {
    return { isMicOn: this.micOn, isSpeakerOn: this.speakerOn, jitterBufferTarget: this.jitterBufferTarget };
  }

  protected setStatus(status: ConnectionStatus): void {
    if (status === 'connected') {
      clearTimeout(this.connectTimer);
      this.connectTimer = undefined;
    }
    if (this.currentStatus === status) {
      return;
    }
    this.currentStatus = status;
    if (status === 'closed') {
      this.lines.forEach(({ requests, asked, ipc }) => {
        requests.cancel('closed', 'The connection closed.');
        asked.stop();
        ipc.stop();
      });
      this.lines.clear();
      this.requestsPaused = false;
    }
    this.onStatus?.(status);
  }

  protected emitError(error: ConnectionError): void {
    this.onError?.(error);
  }

  /** Gives up: says why, then closes. */
  protected fail(error: ConnectionError): void {
    this.emitError(error);
    this.disconnect();
  }

  protected startTimeout(): void {
    clearTimeout(this.connectTimer);
    if (this.timeout > 0) {
      this.connectTimer = setTimeout(() => {
        this.connectTimer = undefined;
        if (this.currentStatus !== 'connected') {
          this.fail({ code: 'timeout', message: `Not connected within ${this.timeout} ms.` });
        }
      }, this.timeout);
    }
  }

  /** The connection is closed already, e.g. replaced; tidies up and says so. */
  protected closed(): void {
    clearTimeout(this.connectTimer);
    this.connectTimer = undefined;
    this.sampler?.stop();
    this.setStatus('closed');
  }
}
