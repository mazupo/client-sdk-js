import { CameraControlValue } from '../constants/camera-property';
import { GamepadSampler } from '../gamepad/sampler';
import { IpcMode, IpcOptions } from '../peer/rtc-peer';
import { CameraControlId } from '../proto/camera_control';
import { QueryFileResponse, RecordingResponse } from '../proto/packet';
import { DownloadOptions, ListRecordingsOptions } from '../rtc/requests';
import { generateRequestId } from '../utils/rtc-tools';
import { Connection } from './connection';
import { RoomGamepadOptions, SfuRoomOptions } from './types';

/** What a room says about each device. */
export interface SfuRoomDevice {
  deviceId: string;
  /** Its video and audio, once they arrive. */
  stream?: MediaStream;
}

/** What a room says about each viewer. */
export interface SfuRoomViewer {
  viewerId: string;
  /** This viewer. */
  me: boolean;
}

/**
 * A room on an SFU: `LiveKitRoom` and `CloudflareRoom`. It lists who is in the room, sends to one
 * device, and asks one device for snapshots, recordings and files, as `MqttCamera` does.
 */
export abstract class SfuRoom<D extends SfuRoomDevice, V extends SfuRoomViewer> extends Connection {
  /** The devices in the room. Called with the whole list after every change. */
  onDevices?: (devices: D[]) => void;
  /** Who is in the room, this viewer included. Called with the whole list after every change. */
  onViewers?: (viewers: V[]) => void;

  readonly roomId: string;
  readonly viewerId: string;

  protected constructor(options: SfuRoomOptions, defaults: { timeout: number; isMicOn: boolean }) {
    super(options, defaults);
    if (!options.roomId) {
      throw new Error(`${new.target.name} needs a roomId.`);
    }
    this.roomId = options.roomId;
    this.viewerId = options.viewerId?.trim() || generateRequestId();
  }

  /** The devices in the room, as `onDevices` last reported them. */
  abstract get devices(): D[];

  /** The viewers in the room, as `onViewers` last reported them. */
  abstract get viewers(): V[];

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
}
