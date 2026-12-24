import type { ConnectionOptions } from '../connection/types';

/** `timeout` is `0`: keep trying. */
export interface SfuRoomOptions extends ConnectionOptions {
  /** The server's API URL, e.g. `https://api.mazupo.com/sfu`. */
  apiUrl: string;

  /** A viewer key, from Mazupo Cloud's Connect page. */
  apiKey: string;

  /** The room to join. */
  roomId: string;

  /** Who this viewer is in the room. A random UUID when omitted. */
  viewerId?: string;

  /** Talk with the other viewers: publish the microphone, muted until `toggleMic()`. `true` by default; `false` only listens. */
  microphone?: boolean;

  /** Get the devices' messages, and take control of them. Fixed per connection. */
  ipc?: boolean;

  /**
   * 16 or more random characters kept with `viewerId`; only it can resume this viewer.
   * By default the room keeps one in sessionStorage. Give your own in React Native.
   */
  secret?: string;
}

export type DeviceStateName = 'offline' | 'sleeping' | 'waking' | 'live' | 'unknown';

/** A viewer in a room. */
export interface RoomViewer {
  room: string;
  viewerId: string;
}

/** Someone in the room, as `onViewers` reports them. */
export interface RoomViewerInfo {
  /** Unique in the room, e.g. as the key of a list. On some servers two viewers may share a `viewerId`. */
  id: string;
  viewerId: string;
  /** Joined with `ipc`, so it may take control of devices. */
  ipc: boolean;
  /** Its connection dropped, and it may still come back. */
  away: boolean;
  /** This viewer. */
  me: boolean;
  /** It publishes its microphone. */
  microphone: boolean;
  /** Its microphone is muted. */
  muted: boolean;
  /** Its voice, once it arrives. Never set for this viewer. */
  stream?: MediaStream;
}

export interface RoomControl {
  /** Who controls the device. Unset: nobody. */
  controller?: RoomViewer;
  /** Who is taking over, where the server waits until they are ready. */
  handover?: RoomViewer;
  /** In order. The first one takes over next. */
  waiting: RoomViewer[];
  /** This viewer controls the device. */
  mine: boolean;
  /** This viewer is taking over. */
  takingOver: boolean;
  /** This viewer waits in line. */
  inLine: boolean;
}

/** One device in the room, as this viewer sees it. */
export interface RoomDevice {
  /** The device's `--uid`. */
  deviceId: string;
  state: DeviceStateName;
  /** Track names. Set only while live. */
  tracks: string[];
  /** The device's video and audio once subscribed. A new MediaStream only when its tracks change. Names: `trackName()`. */
  stream?: MediaStream;
  /** Why the device is not playing, e.g. `wake_timeout` or `viewer_limit`. */
  error?: string;
  /** The device is live and takes messages. */
  ipc: boolean;
  control: RoomControl;
  /** This viewer controls the device, and `sendTextTo()` reaches it now. */
  canSend: boolean;
}
