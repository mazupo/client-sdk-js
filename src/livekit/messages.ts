// What the self-hosted server tells the viewers of a room, as JSON in LiveKit data packets that name no sender.
// Each message has everything. `identity`: the code name of a device or viewer at LiveKit, which knows no other.

/** The packets' topic. */
export const TOPIC = 'mazupo';

/** A viewer who controls a device, or waits. `room` is not always this one. */
export interface ViewerRef {
  identity: string;
  viewerId: string;
  room: string;
}

export interface RoomMessage {
  room: string;
  /** The connected devices. `controller`: may send to the device now. `waiting`: who is next, the first one first. */
  devices: { deviceId: string; identity: string; controller: ViewerRef | null; waiting: ViewerRef[] }[];
  viewers: { identity: string; viewerId: string; dataChannels: boolean }[];
}
