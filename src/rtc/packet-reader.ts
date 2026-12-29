import { Confirm, Packet } from "../proto/packet";
import { StreamAssembler } from "./datachannel-receiver";
import { Requests } from "./requests";

/**
 * Reads what one sender sends on one channel. An empty request_id is IPC; an answer to one of
 * our requests goes to `requests`; any other answer was for someone else and is dropped.
 */
export class PacketReader {
  private readonly assembler: StreamAssembler;

  constructor(
    private readonly requests: () => Requests | undefined,
    private readonly onIpc: (body: Uint8Array) => void,
    private readonly onConfirm: (confirm: Confirm) => void,
    onIpcProgress?: (received: number, total: number) => void,
  ) {
    this.assembler = new StreamAssembler({
      accept: (requestId) => !requestId || this.owns(requestId),
      onProgress: (received, total, requestId) => {
        if (requestId) {
          this.requests()?.progress(requestId, received, total);
        } else {
          onIpcProgress?.(received, total);
        }
      },
      onComplete: (result) => {
        if (result.requestId) {
          this.requests()?.answer(result.requestId, { stream: result });
        } else {
          this.onIpc(result.body);
        }
      },
      // A stream that broke here is asked for again when its request times out.
      onAbort: (_streamId, reason, requestId, byDevice) => {
        if (requestId && byDevice) {
          this.requests()?.fail(requestId, reason);
        }
      },
    });
  }

  receive(packet: Packet): void {
    const body = packet.raw ?? packet.ipc?.payload;
    if (body !== undefined) {
      this.onIpc(body);
    } else if (packet.confirm) {
      this.onConfirm(packet.confirm);
    } else if (packet.response) {
      if (this.owns(packet.requestId)) {
        this.requests()!.answer(packet.requestId, { response: packet.response });
      }
    } else {
      this.assembler.receive(packet);
    }
  }

  reset(): void {
    this.assembler.reset();
  }

  private owns(requestId: string): boolean {
    return Boolean(requestId && this.requests()?.owns(requestId));
  }
}
