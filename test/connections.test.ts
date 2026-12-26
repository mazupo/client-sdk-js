// MqttCamera against a fake broker and fake WebRTC: the status, IPC, requests and streams that
// Connection promises.
//
// Run with: npm test. build.js swaps the `mqtt` package for test/fakes/mqtt.ts.

import { ConnectionError, ConnectionStatus } from "../src/connection/types";
import { MqttCamera } from "../src/mqtt/mqtt-camera";
import { Packet } from "../src/proto/packet";
import { check, run } from "./fakes/check";
import { mic } from "./fakes/microphone";
import { FakeMqttClient } from "./fakes/mqtt";
import { FakePeer } from "./fakes/webrtc";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// MqttCamera caps the bitrate of the video section.
FakePeer.offerSdp = "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\nc=IN IP4 0.0.0.0\r\na=mid:1\r\n";

function ipc(text: string): Uint8Array {
  return Packet.encode(Packet.create({ raw: new TextEncoder().encode(text) })).finish();
}

function text(bytes: Uint8Array | undefined): string {
  return new TextDecoder().decode(bytes);
}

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
  peer.receiveTrack("1", "video", "camera-stream");
  peer.receiveTrack("2", "audio", "camera-stream");
  check(streams.at(-1) === "camera-stream", "onStream(stream, its id)");
  camera.toggleSpeaker(false);
  check(!camera.isSpeakerOn && peer.getReceivers().filter((r) => r.track?.kind === "audio").every((r) => !r.track.enabled), "toggleSpeaker(false) silences what arrives");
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

  console.log("[9] a microphone that comes after the call is up needs no new offer");
  mic.hold = true;
  const call = new MqttCamera({ deviceId: "cam-4", host: "mqtt.test", isMicOn: false, timeout: 0 });
  call.connect();
  await wait(10);
  const callPeer = FakePeer.all.at(-1)!;
  callPeer.setState("connected");
  const lines = callPeer.transceivers.length;
  mic.held.forEach((give) => give());
  await wait(1);
  check(callPeer.transceivers[1].sender.track === mic.tracks[0], "it goes on the audio line of the first offer");
  check(callPeer.transceivers.length === lines && callPeer.localTracks.length === 0, "no other line is added");
  check(mic.tracks[0].enabled === false, "it stays off until turned on");
  call.disconnect();
  check(mic.tracks[0].stopped, "disconnect() stops it");
}

run(mqttCamera);
