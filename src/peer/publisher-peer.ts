import { DataPacket_Kind, UserPacket, DataPacket } from '@livekit/protocol';
import {
  ChannelRole,
  ChannelMode,
  IpcOptions,
  roleInit,
  RtcPeer,
  RtcPeerConfig,
} from "./rtc-peer";
import { SEND_HIGH_WATER, sendIpc } from '../rtc/ipc-sender';

export class PublisherPeer extends RtcPeer {

  constructor(config: RtcPeerConfig) {
    super(config);

    // LiveKit opens channels in-band, and on the SFU path the publisher is the side that opens
    // them — so these are created here, not negotiated.
    this.registerChannel(
      ChannelRole.Reliable,
      super.createDataChannel(ChannelRole.Reliable, roleInit(ChannelRole.Reliable))
    );
    this.registerChannel(
      ChannelRole.Lossy,
      super.createDataChannel(ChannelRole.Lossy, roleInit(ChannelRole.Lossy))
    );

    console.debug("PublisherPeer created.");
  }

  /** Adds the microphone. It goes out with the next offer. */
  addMicrophone(track: MediaStreamTrack, stream: MediaStream): void {
    this.peer.addTrack(track, stream);
  }

  send(packet: Uint8Array, mode: ChannelMode, to: string[]): boolean {
    return this.sendOn(mode, dataPacket(packet, mode, to), SEND_HIGH_WATER);
  }

  /** Sends an IPC message to `to` only. False if it did not go. */
  sendToEndpoint(binary: Uint8Array, mode: ChannelMode, options: IpcOptions | undefined, to: string[]): boolean {
    return sendIpc({ channel: this.channel(mode), wrap: (packet) => dataPacket(packet, mode, to) }, binary, mode, options);
  }
}

/** One Packet in a LiveKit data packet. LiveKit sends it to everyone when `to` is empty. */
function dataPacket(payload: Uint8Array, mode: ChannelMode, to: string[]): Uint8Array<ArrayBuffer> {
  const packet = new DataPacket({
    kind: mode === 'lossy' ? DataPacket_Kind.LOSSY : DataPacket_Kind.RELIABLE,
    destinationIdentities: to,
    value: {
      case: 'user',
      value: new UserPacket({
        payload,
        topic: 'ipc_topic',
        destinationIdentities: to,
      })
    }
  });
  return new Uint8Array(packet.toBinary());
}
