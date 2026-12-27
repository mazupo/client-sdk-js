import { CloudflareSession } from '../cloudflare/session';
import { Connection } from '../connection/connection';
import { RoomGamepadOptions } from '../connection/types';
import { CameraControlValue } from '../constants/camera-property';
import { GamepadSampler } from '../gamepad/sampler';
import { LiveKitSession } from '../livekit/session';
import { IpcMode, IpcOptions, RtcPeer } from '../peer/rtc-peer';
import { CameraControlId } from '../proto/camera_control';
import { QueryFileResponse, RecordingResponse } from '../proto/packet';
import { Microphone } from '../rtc/microphone';
import { DownloadOptions, ListRecordingsOptions, RequestLink } from '../rtc/requests';
import { generateRequestId } from '../utils/rtc-tools';
import { Access, ApiError, postApi } from './api';
import { ReceivedMedia } from './received-media';
import { RoomHost, RoomSession, SessionDevice } from './session';
import { RoomDevice, RoomViewerInfo, SfuRoomOptions } from './types';

/** Where a tab keeps the secret of each viewer id, followed by the id. The name is 4.x's, so a tab keeps its place after an update. */
const SECRET_KEY = '@mazupo/client:cloudflare-secret:';

function backoff(attempt: number): number {
  return Math.min(30_000, 1000 * 2 ** attempt) + Math.random() * 500;
}

/** The secret this tab keeps for an app-chosen viewer id, so a reload resumes. Without sessionStorage, give `secret`. */
function viewerSecret(viewerId: string): string {
  const key = `${SECRET_KEY}${viewerId}`;
  try {
    const kept = globalThis.sessionStorage?.getItem(key);
    if (kept) {
      return kept;
    }
    const secret = generateRequestId();
    globalThis.sessionStorage?.setItem(key, secret);
    return secret;
  } catch {
    return generateRequestId(); // storage blocked
  }
}

/**
 * Watches every device in one room. With `ipc`, it gets the devices' messages, and the viewer in
 * control of a device can send to it, and ask it for snapshots, recordings and files. With
 * `microphone` (the default), viewers talk to each other. It reconnects until `disconnect()`.
 */
export class SfuRoom extends Connection {
  /** The devices in the room. Called with the whole list after every change. */
  onDevices?: (devices: RoomDevice[]) => void;
  /** Who is in the room, this viewer included. Called with the whole list after every change. */
  onViewers?: (viewers: RoomViewerInfo[]) => void;

  readonly roomId: string;
  readonly viewerId: string;

  private readonly apiUrl: string;
  private readonly apiKey: string;
  private readonly ipc: boolean;
  /** Sent with each token request: only it can resume or replace this viewer. */
  private readonly secret: string;
  private readonly microphone: Microphone;
  private readonly host: RoomHost;

  /** From the first token until the room closes. */
  private session?: RoomSession;
  private readonly media = new ReceivedMedia();
  /** Counts the joins. A token that comes for an older one is not used. */
  private joins = 0;
  /** Joins in a row that failed, for the backoff. */
  private attempt = 0;
  private rejoinTimer?: ReturnType<typeof setTimeout>;

  /** takeControl() calls that wait until the device can be asked for. */
  private readonly pendingTakes = new Set<string>();
  /** The devices in the room at the last change, and those this viewer controlled. */
  private present = new Set<string>();
  private controlled = new Set<string>();
  private emitQueued = false;

  constructor(options: SfuRoomOptions) {
    super(options, { timeout: 0, isMicOn: false });
    if (!options.apiUrl || !options.apiKey || !options.roomId) {
      throw new Error('SfuRoom needs apiUrl, apiKey and roomId.');
    }
    this.roomId = options.roomId;
    this.viewerId = options.viewerId?.trim() || generateRequestId();
    this.apiUrl = options.apiUrl;
    this.apiKey = options.apiKey;
    this.ipc = options.ipc ?? false;
    // A random id is not reused after a reload, so its secret is not kept.
    this.secret = options.secret ?? (options.viewerId?.trim() ? viewerSecret(this.viewerId) : generateRequestId());
    if (this.secret.length < 16) {
      throw new Error('SfuRoom needs a secret of at least 16 characters.');
    }
    this.microphone = new Microphone(options.microphone ?? true, this.isMicOn, () => this.session?.publishMicrophone());
    this.host = {
      roomId: this.roomId,
      ipc: this.ipc,
      secret: this.secret,
      microphone: this.microphone,
      peerOptions: () => this.peerOptions(),
      packetReader: (deviceId) => this.packetReader(deviceId),
      post: (path, body) => postApi(this.apiUrl, this.apiKey, path, body),
      joined: () => this.joined(),
      reconnecting: () => this.reconnecting(),
      rejoin: () => this.rejoin(),
      end: (error) => this.fail(error),
      error: (error) => this.emitError(error),
      devicesChanged: () => this.devicesChanged(),
      viewersChanged: () => this.onViewers?.(this.viewers),
      tracksChanged: () => this.tracksChanged(),
      pathChanged: () => this.checkRequestPath(),
    };
  }

  /** The devices in the room, as `onDevices` last reported them. */
  get devices(): RoomDevice[] {
    return (this.session?.devices() ?? []).map((device) => ({
      ...device,
      stream: this.media.devices.get(device.deviceId),
      canSend: this.deliverable('reliable', [device.deviceId]),
    }));
  }

  /** The viewers in the room, as `onViewers` last reported them. */
  get viewers(): RoomViewerInfo[] {
    return (this.session?.viewers() ?? []).map((viewer) => ({ ...viewer, stream: this.media.viewers.get(viewer.id) }));
  }

  /** The name the device gave this track of its `stream`, e.g. `video_track`. */
  trackName(track: MediaStreamTrack): string | undefined {
    return this.media.name(track);
  }

  /** Sends text to one device. False if it cannot reach it now. */
  sendTextTo(deviceId: string, text: string, mode: IpcMode = 'reliable'): boolean {
    return this.sendDataTo(deviceId, new TextEncoder().encode(text), mode);
  }

  /** Sends bytes to one device, or to an IPC endpoint on it with `options`. False if it cannot reach it now. */
  sendDataTo(deviceId: string, data: Uint8Array, mode: IpcMode = 'reliable', options?: IpcOptions): boolean {
    return this.deliver(data, mode, options, [deviceId]);
  }

  /** Whether a message sent to this device right now would reach it. */
  canSendTo(deviceId: string, mode: IpcMode = 'reliable'): boolean {
    return this.deliverable(mode, [deviceId]);
  }

  /** A still image from one device, as a data URL. `quality` is `0` to `100`. */
  snapshot(deviceId: string, quality: number = 30): Promise<string> {
    return this.requests(deviceId).snapshot(quality);
  }

  /** One device's recordings, as `MqttCamera.listRecordings()` lists them. */
  listRecordings(deviceId: string, options?: ListRecordingsOptions): Promise<QueryFileResponse> {
    return this.requests(deviceId).listRecordings(options);
  }

  /** Downloads a recording from one device. `onProgress` reports each part. */
  downloadFile(deviceId: string, path: string, options?: DownloadOptions): Promise<Uint8Array> {
    return this.requests(deviceId).downloadFile(path, options);
  }

  startRecording(deviceId: string): Promise<RecordingResponse> {
    return this.requests(deviceId).startRecording();
  }

  stopRecording(deviceId: string): Promise<RecordingResponse> {
    return this.requests(deviceId).stopRecording();
  }

  /** Sets a camera control on one device. The device does not answer. False if it went nowhere. */
  setCameraControl(deviceId: string, key: CameraControlId, value: CameraControlValue): boolean {
    return this.requests(deviceId).setCameraControl(key, value);
  }

  /** Sends a gamepad where `sendText()` goes, or only to `deviceIds`. Calling again returns the same sampler. */
  override gamepad(options: RoomGamepadOptions = {}): GamepadSampler {
    const { deviceIds, ...rest } = options;
    const sampler = super.gamepad(rest);
    // Before its first reading.
    if ('deviceIds' in options) {
      sampler.sendTo(deviceIds ? [...deviceIds] : undefined);
    }
    return sampler;
  }

  /** Mutes or unmutes this viewer's microphone, and tells the room. */
  override toggleMic(enabled: boolean = !this.isMicOn): void {
    super.toggleMic(enabled);
    this.microphone.turn(enabled);
    this.session?.mute(!enabled);
  }

  /** Controls the device if nobody does, or waits in line. Needs `ipc`. Waits here until the device can be asked for. */
  takeControl = (deviceId: string) => {
    if (!this.ipc) {
      console.warn('takeControl needs an SfuRoom with ipc: true.');
      return;
    }
    if (this.session?.canTake(deviceId)) {
      this.session.takeControl(deviceId);
    } else {
      this.pendingTakes.add(deviceId);
    }
  }

  /** Gives up control, a takeover or a place in line. */
  releaseControl = (deviceId: string) => {
    if (this.pendingTakes.delete(deviceId)) {
      return; // never sent
    }
    this.session?.releaseControl(deviceId);
  }

  /** Joins the room. */
  protected open(): void {
    this.attempt = 0;
    void this.join();
  }

  /** Leaves the room, so the device can sleep if nobody else watches. The lists empty. */
  protected close(): void {
    this.joins++;
    clearTimeout(this.rejoinTimer);
    this.rejoinTimer = undefined;
    const hadViewers = this.viewers.length > 0;
    const session = this.session;
    this.session = undefined;
    session?.close();
    this.microphone.stop();
    this.pendingTakes.clear();
    this.controlled.clear();
    this.tracksChanged();
    this.devicesChanged();
    if (hadViewers) {
      this.onViewers?.([]);
    }
  }

  protected peers(): RtcPeer[] {
    return this.session?.peers() ?? [];
  }

  /** Only the controller may ask a device, once its answers can come back. */
  protected requestLink(deviceId: string): RequestLink {
    return {
      blocked: () => {
        // It waits until the room is back, and this is asked again.
        if (this.status === 'reconnecting' && this.controlled.has(deviceId)) {
          return undefined;
        }
        if (!this.deliverable('reliable', [deviceId])) {
          return { code: 'not_controller', message: `Take control of ${deviceId} first, and wait until it is yours.` };
        }
        if (!this.session!.canAnswer(deviceId)) {
          return { code: 'no_reply', message: `You control ${deviceId}, but its answers cannot reach you: the server may be older than this SDK, or it failed to open the way for them.` };
        }
        return undefined;
      },
      send: (packet) => this.session?.ask(deviceId, packet) ?? false,
    };
  }

  /** Sends to the devices this viewer controls, or only to `deviceIds`. */
  protected deliver(data: Uint8Array, mode: IpcMode, options?: IpcOptions, deviceIds?: string[]): boolean {
    const targets = this.targets(mode, deviceIds);
    if (targets.length === 0) {
      if (deviceIds) {
        console.warn(`Cannot send to ${deviceIds.join(', ')}: this viewer does not control it, or its channel is not open.`);
      }
      return false;
    }
    return this.session!.send(targets, data, mode, options);
  }

  protected deliverable(mode: IpcMode, deviceIds?: string[]): boolean {
    return this.targets(mode, deviceIds).length > 0;
  }

  /** The devices a message would reach. */
  private targets(mode: IpcMode, deviceIds?: string[]): string[] {
    const session = this.session;
    if (!session) {
      return [];
    }
    return (deviceIds ?? session.devices().map((device) => device.deviceId)).filter((deviceId) => session.controls(deviceId, mode));
  }

  private async join(): Promise<void> {
    const join = ++this.joins;
    try {
      const access = await postApi(this.apiUrl, this.apiKey, 'token', {
        viewer_id: this.viewerId,
        room_id: this.roomId,
        can_subscribe: true,
        secret: this.secret,
        ...(this.ipc ? { data_channels: true } : {}),
      });
      if (typeof access?.token !== 'string' || typeof access?.url !== 'string') {
        throw new Error('The token response has no token or url.');
      }
      if (join === this.joins) {
        this.enter(access);
      }
    } catch (error) {
      if (join !== this.joins) {
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof ApiError && error.permanent) {
        // A wrong key or a refused request: asking again gets the same answer.
        this.fail({ code: 'token', message });
        return;
      }
      this.emitError({ code: 'token', message });
      this.rejoin();
    }
  }

  /** Hands the token to its backend's session. */
  private enter(access: Access): void {
    if (this.session?.kind !== access.kind) {
      this.session?.close();
      this.session = undefined;
    }
    this.session ??= this.createSession(access.kind);
    if (!this.session) {
      this.fail({ code: 'unsupported_server', message: 'This server needs a newer version of @mazupo/client.' });
      return;
    }
    this.session.join(access);
  }

  private createSession(kind: string | undefined): RoomSession | undefined {
    switch (kind) {
      case undefined:
        return new CloudflareSession(this.host);
      case 'livekit':
        return new LiveKitSession(this.host);
      default:
        return undefined;
    }
  }

  private joined(): void {
    this.attempt = 0;
    this.setStatus('connected');
    this.checkRequestPath();
  }

  private reconnecting(): void {
    this.setStatus('reconnecting');
    this.checkRequestPath();
  }

  private rejoin(): void {
    if (this.rejoinTimer) {
      return;
    }
    this.reconnecting();
    this.rejoinTimer = setTimeout(() => {
      this.rejoinTimer = undefined;
      void this.join();
    }, backoff(this.attempt++));
  }

  /** Requests wait while the way to the devices is down, and while the room reconnects: control may go with it. */
  private checkRequestPath(): void {
    this.pauseRequests(this.status !== 'connected' || !this.session?.reachable());
  }

  private tracksChanged(): void {
    const changed = this.media.update(this.session?.tracks() ?? []);
    if (changed.viewers) {
      this.onViewers?.(this.viewers);
    }
    for (const [deviceId, stream] of changed.streams) {
      this.onStream?.(stream, deviceId);
    }
    if (changed.devices) {
      this.devicesChanged();
    }
  }

  /** Reports the device list once, after the current burst of changes. */
  private devicesChanged(): void {
    const devices = this.session?.devices() ?? [];
    this.checkControl(devices);
    this.askPending(devices);
    if (this.emitQueued) {
      return;
    }
    this.emitQueued = true;
    void Promise.resolve().then(() => {
      this.emitQueued = false;
      this.onDevices?.(this.devices);
    });
  }

  /** Losing control loses the answers too: the device's requests fail now instead of timing out. */
  private checkControl(devices: SessionDevice[]): void {
    const before = this.controlled;
    this.controlled = new Set(devices.filter(({ control }) => control.mine).map(({ deviceId }) => deviceId));
    for (const deviceId of before) {
      if (!this.controlled.has(deviceId)) {
        this.cancelRequests(deviceId, 'not_controller', `You no longer control ${deviceId}.`);
      }
    }
  }

  /** Asks for the devices that can be asked for by now. One that left the room is not asked for when it comes back. */
  private askPending(devices: SessionDevice[]): void {
    const before = this.present;
    this.present = new Set(devices.map(({ deviceId }) => deviceId));
    for (const deviceId of [...this.pendingTakes]) {
      if (this.session?.canTake(deviceId)) {
        this.pendingTakes.delete(deviceId);
        this.session.takeControl(deviceId);
      } else if (before.has(deviceId) && !this.present.has(deviceId)) {
        this.pendingTakes.delete(deviceId);
      }
    }
  }
}
