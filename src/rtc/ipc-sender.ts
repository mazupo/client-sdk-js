import { Packet } from "../proto/packet";
import { generateRequestId, sendOn, yieldToEventLoop } from "../utils/rtc-tools";
import { ChannelMode, IpcMode, IpcOptions, ipcBody } from "../peer/rtc-peer";

/**
 * At or under this goes flat in `Packet.raw`; a larger body goes as a Stream of chunks this size.
 * The device's `kStreamChunkSize`: each fits a LiveKit data packet.
 */
export const IPC_CHUNK_SIZE = 14 * 1024;

/** Stop queueing at this much outstanding, and resume once the channel is back under the low mark. */
export const SEND_HIGH_WATER = 256 * 1024;
const SEND_LOW_WATER = 64 * 1024;

/** Where IPC goes: a channel, and for LiveKit what wraps each packet. */
export interface IpcWire {
  channel: RTCDataChannel | undefined;
  wrap?: (packet: Uint8Array) => Uint8Array<ArrayBuffer>;
}

/** Longest the chunk loop may hold the main thread before handing it back. */
const SEND_SLICE_MS = 5;

/** Resolves when the channel's queue has drained, or when the channel goes away. */
function drained(channel: RTCDataChannel): Promise<void> {
  return new Promise((resolve) => {
    channel.bufferedAmountLowThreshold = SEND_LOW_WATER;
    const done = () => {
      channel.removeEventListener('bufferedamountlow', done);
      channel.removeEventListener('close', done);
      channel.removeEventListener('error', done);
      resolve();
    };
    channel.addEventListener('bufferedamountlow', done);
    channel.addEventListener('close', done);
    channel.addEventListener('error', done);
  });
}

/** One packet each, so a lost one costs little. */
const RESEND_CHUNK_SIZE = 1000;

export function ipcPackets(binary: Uint8Array, options?: IpcOptions): Packet[] {
  if (binary.length <= RESEND_CHUNK_SIZE || options?.endpoint) {
    return [Packet.create(ipcBody(binary, options))];
  }
  return [...streamPackets(binary, RESEND_CHUNK_SIZE)];
}

function* streamPackets(binary: Uint8Array, chunkSize: number): Iterable<Packet> {
  const streamId = generateRequestId();
  yield Packet.create({ stream: { streamId, header: { totalLength: binary.length, mimeType: 'application/octet-stream' } } });
  for (let offset = 0; offset < binary.length; offset += chunkSize) {
    yield Packet.create({ stream: { streamId, chunk: { offset, data: binary.subarray(offset, offset + chunkSize) } } });
  }
  // The device completes on the trailer, not the byte count, so this is required.
  yield Packet.create({ stream: { streamId, trailer: { reason: '' } } });
}

function sendPacket(wire: IpcWire, packet: Packet): boolean {
  const bytes = Packet.encode(packet).finish();
  return sendOn(wire.channel, wire.wrap ? wire.wrap(bytes) : bytes);
}

/** Too large for this mode, or for an endpoint. */
export function refuses(binary: Uint8Array, mode: IpcMode, options?: IpcOptions): boolean {
  if (binary.length <= IPC_CHUNK_SIZE) {
    return false;
  }
  // One dropped chunk strands the whole body, so an oversized payload is refused on lossy
  // rather than silently mangled.
  if (mode === 'lossy') {
    console.warn(
      `Refusing to send ${binary.length} bytes on the lossy IPC channel; ` +
      `payloads over ${IPC_CHUNK_SIZE} bytes must use 'resend' or 'reliable'.`
    );
    return true;
  }
  if (options?.endpoint) {
    console.warn(
      `Refusing to send ${binary.length} bytes to the '${options.endpoint}' IPC endpoint; ` +
      `payloads over ${IPC_CHUNK_SIZE} bytes are chunked, and a chunked body can only ` +
      `reach the default endpoint.`
    );
    return true;
  }
  return false;
}

/** Chunked sends still going out, by channel. Later IPC on the channel waits for them, so it keeps its order. */
const sending = new WeakMap<RTCDataChannel, Promise<void>>();

/**
 * Sends an IPC payload the way the device reads it: flat up to IPC_CHUNK_SIZE, as a Stream beyond it.
 * False if it cannot go: the channel is not open or takes no more, or it is too large for lossy or for an endpoint.
 */
export function sendIpc(wire: IpcWire, binary: Uint8Array, mode: ChannelMode, options?: IpcOptions): boolean {
  const channel = wire.channel;
  if (channel?.readyState !== 'open') {
    console.warn(`Cannot send on '${channel?.label ?? 'a missing channel'}': channel is not open.`);
    return false;
  }
  if (refuses(binary, mode, options)) {
    return false;
  }

  const flat = binary.length <= IPC_CHUNK_SIZE;
  const ahead = sending.get(channel);
  if (flat && !ahead) {
    return sendPacket(wire, Packet.create(ipcBody(binary, options)));
  }
  // It goes out later, and the app may reuse its buffer meanwhile.
  const copy = binary.slice();
  const send = flat
    ? async () => {
      sendPacket(wire, Packet.create(ipcBody(copy, options)));
    }
    : () => sendChunked(wire, copy);
  const done = (ahead ?? Promise.resolve()).then(send).catch((err) => {
    console.error("IPC stream failed:", err);
  });
  sending.set(channel, done);
  void done.then(() => {
    if (sending.get(channel) === done) {
      sending.delete(channel);
    }
  });
  return true;
}

/**
 * Split an oversized IPC payload into a Stream. Ordered channel only.
 *
 * A large body is both a lot of encoding and a lot of bytes to queue, so the loop hands the
 * main thread back every few milliseconds and waits whenever the channel's buffer is full.
 * Done in one pass it would block rendering and overrun the send buffer, which the browser
 * answers by throwing or tearing the channel down.
 */
async function sendChunked(wire: IpcWire, binary: Uint8Array): Promise<void> {
  const channel = wire.channel;
  if (channel?.readyState !== 'open') {
    console.warn(`Cannot send IPC payload: the '${channel?.label ?? 'IPC'}' channel is not open.`);
    return;
  }

  let deadline = performance.now() + SEND_SLICE_MS;

  for (const packet of streamPackets(binary, IPC_CHUNK_SIZE)) {
    if (channel.bufferedAmount > SEND_HIGH_WATER) {
      await drained(channel);
      deadline = performance.now() + SEND_SLICE_MS;
    } else if (performance.now() >= deadline) {
      await yieldToEventLoop();
      deadline = performance.now() + SEND_SLICE_MS;
    }

    if (channel.readyState !== 'open') {
      console.warn(`IPC stream ${packet.stream!.streamId} abandoned: the channel closed mid-transfer.`);
      return;
    }

    if (!sendPacket(wire, packet)) {
      return;
    }
  }
}
