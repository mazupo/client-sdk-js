import { Ping, ReconnectReason, SignalRequest, SignalResponse } from '@livekit/protocol';
import { startTicker } from '../utils/ticker';

export type SignalMessage = SignalResponse['message'];

/** LiveKit's protocol from this version on says in a leave what to do next, and answers requests it refuses. */
const PROTOCOL = '15';
/** LiveKit answers a resume only for a livekit-client that knows the answer: from 1.6.3 on. */
const CLIENT_VERSION = '2.0.0';
/** How long LiveKit may take to open the socket and send its first message. */
const FIRST_MESSAGE_MS = 10_000;

/** One WebSocket to LiveKit. It closes when LiveKit stops answering, and calls nothing after `close()`. */
export class LiveKitSignal {
  onMessage?: (message: SignalMessage) => void;
  /** LiveKit or the network closed it. */
  onClose?: () => void;

  private readonly ws: WebSocket;
  private readonly firstMessage: ReturnType<typeof setTimeout>;
  private stopPing?: () => void;
  private heardAt = 0;

  /** `resume`: comes back to the session of this participant sid. */
  constructor(url: string, token: string, resume?: { sid: string; reason: ReconnectReason }) {
    const params = new URLSearchParams({
      access_token: token,
      protocol: PROTOCOL,
      sdk: 'js',
      version: CLIENT_VERSION,
      auto_subscribe: '0',
      ...(resume ? { reconnect: '1', sid: resume.sid, reconnect_reason: String(resume.reason) } : {}),
    });
    this.ws = new WebSocket(`${url.replace(/\/+$/, '')}/rtc?${params.toString()}`);
    this.ws.binaryType = 'arraybuffer';
    this.ws.addEventListener('message', (event) => this.receive(event.data));
    this.ws.addEventListener('close', () => this.lost());
    this.firstMessage = setTimeout(() => this.lost(), FIRST_MESSAGE_MS);
  }

  /** False if the socket is not open. */
  send(message: SignalRequest['message']): boolean {
    if (this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    this.ws.send(new Uint8Array(new SignalRequest({ message }).toBinary()));
    return true;
  }

  /** Pings LiveKit, which may send nothing by itself for long. Both in seconds. */
  startPing({ interval, timeout }: { interval: number; timeout: number }): void {
    this.stopPing?.();
    this.stopPing = startTicker(interval * 1000, () => {
      if (Date.now() - this.heardAt > timeout * 1000) {
        this.lost();
        return;
      }
      this.send({ case: 'pingReq', value: new Ping({ timestamp: BigInt(Date.now()) }) });
    });
  }

  close(): void {
    this.onMessage = undefined;
    this.onClose = undefined;
    clearTimeout(this.firstMessage);
    this.stopPing?.();
    this.ws.close(1000);
  }

  private receive(data: ArrayBuffer): void {
    this.heardAt = Date.now();
    clearTimeout(this.firstMessage);
    try {
      this.onMessage?.(SignalResponse.fromBinary(new Uint8Array(data)).message);
    } catch (err) {
      console.warn('SfuRoom: an unreadable message from the server =>', err);
    }
  }

  private lost(): void {
    const onClose = this.onClose;
    this.close();
    onClose?.();
  }
}
