import { DataPacket } from "@livekit/protocol";
import { Packet } from "../proto/packet";
import { ChannelRole, RtcPeer, RtcPeerConfig } from "./rtc-peer";

export class SubscriberPeer extends RtcPeer {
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

    const dp = DataPacket.fromBinary(new Uint8Array(buffer));
    if (dp.value?.case !== 'user') {
      return;
    }
    const user = dp.value.value;
    this.onPacket?.(role, Packet.decode(user.payload), dp.participantIdentity || user.participantIdentity || undefined);
  }
}
