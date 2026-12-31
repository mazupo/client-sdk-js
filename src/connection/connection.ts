import { GamepadSampler } from '../gamepad/sampler';
import { IpcMode, IpcOptions, PeerOptions, RequestType, RtcPeer } from '../peer/rtc-peer';
import { PacketReader } from '../rtc/packet-reader';
import { RequestLink, Requests } from '../rtc/requests';
import { clampJitterBufferTarget } from '../utils/rtc-tools';
import { ConnectionError, ConnectionOptions, ConnectionStatus, GamepadOptions } from './types';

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
  private readonly requestsById = new Map<string, Requests>();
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
  sendText(text: string, mode: IpcMode = 'reliable'): boolean {
    return this.sendData(new TextEncoder().encode(text), mode);
  }

  /** Sends bytes to the device, or in a room to the devices you control. False if it went nowhere. */
  sendData(data: Uint8Array, mode: IpcMode = 'reliable'): boolean {
    return this.deliver(data, mode);
  }

  /** Whether `sendText()` or `sendData()` would reach a device right now. */
  canSend(mode: IpcMode = 'reliable'): boolean {
    return this.deliverable(mode);
  }

  /** @internal Addressed send, for a named endpoint. */
  sendToEndpoint(data: Uint8Array, mode: IpcMode = 'reliable', options?: IpcOptions): boolean {
    return this.deliver(data, mode, options);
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

  /** Sends to `deviceIds`, or by default to every device `canSend()` counts. */
  protected abstract deliver(data: Uint8Array, mode: IpcMode, options?: IpcOptions, deviceIds?: string[]): boolean;

  protected abstract deliverable(mode: IpcMode, deviceIds?: string[]): boolean;

  /** How a request reaches the device. */
  protected abstract requestLink(deviceId: string): RequestLink;

  /** The requests to one device. */
  protected requests(deviceId: string): Requests {
    let requests = this.requestsById.get(deviceId);
    if (!requests) {
      requests = new Requests(deviceId, this.requestLink(deviceId));
      requests.onProgress = (received, total, type) => this.onProgress?.(received, total, type, deviceId);
      this.requestsById.set(deviceId, requests);
      if (this.requestsPaused) {
        requests.pause();
      }
    }
    return requests;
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
    this.requestsById.forEach((requests) => (paused ? requests.pause() : requests.resume()));
  }

  /** Fails the requests to one device, e.g. when this viewer lost control of it. */
  protected cancelRequests(deviceId: string, code: string, message: string): void {
    this.requestsById.get(deviceId)?.cancel(code, message);
  }

  /** Reads one channel from one device: its IPC, and its answers to our requests. */
  protected packetReader(deviceId: string): PacketReader {
    return new PacketReader(
      () => this.requests(deviceId),
      (body) => this.onMessage?.(body, deviceId),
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
      this.requestsById.forEach((requests) => requests.cancel('closed', 'The connection closed.'));
      this.requestsById.clear();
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
