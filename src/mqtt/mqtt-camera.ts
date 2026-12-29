import { Connection, Wire } from '../connection/connection';
import { DEFAULT } from '../constants';
import { CameraControlValue } from '../constants/camera-property';
import { MqttPeer } from '../peer/mqtt-peer';
import { ChannelMode, ChannelRole, IpcOptions, RtcPeer } from '../peer/rtc-peer';
import { CameraControlId } from '../proto/camera_control';
import { QueryFileResponse, RecordingResponse } from '../proto/packet';
import { PacketReader } from '../rtc/packet-reader';
import { DownloadOptions, ListRecordingsOptions } from '../rtc/requests';
import { MqttClient } from '../signaling/mqtt-client';
import { withMaxBitrate } from '../utils/rtc-tools';
import { MqttCameraOptions } from './types';

/**
 * One device over MQTT, peer to peer. It also takes snapshots, records and sets camera controls.
 * Each request returns a Promise that fails with a `RequestError`.
 */
export class MqttCamera extends Connection {
  /** A data channel opened. */
  onDatachannel?: (role: ChannelRole) => void;

  readonly deviceId: string;
  private readonly options: MqttCameraOptions;
  private client?: MqttClient;
  private peer?: MqttPeer;
  /** By ChannelRole. */
  private readers: PacketReader[] = [];

  constructor(options: MqttCameraOptions) {
    super(options, { timeout: DEFAULT.SIGNALING_TIMEOUT, isMicOn: true });
    if (!options.deviceId || !options.host) {
      throw new Error('MqttCamera needs deviceId and host.');
    }
    this.deviceId = options.deviceId;
    this.options = { ...options };
    const kbps = this.options.maxBitrate;
    if (kbps !== undefined && (!Number.isFinite(kbps) || kbps <= 0)) {
      console.warn(`Ignoring a maxBitrate of ${kbps}: it has to be a positive number of kbps.`);
      this.options.maxBitrate = undefined;
    }
  }

  /** A still image, as a data URL. `quality` is `0` to `100`. */
  snapshot(quality: number = 30): Promise<string> {
    return this.requests(this.deviceId).snapshot(quality);
  }

  /**
   * Lists recordings.
   * - Without options: the latest recording.
   * - `param` a file name: up to 8 recordings before that file.
   * - `param` a date: the recording closest to that time.
   * - `mode`: only recordings of that video mode.
   */
  listRecordings(options?: ListRecordingsOptions): Promise<QueryFileResponse> {
    return this.requests(this.deviceId).listRecordings(options);
  }

  /** Downloads a recording. `onProgress` reports each part. */
  downloadFile(path: string, options?: DownloadOptions): Promise<Uint8Array> {
    return this.requests(this.deviceId).downloadFile(path, options);
  }

  startRecording(): Promise<RecordingResponse> {
    return this.requests(this.deviceId).startRecording();
  }

  stopRecording(): Promise<RecordingResponse> {
    return this.requests(this.deviceId).stopRecording();
  }

  /** Sets a camera control, such as focus or exposure. The device does not answer. False if it went nowhere. */
  setCameraControl(key: CameraControlId, value: CameraControlValue): boolean {
    return this.requests(this.deviceId).setCameraControl(key, value);
  }

  protected open(): void {
    const options = this.options;
    const client = new MqttClient({
      deviceId: options.deviceId,
      host: options.host,
      port: options.port,
      path: options.path ?? '/mqtt',
      protocol: options.protocol ?? 'wss',
      username: options.username,
      password: options.password,
    });
    this.client = client;

    const peer = new MqttPeer({
      options: { ...this.peerOptions(), codec: options.codec, datachannelOnly: options.datachannelOnly },
      iceServers: this.iceServers(),
      iceCandidatePoolSize: 10,
      bundlePolicy: 'max-bundle',
      rtcpMuxPolicy: 'require',
    });
    this.peer = peer;

    this.readers = [ChannelRole.Lossy, ChannelRole.Reliable].map(() => this.packetReader(this.deviceId));

    peer.onStream = (stream, id) => this.onStream?.(stream, id);
    peer.onIceCandidate = (ice) => client.send('ice', JSON.stringify(ice.candidate));
    peer.onConnectionStateChange = (state) => this.onPeerState(state);
    peer.onReconnectFailed = () => this.fail({ code: 'reconnect_failed', message: 'The connection to the device dropped and could not be restored.' });
    peer.onDatachannel = (role) => this.onDatachannel?.(role);
    peer.onPacket = (role, packet) => this.readers[role]?.receive(packet);
    peer.onOffer = (offer) => client.send('offer', JSON.stringify(this.capBitrate(offer)));

    client.onIceCandidate = (ice) => peer.addIceCandidate(ice);
    client.onAnswer = (sdp) => {
      if (peer.isNewRemote(sdp)) {
        this.reopen();
        return;
      }
      // An answer does not say which offer it is for: after an ICE restart, a late one can be left over.
      peer.setRemoteDescription(sdp).catch((err) => console.warn('Ignored an answer from the device:', err));
    };
    client.onOffer = (sdp) => {
      peer.answerOffer(sdp, (answer) => client.send('answer', JSON.stringify(this.capBitrate(answer))))
        .catch((err) => console.warn('Failed to answer an offer from the device:', err));
    };
    client.onError = (err) => this.emitError({ code: 'signaling', message: err.message });
    client.onConnect = () => {
      if (peer.connectionState === 'new') {
        peer.createOffer();
      } else {
        peer.notifySignalingReconnected();
      }
    };
    client.connect();
  }

  protected close(): void {
    this.readers.forEach((reader) => reader.reset());
    this.readers = [];
    this.peer?.close();
    this.peer = undefined;
    this.client?.disconnect();
    this.client = undefined;
  }

  /** The device restarted. On the old peer, a message sent now could close its channel for good. */
  private reopen(): void {
    this.pauseRequests(true);
    this.setStatus('reconnecting');
    this.close();
    this.startTimeout();
    this.open();
  }

  protected peers(): RtcPeer[] {
    return this.peer ? [this.peer] : [];
  }

  protected targets(mode: ChannelMode): string[] {
    return this.peer?.canSend(mode) ? [this.deviceId] : [];
  }

  protected deliver(_deviceIds: string[], data: Uint8Array, mode: ChannelMode, options?: IpcOptions): boolean {
    return this.peer?.sendToEndpoint(data, mode, options) ?? false;
  }

  protected wire(): Wire {
    return {
      blocked: () => (this.peer?.canSend('reliable') ? undefined : { code: 'not_connected', message: `${this.deviceId} is not connected.` }),
      send: (packet, mode) => this.peer?.send(packet, mode) ?? false,
      viewer: () => '',
    };
  }

  private onPeerState(state: RTCPeerConnectionState): void {
    this.pauseRequests(state !== 'connected');
    if (state === 'connected') {
      this.openLine(this.deviceId);
      this.setStatus('connected');
    } else if ((state === 'disconnected' || state === 'failed') && this.status === 'connected') {
      // The peer restarts ICE on its own; onReconnectFailed says when it gives up.
      this.setStatus('reconnecting');
    }
  }

  /**
   * The description to send the device, with `maxBitrate` written into it. Applied to answers
   * too: a device that renegotiates would otherwise read an uncapped answer and lift the cap.
   */
  private capBitrate(description: RTCSessionDescriptionInit): RTCSessionDescriptionInit {
    const kbps = this.options.maxBitrate;
    if (!kbps || !description.sdp) {
      return description;
    }
    return { ...description, sdp: withMaxBitrate(description.sdp, kbps) };
  }

  private iceServers(): RTCIceServer[] {
    const { stunUrls, turnUrls, turnUsername, turnPassword } = this.options;
    const servers: RTCIceServer[] = [];
    if (stunUrls && stunUrls.length > 0) {
      servers.push({ urls: stunUrls });
    }
    if (turnUrls && turnUsername && turnPassword) {
      servers.push({ urls: turnUrls, username: turnUsername, credential: turnPassword });
    }
    return servers;
  }
}
