import { DataPacket_Kind, UserPacket, DataPacket } from '@livekit/protocol';
import {
  ChannelRole,
  IpcMode,
  IpcOptions,
  ipcModeToRole,
  roleInit,
  RtcPeer,
  RtcPeerConfig,
} from "./rtc-peer";
import { sendIpc } from '../rtc/ipc-sender';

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

  /** Sends an encoded Packet on `_reliable`, to `to` only. False if it is not open. */
  send(packet: Uint8Array, to: string[]): boolean {
    return this.sendOn(ChannelRole.Reliable, dataPacket(packet, 'reliable', to));
  }

  sendText = (msg: string, mode: IpcMode = 'reliable') => {
    this.sendData(new TextEncoder().encode(msg), mode);
  }

  sendData = (binary: Uint8Array, mode: IpcMode = 'reliable') => {
    this.sendToEndpoint(binary, mode);
  }

  /**
   * @internal Addressed send, for whatever encodes for a named endpoint. `to` names the
   * participants that get it; everyone in the room does without it.
   */
  sendToEndpoint = (binary: Uint8Array, mode: IpcMode = 'reliable', options?: IpcOptions, to?: string[]) => {
    return sendIpc({ channel: this.channel(ipcModeToRole(mode)), wrap: (packet) => dataPacket(packet, mode, to) }, binary, mode, options);
  }
}

/** One Packet in a LiveKit data packet, to `to` or to everyone. */
function dataPacket(payload: Uint8Array, mode: IpcMode, to?: string[]): Uint8Array<ArrayBuffer> {
  const packet = new DataPacket({
    kind: mode === 'lossy' ? DataPacket_Kind.LOSSY : DataPacket_Kind.RELIABLE,
    destinationIdentities: to ?? [],
    value: {
      case: 'user',
      value: new UserPacket({
        payload,
        topic: 'ipc_topic',
        destinationIdentities: to ?? [],
      })
    }
  });
  return new Uint8Array(packet.toBinary());
}
