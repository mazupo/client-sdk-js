import { DataPacket } from "@livekit/protocol";
import { Packet } from "../proto/packet";
import { ChannelRole, RtcPeer, RtcPeerConfig } from "./rtc-peer";

export class SubscriberPeer extends RtcPeer {
  /** Data from the server itself, not from anyone in the room. */
  onServerData?: (topic: string | undefined, payload: Uint8Array) => void;

  constructor(config: RtcPeerConfig) {
    super(config);
    console.debug("SubscriberPeer created.");
  }

  /** LiveKit names a stream `<participantSid>|<trackSid>`, so a participant is one stream. */
  protected override getStreamKey(event: RTCTrackEvent): string {
    const [sid] = (event.streams[0]?.id ?? '').split('|');
    return sid || super.getStreamKey(event);
  }

  override async onDataChannelMessage(role: ChannelRole, event: MessageEvent): Promise<void> {
    let buffer: ArrayBuffer;
    if (event.data instanceof ArrayBuffer) {
      buffer = event.data;
    } else if (event.data instanceof Blob) {
      buffer = await event.data.arrayBuffer();
    } else {
      console.error('unsupported data type', event.data);
      return;
    }

    try {
      this.receive(role, DataPacket.fromBinary(new Uint8Array(buffer)));
    } catch (err) {
      console.warn('An unreadable data packet =>', err);
    }
  }

  private receive(role: ChannelRole, dp: DataPacket): void {
    if (dp.value?.case !== 'user') {
      return;
    }
    const user = dp.value.value;
    const from = dp.participantIdentity || user.participantIdentity || undefined;
    if (!from && this.onServerData) {
      this.onServerData(user.topic, user.payload);
      return;
    }
    this.onPacket?.(role, Packet.decode(user.payload), from);
  }
}
