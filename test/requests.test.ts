// Requests and PacketReader against a fake device: answers by request_id, failures, timeouts and
// files in parts.
//
// Run with: npm test. Timers run 100 times faster here, so a 10 s wait takes 100 ms.

import { Packet, QueryFileResponse, Request } from "../src/proto/packet";
import { RequestType } from "../src/peer/rtc-peer";
import { PacketReader } from "../src/rtc/packet-reader";
import { PartWindow } from "../src/rtc/part-window";
import { RequestError, Requests } from "../src/rtc/requests";

const realSetTimeout = setTimeout;
let scale = 100;
(globalThis as any).setTimeout = (fn: () => void, ms?: number) => realSetTimeout(fn, (ms ?? 0) / scale);

let failures = 0;

function check(ok: boolean, what: string) {
  console.log((ok ? "  ok   " : "  FAIL ") + what);
  if (!ok) {
    failures++;
  }
}

const wait = (ms: number) => new Promise((resolve) => realSetTimeout(resolve, ms));

/** A device on the other end: it reads what the viewer sends and answers through `reader`. */
class FakeDevice {
  sent: { requestId: string; request: Request }[] = [];
  open = true;
  readonly requests: Requests;
  readonly reader: PacketReader;
  ipc: string[] = [];

  constructor() {
    this.requests = new Requests("cam-1", {
      blocked: () => (this.open ? undefined : { code: "not_connected", message: "cam-1 is not connected." }),
      send: (bytes) => {
        const packet = Packet.decode(bytes);
        this.sent.push({ requestId: packet.requestId, request: packet.request! });
        return true;
      },
    });
    this.reader = new PacketReader(() => this.requests, (body) => this.ipc.push(new TextDecoder().decode(body)));
  }

  last() {
    return this.sent.at(-1)!;
  }

  /** Answers with a body in 14 KiB chunks, as the device does. */
  stream(requestId: string, body: Uint8Array, mimeType = "", fileSize = 0, streamId = `s-${Math.random()}`) {
    this.reader.receive(Packet.create({ requestId, stream: { streamId, header: { totalLength: body.length, mimeType, fileSize } } }));
    for (let offset = 0; offset < body.length; offset += 14 * 1024) {
      this.reader.receive(Packet.create({ stream: { streamId, chunk: { offset, data: body.subarray(offset, offset + 14 * 1024) } } }));
    }
    this.reader.receive(Packet.create({ stream: { streamId, trailer: { reason: "" } } }));
  }

  /** What the device's Answer::Fail sends: an empty header, then a trailer with the reason. */
  fail(requestId: string, reason: string) {
    const streamId = `f-${Math.random()}`;
    this.reader.receive(Packet.create({ requestId, stream: { streamId, header: { totalLength: 0, mimeType: "" } } }));
    this.reader.receive(Packet.create({ stream: { streamId, trailer: { reason } } }));
  }
}

async function settle<T>(promise: Promise<T>): Promise<{ value?: T; error?: RequestError }> {
  try {
    return { value: await promise };
  } catch (error) {
    return { error: error as RequestError };
  }
}

async function main() {
  console.log("[1] a snapshot goes as a request and comes back as a data URL");
  {
    const device = new FakeDevice();
    const asked = device.requests.snapshot(150);
    const { requestId, request } = device.last();
    check(Boolean(requestId) && request.takeSnapshot?.quality === 100, "takeSnapshot with a request_id, quality at most 100");
    device.stream(requestId, new Uint8Array(20 * 1024).fill(1), "image/jpeg");
    const { value } = await settle(asked);
    check(Boolean(value?.startsWith("data:image/jpeg;base64,AQEB")), "resolves with the image");
  }

  console.log("[1b] a camera control keeps its fraction and its sign");
  {
    const device = new FakeDevice();
    check(device.requests.setCameraControl(14, -0.25), "setCameraControl goes out");
    const { request } = device.last();
    check(request.controlCamera?.id === 14 && request.controlCamera.value === -0.25, "as it was given");
  }

  console.log("[2] IPC has no request_id; an answer to someone else is dropped");
  {
    const device = new FakeDevice();
    device.reader.receive(Packet.create({ raw: new TextEncoder().encode("hello") }));
    device.stream("", new TextEncoder().encode("a large message"));
    device.stream("not-ours", new TextEncoder().encode("someone else's file"));
    device.reader.receive(Packet.create({ requestId: "not-ours", response: { recording: { isRecording: true, filepath: "" } } }));
    check(device.ipc.join("|") === "hello|a large message", "only the two IPC messages reach onIpc");
  }

  console.log("[3] a failure rejects with the device's reason as the code");
  {
    const device = new FakeDevice();
    const asked = settle(device.requests.downloadFile("/etc/passwd"));
    await wait(1);
    device.fail(device.last().requestId, "not found");
    const { error } = await asked;
    check(error instanceof RequestError && error.code === "not_found" && error.deviceId === "cam-1", "RequestError not_found from cam-1");
  }

  console.log("[4] an empty list is an answer, not a failure");
  {
    const device = new FakeDevice();
    const asked = device.requests.listRecordings({ param: "20261220_103000.mp4" });
    const { requestId, request } = device.last();
    check(request.queryFile?.type === 1 && request.queryFile.parameter === "20261220_103000.mp4", "BEFORE_FILE with the file name");
    device.stream(requestId, QueryFileResponse.encode(QueryFileResponse.create()).finish());
    const { value } = await settle(asked);
    check(value?.files.length === 0, "resolves with no files");
  }

  console.log("[5] recording answers inline");
  {
    const device = new FakeDevice();
    const asked = device.requests.startRecording();
    device.reader.receive(Packet.create({ requestId: device.last().requestId, response: { recording: { isRecording: true, filepath: "a.mp4" } } }));
    const { value } = await settle(asked);
    check(value?.isRecording === true && value.filepath === "a.mp4", "resolves with the recording state");
  }

  console.log("[6] no answer: asked once more, then rejected with timeout");
  {
    const device = new FakeDevice();
    const asked = settle(device.requests.snapshot(30));
    await wait(150);
    check(device.sent.length === 2 && device.sent[0].requestId === device.sent[1].requestId, "sent again with the same request_id after 10 s");
    const { error } = await asked;
    check(error?.code === "timeout" && error.message.includes("v5"), "then timeout, saying both must be v5");
    const recording = settle(device.requests.stopRecording());
    const { error: stopError } = await recording;
    check(stopError?.code === "timeout" && device.sent.length === 3, "recording is not asked again");
  }

  console.log("[7] while the connection is down nothing times out");
  {
    const device = new FakeDevice();
    const asked = device.requests.snapshot(30);
    device.requests.pause();
    await wait(250);
    check(device.sent.length === 1, "not sent again while paused");
    device.requests.resume();
    device.stream(device.last().requestId, new Uint8Array(10), "image/jpeg");
    const { value } = await settle(asked);
    check(Boolean(value), "the answer after resume() still counts");
  }

  console.log("[8] cancel() rejects what waits; a closed link rejects at once");
  {
    const device = new FakeDevice();
    const asked = settle(device.requests.snapshot(30));
    device.requests.cancel("closed", "closed");
    check((await asked).error?.code === "closed", "closed");
    device.open = false;
    const { error } = await settle(device.requests.snapshot(30));
    check(error?.code === "not_connected" && device.sent.length === 1, "not_connected, and nothing sent");
    check(device.requests.setCameraControl(1, 2) === false, "setCameraControl says it went nowhere");
  }

  console.log("[9] a file comes in 16 KiB parts: two at first, more while they come quickly");
  {
    const device = new FakeDevice();
    const size = 1000 * 1024;
    const file = new Uint8Array(size).map((_, i) => i % 251);
    const progress: number[] = [];
    device.requests.onProgress = (received, total, type) => {
      if (type === RequestType.TransferFile && total === size) {
        progress.push(received);
      }
    };
    const asked = device.requests.downloadFile("/rec/a.mp4");
    await wait(1);
    const first = device.last();
    check(first.request.transferFile?.offset === 0 && first.request.transferFile.length === 16 * 1024, "the first part alone, at offset 0");
    const answer = (sent: { requestId: string; request: Request }) => {
      const { offset = 0, length = 0 } = sent.request.transferFile!;
      device.stream(sent.requestId, file.subarray(offset, offset + length), "video/mp4", size);
    };
    answer(first);
    await wait(5);
    const second = device.sent.slice(1);
    check(second.length === 2, "then two at once");
    // The later one first: each part goes in its place.
    answer(second[1]);
    answer(second[0]);
    let answered = 3;
    let most = 2;
    await wait(5);
    while (answered < device.sent.length) {
      most = Math.max(most, device.sent.length - answered);
      answer(device.sent[answered++]);
      await wait(5);
    }
    const { value } = await settle(asked);
    check(most >= 3, `more at once while parts come quickly (${most})`);
    check(device.sent.at(-1)!.request.transferFile?.length === (1000 - 62 * 16) * 1024, "the last part asks only for what is left");
    check(value?.length === size && value.every((byte, i) => byte === i % 251), "the whole file, in order");
    check(progress.length === 63 && progress.at(-1) === size, "progress after each part");
  }

  console.log("[10] a busy device is asked for the part again a little later");
  {
    const device = new FakeDevice();
    const asked = device.requests.downloadFile("/rec/b.mp4");
    await wait(1);
    device.fail(device.last().requestId, "busy");
    await wait(40);
    check(device.sent.length === 2 && device.sent[1].request.transferFile?.offset === 0, "the same part, with a new request_id");
    device.stream(device.last().requestId, new Uint8Array(100), "video/mp4", 100);
    const { value } = await settle(asked);
    check(value?.length === 100, "then the file");
  }

  console.log("[11] a part shorter than asked fails: the file changed");
  {
    const device = new FakeDevice();
    const asked = settle(device.requests.downloadFile("/rec/c.mp4"));
    await wait(1);
    device.stream(device.last().requestId, new Uint8Array(16 * 1024), "video/mp4", 600 * 1024);
    await wait(5);
    device.stream(device.sent[1].requestId, new Uint8Array(10 * 1024), "video/mp4", 600 * 1024);
    const { error } = await asked;
    check(error?.code === "file_changed", "file_changed, not a file with a hole");
  }

  console.log("[12] an answer still arriving does not time out");
  {
    // 10 s is 1 s here: longer than the 100 ms between progress reports.
    scale = 10;
    const device = new FakeDevice();
    const asked = settle(device.requests.snapshot(30));
    const { requestId } = device.last();
    device.reader.receive(Packet.create({ requestId, stream: { streamId: "slow", header: { totalLength: 30, mimeType: "image/jpeg" } } }));
    for (let offset = 0; offset < 30; offset++) {
      await wait(50);
      device.reader.receive(Packet.create({ stream: { streamId: "slow", chunk: { offset, data: new Uint8Array([offset]) } } }));
      if (offset === 28) {
        check(device.sent.length === 1, "not asked again in 1.5 s while its parts keep coming");
      }
    }
    check(Boolean((await asked).value), "and it resolves");
    scale = 100;
  }

  console.log("[13] a request made while the connection is down goes out as soon as it is back");
  {
    const device = new FakeDevice();
    device.requests.pause();
    const asked = settle(device.requests.snapshot(30));
    await wait(250);
    check(device.sent.length === 0, "nothing goes out while it is down, and nothing times out");
    device.requests.resume();
    check(device.sent.length === 1, "it goes out at once when it is back");
    device.stream(device.last().requestId, new Uint8Array(10), "image/jpeg");
    check(Boolean((await asked).value), "and its answer resolves it");
    device.requests.pause();
    const refused = settle(device.requests.snapshot(30));
    device.open = false;
    device.requests.resume();
    check((await refused).error?.code === "not_connected" && device.sent.length === 1, "one that cannot go when it is back fails with the reason");
  }

  console.log("[14] the window grows while parts take as long as the quickest, and shrinks when they queue");
  {
    let now = 0;
    const window = new PartWindow(() => now);
    const part = async (ms: number) => {
      await window.take();
      window.done(ms);
      now += 10;
    };
    check(window.parts === 2, "two parts at first");
    for (let i = 0; i < 2100; i++) {
      await part(50);
    }
    check(window.parts === 64, "up to 64 while each takes as long as the quickest");
    await part(450);
    await part(50);
    check(window.parts === 64, "one slow part does not shrink it");
    for (let i = 0; i < 100; i++) {
      await part(450);
    }
    check(window.parts === 1, "down to one once parts take 400 ms longer: they queue ahead of video");
    for (let i = 0; i < 30; i++) {
      await part(55);
    }
    check(window.parts >= 4 && window.parts < 64, `and up again when the queue is gone (${window.parts})`);
  }

  console.log("[15] maxBitrate paces a download");
  {
    scale = 1;
    const device = new FakeDevice();
    const size = 160 * 1024;
    const file = new Uint8Array(size).map((_, i) => i % 7);
    // 1024 kbps is 128 KiB a second: 160 KiB takes about 1.1 s.
    const asked = settle(device.requests.downloadFile("/rec/d.mp4", { maxBitrate: 1024 }));
    const started = Date.now();
    let answered = 0;
    let early = -1;
    while (answered < 10 && Date.now() - started < 5000) {
      await wait(5);
      while (answered < device.sent.length) {
        const { offset = 0, length = 0 } = device.sent[answered].request.transferFile!;
        device.stream(device.sent[answered++].requestId, file.subarray(offset, offset + length), "video/mp4", size);
      }
      if (early < 0 && Date.now() - started >= 400) {
        early = device.sent.length;
      }
    }
    const { value } = await asked;
    const took = Date.now() - started;
    check(value?.length === size && value.every((byte, i) => byte === i % 7), "the whole file");
    check(early >= 2 && early <= 5, `not ahead of the rate: ${early} of 10 parts asked in 400 ms`);
    check(took >= 1000, `160 KiB at 1024 kbps takes about 1.1 s (${took} ms)`);
    scale = 100;
  }

  console.log(failures === 0 ? "\nall checks passed" : `\nFAILURES: ${failures}`);
  process.exit(failures === 0 ? 0 : 1);
}

// Node exits with 0 once nothing is left to wait for: a test stuck on a promise must fail instead.
process.on("beforeExit", () => {
  console.log("\nstopped before the end: a test waits for something that never comes");
  process.exit(1);
});

main();
