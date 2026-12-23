// MqttCamera and LiveKitRoom against fake signaling and fake WebRTC: the status, IPC routing,
// streams and room lists that Connection and SfuRoom promise.
//
// Run with: npm test. build.js swaps the `mqtt` package for test/fakes/mqtt.ts.

import { DataPacket, UserPacket } from "@livekit/protocol";
import { ConnectionError, ConnectionStatus } from "../src/connection/types";
import { LiveKitRoom } from "../src/livekit/livekit-room";
import { LiveKitDevice, LiveKitViewer } from "../src/livekit/types";
import { MqttCamera } from "../src/mqtt/mqtt-camera";
import { Packet } from "../src/proto/packet";
import { FakeMqttClient } from "./fakes/mqtt";

let failures = 0;

function check(ok: boolean, what: string) {
  console.log((ok ? "  ok   " : "  FAIL ") + what);
  if (!ok) {
    failures++;
  }
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// --- WebRTC ----------------------------------------------------------------------------------

class FakeTrack {
  enabled = true;
  stopped = false;
  constructor(public id: string, public kind: string) {}
  stop() {
    this.stopped = true;
  }
}

class FakeStream {
  private tracks: FakeTrack[];
  constructor(tracksOrId?: FakeTrack[] | string, public id = "stream") {
    this.tracks = Array.isArray(tracksOrId) ? [...tracksOrId] : [];
  }
  getTracks() {
    return this.tracks;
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
(globalThis as any).MediaStream = FakeStream;

class FakeChannel {
  readyState: RTCDataChannelState = "connecting";
  binaryType = "blob";
  bufferedAmount = 0;
  sent: Uint8Array[] = [];
  /** Its queue takes no more: send() throws, as a browser's does. */
  full = false;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: ArrayBuffer }) => void) | null = null;
  constructor(public label: string, public init: RTCDataChannelInit) {}
  send(data: Uint8Array) {
    if (this.full) {
      throw new DOMException("RTCDataChannel send queue is full", "OperationError");
    }
    this.sent.push(data);
  }
  close() {
    this.readyState = "closed";
  }
  open() {
    this.readyState = "open";
    this.onopen?.();
  }
  receive(bytes: Uint8Array) {
    this.onmessage?.({ data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer });
  }
  addEventListener() {}
  removeEventListener() {}
}

class FakePeer {
  static all: FakePeer[] = [];
  connectionState: RTCPeerConnectionState = "new";
  signalingState: RTCSignalingState = "stable";
  localDescription: RTCSessionDescriptionInit | null = null;
  remoteDescription: RTCSessionDescriptionInit | null = null;
  ontrack: ((event: any) => void) | null = null;
  onicecandidate: ((event: any) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  ondatachannel: ((event: any) => void) | null = null;
  onnegotiationneeded: (() => void) | null = null;
  channels: FakeChannel[] = [];
  receivers: { track: FakeTrack }[] = [];
  constructor(public config: RTCConfiguration) {
    FakePeer.all.push(this);
  }
  createDataChannel(label: string, init: RTCDataChannelInit = {}) {
    const channel = new FakeChannel(label, init);
    this.channels.push(channel);
    return channel;
  }
  addTransceiver() {}
  /** Tracks this side sends, such as the microphone. */
  localTracks: FakeTrack[] = [];
  addTrack(track: FakeTrack) {
    this.localTracks.push(track);
  }
  getTransceivers() {
    return [];
  }
  getReceivers() {
    return this.receivers;
  }
  async createOffer() {
    return { type: "offer", sdp: "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\nc=IN IP4 0.0.0.0\r\na=mid:1\r\n" };
  }
  async createAnswer() {
    return { type: "answer", sdp: "v=0 answer" };
  }
  async setLocalDescription(description: RTCSessionDescriptionInit) {
    this.localDescription = description;
  }
  async setRemoteDescription(description: RTCSessionDescriptionInit) {
    this.remoteDescription = description;
  }
  addIceCandidate() {}
  restartIce() {}
  async getStats() {
    return new Map();
  }
  close() {
    this.connectionState = "closed";
    this.signalingState = "closed";
  }
  setState(state: RTCPeerConnectionState) {
    this.connectionState = state;
    this.onconnectionstatechange?.();
  }
  /** A remote track arrives in the stream with this id. */
  track(kind: string, streamId: string) {
    const track = new FakeTrack(`${kind}-${this.receivers.length}`, kind);
    const receiver = { track };
    this.receivers.push(receiver);
    this.ontrack?.({ track, receiver, streams: [new FakeStream([track], streamId)], transceiver: { mid: String(this.receivers.length) } });
  }
  /** The SFU opens a channel in-band. */
  remoteChannel(label: string) {
    const channel = new FakeChannel(label, {});
    channel.readyState = "open";
    this.ondatachannel?.({ channel });
    return channel;
  }
  channel(label: string) {
    return this.channels.find((channel) => channel.label === label)!;
  }
}
(globalThis as any).RTCPeerConnection = FakePeer;

// --- the LiveKit relay -----------------------------------------------------------------------

class FakeSocket {
  static OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: { action: string; message: string }[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) {
    FakeSocket.all.push(this);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  receive(action: string, message: unknown) {
    this.onmessage?.({ data: JSON.stringify({ action, message: typeof message === "string" ? message : JSON.stringify(message) }) });
  }
  actions(action: string) {
    return this.sent.filter((frame) => frame.action === action);
  }
}
(globalThis as any).WebSocket = FakeSocket;

function ipc(text: string): Uint8Array {
  return Packet.encode(Packet.create({ raw: new TextEncoder().encode(text) })).finish();
}

function text(bytes: Uint8Array | undefined): string {
  return new TextDecoder().decode(bytes);
}

// --- MqttCamera ------------------------------------------------------------------------------

async function mqttCamera() {
  console.log("[1] connect: the offer goes to the device's topic, capped at maxBitrate");
  const camera = new MqttCamera({ deviceId: "cam-1", host: "mqtt.test", datachannelOnly: true, maxBitrate: 800, timeout: 0 });
  const statuses: ConnectionStatus[] = [];
  const messages: { data: string; deviceId: string }[] = [];
  const streams: string[] = [];
  camera.onStatus = (status) => statuses.push(status);
  camera.onMessage = (data, deviceId) => messages.push({ data: text(data), deviceId });
  camera.onStream = (_stream, id) => streams.push(id);
  camera.connect();
  await wait(10);
  const mqtt = FakeMqttClient.all.at(-1)!;
  check(mqtt.options.host === "mqtt.test" && mqtt.options.path === "/mqtt" && mqtt.options.protocol === "wss", "broker options, with the defaults");
  check(mqtt.subscribed.every((topic) => topic.startsWith("cam-1/")), "subscribed under the device id");
  const offer = mqtt.published.find((p) => p.topic.startsWith("cam-1/offer/"));
  check(Boolean(offer) && JSON.parse(offer!.message).sdp.includes("b=AS:800"), "offer published with b=AS:800");
  check(statuses.join() === "connecting", "connecting");

  console.log("[2] connected once the PeerConnection is");
  const peer = FakePeer.all.at(-1)!;
  mqtt.deliver("answer", { type: "answer", sdp: "v=0 device-answer" });
  await wait(1);
  check(peer.remoteDescription?.sdp === "v=0 device-answer", "the device's answer is applied");
  peer.setState("connected");
  check(camera.status === "connected", "connected");

  console.log("[3] IPC goes over _reliable, and comes back with the device id");
  const reliable = peer.channel("_reliable");
  check(reliable.init.negotiated === true && reliable.init.id === 3, "_reliable negotiated on id 3");
  check(!camera.canSend() && camera.sendText("too early") === false, "nothing goes out before it opens");
  reliable.open();
  check(camera.canSend() && camera.sendText("hi device") === true, "sendText once open");
  check(text(Packet.decode(reliable.sent.at(-1)!).raw) === "hi device", "as Packet { raw }");
  const lossy = peer.channel("_lossy");
  lossy.open();
  check(camera.sendData(new Uint8Array(15 * 1024), "lossy") === false && lossy.sent.length === 0, "lossy over 14 KiB is refused, and says so");
  reliable.receive(ipc("hi viewer"));
  await wait(5);
  check(messages.at(-1)?.data === "hi viewer" && messages.at(-1)?.deviceId === "cam-1", "onMessage(data, deviceId)");
  check(peer.channels.map((channel) => `${channel.label}:${channel.init.id}`).join() === "_lossy:2,_reliable:3", "only _lossy and _reliable");
  const asked = camera.snapshot();
  const request = Packet.decode(reliable.sent.at(-1)!);
  check(Boolean(request.requestId && request.request?.takeSnapshot), "snapshot() asks on _reliable");
  const answer = (body: Partial<Packet>) => reliable.receive(Packet.encode(Packet.create(body)).finish());
  answer({ requestId: request.requestId, stream: { streamId: "s1", header: { totalLength: 3, mimeType: "image/jpeg" } } });
  answer({ stream: { streamId: "s1", chunk: { offset: 0, data: new Uint8Array([1, 2, 3]) } } });
  answer({ stream: { streamId: "s1", trailer: { reason: "" } } });
  check((await asked) === "data:image/jpeg;base64,AQID", "and the answer on _reliable resolves it");
  reliable.full = true;
  check(camera.sendText("no room") === false, "sendText returns false when the browser's queue is full");
  let lost = false;
  camera.snapshot().catch(() => (lost = true));
  await wait(5);
  check(!lost, "and a request waits, to be asked again");
  reliable.full = false;

  console.log("[4] streams, speaker and jitter buffer");
  peer.track("video", "camera-stream");
  peer.track("audio", "camera-stream");
  check(streams.at(-1) === "camera-stream", "onStream(stream, its id)");
  camera.toggleSpeaker(false);
  check(!camera.isSpeakerOn && peer.receivers.filter((r) => r.track.kind === "audio").every((r) => !r.track.enabled), "toggleSpeaker(false) silences what arrives");
  camera.setJitterBufferTarget(9000);
  check(camera.getJitterBufferTarget() === 4000, "the jitter target is clamped to 4000 ms");

  console.log("[5] a dropped PeerConnection is reconnecting until it is back");
  peer.setState("disconnected");
  check(camera.status === "reconnecting", "reconnecting");
  check((camera as any).requestsPaused === true, "requests wait meanwhile");
  peer.setState("connected");
  check(camera.status === "connected", "connected again");
  check((camera as any).requestsPaused === false, "and time again");

  console.log("[6] disconnect closes everything; connect starts over");
  const unanswered = camera.snapshot().catch((error) => error.code);
  camera.disconnect();
  check((await unanswered) === "closed", "a request still waiting fails with closed");
  check(camera.status === "closed" && peer.connectionState === "closed" && mqtt.ended, "closed, PeerConnection and broker connection ended");
  camera.connect();
  await wait(10);
  check(FakeMqttClient.all.length === 2 && camera.status === "connecting", "a new broker connection");
  camera.disconnect();

  console.log("[7] a connection that never comes up times out");
  const late = new MqttCamera({ deviceId: "cam-2", host: "mqtt.test", datachannelOnly: true, timeout: 30 });
  const errors: ConnectionError[] = [];
  late.onError = (error) => errors.push(error);
  late.connect();
  await wait(60);
  check(errors[0]?.code === "timeout" && late.status === "closed", "onError timeout, then closed");
  check(FakeMqttClient.all.at(-1)!.ended, "and its broker connection ended");

  console.log("[8] giving up on ICE restarts closes it with reconnect_failed");
  const failing = new MqttCamera({ deviceId: "cam-3", host: "mqtt.test", datachannelOnly: true, timeout: 0 });
  const failErrors: ConnectionError[] = [];
  failing.onError = (error) => failErrors.push(error);
  failing.connect();
  await wait(10);
  FakePeer.all.at(-1)!.setState("connected");
  (failing as any).peer.onReconnectFailed();
  check(failErrors[0]?.code === "reconnect_failed" && failing.status === "closed", "reconnect_failed, then closed");
}

// --- LiveKitRoom -----------------------------------------------------------------------------

async function liveKitRoom() {
  console.log("[9] connect: the relay URL, then a publisher offer after join");
  const room = new LiveKitRoom({ url: "wss://relay.test", apiKey: "lk-key", roomId: "lab-a", viewerId: "alice", timeout: 0, microphone: false });
  let devices: LiveKitDevice[] = [];
  let viewers: LiveKitViewer[] = [];
  const messages: { data: string; deviceId: string }[] = [];
  const streams: string[] = [];
  room.onDevices = (list) => (devices = list);
  room.onViewers = (list) => (viewers = list);
  room.onMessage = (data, deviceId) => messages.push({ data: text(data), deviceId });
  room.onStream = (_stream, id) => streams.push(id);
  room.connect();
  const ws = FakeSocket.all.at(-1)!;
  const url = new URL(ws.url);
  check(url.origin + url.pathname === "wss://relay.test/rtc", "dials {url}/rtc");
  check(url.searchParams.get("apiKey") === "lk-key" && url.searchParams.get("roomId") === "lab-a" && url.searchParams.get("userId") === "alice", "with apiKey, roomId and the viewer id");
  ws.open();
  const before = FakePeer.all.length;
  ws.receive("join", { urls: ["stun:relay.test"] });
  await wait(5);
  const publisher = FakePeer.all[before];
  const subscriber = FakePeer.all[before + 1];
  check(Boolean(publisher && subscriber), "a publisher and a subscriber");
  check(ws.actions("offer").length === 1, "the publisher's offer is sent");

  console.log("[10] connected once the subscriber is");
  ws.receive("offer", "v=0 sfu-offer");
  await wait(5);
  check(ws.actions("answer").length === 1, "the subscriber answers the SFU");
  subscriber.setState("connected");
  check(room.status === "connected", "connected");

  console.log("[11] a participant whose video arrives is a device; the others are viewers");
  ws.receive("participant", [
    { sid: "PA_cam", id: "cam-1", state: "ACTIVE" },
    { sid: "PA_bob", id: "bob", state: "ACTIVE" },
  ]);
  await wait(1);
  check(devices.length === 0 && viewers.map((v) => v.viewerId).join() === "alice,cam-1,bob", "before any video, all are viewers, this one first");
  subscriber.track("video", "PA_cam|TR_video");
  await wait(1);
  check(devices.map((d) => d.deviceId).join() === "cam-1" && devices[0].stream !== undefined, "cam-1 is a device with its stream");
  check(viewers.map((v) => `${v.viewerId}${v.me ? "*" : ""}`).join() === "alice*,bob", "the viewers are this one and bob");
  check(streams.at(-1) === "cam-1", "onStream(stream, the device's identity)");
  subscriber.track("audio", "PA_bob|TR_mic");
  await wait(1);
  check(devices.length === 1, "audio alone does not make a device");

  console.log("[12] messages and requests wait for the subscriber's _reliable; sendText goes to the room, sendTextTo to one device");
  const reliable = publisher.channel("_reliable");
  check(!room.canSend(), "nothing before the publisher's channel opens");
  reliable.open();
  publisher.setState("connected");
  check(!room.canSend() && !room.canSendTo("cam-1"), "nor before the subscriber's _reliable opens: LiveKit drops what the device sends back before it");
  check((room as any).requestsPaused === true, "requests wait for it too");
  const sentBeforeAsk = reliable.sent.length;
  const asked = room.snapshot("cam-1");
  check(reliable.sent.length === sentBeforeAsk, "so a request made now waits to go out");
  const incoming = subscriber.remoteChannel("_reliable");
  check((room as any).requestsPaused === false && reliable.sent.length === sentBeforeAsk + 1, "and goes out once it opens");
  const sent = DataPacket.fromBinary(reliable.sent.at(-1)!);
  check(room.canSend() && room.sendText("everyone") === true, "sendText");
  let packet = DataPacket.fromBinary(reliable.sent.at(-1)!);
  check(packet.destinationIdentities.length === 0 && packet.value.case === "user", "to everyone");
  check(text(Packet.decode((packet.value.value as UserPacket).payload).raw) === "everyone", "with the text in Packet { raw }");
  check(room.canSendTo("cam-1") && room.sendTextTo("cam-1", "just you") === true, "sendTextTo");
  packet = DataPacket.fromBinary(reliable.sent.at(-1)!);
  check(packet.destinationIdentities.join() === "cam-1", "addressed to cam-1");
  check(!room.canSendTo("nobody") && room.sendTextTo("nobody", "x") === false, "not to someone who is not a device here");
  const sentBefore = reliable.sent.length;
  const big = new Uint8Array(30 * 1024).fill(7);
  const small = new TextEncoder().encode("after it");
  check(room.sendDataTo("cam-1", big) === true, "a 30 KiB message");
  check(room.sendDataTo("cam-1", small) === true, "and a short one right after");
  // The app reuses its buffers at once.
  big.fill(0);
  small.fill(0);
  await wait(20);
  const parts = reliable.sent.slice(sentBefore).map((bytes) => DataPacket.fromBinary(bytes));
  const packets = parts.map((part) => Packet.decode((part.value.value as UserPacket).payload));
  const bodies = packets.map((packet) => packet.stream);
  check(bodies.length === 6 && Boolean(bodies[0]?.header) && Boolean(bodies[4]?.trailer), "goes as a header, 3 chunks and a trailer");
  check(bodies.slice(1, 4).every((body) => (body?.chunk?.data.length ?? 0) <= 14 * 1024), "in chunks of 14 KiB");
  check(bodies.slice(1, 4).every((body) => body?.chunk?.data.every((byte) => byte === 7)), "what the app changes after sending does not change what goes");
  check(text(packets[5]?.raw) === "after it", "the short one waits for it, so they arrive in order");
  check(reliable.sent.slice(sentBefore).every((bytes) => bytes.length < 15 * 1024), "each fits a LiveKit data packet");
  check(parts.every((part) => part.destinationIdentities.join() === "cam-1"), "each to cam-1");

  console.log("[13] a message from a device carries its identity");
  const fromCam = new DataPacket({
    participantIdentity: "cam-1",
    value: { case: "user", value: new UserPacket({ payload: ipc("hello alice") }) },
  });
  incoming.receive(fromCam.toBinary());
  await wait(5);
  check(messages.at(-1)?.data === "hello alice" && messages.at(-1)?.deviceId === "cam-1", "onMessage(data, cam-1)");
  const request = Packet.decode((sent.value.value as UserPacket).payload);
  check(sent.destinationIdentities.join() === "cam-1" && Boolean(request.requestId && request.request?.takeSnapshot), "snapshot(cam-1) goes to cam-1 alone");
  const answer = (identity: string, body: Partial<Packet>) => incoming.receive(new DataPacket({
    participantIdentity: identity,
    value: { case: "user", value: new UserPacket({ payload: Packet.encode(Packet.create(body)).finish() }) },
  }).toBinary());
  for (const [identity, data] of [["bob", [9, 9, 9]], ["cam-1", [1, 2, 3]]] as const) {
    answer(identity, { requestId: request.requestId, stream: { streamId: `s-${identity}`, header: { totalLength: 3, mimeType: "image/jpeg" } } });
    answer(identity, { stream: { streamId: `s-${identity}`, chunk: { offset: 0, data: new Uint8Array(data) } } });
    answer(identity, { stream: { streamId: `s-${identity}`, trailer: { reason: "" } } });
  }
  check((await asked) === "data:image/jpeg;base64,AQID", "cam-1's answer resolves it; the same request_id from bob does not");
  check((room as any).requestsPaused === false, "requests time while both PeerConnections are up");
  publisher.setState("disconnected");
  check((room as any).requestsPaused === true, "and wait while the publisher is down");
  check((room as any).requests("cam-2").paused === true, "also ones made while it is down");
  publisher.setState("connected");
  check((room as any).requests("cam-2").paused === false, "and time again once it is back");

  console.log("[14] a participant that left is gone from the lists");
  ws.receive("participant", [{ sid: "PA_cam", id: "cam-1", state: "DISCONNECTED" }]);
  await wait(1);
  check(devices.length === 0 && !viewers.some((v) => v.viewerId === "cam-1"), "cam-1 is gone");

  console.log("[15] LiveKit ending the session closes the room");
  const errors: ConnectionError[] = [];
  room.onError = (error) => errors.push(error);
  ws.receive("leave", "");
  check(errors[0]?.code === "left" && room.status === "closed", "onError left, then closed");
  check(publisher.connectionState === "closed" && subscriber.connectionState === "closed", "both PeerConnections closed");

  console.log("[16] the microphone: announced before the publisher's offer, muted; others' voices on their entries");
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    writable: true,
    value: { mediaDevices: { getUserMedia: async () => new FakeStream([new FakeTrack("mic", "audio")]) } },
  });
  const talker = new LiveKitRoom({ url: "wss://relay.test", apiKey: "lk-key", roomId: "lab-b", viewerId: "carol", timeout: 0 });
  let talkers: LiveKitViewer[] = [];
  talker.onViewers = (list) => (talkers = list);
  talker.connect();
  const ws2 = FakeSocket.all.at(-1)!;
  ws2.open();
  const first = FakePeer.all.length;
  ws2.receive("join", { urls: ["stun:relay.test"] });
  await wait(10);
  const actions = ws2.sent.map((frame) => frame.action);
  check(actions.indexOf("addAudioTrack") >= 0 && actions.indexOf("addAudioTrack") < actions.indexOf("offer"), "addAudioTrack goes before the offer");
  check(ws2.actions("addAudioTrack")[0]?.message === "microphone", "named microphone");
  const mic = FakePeer.all[first].localTracks[0];
  check(mic?.kind === "audio" && mic.enabled === false, "the publisher sends the microphone, muted");
  talker.toggleMic(true);
  check(mic.enabled === true && talker.isMicOn, "toggleMic(true) unmutes it");
  ws2.receive("participant", [{ sid: "PA_dave", id: "dave", state: "ACTIVE" }]);
  FakePeer.all[first + 1].track("audio", "PA_dave|TR_mic");
  await wait(1);
  check(talkers.find((v) => v.viewerId === "dave")?.stream?.getAudioTracks().length === 1, "dave's voice is on his viewer entry");
  talker.disconnect();

  console.log("[17] leaving while the browser asks for the microphone stops it, and sends nothing more");
  const late = new FakeTrack("late-mic", "audio");
  let grant = () => {};
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    writable: true,
    value: { mediaDevices: { getUserMedia: () => new Promise((resolve) => (grant = () => resolve(new FakeStream([late])))) } },
  });
  const leaver = new LiveKitRoom({ url: "wss://relay.test", apiKey: "lk-key", roomId: "lab-c", viewerId: "erin", timeout: 0 });
  const leaverErrors: string[] = [];
  leaver.onError = (error) => leaverErrors.push(error.code);
  leaver.connect();
  const ws3 = FakeSocket.all.at(-1)!;
  ws3.open();
  const publisherIndex = FakePeer.all.length;
  ws3.receive("join", { urls: ["stun:relay.test"] });
  await wait(5);
  leaver.disconnect();
  grant();
  await wait(10);
  check(late.stopped, "the microphone that came late is stopped");
  check(FakePeer.all[publisherIndex].localTracks.length === 0, "not added to the closed PeerConnection");
  check(ws3.actions("addAudioTrack").length === 0 && ws3.actions("offer").length === 0, "no addAudioTrack, no offer");
  check(leaverErrors.length === 0, "no error after leaving");
}

async function main() {
  await mqttCamera();
  await liveKitRoom();
  if (failures > 0) {
    console.log(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log("\nall checks passed");
  process.exit(0);
}

// Node exits with 0 once nothing is left to wait for: a test stuck on a promise must fail instead.
process.on("beforeExit", () => {
  console.log("\nstopped before the end: a test waits for something that never comes");
  process.exit(1);
});

main();
