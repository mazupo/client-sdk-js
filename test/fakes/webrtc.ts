// RTCPeerConnection, its data channels and MediaStream, driven by the tests.

/** A listener, or the on* property, gets each event. */
export class Emitter {
  private listeners = new Map<string, Set<(event: any) => void>>();
  addEventListener(type: string, fn: (event: any) => void) {
    if (!this.listeners.has(type)) {
      this.listeners.set(type, new Set());
    }
    this.listeners.get(type)!.add(fn);
  }
  removeEventListener(type: string, fn: (event: any) => void) {
    this.listeners.get(type)?.delete(fn);
  }
  dispatch(type: string, event: any = {}) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) {
      fn(event);
    }
    (this as any)[`on${type}`]?.(event);
  }
}

export class FakeChannel extends Emitter {
  readyState: RTCDataChannelState = "connecting";
  binaryType = "blob";
  bufferedAmount = 0;
  sent: Uint8Array[] = [];
  /** Its queue takes no more: send() throws, as a browser's does. */
  full = false;
  onSend?: (data: Uint8Array) => void;
  constructor(public label: string, public init: RTCDataChannelInit) {
    super();
  }
  send(data: Uint8Array) {
    if (this.full) {
      throw new DOMException("RTCDataChannel send queue is full", "OperationError");
    }
    this.sent.push(data);
    this.onSend?.(data);
  }
  close() {
    if (this.readyState !== "closed") {
      this.readyState = "closed";
      this.dispatch("close");
    }
  }
  open() {
    this.readyState = "open";
    this.dispatch("open");
  }
  receive(bytes: Uint8Array) {
    this.dispatch("message", { data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) });
  }
}

export class FakeTrack {
  enabled = true;
  stopped = false;
  constructor(public id: string, public kind: string) {}
  stop() {
    this.stopped = true;
  }
}

export class FakeStream {
  private tracks: FakeTrack[];
  constructor(tracks: FakeTrack[] = [], public id = "stream") {
    this.tracks = [...tracks];
  }
  getTracks() {
    return [...this.tracks];
  }
  getVideoTracks() {
    return this.tracks.filter((track) => track.kind === "video");
  }
  getAudioTracks() {
    return this.tracks.filter((track) => track.kind === "audio");
  }
  getTrackById(id: string) {
    return this.tracks.find((track) => track.id === id) ?? null;
  }
  addTrack(track: FakeTrack) {
    this.tracks.push(track);
  }
}

/** Like the browser's: a spread copies none of its fields. */
class FakeDescription {
  constructor(private readonly init: RTCSessionDescriptionInit) {}
  get type() {
    return this.init.type;
  }
  get sdp() {
    return this.init.sdp ?? "";
  }
  toJSON() {
    return { type: this.type, sdp: this.sdp };
  }
}

export class FakePeer extends Emitter {
  static all: FakePeer[] = [];
  /** What createOffer() gives. By default `offer-<peer>-<count>`. */
  static offerSdp?: string;
  connectionState: RTCPeerConnectionState = "new";
  signalingState: RTCSignalingState = "stable";
  localDescription: RTCSessionDescriptionInit | null = null;
  /** Every remote description it was given. */
  remote: RTCSessionDescriptionInit[] = [];
  rollbacks = 0;
  /** The options of each offer. */
  offers: (RTCOfferOptions | undefined)[] = [];
  candidates: RTCIceCandidateInit[] = [];
  channels: FakeChannel[] = [];
  transceivers: any[] = [];
  /** Our own microphone: added with addTransceiver(), or with addTrack(). */
  micTransceiver: any = null;
  localTracks: FakeTrack[] = [];

  constructor(public config: RTCConfiguration) {
    super();
    FakePeer.all.push(this);
  }
  get pendingLocalDescription() {
    return this.signalingState === "have-local-offer" ? new FakeDescription(this.localDescription!) : null;
  }
  get remoteDescription() {
    return this.remote.at(-1) ?? null;
  }
  createDataChannel(label: string, init: RTCDataChannelInit = {}) {
    const channel = new FakeChannel(label, init);
    this.channels.push(channel);
    return channel;
  }
  async createOffer(options?: RTCOfferOptions) {
    this.offers.push(options);
    return { type: "offer", sdp: FakePeer.offerSdp ?? `offer-${FakePeer.all.indexOf(this)}-${this.offers.length}` };
  }
  async createAnswer() {
    return { type: "answer", sdp: `answer-${FakePeer.all.indexOf(this)}` };
  }
  async setLocalDescription(description: RTCSessionDescriptionInit) {
    if (description.type === "rollback") {
      this.rollbacks++;
      this.signalingState = "stable";
      return;
    }
    this.localDescription = description;
    this.signalingState = description.type === "offer" ? "have-local-offer" : "stable";
    // An offer gives a mid to a transceiver added for it.
    for (const transceiver of this.transceivers) {
      if (!transceiver.mid) {
        transceiver.mid = `mic-${FakePeer.all.indexOf(this)}`;
      }
    }
  }
  async setRemoteDescription(description: RTCSessionDescriptionInit) {
    if (description.type === "answer" && this.signalingState !== "have-local-offer") {
      throw new Error(`InvalidStateError: an answer in ${this.signalingState}`);
    }
    if (description.type === "offer" && !description.sdp) {
      throw new Error("OperationError: no SDP");
    }
    // The browser drops its own offer for one from the other side.
    if (description.type === "offer" && this.signalingState === "have-local-offer") {
      this.rollbacks++;
    }
    this.remote.push(description);
    this.signalingState = description.type === "offer" ? "have-remote-offer" : "stable";
  }
  addIceCandidate(candidate: RTCIceCandidateInit) {
    this.candidates.push(candidate);
  }
  getConfiguration() {
    return this.config;
  }
  setConfiguration(config: RTCConfiguration) {
    this.config = config;
  }
  /** Like the browser: asks for an offer only while no other one is waiting for its answer. */
  restartIce() {
    if (this.signalingState === "stable") {
      this.dispatch("negotiationneeded");
    }
  }
  addTransceiver(track: FakeTrack | string, init: RTCRtpTransceiverInit) {
    const transceiver = {
      mid: "",
      direction: init.direction,
      sender: {
        track: typeof track === "string" ? null : track,
        async replaceTrack(next: FakeTrack | null) {
          this.track = next;
        },
      },
      receiver: { track: null },
      stopped: false,
      stop() {
        this.stopped = true;
      },
    };
    this.transceivers.push(transceiver);
    this.micTransceiver = transceiver;
    return transceiver;
  }
  addTrack(track: FakeTrack) {
    this.localTracks.push(track);
  }
  getTransceivers() {
    return this.transceivers;
  }
  getReceivers() {
    return this.transceivers.map((transceiver) => transceiver.receiver);
  }
  async getStats() {
    return new Map();
  }
  close() {
    this.connectionState = "closed";
    this.signalingState = "closed";
  }

  setState(state: RTCPeerConnectionState) {
    this.connectionState = state;
    this.dispatch("connectionstatechange");
  }
  /** The remote side added a track on this mid, in the stream with this id if it named one. */
  receiveTrack(mid: string, kind = "video", streamId?: string) {
    const track = new FakeTrack(`${kind}-${mid}`, kind);
    const transceiver = { mid, receiver: { track } };
    this.transceivers.push(transceiver);
    this.dispatch("track", { track, receiver: transceiver.receiver, transceiver, streams: streamId === undefined ? [] : [new FakeStream([track], streamId)] });
    return track;
  }
  /** The remote side opens a channel in-band. */
  receiveChannel(label: string) {
    const channel = new FakeChannel(label, {});
    channel.readyState = "open";
    this.dispatch("datachannel", { channel });
    return channel;
  }
  /** The newest channel with this label. */
  channel(label: string) {
    return this.channels.filter((channel) => channel.label === label).at(-1)!;
  }
}

(globalThis as any).RTCPeerConnection = FakePeer;
(globalThis as any).MediaStream = FakeStream;
