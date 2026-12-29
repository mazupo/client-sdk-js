# Connection

Every class of this SDK is a connection. Everything on this page works the same on all of them. Each class adds its own options, events and methods:

- [SfuRoom](sfu-room.md): a room of devices and viewers.
- [MqttCamera](mqtt-camera.md): one device, peer to peer, through an MQTT broker.

```javascript
camera.onStatus = (status) => console.log(status);
camera.onStream = (stream) => { video.srcObject = stream; };
camera.connect();

// Later:
camera.sendText('hello');
camera.disconnect();
```

## Options

Every connection takes these, next to its own options.

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| timeout | `number` | `10000`, or `0` for `SfuRoom` | How long `connect()` waits to be `connected`, in milliseconds. Then it gives up with the error `timeout`. `0` waits forever. |
| isMicOn | `boolean` | `true`, or `false` in a room | Whether your microphone starts unmuted, where the connection sends one. |
| isSpeakerOn | `boolean` | `true` | Whether the audio that you receive plays. |
| jitterBufferTarget | `number` | | How many milliseconds of media the receive buffer should hold (`0` to `4000`). See [setJitterBufferTarget](#setjitterbuffertarget). |

## Events

### onStatus

`= (status: ConnectionStatus) => {}`

| Status | Meaning |
| --- | --- |
| `connecting` | After `connect()`, until the connection is up. |
| `connected` | You are in the room. With `MqttCamera`: the WebRTC connection is up. |
| `reconnecting` | The connection dropped. It tries again by itself. |
| `closed` | Before `connect()`, after `disconnect()`, or after it gave up. `onError` says why it gave up. |

### onError

`= (error: ConnectionError) => {}`

`error` is `{ code, message, deviceId? }`. `code` is in lower case:

| Code | Meaning |
| --- | --- |
| `timeout` | Not `connected` within `timeout`. The connection closes. |
| `reconnect_failed` | The connection dropped and did not come back. The connection closes. |
| `not_delivered` | The device may not have got some messages, for example because you lost control of it. |
| `signaling` | `MqttCamera`: the broker refused something, such as the topic subscription. |
| `token`, `replaced`, `control` and more | `SfuRoom`. See [onError there](sfu-room.md#onerror). |

### onStream

`= (stream: MediaStream, id: string) => {}`

Called when a device's video and audio arrive, and when they change. In a room, `id` is the device's id. Over MQTT, `id` is the stream's id: a device can send more than one camera.

### onMessage

`= (data: Uint8Array, deviceId: string) => {}`

Called when an IPC message arrives from a device. See [IPC messages](../guides/ipc-messages.md).

### onProgress

`= (received: number, total: number, type: RequestType, deviceId: string) => {}`

Called while a snapshot, a list of recordings, a file or a large IPC message arrives, with the bytes so far and the total. A file reports once for each part, with the bytes of the whole file.

## Methods

### connect

`.connect()`

Starts to connect. A closed connection can connect again.

### disconnect

`.disconnect()`

Closes the connection. In a room, a device stops streaming when nobody else watches it. The gamepad stops sending; call [gamepad](#gamepad) to start it again.

### status

`.status: ConnectionStatus`

The current status, the same as the last `onStatus`.

### sendText

`.sendText(text: string, mode?: 'resend' | 'lossy' | 'reliable'): boolean`

Sends text to the device's IPC socket. In a room, it goes to every device you can send to. Returns `false` if it went nowhere.

`mode` says how it goes:

| Mode | What it does |
| --- | --- |
| `resend` (the default) | Sends the message on `_lossy` until the device confirms it. It arrives once and in order. |
| `lossy` | Sends the message once. It may not arrive. At most 14 KiB. |
| `reliable` | Sends the message on `_reliable`. If the network drops just then, the gamepad can stop for seconds. |

`resend` needs pi-webrtc 5.1 on the device. With an older one, it works like `reliable`.

### sendData

`.sendData(data: Uint8Array, mode?: 'resend' | 'lossy' | 'reliable'): boolean`

The same as `sendText`, for bytes.

### canSend

`.canSend(mode?: 'resend' | 'lossy' | 'reliable'): boolean`

Whether `sendText()` would reach a device right now, and what the device sends back would reach you.

### gamepad

`.gamepad(options?: GamepadOptions): GamepadSampler`

Sends a gamepad to the device, 60 times a second by default. Call it before or after `connect()`. See [Gamepad](gamepad.md).

### toggleMic

`.toggleMic(enabled?: boolean)`

Mutes or unmutes your microphone. With an argument, it sets that state. Without one, it switches it. `isMicOn` tells the current state.

### toggleSpeaker

`.toggleSpeaker(enabled?: boolean)`

Plays or silences all the audio that you receive. With an argument, it sets that state. Without one, it switches it. `isSpeakerOn` tells the current state.

### getStats

`.getStats(selector?: MediaStreamTrack | null): Promise<RTCStatsReport> | undefined`

The browser's stats for the receiving connection. `inbound-rtp` shows the jitter buffer, the freezes and the packet loss. Returns `undefined` before a connection exists.

### setJitterBufferTarget

`.setJitterBufferTarget(target: number | null)`

How many milliseconds the receive buffer should hold, from `0` to `4000`. Less means less delay, but more freezes. `null` lets the browser decide.

It is a hint: the browser moves toward it slowly, so read the real delay with [getStats](#getstats). It needs Chrome 124, Firefox 115 or Safari 27.

### getJitterBufferTarget

`.getJitterBufferTarget(): number | null | undefined`

The target that you asked for, not the one the browser reached. `undefined` means that you have not asked for one.

## Requests

Every connection can ask a device for a snapshot, its recordings and its files, and to start or stop recording. Each request returns a Promise. In a room, give the device first.

```javascript
const image = await camera.snapshot(80);
const file = await room.downloadFile('cam-1', '/home/pi/video/20261220_103000.mp4');
```

| `MqttCamera` | In a room | Resolves with |
| --- | --- | --- |
| `snapshot(quality?)` | `snapshot(deviceId, quality?)` | The image, as a data URL |
| `listRecordings(options?)` | `listRecordings(deviceId, options?)` | `QueryFileResponse` |
| `downloadFile(path, options?)` | `downloadFile(deviceId, path, options?)` | The file, as a `Uint8Array` |
| `startRecording()` | `startRecording(deviceId)` | `RecordingResponse` |
| `stopRecording()` | `stopRecording(deviceId)` | `RecordingResponse` |
| `setCameraControl(key, value)` | `setCameraControl(deviceId, key, value)` | Nothing: it returns `false` at once if it went nowhere. |

Who can ask:

- `MqttCamera`: once it is connected.
- `SfuRoom`: only the viewer that controls the device. See [takeControl](sfu-room.md#takecontrol).

In a room, the request goes to that device alone, and only you get the answer.

### snapshot

A still image. `quality` is the JPEG quality, from `0` to `100`. The default is `30`.

### listRecordings

`options?: { param?: string | Date, mode?: VideoMode }`

- With no options, the newest recording.
- With a file name as `param`, up to 8 recordings older than that file.
- With a `Date` as `param`, the recording closest to that time.
- `mode` picks the set of files, as a `VideoMode`.

### downloadFile

A recorded file. It comes in parts of 16 KiB, and `onProgress` reports each part. More parts go at once while they come quickly, and fewer when they start to queue on the network, so video and IPC stay quick. If the connection drops, a part that was lost is asked for again once it is back.

`options?: { maxBitrate?: number }`

- `maxBitrate`: the most the download may take, in kbps. No limit by default. Set one to leave more room for video, for example on a busy 2.4 GHz Wi-Fi.

```javascript
const file = await camera.downloadFile(path, { maxBitrate: 2000 }); // at most 2 Mbit/s
```

### startRecording, stopRecording

The device must run with `--record-mode=on-demand` or `both`. The answer has `isRecording` and the `filepath` of the file. A recording stops when you call `stopRecording()`, or when you leave. In an `SfuRoom`, it also stops when you give up control.

### setCameraControl

Changes a camera control, such as brightness or white balance. See [Camera controls](../guides/camera-controls.md).

### When a request fails

The Promise fails with a `RequestError`. It has a `code`, a `message` and the `deviceId`. While the connection is down, requests wait: none times out, and new ones go out when it is back.

| Code | Meaning |
| --- | --- |
| `timeout` | Nothing came for 10 seconds (15 for a part of a file), even after asking again once. The device and the SDK must both be v5. |
| `busy` | The device has too much to send. Try again later. A download waits and asks again by itself. |
| `not_found` | The file is not in the device's recording folders. |
| `file_changed` | The file changed while it downloaded. Download it again. |
| `no_snapshot` | The device has no picture yet. |
| `no_recorder` | The device runs without `--record-mode=on-demand`. |
| `not_connected` | `MqttCamera`: not connected. |
| `unknown` | The device restarted before it answered. Check if it did what you asked. |
| `not_controller` | `SfuRoom`: you do not control the device, or you lost control while it answered. |
| `no_reply` | `SfuRoom`: you control the device, but its answers cannot reach you. The server may be older than this SDK. IPC still works. |
| `closed` | The connection closed before the answer came. |
