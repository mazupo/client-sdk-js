import {
  DeepPartial,
  DeviceState,
  ErrorCode,
  ViewerRequest,
  ViewerResponse,
} from '../proto/cloudflare';
import { DeviceStateName } from '../sfu/types';
import { startTicker } from '../utils/ticker';

/** The worker answers "ping" without waking its Durable Object. */
export const PING_INTERVAL_MS = 15_000;

/** Opens the socket and sends "ping" every 15 s. */
export function openSocket(url: string, token: string): WebSocket {
  const ws = new WebSocket(`${url}?access_token=${encodeURIComponent(token)}`);
  ws.binaryType = 'arraybuffer';
  const stop = startTicker(PING_INTERVAL_MS, () => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send('ping');
    }
  });
  ws.addEventListener('close', stop);
  return ws;
}

type RequestAction = keyof ViewerRequest;

/** Sends ViewerRequest { [action]: message } if the socket is open. */
export function sendRequest<A extends RequestAction>(
  ws: WebSocket | null,
  action: A,
  message?: DeepPartial<NonNullable<ViewerRequest[A]>>,
): void {
  if (ws?.readyState === WebSocket.OPEN) {
    const request = { [action]: message ?? {} } as DeepPartial<ViewerRequest>;
    ws.send(ViewerRequest.encode(ViewerRequest.fromPartial(request)).finish());
  }
}

/** One response, by the field that is set. */
export type ResponseFrame = {
  [A in keyof ViewerResponse]-?: { action: A; message: NonNullable<ViewerResponse[A]> }
}[keyof ViewerResponse];

/** Null for "pong" and for frames it cannot read. */
export function parseResponse(data: unknown): ResponseFrame | null {
  if (typeof data === 'string' || !(data instanceof ArrayBuffer || ArrayBuffer.isView(data))) {
    return null;
  }
  try {
    const bytes = data instanceof ArrayBuffer
      ? new Uint8Array(data)
      : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const decoded = ViewerResponse.decode(bytes);
    const entry = Object.entries(decoded).find(([, value]) => value !== undefined);
    return entry ? ({ action: entry[0], message: entry[1] } as ResponseFrame) : null;
  } catch {
    return null;
  }
}

/** DEVICE_STATE_LIVE -> "live" */
export function stateName(state: DeviceState): DeviceStateName {
  switch (state) {
    case DeviceState.DEVICE_STATE_OFFLINE:
      return 'offline';
    case DeviceState.DEVICE_STATE_SLEEPING:
      return 'sleeping';
    case DeviceState.DEVICE_STATE_WAKING:
      return 'waking';
    case DeviceState.DEVICE_STATE_LIVE:
      return 'live';
    default:
      return 'unknown';
  }
}

/** ERROR_CODE_VIEWER_LIMIT -> "viewer_limit" */
export function errorName(code: ErrorCode): string {
  return (ErrorCode[code] ?? 'unknown').replace('ERROR_CODE_', '').toLowerCase();
}
