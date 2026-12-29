import { Packet, Request } from "../proto/packet";
import { CodecType, sendOn, yieldToEventLoop } from "../utils/rtc-tools";

export type ChannelLabel = '_lossy' | '_reliable';

/**
 * What a channel is *for*. A peer to peer connection negotiates both out-of-band on the ids in
 * `RoleIdMap`, so `ondatachannel` never fires; over LiveKit the SFU opens its own by label.
 */
export enum ChannelRole {
  Lossy,
  Reliable
};

export const RoleLabelMap: Record<ChannelRole, ChannelLabel> = {
  [ChannelRole.Lossy]: '_lossy',
  [ChannelRole.Reliable]: '_reliable'
};

export const LabelToRoleMap: Record<ChannelLabel, ChannelRole> = {
  '_lossy': ChannelRole.Lossy,
  '_reliable': ChannelRole.Reliable
};

/** Must match the device's `RoleId`. */
export const RoleIdMap: Record<ChannelRole, number> = {
  [ChannelRole.Lossy]: 2,
  [ChannelRole.Reliable]: 3
};

/** Must match the device's `RoleInit`. */
export function roleInit(role: ChannelRole): RTCDataChannelInit {
  switch (role) {
    case ChannelRole.Reliable:
      return { ordered: true };
    case ChannelRole.Lossy:
      return { ordered: false, maxRetransmits: 0 };
  }
}

/**
 * Which arm of `Request.payload` is set — the device's `Request::PayloadCase`. protoc generates
 * that enum for C++; ts-proto generates no equivalent, so it is named here. The values are the
 * generated field names, which is what lets `requestCase` read one straight off a message.
 */
export enum RequestType {
  Disconnect = 'disconnect',
  ControlCamera = 'controlCamera',
  TakeSnapshot = 'takeSnapshot',
  QueryFile = 'queryFile',
  TransferFile = 'transferFile',
  ToggleTracking = 'toggleTracking',
  StartRecording = 'startRecording',
  StopRecording = 'stopRecording',
  /** Not an arm of the oneof: an unprompted IPC payload. */
  Ipc = 'ipc'
}

type Exact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;

/** Fails to compile if the proto gains, drops or renames a request arm. */
const _coversEveryRequestArm: Exact<Exclude<`${RequestType}`, 'ipc'>, keyof Request> = true;
void _coversEveryRequestArm;

/**
 * The arm that is set, equivalent to `Request::payload_case()` on the device. Undefined unless
 * exactly one is: ts-proto renders a oneof as plain optional fields, so nothing stops a caller
 * setting two, and both would go on the wire for the device to resolve as it saw fit.
 */
export function requestCase(request: Request): RequestType | undefined {
  const set = (Object.keys(request) as (keyof Request)[])
    .filter((name) => request[name] !== undefined);

  if (set.length > 1) {
    console.warn(`Request has more than one payload set: ${set.join(', ')}.`);
    return undefined;
  }
  return set[0] as RequestType | undefined;
}

export type ChannelMode = 'lossy' | 'reliable';

/** `resend`: on `_lossy`, until it arrives. */
export type IpcMode = ChannelMode | 'resend';

/** `resend` may fall back to `_reliable`. */
export function requiredChannel(mode: IpcMode): ChannelMode {
  return mode === 'lossy' ? 'lossy' : 'reliable';
}

/**
 * @internal Addressing for `sendToEndpoint`.
 */
export interface IpcOptions {
  /** Endpoint name. `''` is the device's default socket; `'gamepad'` is operator input. */
  endpoint?: string;
  sequence?: number;
}

/** `Ipc` carries an endpoint; without options this is `raw`, which reaches the default socket. */
export function ipcBody(binary: Uint8Array, options?: IpcOptions) {
  return options
    ? {
      ipc: {
        endpoint: options.endpoint ?? '',
        sequence: options.sequence ?? 0,
        payload: binary,
      }
    }
    : { raw: binary };
}

function fingerprint({ sdp }: RTCSessionDescriptionInit): string | undefined {
  return sdp?.match(/^a=fingerprint:.*$/m)?.[0].trim().toLowerCase();
}

/** What a peer reads from its connection's options. */
export interface PeerOptions {
  /** MQTT only: whether the microphone starts unmuted. */
  isMicOn?: boolean;
  isSpeakerOn?: boolean;
  /** Already clamped. `undefined` leaves the browser alone; `null` clears a preference already expressed. */
  jitterBufferTarget?: number | null;
  /** MQTT only: just the data channels, no audio or video. */
  datachannelOnly?: boolean;
  /** MQTT only: the video codec to ask the device for. */
  codec?: CodecType;
}

export interface RtcPeerConfig extends RTCConfiguration {
  options: PeerOptions;
  /** Its owner makes every offer and restarts ICE. By default the peer does both by itself. */
  manual?: boolean;
}

/** One RTCPeerConnection for every backend: streams, speaker, jitter buffer and IPC. */
export class RtcPeer {
  onDatachannel?: (role: ChannelRole) => void;
  /** A packet on a channel. `from` names the sender where the backend says who it was. */
  onPacket?: (role: ChannelRole, packet: Packet, from?: string) => void;
  onStream?: (stream: MediaStream, id: string) => void;
  onIceCandidate?: ((ev: RTCPeerConnectionIceEvent) => any);
  onConnectionStateChange?: ((ev: RTCPeerConnectionState) => any);
  onOffer?: ((offer: RTCSessionDescriptionInit) => any);
  onReconnectFailed?: (() => any);

  readonly options: PeerOptions;
  protected peer: RTCPeerConnection;
  protected channels: Partial<Record<ChannelRole, RTCDataChannel>> = {};
  private remoteStreamMap: Map<string, MediaStream> = new Map();
  private pendingIceCandidates: RTCIceCandidateInit[] = [];
  /** Emptied only once all of it is handled, so it is being drained whenever it holds something. */
  private readonly messageQueue: Array<{ role: ChannelRole; buffer: ArrayBuffer }> = [];

  private readonly MAX_ICE_RESTART_ATTEMPTS = 3;
  private readonly DISCONNECT_RESTART_DELAY_MS = 3000;
  private readonly ICE_RESTART_TIMEOUT_MS = 8000;
  private iceRestartAttempts = 0;
  private attemptsRenewed = false;
  private reconnectFailed = false;
  private disconnectTimer?: ReturnType<typeof setTimeout>;
  private iceRestartTimer?: ReturnType<typeof setTimeout>;

  constructor(config: RtcPeerConfig) {
    this.options = config.options;

    this.peer = new RTCPeerConnection(config);
    this.peer.ontrack = (event) => this.handleTrack(event);
    this.peer.onicecandidate = (event) => {
      if (event.candidate) {
        this.onIceCandidate?.(event);
      }
    }
    this.peer.onconnectionstatechange = () => {
      const state = this.peer.connectionState;
      this.onConnectionStateChange?.(state);
      if (config.manual) {
        return;
      }

      clearTimeout(this.disconnectTimer);
      if (state === "connected") {
        clearTimeout(this.iceRestartTimer);
        this.iceRestartTimer = undefined;
        this.iceRestartAttempts = 0;
        this.attemptsRenewed = false;
        this.reconnectFailed = false;
      } else if (state === "failed") {
        this.startIceRestart();
      } else if (state === "disconnected") {
        // Any other state clears it first.
        this.disconnectTimer = setTimeout(() => this.startIceRestart(), this.DISCONNECT_RESTART_DELAY_MS);
      }
    }

    // Only LiveKit opens channels in-band; a negotiated channel never raises this.
    this.peer.ondatachannel = (ev) => {
      const channel = ev.channel;
      const role = LabelToRoleMap[channel.label as ChannelLabel];
      if (role === undefined) {
        console.debug(`Ignoring data channel with unknown label: ${channel.label}`);
        return;
      }
      this.adoptChannel(role, channel);
    }
  }

  get connectionState() {
    return this.peer.connectionState;
  }

  transceivers(): RTCRtpTransceiver[] {
    return this.peer.getTransceivers();
  }

  /** For the next ICE restart. */
  setIceServers(iceServers: RTCIceServer[], iceTransportPolicy: RTCIceTransportPolicy): void {
    this.peer.setConfiguration({ ...this.peer.getConfiguration(), iceServers, iceTransportPolicy });
  }

  getStats(selector?: MediaStreamTrack | null): Promise<RTCStatsReport> {
    return this.peer.getStats(selector);
  }

  close() {
    for (const channel of Object.values(this.channels)) {
      channel.onmessage = null;
      channel.onopen = null;
      channel.close();
    }
    this.channels = {};

    this.remoteStreamMap.forEach(stream => {
      stream.getTracks().forEach(track => {
        track.stop();
      });
    });
    this.remoteStreamMap.clear();

    this.peer.close();
    this.peer.ontrack = null;
    this.peer.onicecandidate = null;
    this.peer.onconnectionstatechange = null;
    this.peer.ondatachannel = null;

    clearTimeout(this.disconnectTimer);
    clearTimeout(this.iceRestartTimer);

    this.onPacket = undefined;
    this.onStream = undefined;
    this.onIceCandidate = undefined;
    this.onConnectionStateChange = undefined;
    this.onReconnectFailed = undefined;

    this.messageQueue.length = 0;
    console.debug("webrtc peer is closed.");
  }

  /** Open an out-of-band channel. Both sides create it locally on the same id. */
  protected createNegotiatedChannel(role: ChannelRole): void {
    this.adoptChannel(role, this.createDataChannel(role, {
      ...roleInit(role),
      negotiated: true,
      id: RoleIdMap[role]
    }));
  }

  /** Open a channel in-band, for backends that negotiate through the SDP. */
  createDataChannel(role: ChannelRole, options?: RTCDataChannelInit) {
    return this.peer.createDataChannel(RoleLabelMap[role], options);
  }

  /**
   * Take ownership of a channel and announce it once usable. One handed over by `ondatachannel`
   * can already be open, so this cannot rely on `onopen` alone.
   */
  protected registerChannel(role: ChannelRole, channel: RTCDataChannel): void {
    channel.binaryType = "arraybuffer";
    this.channels[role] = channel;

    if (channel.readyState === 'open') {
      this.onDatachannel?.(role);
    } else {
      channel.onopen = () => this.onDatachannel?.(role);
    }
  }

  /** Register a channel and start reading from it. */
  protected adoptChannel(role: ChannelRole, channel: RTCDataChannel): void {
    this.registerChannel(role, channel);
    channel.onmessage = (e) => this.onDataChannelMessage(role, e);
  }

  protected channel(mode: ChannelMode): RTCDataChannel | undefined {
    return this.channels[mode === 'lossy' ? ChannelRole.Lossy : ChannelRole.Reliable];
  }

  /** Whether a payload sent with this mode would go out right now. */
  canSend(mode: ChannelMode = 'reliable'): boolean {
    return this.channel(mode)?.readyState === 'open';
  }

  /** False if it did not go. */
  protected sendOn(mode: ChannelMode, data: Uint8Array<ArrayBuffer>, limit?: number): boolean {
    return sendOn(this.channel(mode), data, limit);
  }

  /** Before each description. The MQTT peer picks its codec here. */
  protected prepareNegotiation(): void {
  }

  createOffer = async (options?: RTCOfferOptions) => {
    this.prepareNegotiation();
    const offer = await this.peer.createOffer(options);
    await this.peer.setLocalDescription(offer);
    console.debug("createOffer: ", offer);
    this.onOffer?.(offer);
  }

  /** Answers the other side's offer, even while ours waits for its answer. */
  answerOffer = async (offer: RTCSessionDescriptionInit, send: (answer: RTCSessionDescriptionInit) => void) => {
    const yielding = this.peer.signalingState === "have-local-offer";
    if (yielding) {
      console.log("Both sides sent an offer: yielding, so the browser rolls ours back.");
    }
    send(await this.createAnswer(offer));
    if (yielding && this.iceRestartTimer !== undefined) {
      this.tryRestartIce();
    }
  }

  createAnswer = async (sd: RTCSessionDescriptionInit) => {
    await this.setRemoteDescription(sd);
    this.prepareNegotiation();
    const answer = await this.peer.createAnswer();
    await this.peer.setLocalDescription(answer);
    console.debug("createAnswer: ", answer);
    return answer;
  }

  /** Whether it comes from another peer than the last one, e.g. after a restart. */
  isNewRemote(description: RTCSessionDescriptionInit): boolean {
    const last = this.peer.remoteDescription;
    return last !== null && fingerprint(last) !== fingerprint(description);
  }

  setRemoteDescription = async (description: RTCSessionDescriptionInit) => {
    await this.peer.setRemoteDescription(description);
    this.pendingIceCandidates.forEach(candidate => {
      this.peer.addIceCandidate(candidate);
    });
    this.pendingIceCandidates = [];
  }

  addIceCandidate = (candidate: RTCIceCandidateInit) => {
    if (!this.peer.remoteDescription && candidate) {
      this.pendingIceCandidates.push(candidate);
    } else {
      this.peer.addIceCandidate(candidate);
    }
  }

  /**
   * How much media the receive jitter buffer should hold, in ms. A hint, not a setting: the
   * browser clamps it to what it can provide and converges on it gradually. `null` hands the
   * decision back to the browser.
   */
  setJitterBufferTarget = (target: number | null) => {
    this.options.jitterBufferTarget = target;
    this.peer.getReceivers().forEach((receiver) => this.applyJitterBufferTarget(receiver));
  }

  protected applyJitterBufferTarget(receiver: RTCRtpReceiver): void {
    const target = this.options.jitterBufferTarget;
    if (target === undefined) {
      return;
    }

    if (!('jitterBufferTarget' in receiver)) {
      console.debug("jitterBufferTarget is not supported here; leaving the buffer alone.");
      return;
    }

    try {
      receiver.jitterBufferTarget = target;
    } catch (err) {
      console.warn("Failed to apply jitterBufferTarget:", err);
    }
  }

  /** The MQTT peer mutes its microphone here. A room mutes its own. */
  toggleMic(_enabled: boolean): void {
  }

  /** Every audio track received, however the backend groups them into streams. */
  toggleSpeaker = (enabled: boolean = !this.options.isSpeakerOn) => {
    this.options.isSpeakerOn = enabled;
    this.peer.getReceivers().forEach((receiver) => {
      if (receiver.track?.kind === "audio") {
        receiver.track.enabled = enabled;
      }
    });
  };

  notifySignalingReconnected = (): void => {
    const state = this.peer.connectionState;
    if (state !== "disconnected" && state !== "failed") {
      return;
    }
    console.debug("Signaling reconnected, retrying ICE restart immediately.");
    clearTimeout(this.disconnectTimer);
    // Once per outage, or signaling that keeps dropping would never let it give up.
    if (!this.attemptsRenewed) {
      this.attemptsRenewed = true;
      this.iceRestartAttempts = 0;
    }
    this.tryRestartIce();
  }

  /** Not while an attempt still waits for its answer. */
  private startIceRestart(): void {
    if (this.iceRestartTimer === undefined) {
      this.tryRestartIce();
    }
  }

  private tryRestartIce(resend = false): void {
    if (this.reconnectFailed || this.peer.connectionState === "closed") {
      return;
    }
    if (this.iceRestartAttempts >= this.MAX_ICE_RESTART_ATTEMPTS) {
      this.reconnectFailed = true;
      console.warn(`ICE restart failed after ${this.MAX_ICE_RESTART_ATTEMPTS} attempts, giving up.`);
      this.onReconnectFailed?.();
      return;
    }
    this.iceRestartAttempts++;
    console.log(`ICE restart attempt ${this.iceRestartAttempts}/${this.MAX_ICE_RESTART_ATTEMPTS}...`);
    const pending = this.peer.pendingLocalDescription;
    if (resend && pending) {
      // The same offer, so an answer to either copy fits.
      this.onOffer?.({ type: pending.type, sdp: pending.sdp });
    } else {
      // Not restartIce(): it waits for the answer to the last offer, and that offer may be lost.
      this.createOffer({ iceRestart: true }).catch((err) => console.error("Failed to offer an ICE restart:", err));
    }

    clearTimeout(this.iceRestartTimer);
    this.iceRestartTimer = setTimeout(() => {
      this.iceRestartTimer = undefined;
      const state = this.peer.connectionState;
      if (state !== "connected" && state !== "closed") {
        this.tryRestartIce(true);
      }
    }, this.ICE_RESTART_TIMEOUT_MS);
  }

  /**
   * Which remote stream a track belongs to. Each backend groups tracks its own way.
   */
  protected getStreamKey(event: RTCTrackEvent): string {
    return event.streams[0]?.id ?? event.transceiver.mid ?? event.track.id;
  }

  protected handleTrack(event: RTCTrackEvent): void {
    this.applyJitterBufferTarget(event.receiver);

    const sid = this.getStreamKey(event);

    let remoteStream = this.remoteStreamMap.get(sid);

    if (!remoteStream) {
      remoteStream = new MediaStream();
      this.remoteStreamMap.set(sid, remoteStream);
    }

    // A track can arrive ungrouped, in which case it is the whole payload.
    const tracks = event.streams[0] ? event.streams[0].getTracks() : [event.track];

    // Only announce newly added tracks.
    const added = tracks.filter((track) => !remoteStream!.getTrackById(track.id));
    if (added.length === 0) {
      return;
    }

    added.forEach((track) => {
      remoteStream!.addTrack(track);
      if (track.kind === "audio") {
        track.enabled = this.options.isSpeakerOn ?? false;
      }

      console.debug(`[${sid}] get ${track.kind} tracks => label: ${track.label}, id: ${track.id}`);
    });

    this.onStream?.(remoteStream, sid);
  }

  protected onDataChannelMessage(role: ChannelRole, event: MessageEvent): void {
    this.messageQueue.push({ role, buffer: event.data as ArrayBuffer });
    if (this.messageQueue.length === 1) {
      this.drainQueue().catch((err) => console.error("Inbound queue failed:", err));
    }
  }

  private async drainQueue(): Promise<void> {
    try {
      await yieldToEventLoop();

      let deadline = performance.now() + 5; // 5 ms budget per slice
      // Messages that arrive meanwhile join the end of this loop.
      for (const { role, buffer } of this.messageQueue) {
        try {
          this.onPacket?.(role, Packet.decode(new Uint8Array(buffer)));
        } catch (err) {
          console.error("Failed to handle an inbound packet:", err);
        }

        if (performance.now() >= deadline) {
          await yieldToEventLoop();
          deadline = performance.now() + 5;
        }
      }
    } finally {
      this.messageQueue.length = 0;
    }
  }
}
