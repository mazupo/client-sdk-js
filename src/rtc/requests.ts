import { CameraControlValue } from "../constants/camera-property";
import { RequestType, requestCase } from "../peer/rtc-peer";
import { CameraControlId } from "../proto/camera_control";
import {
  Packet,
  QueryFileRequest,
  QueryFileResponse,
  QueryFileType,
  RecordingResponse,
  Request,
  Response,
  VideoMode
} from "../proto/packet";
import { arrayBufferToBase64, generateRequestId, padZero } from "../utils/rtc-tools";
import { StreamResult } from "./datachannel-receiver";
import { MAX_PARTS, PartWindow } from "./part-window";

/** Why a request to a device failed. */
export class RequestError extends Error {
  /** e.g. `timeout`, `busy`, `not_found`, `not_connected`, `not_controller` or `closed`. */
  readonly code: string;
  readonly deviceId: string;

  constructor(code: string, message: string, deviceId: string) {
    super(message);
    this.name = "RequestError";
    this.code = code;
    this.deviceId = deviceId;
  }
}

/** How a connection reaches one device. */
export interface RequestLink {
  /** Why the device cannot be asked now, or undefined if it can. */
  blocked(): { code: string; message: string } | undefined;
  send(packet: Packet): void;
  forget(requestId: string): void;
}

export interface ListRecordingsOptions {
  /** A file name: up to 8 recordings before it. A date: the recording closest to that time. */
  param?: string | Date;
  mode?: VideoMode;
}

export interface DownloadOptions {
  /** The most the download may take, in kbps. No limit by default. */
  maxBitrate?: number;
}

/** A file comes in parts of this size. Small parts queue less ahead of video on a slow network. */
const PART_SIZE = 16 * 1024;
/** How long to wait for an answer, or for more of it, before the request goes once more. */
const ANSWER_MS = 10_000;
const PART_MS = 15_000;
/** A busy device is asked for a part again after this, this many times. */
const BUSY_WAIT_MS = 1_000;
const BUSY_TRIES = 10;

type Answer = { response?: Response; stream?: StreamResult };

interface Pending {
  type: RequestType;
  packet: Packet;
  timeoutMs: number;
  retries: number;
  timer?: ReturnType<typeof setTimeout>;
  /** Made while the connection was down: it goes out when it is back. */
  held?: boolean;
  resolve: (answer: Answer) => void;
  reject: (error: RequestError) => void;
}

/** One device's requests: each answer is matched by its request_id. */
export class Requests {
  /** How much of an answer arrived. A file reports once per part. */
  onProgress?: (received: number, total: number, type: RequestType) => void;

  private readonly pending = new Map<string, Pending>();
  private paused = false;
  /** Shared by all downloads from the device. */
  private readonly window = new PartWindow();

  constructor(readonly deviceId: string, private readonly link: RequestLink) {
  }

  /** A still image as a data URL. */
  async snapshot(quality: number): Promise<string> {
    const request = Request.create({ takeSnapshot: { quality: Math.max(0, Math.min(quality, 100)) } });
    const result = this.streamOf(await this.ask(request, ANSWER_MS, 1));
    return `data:${result.mimeType || "image/jpeg"};base64,` + arrayBufferToBase64(result.body);
  }

  /** The latest recording, or with `param` the ones before a file or a time. */
  async listRecordings(options: ListRecordingsOptions = {}): Promise<QueryFileResponse> {
    const { param, mode } = options;
    const queryFile = QueryFileRequest.create({ mode: mode ?? VideoMode.RECORDING });
    if (param === undefined) {
      queryFile.type = QueryFileType.LATEST_FILE;
    } else if (typeof param === "string") {
      queryFile.type = QueryFileType.BEFORE_FILE;
      queryFile.parameter = param;
    } else {
      queryFile.type = QueryFileType.BEFORE_TIME;
      queryFile.parameter = `${param.getFullYear()}${padZero(param.getMonth() + 1)}${padZero(param.getDate())}` +
        `_${padZero(param.getHours())}${padZero(param.getMinutes())}${padZero(param.getSeconds())}`;
    }
    const result = this.streamOf(await this.ask(Request.create({ queryFile }), ANSWER_MS, 1));
    return QueryFileResponse.decode(result.body);
  }

  /** A whole file. The first part says its size; the rest come as fast as they can without delaying video. */
  async downloadFile(path: string, options: DownloadOptions = {}): Promise<Uint8Array> {
    // With maxBitrate, a part waits until the parts before it would have come at that rate.
    const { maxBitrate } = options;
    const started = performance.now();
    let asked = 0;
    const pace = async (length: number) => {
      const due = maxBitrate ? started + (asked * 8) / maxBitrate : 0;
      asked += length;
      const wait = due - performance.now();
      if (wait > 0) {
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    };
    await this.window.take();
    await pace(PART_SIZE);
    // The first part opens the file and wakes SCTP up, so its time does not size the window.
    const first = await this.part(path, 0, PART_SIZE).finally(() => this.window.release());
    const file = new Uint8Array(first.fileSize);
    this.place(file, 0, first.body);
    let received = first.body.length;
    this.onProgress?.(received, file.length, RequestType.TransferFile);

    const offsets: number[] = [];
    for (let offset = PART_SIZE; offset < file.length; offset += PART_SIZE) {
      offsets.push(offset);
    }
    let failed = false;
    const fetchParts = async () => {
      for (;;) {
        await this.window.take();
        const offset = offsets.shift();
        if (failed || offset === undefined) {
          this.window.release();
          return;
        }
        try {
          await pace(Math.min(PART_SIZE, file.length - offset));
          const part = await this.timedPart(path, offset, Math.min(PART_SIZE, file.length - offset));
          this.place(file, offset, part.body);
          received += part.body.length;
          this.onProgress?.(received, file.length, RequestType.TransferFile);
        } catch (error) {
          failed = true;
          throw error;
        }
      }
    };
    await Promise.all(Array.from({ length: MAX_PARTS }, fetchParts));
    return file;
  }

  async startRecording(): Promise<RecordingResponse> {
    return this.recordingOf(await this.ask(Request.create({ startRecording: {} }), ANSWER_MS, 0));
  }

  async stopRecording(): Promise<RecordingResponse> {
    return this.recordingOf(await this.ask(Request.create({ stopRecording: {} }), ANSWER_MS, 0));
  }

  /** The device does not answer it. False if it went nowhere. */
  setCameraControl(key: CameraControlId, value: CameraControlValue): boolean {
    if (this.link.blocked()) {
      return false;
    }
    const request = Request.create({ controlCamera: { id: key, value } });
    this.link.send(Packet.create({ requestId: generateRequestId(), request }));
    return true;
  }

  /** Whether this request id is one of ours that waits for its answer. */
  owns(requestId: string): boolean {
    return this.pending.has(requestId);
  }

  answer(requestId: string, answer: Answer): void {
    this.settle(requestId)?.resolve(answer);
  }

  /** The device could not answer, e.g. `busy` or `not found`. */
  fail(requestId: string, reason: string): void {
    const code = reason.trim().replace(/\s+/g, "_");
    this.reject(requestId, code, `${this.deviceId}: ${reason}`);
  }

  /** False if it is not one of ours. */
  lost(requestId: string): boolean {
    const entry = this.pending.get(requestId);
    if (!entry) {
      return false;
    }
    if (!this.askAgain(requestId, entry)) {
      this.reject(requestId, 'unknown', `${this.deviceId} may or may not have done it. Check before you ask again.`);
    }
    return true;
  }

  /** Part of an answer arrived. It is still coming, so it waits its full time again. */
  progress(requestId: string, received: number, total: number): void {
    const entry = this.pending.get(requestId);
    if (!entry) {
      return;
    }
    this.arm(requestId, entry);
    if (entry.type !== RequestType.TransferFile) {
      this.onProgress?.(received, total, entry.type);
    }
  }

  /** The connection dropped: until `resume()`, no request times out and new ones wait to go out. */
  pause(): void {
    this.paused = true;
    this.pending.forEach((entry) => clearTimeout(entry.timer));
  }

  /**
   * Back: requests made meanwhile go out now, and each request waits its full time again. An answer
   * lost meanwhile is asked for once more.
   */
  resume(): void {
    this.paused = false;
    for (const [requestId, entry] of [...this.pending]) {
      if (entry.held) {
        entry.held = false;
        const blocked = this.link.blocked();
        if (blocked) {
          this.reject(requestId, blocked.code, blocked.message);
          continue;
        }
        this.link.send(entry.packet);
      }
      this.arm(requestId, entry);
    }
  }

  /** Fails every request still waiting. */
  cancel(code: string, message: string): void {
    for (const requestId of [...this.pending.keys()]) {
      this.reject(requestId, code, message);
    }
  }

  private ask(request: Request, timeoutMs: number, retries: number): Promise<Answer> {
    const blocked = this.link.blocked();
    if (blocked) {
      return Promise.reject(new RequestError(blocked.code, blocked.message, this.deviceId));
    }
    const requestId = generateRequestId();
    const packet = Packet.create({ requestId, request });
    return new Promise((resolve, reject) => {
      const entry: Pending = { type: requestCase(request)!, packet, timeoutMs, retries, resolve, reject, held: this.paused };
      this.pending.set(requestId, entry);
      if (!this.paused) {
        this.link.send(packet);
      }
      this.arm(requestId, entry);
    });
  }

  private arm(requestId: string, entry: Pending): void {
    clearTimeout(entry.timer);
    if (!this.paused) {
      entry.timer = setTimeout(() => this.expire(requestId, entry), entry.timeoutMs);
    }
  }

  private expire(requestId: string, entry: Pending): void {
    const blocked = this.link.blocked();
    if (blocked) {
      this.reject(requestId, blocked.code, blocked.message);
    } else if (!this.askAgain(requestId, entry)) {
      this.reject(requestId, "timeout", `${this.deviceId} did not answer. The device and this SDK must both be v5.`);
    }
  }

  private askAgain(requestId: string, entry: Pending): boolean {
    if (entry.retries === 0) {
      return false;
    }
    entry.retries--;
    this.link.forget(requestId);
    this.link.send(entry.packet);
    this.arm(requestId, entry);
    return true;
  }

  private reject(requestId: string, code: string, message: string): void {
    this.settle(requestId)?.reject(new RequestError(code, message, this.deviceId));
  }

  private settle(requestId: string): Pending | undefined {
    const entry = this.pending.get(requestId);
    if (entry) {
      clearTimeout(entry.timer);
      this.pending.delete(requestId);
      this.link.forget(requestId);
    }
    return entry;
  }

  /** One part, on a place taken in the window. How long it took sizes the window. */
  private async timedPart(path: string, offset: number, length: number): Promise<StreamResult> {
    const start = performance.now();
    try {
      const part = await this.part(path, offset, length);
      this.window.done(performance.now() - start);
      return part;
    } catch (error) {
      this.window.release();
      throw error;
    }
  }

  /** One part of a file. A busy device is asked again a little later. */
  private async part(path: string, offset: number, length: number): Promise<StreamResult> {
    const request = Request.create({ transferFile: { filepath: path, offset, length } });
    for (let tries = 1; ; tries++) {
      try {
        return this.streamOf(await this.ask(request, PART_MS, 1));
      } catch (error) {
        if (!(error instanceof RequestError) || error.code !== "busy" || tries >= BUSY_TRIES) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, BUSY_WAIT_MS));
      }
    }
  }

  /** A part must fill its place: a shorter one would leave a hole. */
  private place(file: Uint8Array, offset: number, body: Uint8Array): void {
    if (body.length !== Math.min(PART_SIZE, file.length - offset)) {
      throw new RequestError("file_changed", `${this.deviceId}: the file changed while it downloaded. Download it again.`, this.deviceId);
    }
    file.set(body, offset);
  }

  private streamOf(answer: Answer): StreamResult {
    if (!answer.stream) {
      throw new RequestError("bad_answer", `${this.deviceId} answered with the wrong kind of message.`, this.deviceId);
    }
    return answer.stream;
  }

  private recordingOf(answer: Answer): RecordingResponse {
    if (!answer.response?.recording) {
      throw new RequestError("bad_answer", `${this.deviceId} answered with the wrong kind of message.`, this.deviceId);
    }
    return answer.response.recording;
  }
}
