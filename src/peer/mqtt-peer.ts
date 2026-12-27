import { DisconnectRequest_DisconnectReason, Packet, Request } from "../proto/packet";
import { sendIpc } from "../rtc/ipc-sender";
import { Microphone } from "../rtc/microphone";
import { generateRequestId } from "../utils/rtc-tools";
import {
  ChannelRole,
  IpcMode,
  IpcOptions,
  ipcModeToRole,
  RtcPeer,
  RtcPeerConfig
} from "./rtc-peer";

/** The direct peer to one device over MQTT. */
export class MqttPeer extends RtcPeer {
  private primaryKey?: string;
  private firstCameraClaimed = false;
  private microphone?: Microphone;

  constructor(config: RtcPeerConfig) {
    super(config);

    if (!this.options.datachannelOnly) {
      console.debug("Create MqttPeer with video/audio transceiver.");
      this.peer.addTransceiver("video", { direction: "recvonly" });
      const { sender } = this.peer.addTransceiver("audio", { direction: "sendrecv" });
      // The first offer has the audio line, so a microphone that comes later needs no new one.
      const microphone = new Microphone(true, this.options.isMicOn ?? false, () => {
        sender.replaceTrack(microphone.track ?? null).catch((err) => {
          console.warn("Failed to send the microphone:", err);
        });
      });
      this.microphone = microphone;
      // Without a microphone the call still goes ahead, only without audio from this side.
      microphone.ask().then(() => {
        if (microphone.blocked) {
          console.warn("No microphone, so the device gets no audio from this viewer.");
        }
      });
    }

    // Negotiated out-of-band, so both sides open them locally on matching ids.
    this.createNegotiatedChannel(ChannelRole.Lossy);
    this.createNegotiatedChannel(ChannelRole.Reliable);

    console.debug("MqttPeer is created.");
  }

  protected override getStreamKey(event: RTCTrackEvent): string {
    const streamId = super.getStreamKey(event);

    if (event.track.kind === 'audio') {
      return this.primaryKey ??= streamId;
    }
    if (!this.firstCameraClaimed) {
      this.firstCameraClaimed = true;
      return this.primaryKey ??= streamId;
    }
    return streamId;
  }

  close = () => {
    if (this.isChannelOpen(ChannelRole.Reliable)) {
      const packet = Packet.create({
        requestId: generateRequestId(),
        request: Request.create({ disconnect: { reason: DisconnectRequest_DisconnectReason.CLIENT_INITIATED } })
      });
      this.send(Packet.encode(packet).finish());
    }

    this.microphone?.stop();
    super.close();
    console.debug("MqttPeer is closed.");
  }

  override toggleMic(enabled: boolean): void {
    this.microphone?.turn(enabled);
  }

  /** Apply codec preferences to every video transceiver before each description. */
  protected override prepareNegotiation(): void {
    this.peer.getTransceivers()
      .filter((transceiver) =>
        transceiver.receiver.track?.kind === "video" && transceiver.currentDirection !== "stopped")
      .forEach((transceiver) => this.preferCodec(transceiver));
  }

  private isCodec(entry: { mimeType: string }, name: string): boolean {
    return entry.mimeType.split("/")[1]?.toUpperCase() === name.toUpperCase();
  }

  /** Restrict the video m-line to the selected codec before generating the description. */
  private preferCodec(transceiver: RTCRtpTransceiver): void {
    const codec = this.options.codec;
    if (!codec) {
      return;
    }

    const capabilities = RTCRtpReceiver.getCapabilities("video");
    if (!capabilities) {
      console.warn("Cannot read video capabilities; leaving the codec preference alone.");
      return;
    }

    // Keep RTX, RED, and ULPFEC alongside the selected codec.
    const wanted = capabilities.codecs.filter((entry) =>
      this.isCodec(entry, codec) || this.isCodec(entry, "RTX")
      || this.isCodec(entry, "RED") || this.isCodec(entry, "ULPFEC"));

    if (!wanted.some((entry) => this.isCodec(entry, codec))) {
      console.warn(`This browser cannot receive ${codec}; leaving the codec preference alone.`);
      return;
    }

    // Don't select a codec the remote isn't sending.
    const offered = transceiver.receiver.getParameters?.()?.codecs ?? [];
    if (offered.length > 0 && !offered.some((entry) => this.isCodec(entry, codec))) {
      console.debug(`The remote is not sending ${codec} here; leaving the codec preference alone.`);
      return;
    }

    try {
      transceiver.setCodecPreferences(wanted);
    } catch (err) {
      // Never let a codec preference take the whole negotiation down with it.
      console.warn("Failed to set the codec preference:", err);
    }
  }

  /** Sends an encoded Packet on `_reliable`. False if it is not open. */
  send(packet: Uint8Array<ArrayBuffer>): boolean {
    return this.sendOn(ChannelRole.Reliable, packet);
  }

  /** @internal Addressed send, for whatever encodes for a named endpoint. */
  sendToEndpoint = (binary: Uint8Array, mode: IpcMode = 'reliable', options?: IpcOptions) => {
    return sendIpc({ channel: this.channel(ipcModeToRole(mode)) }, binary, mode, options);
  }
}
