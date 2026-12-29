import type { ConnectionError } from '../connection/types';
import type { ChannelMode, IpcOptions, PeerOptions, RtcPeer } from '../peer/rtc-peer';
import type { Microphone } from '../rtc/microphone';
import type { PacketReader } from '../rtc/packet-reader';
import type { Access } from './api';
import type { RoomDevice, RoomViewerInfo } from './types';

/** A device and a viewer as the session knows them. SfuRoom adds what arrives from them. */
export type SessionDevice = Omit<RoomDevice, 'stream' | 'canSend'>;
export type SessionViewer = Omit<RoomViewerInfo, 'stream'>;

/** A track that arrives, and who sends it: a device, or a viewer by its `id`. */
export interface ReceivedTrack {
  track: MediaStreamTrack;
  from: 'device' | 'viewer';
  id: string;
  name: string;
}

/** One stay in a room through one backend, over any number of connections. SfuRoom owns it. */
export interface RoomSession {
  /** The `kind` of the tokens it takes. */
  readonly kind: string | undefined;

  /** Joins with a new token: at first, and each time after `host.rejoin()`. */
  join(access: Access): void;
  /** Leaves the room. Nothing happens after this. */
  close(): void;

  devices(): SessionDevice[];
  viewers(): SessionViewer[];
  tracks(): ReceivedTrack[];
  peers(): RtcPeer[];

  /** Whether requests and their answers get through now. */
  reachable(): boolean;
  /** Whether a message to the device would reach it now. Only its controller's does. */
  controls(deviceId: string, mode: ChannelMode): boolean;
  send(deviceIds: string[], data: Uint8Array, mode: ChannelMode, options?: IpcOptions): boolean;
  /** Whether the answers of a device this viewer controls can come back. */
  canAnswer(deviceId: string): boolean;
  sendPacket(deviceId: string, packet: Uint8Array<ArrayBuffer>, mode: ChannelMode): boolean;
  /** For `Delivery.viewer`. */
  viewerName(): string;

  /** Whether the device can be asked for control now. If not, SfuRoom asks after a later change. */
  canTake(deviceId: string): boolean;
  takeControl(deviceId: string): void;
  releaseControl(deviceId: string): void;

  /** The browser gave the microphone. */
  publishMicrophone(): void;
  /** Tells the room that this viewer is muted, or not any more. */
  mute(muted: boolean): void;
}

/** What a session takes from SfuRoom, and what it tells it. */
export interface RoomHost {
  readonly roomId: string;
  readonly ipc: boolean;
  /** Names this viewer in every request to the API. */
  readonly secret: string;
  readonly microphone: Microphone;
  peerOptions(): PeerOptions;
  packetReader(deviceId: string): PacketReader;
  /** Asks the API that gave the token. Throws an ApiError. */
  post(path: string, body: object): Promise<any>;

  /** In the room, and the lists are up to date. */
  joined(): void;
  /** The connection dropped, and the session brings it back itself. */
  reconnecting(): void;
  /** The connection is lost: SfuRoom calls join() with a new token after a while. */
  rejoin(): void;
  /** This viewer cannot stay, so the room closes. */
  end(error: ConnectionError): void;
  error(error: ConnectionError): void;

  devicesChanged(): void;
  viewersChanged(): void;
  tracksChanged(): void;
  /** reachable() may have changed. */
  pathChanged(): void;
}
