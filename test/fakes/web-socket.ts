import { Emitter } from "./webrtc";

/** A socket whose other end is the test. `Out` and `In`: what the room sends and gets, already decoded. */
export abstract class FakeWebSocket<Out, In> extends Emitter {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = FakeWebSocket.CONNECTING;
  binaryType = "blob";
  /** What the room sent. */
  sent: Out[] = [];
  closedBy?: number;

  constructor(public url: string) {
    super();
  }
  /** Undefined: nothing the tests look at, such as a ping. */
  protected abstract decode(data: string | Uint8Array): Out | undefined;
  protected abstract encode(message: In): string | Uint8Array;

  send(data: string | Uint8Array) {
    const message = this.decode(data);
    if (message !== undefined) {
      this.sent.push(message);
    }
  }
  close(code = 1000) {
    this.closedBy = code;
    this.readyState = FakeWebSocket.CLOSED;
  }
  /** The server accepts the socket. */
  open() {
    this.readyState = FakeWebSocket.OPEN;
    this.dispatch("open");
  }
  /** The server sends a message. */
  receive(message: In) {
    const data = this.encode(message);
    this.dispatch("message", { data: typeof data === "string" ? data : data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) });
  }
  /** The server closes the socket. */
  drop(code = 1006) {
    this.readyState = FakeWebSocket.CLOSED;
    this.dispatch("close", { code, reason: "" });
  }
}
