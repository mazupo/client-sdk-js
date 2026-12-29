import {
  AddTrackRequest,
  ClientConfigSetting,
  JoinResponse,
  LeaveRequest,
  LeaveRequest_Action,
  DisconnectReason,
  MuteTrackRequest,
  ParticipantInfo,
  ParticipantInfo_State,
  ReconnectReason,
  ReconnectResponse,
  SessionDescription,
  SignalTarget,
  SubscriptionPermission,
  TrackInfo,
  TrackPermission,
  TrackSource,
  TrackType,
  TrickleRequest,
  UpdateSubscription,
} from '@livekit/protocol';
import { PublisherPeer } from '../peer/publisher-peer';
import { ChannelMode, ChannelRole, IpcOptions, RtcPeer, RtcPeerConfig } from '../peer/rtc-peer';
import { SubscriberPeer } from '../peer/subscriber-peer';
import { PacketReader } from '../rtc/packet-reader';
import { Access, ApiError } from '../sfu/api';
import { ReceivedTrack, RoomHost, RoomSession, SessionDevice, SessionViewer } from '../sfu/session';
import { RoomViewer } from '../sfu/types';
import { RoomMessage, TOPIC, ViewerRef } from './messages';
import { LiveKitSignal, SignalMessage } from './signal';

/** LiveKit's tokens last this long. It sends a new one every 5 minutes. */
const TOKEN_MS = 10 * 60_000;
/** A PeerConnection that says "disconnected" gets this long to recover by itself. */
const DISCONNECTED_MS = 3_000;
/** How long to try to resume before joining again, and how long to wait between two tries. */
const RESUME_MS = 15_000;
const RESUME_RETRY_MS = 1_000;

type Timer = ReturnType<typeof setTimeout>;

function viewer({ room, viewerId }: ViewerRef): RoomViewer {
  return { room, viewerId };
}

/**
 * A room of a self-hosted server, on LiveKit. LiveKit has one room for the whole account, and the
 * server's messages say which devices and viewers share a room with this viewer: only their tracks
 * are subscribed to, and only they may hear this viewer. A dropped connection resumes in place.
 */
export class LiveKitSession implements RoomSession {
  readonly kind = 'livekit';
  private closed = false;

  private url = '';
  private token = '';
  private tokenAt = 0;
  private signal?: LiveKitSignal;
  /** How often LiveKit wants a ping, and how long it may stay silent. In seconds, from its answer to a join. */
  private ping = { interval: 5, timeout: 15 };
  /** Signals are handled one at a time, in order. */
  private inbox: Promise<void> = Promise.resolve();
  /** This viewer at LiveKit. `sid` is empty while there is no session to resume. */
  private sid = '';
  private identity = '';
  private mayPublish = false;

  private subscriber?: SubscriberPeer;
  /** Only with `ipc` or a microphone. */
  private publisher?: PublisherPeer;
  private peerConfig: Pick<RtcPeerConfig, 'iceServers' | 'iceTransportPolicy'> = {};
  /** The last offer of the publisher, and whether its answer is still due. */
  private offerId = 0;
  private offering = false;
  private offerDue = false;

  /** The way to LiveKit broke, and is being resumed. */
  private resuming = false;
  /** LiveKit took the session back on the current socket. */
  private resumed = false;
  private resumeTimer?: Timer;
  private retryTimer?: Timer;
  private disconnectedTimer?: Timer;

  /** The server's last message. Without `inRoom` it is from before a new join. */
  private room?: RoomMessage;
  private roomText = '';
  private inRoom = false;
  /** Everyone else at LiveKit, by identity. */
  private readonly people = new Map<string, ParticipantInfo>();
  /** The track each mid of the subscriber carries. */
  private trackSids: Record<string, string> = {};
  /** The tracks subscribed to, by sid. */
  private subscribed = new Set<string>();
  /** The identities that may hear this viewer, as last sent. */
  private listeners = '';
  /** Our microphone was added, and what LiveKit named it. */
  private micAdded = false;
  private micSid = '';
  private micSentMuted = true;

  /** By device, then by channel: everyone's messages share the channels. */
  private readonly readers = new Map<string, Map<ChannelRole, PacketReader>>();
  /** Taking and giving up control, one request at a time, so they arrive in order. */
  private controlRequests: Promise<void> = Promise.resolve();

  constructor(private readonly host: RoomHost) {
    globalThis.addEventListener?.('pagehide', this.leave);
  }

  join({ url, token }: Access): void {
    this.url = url;
    this.keepToken(token);
    this.openSignal();
  }

  close(): void {
    this.closed = true;
    globalThis.removeEventListener?.('pagehide', this.leave);
    this.clearTimers();
    this.leave();
    this.signal?.close();
    this.signal = undefined;
    this.closePeers();
  }

  /** Only connected devices are in the room. One wakes until its tracks are there. */
  devices(): SessionDevice[] {
    return (this.room?.devices ?? []).map(({ deviceId, identity, controller, waiting }) => {
      const tracks = this.people.get(identity)?.tracks ?? [];
      return {
        deviceId,
        state: tracks.length > 0 ? 'live' : 'waking',
        tracks: tracks.map(({ name }) => name).sort(), // LiveKit lists them in any order
        ipc: tracks.length > 0,
        control: {
          controller: controller ? viewer(controller) : undefined,
          waiting: waiting.map(viewer),
          mine: controller?.identity === this.identity,
          takingOver: false,
          inLine: waiting.some(({ identity }) => identity === this.identity),
        },
      };
    });
  }

  viewers(): SessionViewer[] {
    return (this.room?.viewers ?? []).map(({ identity, viewerId, dataChannels }) => {
      const me = identity === this.identity;
      const microphone = this.voice(identity);
      return {
        id: identity,
        viewerId,
        ipc: dataChannels,
        away: false,
        me,
        microphone: me ? this.micSid !== '' : microphone !== undefined,
        muted: me ? this.host.microphone.muted : microphone?.muted ?? false,
      };
    });
  }

  tracks(): ReceivedTrack[] {
    const owners = new Map(this.roomTracks().map(({ sid, ...owner }) => [sid, owner]));
    const tracks: ReceivedTrack[] = [];
    for (const { mid, receiver } of this.subscriber?.transceivers() ?? []) {
      const owner = mid ? owners.get(this.trackSids[mid]) : undefined;
      if (owner && receiver.track) {
        tracks.push({ track: receiver.track, ...owner });
      }
    }
    return tracks;
  }

  peers(): RtcPeer[] {
    return [this.subscriber, this.publisher].filter((peer) => peer !== undefined);
  }

  /** Requests go out on the publisher. Their answers come on the subscriber, and LiveKit drops them until it is open. */
  reachable(): boolean {
    return [this.publisher, this.subscriber].every((peer) => peer?.connectionState === 'connected' && peer.canSend('reliable'));
  }

  /** LiveKit lets this viewer send before the server says that it controls the device. */
  controls(deviceId: string, mode: ChannelMode): boolean {
    const device = this.device(deviceId);
    return this.inRoom && device?.controller?.identity === this.identity && Boolean(this.publisher?.canSend(mode));
  }

  send(deviceIds: string[], data: Uint8Array, mode: ChannelMode, options?: IpcOptions): boolean {
    return this.publisher?.sendToEndpoint(data, mode, options, deviceIds.map((deviceId) => this.device(deviceId)!.identity)) ?? false;
  }

  canAnswer(): boolean {
    return true;
  }

  sendPacket(deviceId: string, packet: Uint8Array<ArrayBuffer>, mode: ChannelMode): boolean {
    return this.controls(deviceId, mode) && this.publisher!.send(packet, mode, [this.device(deviceId)!.identity]);
  }

  viewerName(): string {
    return this.identity;
  }

  canTake(deviceId: string): boolean {
    return this.inRoom && this.device(deviceId) !== undefined;
  }

  takeControl(deviceId: string): void {
    this.requestControl(deviceId, true);
  }

  releaseControl(deviceId: string): void {
    this.requestControl(deviceId, false);
  }

  mute(muted: boolean): void {
    if (this.micSid && this.micSentMuted !== muted) {
      this.micSentMuted = muted;
      this.signal?.send({ case: 'mute', value: new MuteTrackRequest({ sid: this.micSid, muted }) });
      this.host.viewersChanged();
    }
  }

  /** Once this viewer is in the room: who may hear it is known then. */
  publishMicrophone(): void {
    const { stream, track, muted } = this.host.microphone;
    if (!this.inRoom || !stream || !track || this.micAdded || !this.mayPublish) {
      return;
    }
    this.micAdded = true;
    this.micSentMuted = muted;
    this.signal?.send({
      case: 'addTrack',
      value: new AddTrackRequest({ cid: track.id, name: 'microphone', type: TrackType.AUDIO, source: TrackSource.MICROPHONE, muted }),
    });
    this.publisher ??= this.openPublisher();
    this.publisher.addMicrophone(track, stream);
    void this.negotiate();
  }

  // --- the connection to LiveKit -------------------------------------------------------------

  /** Also when the page closes: without it, LiveKit keeps this viewer, and its control, for about 20 s. */
  private readonly leave = () => {
    this.signal?.send({ case: 'leave', value: new LeaveRequest({ action: LeaveRequest_Action.DISCONNECT, reason: DisconnectReason.CLIENT_INITIATED }) });
  }

  private keepToken(token: string): void {
    this.token = token;
    this.tokenAt = Date.now();
  }

  /** Opens the socket, for a new session or to resume the one of `sid`. */
  private openSignal(resume?: { sid: string; reason: ReconnectReason }): void {
    this.signal?.close();
    this.resumed = false;
    const signal = new LiveKitSignal(this.url, this.token, resume);
    this.signal = signal;
    // The close waits its turn too: LiveKit may say why just before it.
    const inOrder = (handle: () => Promise<void> | void) => {
      this.inbox = this.inbox.then(() => (signal === this.signal ? handle() : undefined)).catch((err) => {
        console.error('SfuRoom: handling a message failed =>', err);
      });
    };
    signal.onMessage = (message) => inOrder(() => this.handle(message));
    signal.onClose = () => inOrder(() => this.signalLost());
  }

  private async handle(message: SignalMessage): Promise<void> {
    switch (message.case) {
      case 'join':
        this.onJoin(message.value);
        break;
      case 'reconnect':
        this.onResumed(message.value);
        break;
      case 'offer':
        await this.onOffer(message.value);
        break;
      case 'answer':
        await this.onAnswer(message.value);
        break;
      case 'trickle': {
        const peer = message.value.target === SignalTarget.PUBLISHER ? this.publisher : this.subscriber;
        peer?.addIceCandidate(JSON.parse(message.value.candidateInit));
        break;
      }
      case 'update':
        this.onPeople(message.value.participants);
        break;
      case 'trackPublished':
        this.micSid = message.value.track?.sid ?? '';
        // Muted or unmuted while LiveKit added it.
        this.mute(this.host.microphone.muted);
        this.host.viewersChanged();
        break;
      case 'refreshToken':
        this.keepToken(message.value);
        break;
      case 'leave':
        this.onLeave(message.value);
        break;
    }
  }

  private onJoin(message: JoinResponse): void {
    this.sid = message.participant?.sid ?? '';
    this.identity = message.participant?.identity ?? '';
    this.mayPublish = message.participant?.permission?.canPublish ?? false;
    this.ping = { interval: message.pingInterval, timeout: message.pingTimeout };
    this.signal?.startPing(this.ping);
    this.setPeerConfig(message);
    this.people.clear();
    message.otherParticipants.forEach((person) => this.people.set(person.identity, person));
    this.closePeers();
    this.subscriber = this.openSubscriber();
    if (this.host.ipc) {
      // Before anyone asks for control, so that taking it does not wait for a connection.
      this.publisher = this.openPublisher();
      void this.negotiate();
    }
    if (this.mayPublish) {
      void this.host.microphone.ask();
    }
  }

  private onLeave({ action, reason }: LeaveRequest): void {
    this.dropSignal();
    switch (action) {
      case LeaveRequest_Action.RESUME:
        this.signalLost();
        break;
      case LeaveRequest_Action.RECONNECT:
        this.startOver();
        break;
      default:
        if (reason === DisconnectReason.DUPLICATE_IDENTITY) {
          this.host.end({ code: 'replaced', message: 'Another connection joined the room with this viewer id.' });
        } else {
          // e.g. the key was deleted: the next token request says so.
          this.startOver();
        }
    }
  }

  private dropSignal(): void {
    this.signal?.close();
    this.signal = undefined;
  }

  private signalLost(): void {
    this.resumed = false;
    if (!this.sid) {
      this.startOver();
    } else if (this.resuming) {
      // LiveKit is not back yet.
      this.retryTimer = setTimeout(() => this.resume(ReconnectReason.RR_SIGNAL_DISCONNECTED), RESUME_RETRY_MS);
    } else {
      this.recover(ReconnectReason.RR_SIGNAL_DISCONNECTED);
    }
  }

  /** Brings the connection back in place. The PeerConnections stay, so a picture that still arrives goes on. */
  private recover(reason: ReconnectReason): void {
    if (this.resuming || !this.sid) {
      return;
    }
    this.resuming = true;
    this.resumeTimer = setTimeout(() => this.startOver(), RESUME_MS);
    this.host.reconnecting();
    this.resume(reason);
  }

  private resume(reason: ReconnectReason): void {
    // The token is too old after a long sleep. A microphone without an answer may be lost: LiveKit would not know it.
    if (Date.now() - this.tokenAt > TOKEN_MS || (this.micAdded && !this.micSid)) {
      this.startOver();
      return;
    }
    this.openSignal({ sid: this.sid, reason });
  }

  /** The socket is back. LiveKit restarts ICE on the subscriber, and this viewer on the publisher. */
  private onResumed(message: ReconnectResponse): void {
    this.resumed = true;
    this.signal?.startPing(this.ping);
    this.setPeerConfig(message);
    const { iceServers = [], iceTransportPolicy = 'all' } = this.peerConfig;
    this.peers().forEach((peer) => peer.setIceServers(iceServers, iceTransportPolicy));
    // What was sent just before the drop may be lost.
    this.listeners = '';
    this.sync(true);
    this.micSentMuted = !this.host.microphone.muted;
    this.mute(this.host.microphone.muted);
    void this.negotiate(true);
    this.checkResumed();
  }

  private checkResumed(): void {
    if (this.resuming && this.resumed && this.peers().every((peer) => peer.connectionState === 'connected')) {
      this.resuming = false;
      this.clearTimers();
      this.tellJoined();
    }
  }

  /** Once both are there: the way to LiveKit, and who is in the room. */
  private tellJoined(): void {
    if (this.inRoom && !this.resuming) {
      this.host.joined();
    }
  }

  /** Joins again with a new token. The picture stays until then. */
  private startOver(): void {
    if (this.closed) {
      return;
    }
    this.clearTimers();
    this.dropSignal();
    this.resuming = false;
    this.inRoom = false;
    this.roomText = '';
    this.sid = '';
    this.host.rejoin();
  }

  private clearTimers(): void {
    clearTimeout(this.resumeTimer);
    clearTimeout(this.retryTimer);
    clearTimeout(this.disconnectedTimer);
    this.disconnectedTimer = undefined;
  }

  // --- the PeerConnections -------------------------------------------------------------------

  private setPeerConfig({ iceServers, clientConfiguration }: JoinResponse | ReconnectResponse): void {
    this.peerConfig = {
      iceServers: iceServers.map(({ urls, username, credential }) => ({ urls, ...(username ? { username, credential } : {}) })),
      // LiveKit asks for this when only TURN gets through.
      iceTransportPolicy: clientConfiguration?.forceRelay === ClientConfigSetting.ENABLED ? 'relay' : 'all',
    };
  }

  private rtcConfig(): RtcPeerConfig {
    return { ...this.peerConfig, options: this.host.peerOptions(), manual: true, bundlePolicy: 'max-bundle' };
  }

  private openSubscriber(): SubscriberPeer {
    const peer = new SubscriberPeer(this.rtcConfig());
    peer.onServerData = (topic, payload) => {
      // After startOver(), the old connection may still bring one. Its room is over.
      if (topic === TOPIC && this.sid) {
        this.onRoom(new TextDecoder().decode(payload));
      }
    };
    peer.onPacket = (role, packet, from) => {
      const device = this.room?.devices.find(({ identity }) => identity === from);
      if (device) {
        this.reader(device.deviceId, role).receive(packet);
      }
    };
    this.watch(peer, SignalTarget.SUBSCRIBER, ReconnectReason.RR_SUBSCRIBER_FAILED);
    return peer;
  }

  private openPublisher(): PublisherPeer {
    const peer = new PublisherPeer(this.rtcConfig());
    peer.onOffer = ({ sdp }) => {
      this.signal?.send({ case: 'offer', value: new SessionDescription({ type: 'offer', sdp, id: ++this.offerId }) });
    };
    this.watch(peer, SignalTarget.PUBLISHER, ReconnectReason.RR_PUBLISHER_FAILED);
    return peer;
  }

  private watch(peer: RtcPeer, target: SignalTarget, failed: ReconnectReason): void {
    peer.onIceCandidate = ({ candidate }) => {
      this.signal?.send({ case: 'trickle', value: new TrickleRequest({ target, candidateInit: JSON.stringify(candidate) }) });
    };
    peer.onDatachannel = () => {
      this.host.pathChanged();
      this.host.devicesChanged();
    };
    peer.onConnectionStateChange = (state) => {
      console.debug(`SfuRoom: ${SignalTarget[target].toLowerCase()} ${state}`);
      this.host.pathChanged();
      switch (state) {
        case 'connected':
          this.checkResumed();
          break;
        case 'disconnected':
          this.disconnectedTimer ??= setTimeout(() => {
            this.disconnectedTimer = undefined;
            if (this.peers().some(({ connectionState }) => connectionState === 'disconnected')) {
              // Not `failed`: after that LiveKit may use TCP, which is slower.
              this.recover(ReconnectReason.RR_UNKNOWN);
            }
          }, DISCONNECTED_MS);
          break;
        case 'failed':
          this.recover(failed);
          break;
      }
    };
  }

  private closePeers(): void {
    this.peers().forEach((peer) => peer.close());
    this.subscriber = undefined;
    this.publisher = undefined;
    this.offering = false;
    this.offerDue = false;
    this.trackSids = {};
    this.subscribed.clear();
    this.listeners = '';
    this.micAdded = false;
    this.micSid = '';
    this.readers.forEach((channels) => channels.forEach((reader) => reader.reset()));
    this.readers.clear();
    this.host.tracksChanged();
  }

  /** Offers the publisher's channels and microphone. One offer at a time. An ICE restart does not wait: the last offer may be lost. */
  private async negotiate(iceRestart = false): Promise<void> {
    const publisher = this.publisher;
    if (!publisher) {
      return;
    }
    if (this.offering && !iceRestart) {
      this.offerDue = true;
      return;
    }
    this.offering = true;
    try {
      await publisher.createOffer({ iceRestart });
    } catch (err) {
      this.failed(publisher, err);
    }
  }

  private async onAnswer({ sdp, id }: SessionDescription): Promise<void> {
    // To an offer that a newer one replaced.
    if (id !== this.offerId || !this.publisher) {
      return;
    }
    const publisher = this.publisher;
    try {
      await publisher.setRemoteDescription({ type: 'answer', sdp });
    } catch (err) {
      this.failed(publisher, err);
      return;
    }
    this.offering = false;
    if (this.offerDue) {
      this.offerDue = false;
      void this.negotiate();
    }
  }

  private async onOffer({ sdp, id, midToTrackId }: SessionDescription): Promise<void> {
    const subscriber = this.subscriber;
    if (!subscriber) {
      return;
    }
    let answer: RTCSessionDescriptionInit;
    try {
      answer = await subscriber.createAnswer({ type: 'offer', sdp });
    } catch (err) {
      this.failed(subscriber, err);
      return;
    }
    if (subscriber !== this.subscriber) {
      return;
    }
    this.signal?.send({ case: 'answer', value: new SessionDescription({ type: 'answer', sdp: answer.sdp, id }) });
    this.trackSids = midToTrackId;
    this.host.tracksChanged();
  }

  /** LiveKit and the PeerConnection disagree. */
  private failed(peer: RtcPeer, err: unknown): void {
    if (this.peers().includes(peer)) {
      console.warn('SfuRoom: negotiating failed, starting over =>', err);
      this.startOver();
    }
  }

  // --- the room --------------------------------------------------------------------------------

  /** The server says who is in the room, and who controls what. It repeats that every minute. */
  private onRoom(text: string): void {
    if (text === this.roomText) {
      return;
    }
    this.roomText = text;
    this.room = JSON.parse(text) as RoomMessage;
    const entered = !this.inRoom;
    this.inRoom = true;
    for (const deviceId of [...this.readers.keys()]) {
      if (!this.device(deviceId)) {
        this.readers.get(deviceId)!.forEach((reader) => reader.reset());
        this.readers.delete(deviceId);
      }
    }
    this.sync();
    this.host.viewersChanged();
    this.host.tracksChanged();
    if (entered) {
      this.tellJoined();
    }
    this.host.devicesChanged();
  }

  private onPeople(list: ParticipantInfo[]): void {
    for (const person of list.filter(({ identity }) => identity !== this.identity)) {
      if (person.state !== ParticipantInfo_State.DISCONNECTED) {
        this.people.set(person.identity, person);
      } else if (this.people.get(person.identity)?.sid === person.sid) {
        this.people.delete(person.identity);
      }
    }
    // Most of the account may be in other rooms.
    const inRoom = new Set([...(this.room?.devices ?? []), ...(this.room?.viewers ?? [])].map(({ identity }) => identity));
    if (list.some(({ identity }) => inRoom.has(identity))) {
      this.sync();
      this.host.viewersChanged();
      this.host.tracksChanged();
      this.host.devicesChanged();
    }
  }

  private device(deviceId: string): RoomMessage['devices'][number] | undefined {
    return this.room?.devices.find((device) => device.deviceId === deviceId);
  }

  private voice(identity: string): TrackInfo | undefined {
    return this.people.get(identity)?.tracks.find(({ source }) => source === TrackSource.MICROPHONE);
  }

  /** The tracks to receive: everything from the room's devices, and the other viewers' microphones. */
  private roomTracks(): (Omit<ReceivedTrack, 'track'> & { sid: string })[] {
    const devices = (this.room?.devices ?? []).flatMap(({ deviceId, identity }) =>
      (this.people.get(identity)?.tracks ?? []).map(({ sid, name }) => ({ sid, from: 'device' as const, id: deviceId, name })));
    const viewers = (this.room?.viewers ?? []).filter(({ identity }) => identity !== this.identity).flatMap(({ identity }) => {
      const microphone = this.voice(identity);
      return microphone ? [{ sid: microphone.sid, from: 'viewer' as const, id: identity, name: microphone.name }] : [];
    });
    return [...devices, ...viewers];
  }

  /** Brings the subscriptions, and who may hear this viewer, in line with the room. `again`: sends all of it. */
  private sync(again = false): void {
    if (!this.inRoom) {
      return;
    }
    const wanted = new Set(this.roomTracks().map(({ sid }) => sid));
    const unwanted = [...this.people.values()].flatMap(({ tracks }) => tracks.map(({ sid }) => sid)).filter((sid) => !wanted.has(sid));
    this.subscribe([...wanted].filter((sid) => again || !this.subscribed.has(sid)), true);
    this.subscribe(unwanted.filter((sid) => again || this.subscribed.has(sid)), false);
    this.subscribed = wanted;
    this.allowListeners();
    this.publishMicrophone();
  }

  private subscribe(trackSids: string[], subscribe: boolean): void {
    if (trackSids.length > 0) {
      this.signal?.send({ case: 'subscription', value: new UpdateSubscription({ trackSids, subscribe }) });
    }
  }

  /** Sent before the microphone is published, and when the room changes. */
  private allowListeners(): void {
    const { devices, viewers } = this.room!;
    const identities = [...devices, ...viewers].map(({ identity }) => identity);
    const listeners = identities.join('\n');
    if (!this.mayPublish || listeners === this.listeners) {
      return;
    }
    this.listeners = listeners;
    this.signal?.send({
      case: 'subscriptionPermission',
      value: new SubscriptionPermission({
        allParticipants: false,
        trackPermissions: identities.map((participantIdentity) => new TrackPermission({ participantIdentity, allTracks: true })),
      }),
    });
  }

  private reader(deviceId: string, role: ChannelRole): PacketReader {
    let channels = this.readers.get(deviceId);
    if (!channels) {
      channels = new Map();
      this.readers.set(deviceId, channels);
    }
    let reader = channels.get(role);
    if (!reader) {
      reader = this.host.packetReader(deviceId);
      channels.set(role, reader);
    }
    return reader;
  }

  private requestControl(deviceId: string, take: boolean): void {
    this.controlRequests = this.controlRequests.then(async () => {
      if (this.closed) {
        return;
      }
      try {
        await this.host.post('control', { room_id: this.host.roomId, device_id: deviceId, take, secret: this.host.secret });
      } catch (error) {
        if (!this.closed) {
          const { code = 'control', message } = error as ApiError;
          this.host.error({ code, message, deviceId });
        }
      }
    });
  }
}
