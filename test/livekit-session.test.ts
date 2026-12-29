// SfuRoom against a fake self-hosted server and a fake LiveKit: what a viewer sends, and what it
// makes of the answers. fetch, WebSocket, WebRTC and the clock are all fakes.
//
// Run with: npm test.

import {
  DataPacket,
  DisconnectReason,
  JoinResponse,
  LeaveRequest,
  LeaveRequest_Action,
  ParticipantInfo,
  ParticipantInfo_State,
  ReconnectReason,
  ReconnectResponse,
  SessionDescription,
  SignalRequest,
  SignalResponse,
  TrackPublishedResponse,
  TrackSource,
  UserPacket,
} from "@livekit/protocol";
import { ConnectionError, ConnectionStatus } from "../src/connection/types";
import { RoomMessage } from "../src/livekit/messages";
import { Packet } from "../src/proto/packet";
import { SfuRoom } from "../src/sfu/sfu-room";
import { SfuRoomOptions } from "../src/sfu/types";
import { check, run } from "./fakes/check";
import { advance, flush, stopTimers } from "./fakes/clock";
import { FakeInbox } from "./fakes/inbox";
import { mic } from "./fakes/microphone";
import { FakeWebSocket } from "./fakes/web-socket";
import { Emitter, FakeChannel, FakePeer } from "./fakes/webrtc";

// --- the server ------------------------------------------------------------------------------

const SECRET = "a-secret-of-this-tab";
let kind: string | undefined = "livekit";
let tokens = 0;
/** The control requests, and what the server answers to each: a function waits until the test calls it. */
const controls: { body: any; answer: (status: number, code?: string) => void }[] = [];
let offline = false;

(globalThis as any).fetch = async (url: string, init: any) => {
  if (offline) {
    throw new Error("Failed to fetch");
  }
  if (url === "https://cloud.test/sfu/token") {
    return { ok: true, status: 200, json: async () => ({ token: `token-${++tokens}`, url: "wss://livekit.test", kind }) };
  }
  check(url === "https://cloud.test/sfu/control", `asked ${url}`);
  return new Promise((resolve) => controls.push({
    body: JSON.parse(init.body),
    answer: (status, code) => resolve({ ok: status < 300, status, json: async () => (code ? { error: { code, message: `It is ${code}.` } } : {}) }),
  }));
};

// --- LiveKit ---------------------------------------------------------------------------------

type Request = SignalRequest["message"];
type RequestOf<K> = Extract<Request, { case: K }>["value"];

class LiveKitSocket extends FakeWebSocket<Request, SignalResponse["message"]> {
  static all: LiveKitSocket[] = [];
  readonly params: URLSearchParams;
  constructor(url: string) {
    super(url);
    this.params = new URL(url).searchParams;
    LiveKitSocket.all.push(this);
  }
  protected decode(data: Uint8Array) {
    return SignalRequest.fromBinary(data).message;
  }
  protected encode(message: SignalResponse["message"]) {
    return new SignalResponse({ message }).toBinary();
  }
  requests<K extends NonNullable<Request["case"]>>(kind: K): RequestOf<K>[] {
    return this.sent.filter((request) => request.case === kind).map((request) => request.value as RequestOf<K>);
  }
  get order() {
    return this.sent.map((request) => request.case);
  }
}
(globalThis as any).WebSocket = LiveKitSocket;

const page = new Emitter();
(globalThis as any).addEventListener = page.addEventListener.bind(page);
(globalThis as any).removeEventListener = page.removeEventListener.bind(page);
const pageHide = () => page.dispatch("pagehide");

const ME = "v_me";
const BOB = "v_bob";

function person(identity: string, tracks: Record<string, string> = {}, state = ParticipantInfo_State.ACTIVE) {
  return new ParticipantInfo({
    sid: `PA_${identity}`,
    identity,
    state,
    tracks: Object.entries(tracks).map(([sid, name]) => ({ sid, name, source: name === "microphone" ? TrackSource.MICROPHONE : TrackSource.CAMERA })),
  });
}
const camera = person("d_cam", { TR_video: "video_track", TR_audio: "audio_track" });
/** In another room of the account. */
const elsewhere = [person("d_far", { TR_far: "video_track" }), person("v_eve", { TR_eve: "microphone" })];

const viewerRef = (identity: string) => ({ identity, viewerId: identity.slice(2), room: "lab-a" });

/** What the server says about the room: `line` controls and waits for cam. */
function roomMessage({ devices = ["cam"], viewers = [ME], line = [] as string[] } = {}): RoomMessage {
  return {
    room: "lab-a",
    devices: devices.map((deviceId) => {
      const [controller = null, ...waiting] = deviceId === "cam" ? line.map(viewerRef) : [];
      return { deviceId, identity: `d_${deviceId}`, controller, waiting };
    }),
    viewers: viewers.map((identity) => ({ identity, viewerId: identity.slice(2), dataChannels: true })),
  };
}

const packet = (body: Partial<Packet>) => Packet.encode(Packet.create(body)).finish();
const text = (bytes: Uint8Array | undefined) => new TextDecoder().decode(bytes);
const list = (items: Iterable<string>) => [...items].sort().join();

// --- helpers ---------------------------------------------------------------------------------

class Setup {
  readonly room: SfuRoom;
  readonly statuses: ConnectionStatus[] = [];
  readonly errors: ConnectionError[] = [];
  readonly messages: string[] = [];
  readonly streams: string[] = [];
  /** cam's. */
  readonly inbox = new FakeInbox();
  /** The peers this room made before are not its own any more. */
  private firstPeer = FakePeer.all.length;
  private fromServer?: FakeChannel;

  constructor(options: Partial<SfuRoomOptions> = {}) {
    this.room = new SfuRoom({ apiUrl: "https://cloud.test/sfu", apiKey: "viewer-key", roomId: "lab-a", viewerId: "me", secret: SECRET, ipc: true, microphone: false, ...options });
    this.room.onStatus = (status) => this.statuses.push(status);
    this.room.onError = (error) => this.errors.push(error);
    this.room.onMessage = (data, deviceId) => this.messages.push(`${deviceId}: ${text(data)}`);
    this.room.onStream = (_stream, deviceId) => this.streams.push(deviceId);
    this.room.connect();
  }
  get ws() {
    return LiveKitSocket.all.at(-1)!;
  }
  /** Made in this order. */
  get subscriber() {
    return FakePeer.all[this.firstPeer];
  }
  get publisher() {
    return FakePeer.all[this.firstPeer + 1];
  }

  /** LiveKit accepts the socket and says who is there. */
  async join({ others = [camera, ...elsewhere], canPublish = true } = {}) {
    await flush();
    this.firstPeer = FakePeer.all.length;
    this.ws.open();
    this.ws.receive({
      case: "join",
      value: new JoinResponse({
        participant: { sid: "PA_me", identity: ME, permission: { canPublish, canSubscribe: true } },
        otherParticipants: others,
        iceServers: [{ urls: ["stun:livekit.test"] }, { urls: ["turn:livekit.test"], username: "u", credential: "c" }],
        pingInterval: 5,
        pingTimeout: 15,
      }),
    });
    await flush();
  }
  /** LiveKit offers its channels, and the tracks on these mids. */
  async offer(tracks: Record<string, string> = {}, id = 1) {
    this.ws.receive({ case: "offer", value: new SessionDescription({ type: "offer", sdp: "sfu-offer", id, midToTrackId: tracks }) });
    await flush();
  }
  connectSubscriber() {
    this.fromServer = this.subscriber.receiveChannel("_reliable");
    this.subscriber.setState("connected");
  }
  async connectPeers() {
    this.connectSubscriber();
    if (this.publisher) {
      this.publisher.channel("_lossy")!.onSend = (data) => this.confirm(data);
      this.publisher.channels.forEach((channel) => channel.open());
      this.publisher.setState("connected");
    }
    await flush();
  }
  private confirm(data: Uint8Array) {
    const sent = DataPacket.fromBinary(data);
    const packet = Packet.decode((sent.value.value as UserPacket).payload);
    if (packet.delivery && sent.destinationIdentities.join() === "d_cam") {
      const reply = Packet.encode(this.inbox.take(packet)).finish();
      queueMicrotask(() => void this.data("d_cam", reply));
    }
  }
  /** LiveKit answers the publisher's last offer. */
  async answer() {
    const { id } = this.ws.requests("offer").at(-1)!;
    this.ws.receive({ case: "answer", value: new SessionDescription({ type: "answer", sdp: "sfu-answer", id }) });
    await flush();
  }
  async data(from: string, payload: Uint8Array, topic = "ipc_topic") {
    this.fromServer!.receive(new DataPacket({ participantIdentity: from, value: { case: "user", value: new UserPacket({ payload, topic }) } }).toBinary());
    await flush();
  }
  async tell(message: RoomMessage) {
    await this.data("", new TextEncoder().encode(JSON.stringify(message)), "mazupo");
  }
  async update(...people: ParticipantInfo[]) {
    this.ws.receive({ case: "update", value: { participants: people } as any });
    await flush();
  }
  async leave(action: LeaveRequest_Action, reason = DisconnectReason.UNKNOWN_REASON) {
    this.ws.receive({ case: "leave", value: new LeaveRequest({ action, reason }) });
    await flush();
  }
  /** LiveKit takes the viewer back. */
  async resume() {
    this.ws.open();
    this.ws.receive({ case: "reconnect", value: new ReconnectResponse({ iceServers: [{ urls: ["stun:new.test"] }] }) });
    await flush();
  }

  /** In the room, with everything connected. */
  static async joined(options: Partial<SfuRoomOptions> = {}, message = roomMessage(), join: Parameters<Setup["join"]>[0] = {}) {
    const setup = new Setup(options);
    await setup.join(join);
    await setup.offer();
    if (setup.publisher) {
      await setup.answer();
    }
    await setup.connectPeers();
    await setup.tell(message);
    return setup;
  }
}

function reset() {
  LiveKitSocket.all = [];
  FakePeer.all = [];
  controls.length = 0;
  tokens = 0;
  stopTimers();
}

// --- tests -----------------------------------------------------------------------------------

async function main() {
  console.log("[1] the token's kind picks the backend");
  {
    reset();
    const setup = new Setup();
    await flush();
    const { ws } = setup;
    check(ws.url.startsWith("wss://livekit.test/rtc?"), "livekit: dials {url}/rtc");
    check(ws.params.get("access_token") === "token-1" && ws.params.get("auto_subscribe") === "0", "with the token, and no tracks by itself");
    check(!ws.params.has("reconnect"), "as a new session");
    setup.room.disconnect();

    reset();
    kind = "something-new";
    const other = new Setup();
    await flush();
    check(LiveKitSocket.all.length === 0 && other.errors[0]?.code === "unsupported_server", "an unknown one: onError unsupported_server");
    check(other.room.status === "closed", "and closed");
    kind = "livekit";
  }

  console.log("[2] connected once the server says who is in the room");
  {
    reset();
    const setup = new Setup();
    await setup.join();
    check(JSON.stringify(setup.subscriber.config.iceServers) === JSON.stringify([{ urls: ["stun:livekit.test"] }, { urls: ["turn:livekit.test"], username: "u", credential: "c" }]), "LiveKit's ICE servers");
    check(setup.ws.requests("offer")[0]?.sdp === "offer-1-1", "with ipc, the publisher offers at once");
    await setup.offer();
    check(setup.ws.requests("answer")[0]?.sdp === "answer-0" && setup.ws.requests("answer")[0].id === 1, "LiveKit's offer is answered");
    await setup.answer();
    await setup.connectPeers();
    check(setup.room.status === "connecting" && setup.room.devices.length === 0, "still connecting");
    check(setup.ws.requests("subscription").length === 0, "and subscribed to nothing");
    await setup.tell(roomMessage({ viewers: [BOB, ME] }));
    check(setup.statuses.join() === "connecting,connected", "then connected");
    const [cam] = setup.room.devices;
    check(cam.deviceId === "cam" && cam.state === "live" && cam.tracks.join() === "audio_track,video_track", "the device, with its tracks");
    check(setup.room.viewers.map(({ id, viewerId, me }) => `${id}/${viewerId}/${me}`).join() === `${BOB}/bob/false,${ME}/me/true`, "the viewers");
    setup.room.disconnect();
  }

  console.log("[3] only the room's own tracks are subscribed to");
  {
    reset();
    const setup = await Setup.joined({}, roomMessage({ viewers: [ME, BOB] }), { others: [camera, person(BOB, { TR_bob: "microphone" }), ...elsewhere] });
    const [asked] = setup.ws.requests("subscription");
    check(asked.subscribe && list(asked.trackSids) === "TR_audio,TR_bob,TR_video", "cam's tracks and bob's voice");
    await setup.offer({ 1: "TR_video", 2: "TR_audio", 3: "TR_bob" }, 2);
    check(setup.streams.length === 0, "no stream before a track arrives");
    const video = setup.subscriber.receiveTrack("1", "video", "PA_cam|TR_video");
    setup.subscriber.receiveTrack("2", "audio", "PA_cam|TR_audio");
    setup.subscriber.receiveTrack("3", "audio", "PA_bob|TR_bob");
    await setup.offer({ 1: "TR_video", 2: "TR_audio", 3: "TR_bob" }, 3);
    const { stream } = setup.room.devices[0];
    check(setup.streams.join() === "cam" && stream?.getTracks().length === 2, "one stream with cam's two tracks");
    check(setup.room.trackName(video as any) === "video_track", "trackName() gives the device's name for it");
    check(setup.room.viewers.find((v) => v.viewerId === "bob")?.stream?.getAudioTracks().length === 1, "bob's voice is on their entry");

    await setup.tell(roomMessage({ viewers: [ME, BOB], line: [BOB] }));
    check(setup.room.devices[0].stream === stream && setup.streams.length === 1, "the same stream when only control changes");
    const sent = setup.ws.requests("subscription").length;
    await setup.update(person("d_far", { TR_far: "video_track", TR_far2: "video_track" }));
    check(setup.ws.requests("subscription").length === sent, "another room's new track is not asked for");

    await setup.tell(roomMessage({ devices: [], viewers: [ME, BOB] }));
    const last = setup.ws.requests("subscription").at(-1)!;
    check(!last.subscribe && list(last.trackSids) === "TR_audio,TR_video", "a device that leaves the room is unsubscribed");
    check(setup.room.devices.length === 0, "and gone from the list");
    setup.room.disconnect();
  }

  console.log("[4] a device wakes until its tracks are there");
  {
    reset();
    const setup = await Setup.joined({}, roomMessage(), { others: [person("d_cam")] });
    check(setup.room.devices[0].state === "waking" && !setup.room.devices[0].ipc, "waking");
    await setup.update(camera);
    check(setup.room.devices[0].state === "live" && setup.ws.requests("subscription").length === 1, "live, and subscribed to");
    await setup.update(person("d_cam", {}, ParticipantInfo_State.DISCONNECTED));
    check(setup.room.devices[0].state === "waking", "waking again once it left, until the server says so too");
    setup.room.disconnect();
  }

  console.log("[5] the microphone: only the room may hear it");
  {
    reset();
    const setup = await Setup.joined({ microphone: true }, roomMessage({ viewers: [ME, BOB] }));
    const { ws } = setup;
    const [permission] = ws.requests("subscriptionPermission");
    check(!permission.allParticipants && list(permission.trackPermissions.map((p) => p.participantIdentity)) === list(["d_cam", ME, BOB]), "LiveKit is told who");
    check(ws.order.indexOf("subscriptionPermission") < ws.order.indexOf("addTrack"), "before the track is added");
    const [added] = ws.requests("addTrack");
    const track = setup.publisher.localTracks[0];
    check(added.source === TrackSource.MICROPHONE && added.muted && !track.enabled, "added muted");
    check(ws.requests("offer").length === 2, "and offered");
    check(!setup.room.viewers.find((v) => v.me)!.microphone, "not listed yet");
    setup.room.toggleMic(true);
    ws.receive({ case: "trackPublished", value: new TrackPublishedResponse({ cid: track.id, track: { sid: "TR_me" } }) });
    await flush();
    const me = () => setup.room.viewers.find((v) => v.me)!;
    check(me().microphone && !me().muted && track.enabled, "listed once LiveKit has it");
    check(ws.requests("mute").length === 1 && ws.requests("mute")[0].sid === "TR_me" && !ws.requests("mute")[0].muted, "unmuted meanwhile: LiveKit hears of it");
    setup.room.toggleMic(false);
    check(ws.requests("mute").at(-1)!.muted && me().muted, "muted again");
    await setup.tell(roomMessage({ viewers: [ME] }));
    check(list(ws.requests("subscriptionPermission").at(-1)!.trackPermissions.map((p) => p.participantIdentity)) === list(["d_cam", ME]), "someone who left may not hear it any more");
    setup.room.disconnect();
    check(track.stopped, "stopped on disconnect");
  }

  console.log("[6] a microphone that comes while an offer is out waits for the answer");
  {
    reset();
    const setup = new Setup({ microphone: true });
    await setup.join();
    await setup.offer();
    await setup.connectPeers();
    await setup.tell(roomMessage());
    check(setup.ws.requests("addTrack").length === 1 && setup.ws.requests("offer").length === 1, "added, not offered yet");
    await setup.answer();
    check(setup.ws.requests("offer").length === 2, "offered after the answer");
    setup.ws.receive({ case: "answer", value: new SessionDescription({ type: "answer", sdp: "old-answer", id: 1 }) });
    await flush();
    check(setup.publisher.remote.length === 1, "an answer to an older offer is not used");
    setup.room.disconnect();
  }

  console.log("[7] a share link watches over one PeerConnection, and is not asked for a microphone");
  {
    reset();
    const asked = mic.requests;
    const setup = await Setup.joined({ ipc: false, microphone: true }, roomMessage(), { canPublish: false });
    check(FakePeer.all.length === 1 && mic.requests === asked, "one PeerConnection, no question");
    check(setup.ws.requests("subscriptionPermission").length === 0 && setup.ws.requests("subscription").length === 1, "it only subscribes");
    setup.room.disconnect();
  }

  console.log("[8] control goes through the API, one request at a time");
  {
    reset();
    const setup = await Setup.joined({}, roomMessage({ devices: [] }));
    setup.room.takeControl("cam");
    await flush();
    check(controls.length === 0, "takeControl waits for a device that is not there");
    await setup.tell(roomMessage());
    check(JSON.stringify(controls[0]?.body) === JSON.stringify({ room_id: "lab-a", device_id: "cam", take: true, secret: SECRET }), "then asks for it");
    setup.room.releaseControl("cam");
    await flush();
    check(controls.length === 1, "giving it up waits until the first request is answered");
    controls[0].answer(204);
    await flush();
    check(controls.length === 2 && controls[1].body.take === false, "then goes out");
    controls[1].answer(409, "not_controller");
    await flush();
    check(setup.errors[0]?.code === "not_controller" && setup.errors[0].deviceId === "cam", "onError has the server's code and the device");
    offline = true;
    setup.room.takeControl("cam");
    await flush();
    offline = false;
    check(setup.errors[1]?.code === "control" && setup.errors[1].deviceId === "cam", "onError control when the server does not answer");
    setup.room.disconnect();
  }

  console.log("[9] messages go to the controlled device only, and come from the room's devices only");
  {
    reset();
    const setup = await Setup.joined({}, roomMessage({ devices: ["cam", "cam-2"], viewers: [ME, BOB], line: [BOB, ME] }));
    check(!setup.room.canSend() && setup.room.sendText("early") === false, "not while bob controls it");
    check(setup.room.devices[0].control.inLine && setup.room.devices[0].control.controller?.viewerId === "bob", "in line behind bob");
    await setup.tell(roomMessage({ devices: ["cam", "cam-2"], viewers: [ME], line: [ME] }));
    check(setup.room.canSendTo("cam") && !setup.room.canSendTo("cam-2"), "in control of cam, not of cam-2");
    check(setup.room.sendText("go"), "sendText goes out");
    await advance(100);
    check(setup.inbox.texts().join() === "go" && [...setup.inbox.viewers].join() === ME, "to cam");
    await setup.data("d_cam", packet({ raw: new TextEncoder().encode("hello") }));
    await setup.data("d_far", packet({ raw: new TextEncoder().encode("not for you") }));
    check(setup.messages.join() === "cam: hello", "only cam's message arrives");

    const reliable = setup.publisher.channel("_reliable")!;
    const before = reliable.sent.length;
    const large = new Uint8Array(30 * 1024).fill(7);
    check(setup.room.sendDataTo("cam", large, "reliable") && setup.room.sendTextTo("cam", "after it", "reliable"), "a 30 KiB message, and a short one right after");
    large.fill(0); // the app reuses its buffer at once
    await flush();
    const parts = reliable.sent.slice(before);
    const packets = parts.map((part) => DataPacket.fromBinary(part));
    const bodies = packets.map((part) => Packet.decode((part.value.value as UserPacket).payload));
    check(parts.length === 6 && parts.every((part) => part.length < 15 * 1024), "goes in parts that LiveKit takes");
    check(bodies.slice(1, 4).every((body) => body.stream!.chunk!.data.every((byte) => byte === 7)), "with what it held when it was sent");
    check(text(bodies[5].raw) === "after it", "and the short one after them");
    check(packets.every((part) => part.destinationIdentities.join() === "d_cam"), "each to cam alone");

    const answered = setup.room.snapshot("cam");
    await flush();
    const { requestId } = setup.inbox.packets.at(-1)!;
    check(Boolean(requestId), "a request goes to cam alone");
    for (const [from, bytes] of [["d_cam-2", [9, 9, 9]], ["d_cam", [1, 2, 3]]] as const) {
      await setup.data(from, packet({ requestId, stream: { streamId: from, header: { totalLength: 3, mimeType: "image/jpeg" } } }));
      await setup.data(from, packet({ stream: { streamId: from, chunk: { offset: 0, data: new Uint8Array(bytes) } } }));
      await setup.data(from, packet({ stream: { streamId: from, trailer: { reason: "" } } }));
    }
    check((await answered) === "data:image/jpeg;base64,AQID", "and only cam's answer resolves it");

    const picture = setup.room.snapshot("cam").then(() => "resolved", (error) => error.code);
    await setup.tell(roomMessage({ devices: ["cam", "cam-2"], viewers: [ME, BOB], line: [BOB] }));
    check((await picture) === "not_controller", "a request fails once control is lost");
    setup.room.disconnect();
  }

  console.log("[10] a dropped socket resumes in place");
  {
    reset();
    const setup = await Setup.joined({ microphone: true });
    const first = setup.ws;
    first.receive({ case: "trackPublished", value: new TrackPublishedResponse({ track: { sid: "TR_me" } }) });
    first.receive({ case: "refreshToken", value: "newer-token" });
    await flush();
    first.drop();
    await flush();
    check(setup.room.status === "reconnecting", "reconnecting");
    const { ws } = setup;
    check(ws !== first && ws.params.get("reconnect") === "1" && ws.params.get("sid") === "PA_me", "a new socket for the same session");
    check(ws.params.get("access_token") === "newer-token", "with the newest token");
    await setup.resume();
    check(setup.room.status === "connected" && FakePeer.all.length === 2 && tokens === 1, "connected, on the same PeerConnections");
    check(setup.publisher.offers.at(-1)?.iceRestart === true, "the publisher restarts ICE");
    check(JSON.stringify(setup.subscriber.config.iceServers) === JSON.stringify([{ urls: ["stun:new.test"] }]), "with the new ICE servers");
    check(list(ws.requests("subscription")[0]?.trackSids ?? []) === "TR_audio,TR_video", "the subscriptions go out again");
    check(ws.requests("subscriptionPermission").length === 1 && ws.requests("mute").length === 1, "and who may hear, and the mute");
    await advance(5000);
    check(ws.requests("pingReq").length === 1, "it pings LiveKit");
    await advance(15_000);
    check(setup.ws !== ws && setup.room.status === "reconnecting", "and resumes again when LiveKit is silent");
    setup.room.disconnect();
  }

  console.log("[11] LiveKit is away: a try every second, then a new token");
  {
    reset();
    const setup = await Setup.joined();
    await setup.offer({ 1: "TR_video" }, 2);
    setup.subscriber.receiveTrack("1", "video", "PA_cam|TR_video");
    await setup.offer({ 1: "TR_video" }, 3);
    const old = FakePeer.all[0];
    setup.ws.drop();
    await flush();
    for (let n = 0; n < 5; n++) {
      setup.ws.drop();
      await advance(1000);
    }
    check(LiveKitSocket.all.length === 7 && tokens === 1, "tried once a second");
    await advance(10_000);
    check(tokens === 1 && old.connectionState !== "closed", "the picture stays until then");
    await advance(1000);
    check(tokens === 2 && !setup.ws.params.has("reconnect"), "after 15 s, a new token and a new session");
    check(setup.room.devices[0]?.stream !== undefined, "the picture still stays");
    await setup.join();
    check(old.connectionState === "closed" && setup.room.devices[0]?.stream === undefined, "until LiveKit takes it in");
    await setup.offer();
    await setup.answer();
    await setup.connectPeers();
    check(setup.room.status === "reconnecting", "not connected yet");
    await setup.tell(roomMessage());
    check(setup.statuses.join() === "connecting,connected,reconnecting,connected", "connected with the room's list");
    setup.room.disconnect();
  }

  console.log("[12] LiveKit says what to do when it lets a viewer go");
  {
    reset();
    const setup = await Setup.joined();
    await setup.leave(LeaveRequest_Action.RESUME);
    check(setup.ws.params.get("sid") === "PA_me", "resume: it resumes");
    await setup.leave(LeaveRequest_Action.RECONNECT);
    check(setup.room.status === "reconnecting", "reconnect: reconnecting");
    await advance(1500);
    check(tokens === 2 && !setup.ws.params.has("reconnect"), "with a new token");
    await setup.join();
    await setup.leave(LeaveRequest_Action.DISCONNECT, DisconnectReason.PARTICIPANT_REMOVED);
    await advance(3000);
    check(tokens === 3, "removed: the next token request says why");
    await setup.join();
    await setup.leave(LeaveRequest_Action.DISCONNECT, DisconnectReason.DUPLICATE_IDENTITY);
    check(setup.errors.at(-1)?.code === "replaced" && setup.room.status === "closed", "someone joined as this viewer: onError replaced, closed");
    await advance(60_000);
    check(tokens === 3, "and it does not come back");
  }

  console.log("[13] a PeerConnection that drops for a moment recovers by itself; a longer drop resumes");
  {
    reset();
    const setup = await Setup.joined();
    setup.subscriber.setState("disconnected");
    await advance(2000);
    setup.subscriber.setState("connected");
    await advance(5000);
    check(LiveKitSocket.all.length === 1 && setup.statuses.at(-1) === "connected", "2 s: nothing happens");
    setup.subscriber.setState("disconnected");
    await advance(3000);
    check(setup.ws.params.get("reconnect_reason") === String(ReconnectReason.RR_UNKNOWN), "3 s: resumes, without calling it failed");
    await setup.resume();
    check(setup.room.status === "reconnecting", "not connected while the PeerConnection is not");
    setup.subscriber.setState("connected");
    await flush();
    check(setup.room.status === "connected", "connected with it");
    setup.publisher.setState("failed");
    await flush();
    check(setup.ws.params.get("reconnect_reason") === String(ReconnectReason.RR_PUBLISHER_FAILED), "a failed one resumes at once, and says which");
    setup.room.disconnect();
  }

  console.log("[14] a token too old to resume with is replaced");
  {
    reset();
    const setup = await Setup.joined();
    const { ws } = setup;
    for (let n = 0; n < 130; n++) {
      await advance(5000);
      ws.receive({ case: "pong", value: 0n });
    }
    ws.drop();
    await advance(1500);
    check(tokens === 2 && !setup.ws.params.has("reconnect"), "a new session with a new token");
    setup.room.disconnect();
  }

  console.log("[15] while resuming, connected only once LiveKit took the session back");
  {
    reset();
    const setup = await Setup.joined();
    setup.subscriber.setState("disconnected");
    setup.ws.drop();
    await flush();
    setup.subscriber.setState("connected");
    await flush();
    check(setup.room.status === "reconnecting", "not when the PeerConnection is back before LiveKit answers");
    setup.subscriber.setState("disconnected");
    setup.ws.drop();
    await flush();
    setup.subscriber.setState("connected");
    await flush();
    check(setup.room.status === "reconnecting", "nor while it waits for the next try");
    await advance(1000);
    check(LiveKitSocket.all.length === 3, "which comes");
    await setup.resume();
    check(setup.room.status === "connected", "connected then");

    // The same in a new session, before the server said who is in the room.
    for (const roomFirst of [false, true]) {
      await setup.leave(LeaveRequest_Action.RECONNECT);
      await advance(1500);
      await setup.join();
      await setup.offer();
      await setup.answer();
      await setup.connectPeers();
      setup.ws.drop();
      await flush();
      if (roomFirst) {
        await setup.tell(roomMessage());
        check(setup.room.status === "reconnecting", "nor with the room's list alone");
        await setup.resume();
      } else {
        await setup.resume();
        check(setup.room.status === "reconnecting", "nor without the room's list");
        await setup.tell(roomMessage());
      }
      check(setup.room.status === "connected", "connected with both");
    }
    setup.room.disconnect();
  }

  console.log("[16] after a new join, everything is asked for again, though the room says the same");
  {
    reset();
    const setup = await Setup.joined({ microphone: true });
    await setup.leave(LeaveRequest_Action.RECONNECT);
    // The old PeerConnection still brings the picture, and this.
    await setup.tell(roomMessage());
    check(setup.room.status === "reconnecting", "a message on the old connection does not count as joined");
    await advance(1500);
    await setup.join();
    await setup.offer();
    await setup.connectPeers();
    await setup.tell(roomMessage());
    const { ws } = setup;
    check(setup.room.status === "connected", "connected with the new one");
    check(list(ws.requests("subscription")[0]?.trackSids ?? []) === "TR_audio,TR_video", "the tracks");
    check(ws.requests("subscriptionPermission").length === 1 && ws.requests("addTrack").length === 1, "and the microphone");
    setup.room.disconnect();
  }

  console.log("[17] requests made during an outage go out once the way to the device is open");
  {
    reset();
    const setup = await Setup.joined({}, roomMessage({ line: [ME] }));
    const outcomes: string[] = [];
    const ask = () => void setup.room.snapshot("cam").then(() => "resolved", (error) => error.code).then((code) => outcomes.push(code));
    setup.ws.drop();
    await flush();
    ask();
    await setup.leave(LeaveRequest_Action.RECONNECT);
    ask();
    check(setup.room.setCameraControl("cam", 1 as any, 1 as any), "a camera control waits too");
    await advance(1500);
    await setup.join();
    await setup.offer();
    await setup.answer();
    const reliable = setup.publisher.channel("_reliable")!;
    setup.publisher.setState("connected");
    setup.connectSubscriber();
    await setup.tell(roomMessage({ line: [ME] }));
    check(setup.room.status === "connected" && outcomes.length === 0, "they still wait while the channel to the device opens");
    // The queue is full: neither is lost, and both go again.
    const lossy = setup.publisher.channel("_lossy")!;
    reliable.full = lossy.full = true;
    await setup.connectPeers();
    check(!setup.room.sendText("no room", "reliable"), "sendText on _reliable returns false when the browser's queue is full");
    await advance(300);
    reliable.full = lossy.full = false;
    check(outcomes.length === 0 && lossy.sent.length === 0, "a full queue fails no request");
    await advance(300);
    check(setup.inbox.packets.filter(({ request }) => request?.takeSnapshot).length === 2, "both go out");
    setup.room.disconnect();
    await flush();
    check(outcomes.join() === "closed,closed", "and end with the room");
  }

  console.log("[18] control asked for just before leaving is not taken after it");
  {
    reset();
    const setup = await Setup.joined({}, roomMessage({ line: [ME] }));
    setup.room.releaseControl("cam");
    setup.room.takeControl("cam");
    await flush();
    setup.room.disconnect();
    controls[0].answer(204);
    await flush();
    check(controls.length === 1, "no request after leaving");
  }

  console.log("[19] disconnect leaves LiveKit and empties the lists; connect joins again");
  {
    reset();
    const setup = await Setup.joined();
    const { ws, room, subscriber, publisher } = setup;
    const before = ws.requests("leave").length;
    pageHide();
    check(before === 0 && ws.requests("leave").length === 1, "a page that closes leaves at once");
    room.disconnect();
    check(ws.order.at(-1) === "leave" && ws.closedBy === 1000, "leave, then closed");
    pageHide();
    check(ws.requests("leave").length === 2, "and no more after it closed");
    check(subscriber.connectionState === "closed" && publisher.connectionState === "closed", "both PeerConnections closed");
    check(room.devices.length === 0 && room.viewers.length === 0 && room.status === "closed", "no devices, no viewers");
    room.connect();
    await setup.join();
    check(tokens === 2 && room.status === "connecting", "a new token");
    room.disconnect();
    await advance(60_000);
    check(tokens === 2 && LiveKitSocket.all.length === 2 && setup.errors.length === 0, "and nothing after that");
  }
}

run(main);
