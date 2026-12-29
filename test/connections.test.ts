// MqttCamera against a fake broker and fake WebRTC: the status, IPC, requests and streams that
// Connection promises.
//
// Run with: npm test. build.js swaps the `mqtt` package for test/fakes/mqtt.ts.

import { ConnectionError, ConnectionStatus } from "../src/connection/types";
import { MqttCamera } from "../src/mqtt/mqtt-camera";
import { MqttCameraOptions } from "../src/mqtt/types";
import { Packet } from "../src/proto/packet";
import { check, run } from "./fakes/check";
import { confirmOn } from "./fakes/inbox";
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

async function olderDevice() {
  console.log("an older device, while its channel is full");
  const old = new MqttCamera({ deviceId: "cam-old", host: "mqtt.test", datachannelOnly: true, timeout: 0 });
  old.connect();
  await wait(5);
  const oldPeer = FakePeer.all.at(-1)!;
  const oldReliable = oldPeer.channel("_reliable");
  oldReliable.open();
  oldPeer.channel("_lossy").open();
  oldPeer.setState("connected");
  await wait(2500);
  oldReliable.full = true;
  check(old.sendText("later"), "sendText keeps the message");
  oldReliable.full = false;
  await wait(150);
  check(oldReliable.sent.map((data) => text(Packet.decode(data).raw)).join() === "later", "and it goes when there is room");
  old.disconnect();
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

  console.log("[3] IPC goes on _lossy until it is confirmed, and comes back with the device id");
  const reliable = peer.channel("_reliable");
  check(reliable.init.negotiated === true && reliable.init.id === 3, "_reliable negotiated on id 3");
  check(!camera.canSend() && camera.sendText("too early") === false, "nothing goes out before it opens");
  const lossy = peer.channel("_lossy");
  const inbox = confirmOn(lossy);
  reliable.open();
  lossy.open();
  check(camera.canSend() && camera.sendText("hi device") === true, "sendText once open");
  await wait(150);
  check(inbox.texts().join() === "hi device" && reliable.sent.length === 0, "as Packet { raw }");
  check(camera.sendText("once", "reliable") && text(Packet.decode(reliable.sent.at(-1)!).raw) === "once", "or on _reliable if asked to");
  const before = lossy.sent.length;
  check(camera.sendData(new Uint8Array(15 * 1024), "lossy") === false && lossy.sent.length === before, "lossy over 14 KiB is refused, and says so");
  check(camera.sendToEndpoint(new Uint8Array(15 * 1024), "resend", { endpoint: "arm" }) === false && lossy.sent.length === before, "so is one to an endpoint");
  reliable.receive(ipc("hi viewer"));
  await wait(5);
  check(messages.at(-1)?.data === "hi viewer" && messages.at(-1)?.deviceId === "cam-1", "onMessage(data, deviceId)");
  check(peer.channels.map((channel) => `${channel.label}:${channel.init.id}`).join() === "_lossy:2,_reliable:3", "only _lossy and _reliable");
  const asked = camera.snapshot();
  await wait(5);
  const request = inbox.packets.at(-1)!;
  check(Boolean(request.requestId && request.request?.takeSnapshot), "snapshot() asks on _lossy");
  const answer = (body: Partial<Packet>) => reliable.receive(Packet.encode(Packet.create(body)).finish());
  answer({ requestId: request.requestId, stream: { streamId: "s1", header: { totalLength: 3, mimeType: "image/jpeg" } } });
  answer({ stream: { streamId: "s1", chunk: { offset: 0, data: new Uint8Array([1, 2, 3]) } } });
  answer({ stream: { streamId: "s1", trailer: { reason: "" } } });
  check((await asked) === "data:image/jpeg;base64,AQID", "and the answer on _reliable resolves it");
  reliable.full = lossy.full = true;
  check(camera.sendText("no room", "reliable") === false, "sendText on _reliable returns false when the browser's queue is full");
  let lost = false;
  camera.snapshot().catch(() => (lost = true));
  await wait(5);
  check(!lost, "and a request waits, to be asked again");
  reliable.full = lossy.full = false;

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

  console.log("[10] MQTT and the PeerConnection drop together: a new offer goes out once MQTT is back");
  const both = await connected("cam-5");
  both.mqtt.connected = false;
  both.peer.setState("failed");
  await wait(1);
  check(both.peer.offers.length === 2 && both.published() === 1, "the first restart's offer is lost");
  both.mqtt.connect();
  await wait(1);
  check(both.published() === 2 && both.peer.offers.at(-1)?.iceRestart === true, "the next one is published, with new ICE credentials");
  both.mqtt.deliver("answer", { type: "answer", sdp: "v=0 restarted" });
  await wait(1);
  both.peer.setState("connected");
  check(both.peer.remoteDescription?.sdp === "v=0 restarted" && both.camera.status === "connected", "and its answer brings the call back");
  both.mqtt.deliver("answer", { type: "answer", sdp: "v=0 late" });
  await wait(1);
  check(both.peer.remoteDescription?.sdp === "v=0 restarted" && both.camera.status === "connected", "a late answer to another offer is ignored");
  both.camera.disconnect();

  console.log("[11] MQTT back after the last attempt: the attempts it missed do not count");
  const spent = await connected("cam-6");
  (spent.camera as any).peer.ICE_RESTART_TIMEOUT_MS = 50;
  spent.mqtt.connected = false;
  spent.peer.setState("failed");
  while ((spent.camera as any).peer?.iceRestartAttempts < 3) {
    await wait(1);
  }
  spent.mqtt.connect();
  await wait(1);
  check(spent.published() === 2 && spent.camera.status === "reconnecting", "it offers again instead of giving up");
  spent.camera.disconnect();

  console.log("[12] a device that never answers: every attempt offers, then reconnect_failed");
  const silent = await connected("cam-7");
  (silent.camera as any).peer.ICE_RESTART_TIMEOUT_MS = 10;
  const gaveUp = new Promise<ConnectionError>((resolve) => (silent.camera.onError = resolve));
  silent.peer.setState("failed");
  check((await gaveUp).code === "reconnect_failed" && silent.camera.status === "closed", "reconnect_failed, then closed");
  check(silent.published() === 4, "after three more offers");

  FakePeer.offerSdp = undefined;
  const answerTo = (sdp: string) => ({ type: "answer", sdp: `answer to ${sdp}` });
  const paired = (peer: FakePeer) => peer.remoteDescription?.sdp === answerTo(peer.localDescription!.sdp!).sdp;

  console.log("[13] the PeerConnection fails while an answer is on its way: no other offer replaces the one it is for");
  const racing = await connected("cam-8");
  (racing.camera as any).peer.DISCONNECT_RESTART_DELAY_MS = 5;
  racing.peer.setState("disconnected");
  while (racing.published() < 2) {
    await wait(1);
  }
  const answered = racing.lastOffer().sdp;
  racing.peer.setState("failed");
  await wait(1);
  racing.mqtt.deliver("answer", answerTo(answered));
  await wait(1);
  check(racing.published() === 2, "only one offer goes out");
  check(paired(racing.peer), "and the answer is for the offer in place");
  racing.camera.disconnect();

  console.log("[14] MQTT that keeps dropping, and a device that never answers: it still gives up");
  const flapping = await connected("cam-10");
  const flapErrors: ConnectionError[] = [];
  flapping.camera.onError = (error) => flapErrors.push(error);
  flapping.peer.setState("failed");
  for (let drop = 0; drop < 10 && flapping.camera.status !== "closed"; drop++) {
    flapping.mqtt.connected = false;
    await wait(1);
    flapping.mqtt.connect();
    await wait(1);
  }
  check(flapErrors[0]?.code === "reconnect_failed" && flapping.camera.status === "closed", "reconnect_failed, then closed");
  flapping.camera.disconnect();

  console.log("[15] an answer that comes after the retry: the retry was the same offer, so it still fits");
  const slow = await connected("cam-11", { maxBitrate: 500 });
  (slow.camera as any).peer.ICE_RESTART_TIMEOUT_MS = 50;
  slow.peer.setState("failed");
  await wait(1);
  const restart = slow.lastOffer();
  while (slow.published() < 3) {
    await wait(1);
  }
  check(slow.lastOffer().type === "offer" && slow.lastOffer().sdp === restart.sdp, "the retry sends the same offer");
  slow.mqtt.deliver("answer", answerTo(restart.sdp));
  await wait(1);
  check(paired(slow.peer), "the late answer is for the offer in place");
  while (slow.published() < 4) {
    await wait(1);
  }
  check(slow.lastOffer().sdp !== restart.sdp, "answered, but still not connected: the next one is a new offer");
  slow.camera.disconnect();

  console.log("[16] the device offers while our restart waits for its answer: we yield, then offer again at once");
  const crossed = await connected("cam-12");
  crossed.mqtt.deliver("offer", { type: "offer", sdp: "device offer 1" });
  await wait(1);
  check(crossed.peer.rollbacks === 0 && crossed.answers().length === 1 && crossed.published() === 1, "no offer of ours waiting: just an answer");
  crossed.peer.setState("failed");
  await wait(1);
  const dropped = crossed.lastOffer().sdp;
  crossed.mqtt.deliver("offer", { type: "offer", sdp: "device offer 2" });
  await wait(1);
  check(crossed.peer.rollbacks === 1 && crossed.answers().length === 2, "ours is rolled back, and the device's is answered");
  const again = crossed.lastOffer().sdp;
  check(crossed.published() === 3 && again !== dropped && crossed.peer.offers.at(-1)?.iceRestart === true, "the restart is offered anew, without the 8 s wait");
  check(crossed.mqtt.published.at(-2)?.topic.split("/")[1] === "answer", "after the answer, which the device needs first");
  crossed.mqtt.deliver("answer", answerTo(again));
  await wait(1);
  check(paired(crossed.peer), "and its answer is for the offer in place");

  crossed.peer.setState("disconnected");
  crossed.mqtt.connect();
  await wait(1);
  crossed.peer.setState("connected");
  crossed.mqtt.deliver("offer", { type: "offer", sdp: "device offer 3" });
  await wait(1);
  check(crossed.peer.rollbacks === 2 && crossed.published() === 4, "back by itself before the device's offer: no other restart");

  const stubborn = await connected("cam-13");
  const stubbornErrors: ConnectionError[] = [];
  stubborn.camera.onError = (error) => stubbornErrors.push(error);
  stubborn.peer.setState("failed");
  await wait(1);
  for (let i = 0; i < 10 && stubborn.camera.status !== "closed"; i++) {
    stubborn.mqtt.deliver("offer", { type: "offer", sdp: `device offer ${i}` });
    await wait(1);
  }
  check(stubborn.published() === 4 && stubbornErrors[0]?.code === "reconnect_failed", "a device that crosses every offer: three attempts, not a loop");

  console.log("[17] an offer the browser cannot take: no answer, and the call goes on");
  crossed.mqtt.deliver("offer", { type: "offer", sdp: "" });
  await wait(1);
  check(crossed.answers().length === 3 && crossed.camera.status === "connected", "not answered, still connected");
  crossed.mqtt.deliver("offer", { type: "offer", sdp: "device offer 4" });
  await wait(1);
  check(crossed.answers().length === 4, "the next one is answered");
  crossed.camera.disconnect();

  console.log("[18] the device restarted: a new peer, as the old one could lose its channels");
  const answerFrom = (print: string) => ({ type: "answer", sdp: `v=0\r\na=fingerprint:sha-256 ${print}\r\n` });
  const restarted = await connected("cam-14", { timeout: 50 }, answerFrom("AA:01"));
  const restartErrors: ConnectionError[] = [];
  restarted.camera.onError = (error) => restartErrors.push(error);
  restarted.peer.setState("failed");
  await wait(1);
  restarted.mqtt.deliver("answer", answerFrom("AA:01"));
  await wait(1);
  check(restarted.peer.remote.length === 2 && FakePeer.all.at(-1) === restarted.peer, "the same device: the peer stays");
  restarted.mqtt.deliver("answer", answerFrom("BB:02"));
  await wait(1);
  const fresh = FakePeer.all.at(-1)!;
  const freshMqtt = FakeMqttClient.all.at(-1)!;
  check(restarted.peer.remote.length === 2 && restarted.peer.connectionState === "closed" && restarted.mqtt.ended, "a new one: its answer does not touch the old peer, which closes");
  check(fresh !== restarted.peer && restarted.camera.status === "reconnecting", "reconnecting on a new peer");
  check(freshMqtt.published.some((p) => p.topic.startsWith("cam-14/offer/")) && freshMqtt.options.clientId !== restarted.mqtt.options.clientId, "with an offer under a new client id");
  freshMqtt.deliver("answer", answerFrom("CC:03"));
  await wait(1);
  fresh.setState("connected");
  await wait(60);
  check(restarted.camera.status === "connected" && restartErrors.length === 0, "connected again, with no error");
  fresh.setState("failed");
  await wait(1);
  freshMqtt.deliver("answer", answerFrom("DD:04"));
  await wait(60);
  check(restarted.camera.status === "closed" && restartErrors[0]?.code === "timeout", "no answer this time: times out");
}

/** A camera whose first offer was answered. `published()` counts the offers that reached the broker. */
async function connected(deviceId: string, options: Partial<MqttCameraOptions> = {}, answer = { type: "answer", sdp: "v=0 first" }) {
  const camera = new MqttCamera({ deviceId, host: "mqtt.test", datachannelOnly: true, timeout: 0, ...options });
  camera.connect();
  await wait(10);
  const mqtt = FakeMqttClient.all.at(-1)!;
  const peer = FakePeer.all.at(-1)!;
  mqtt.deliver("answer", answer);
  await wait(1);
  peer.setState("connected");
  const sent = (kind: string) => mqtt.published.filter((p) => p.topic.startsWith(`${deviceId}/${kind}/`)).map((p) => JSON.parse(p.message));
  const offers = () => sent("offer");
  return { camera, mqtt, peer, published: () => offers().length, lastOffer: () => offers().at(-1), answers: () => sent("answer") };
}

run(async () => {
  await mqttCamera();
  await olderDevice();
});
