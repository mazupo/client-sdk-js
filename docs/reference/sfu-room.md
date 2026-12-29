# SfuRoom

`SfuRoom` watches every device in one room. A server forwards the video, so a device uploads one copy, no matter how many people watch. See the [Rooms guide](../guides/rooms.md) for examples.

It is a [connection](connection.md).

```javascript
import { SfuRoom } from '@mazupo/client';

const room = new SfuRoom({ apiUrl, apiKey, roomId });
room.onDevices = (devices) => { /* ... */ };
room.connect();
```

## Options

Next to the [options of every connection](connection.md#options).

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| apiUrl | `string` | | **Required.** The server's API URL. For Mazupo Cloud: `https://api.mazupo.com/sfu`. |
| apiKey | `string` | | **Required.** A viewer key, from the Connect page of Mazupo Cloud. |
| roomId | `string` | | **Required.** The room to watch. |
| viewerId | `string` | random UUID | Your name in the room, such as `Richard Tai`: 1 to 64 letters (any language), digits, spaces, `.`, `_` or `-`. Pass the same one after a reload, and you come back as the same viewer. |
| ipc | `boolean` | `false` | Get the devices' messages, and take control of them. |
| microphone | `boolean` | `true` | Talk with the other viewers. The browser asks for the microphone when you connect, and you start muted. `false` only listens. See [Voice](#voice). |
| secret | `string` | random | 16 or more random characters, kept with `viewerId`. Only it can resume this viewer. By default the room keeps it in `sessionStorage`. Give it yourself in React Native. |
| timeout | `number` | `0` | The room keeps trying until you call `disconnect()`, unless the server refuses the key. |

## Status

`connected` means that you are in the room. The devices' video comes after that, as each device wakes. If the connection drops, the room is `reconnecting` until it is back.

## Devices and viewers

### onDevices

`= (devices: RoomDevice[]) => {}`

Called with the whole list of devices after every change. See [RoomDevice](#roomdevice).

### onViewers

`= (viewers: RoomViewerInfo[]) => {}`

Called with everyone in the room, you included, after every change. See [RoomViewerInfo](#roomviewerinfo).

### devices, viewers

`.devices: RoomDevice[]`, `.viewers: RoomViewerInfo[]`

The current lists, the same as the last `onDevices` and `onViewers`.

### roomId, viewerId

`.roomId: string`, `.viewerId: string`

The room, and who you are in it.

## Messages and control

Only the viewer that controls a device can send to it. Others wait in line.

- `sendText()` goes to every device that you control.
- `sendTextTo(deviceId)` goes to that device, if you control it.
- `canSend()` and `canSendTo(deviceId)` tell whether a message would get there now.
- `gamepad()` goes to every device that you control, or only to `deviceIds`.

`onMessage(data, deviceId)` gets the messages of every device in the room. All of this needs `ipc: true`.

### takeControl

`.takeControl(deviceId: string)`

Takes control of the device, or waits in line. Needs `ipc: true`. You can lose control when your connection drops or the page reloads: `control.mine` tells, and you can take it again. Once you control it, you can also send [requests](connection.md#requests), such as `snapshot(deviceId)`. Only you get the answers.

### releaseControl

`.releaseControl(deviceId: string)`

Gives up control or your place in line.

### sendTextTo

`.sendTextTo(deviceId: string, text: string, mode?: 'resend' | 'lossy' | 'reliable'): boolean`

Sends text to one device. Returns `false` if it cannot reach the device now.

### sendDataTo

`.sendDataTo(deviceId: string, data: Uint8Array, mode?: 'resend' | 'lossy' | 'reliable'): boolean`

The same as `sendTextTo`, for bytes.

### canSendTo

`.canSendTo(deviceId: string, mode?: 'resend' | 'lossy' | 'reliable'): boolean`

Whether a message to this device would reach it right now, and what it sends back would reach you.

### gamepad

`.gamepad(options?: RoomGamepadOptions): GamepadSampler`

The same as [gamepad of every connection](connection.md#gamepad), with one more option: `deviceIds` sends only to those devices. Call `gamepad({ deviceIds })` again to change them. Without `deviceIds`, the gamepad goes to every device that you control.

## Voice

With `microphone` (the default), the room publishes your microphone and pulls every other viewer's. You start muted.

- `toggleMic()` mutes or unmutes you. The others see it: `muted` in their `viewers`.
- Each other viewer's voice is the `stream` of its `RoomViewerInfo`. Play it in an `<audio>` element.
- `toggleSpeaker(false)` silences everyone, devices included.
- The room's devices play your voice too, unless they run with `--no-audio`.
- Without a microphone, or if the user says no, you only listen. The console says why, as a debug message.
- A room can have a limit, such as 10 microphones. Past that, `onError` gets `microphone_limit`, and you only listen.

## Track names

### trackName

`.trackName(track: MediaStreamTrack): string | undefined`

The name the device gave a track of its `stream`, such as `video_track`. For any other track, it gives `undefined`.

If only a name changes, `onDevices` is called, and the `stream` stays the same.

## onError

Next to the [codes of every connection](connection.md#onerror):

| Code | Meaning |
| --- | --- |
| `token` | The server did not let you in. With a wrong `apiKey`, the room closes. Otherwise it tries again. |
| `replaced` | A copy of this tab took over. The room closes. |
| `viewer_id_in_use` | Someone else in the room uses this `viewerId`. The room closes. |
| `microphone_limit` | The room already has the most microphones. You only listen. |
| `control` | `takeControl()` or `releaseControl()` did not reach the server. Try again. `deviceId` says for which device. |
| `unsupported_server` | The server needs a newer version of this SDK. The room closes. |

The server can add its own codes, such as `not_controller`.

## RoomDevice

| Field | Type | Description |
| --- | --- | --- |
| deviceId | `string` | The device's `--uid`. |
| state | `string` | `offline`, `sleeping`, `waking` or `live`. |
| tracks | `string[]` | The names of the device's tracks. Set only while `live`. |
| stream | `MediaStream` | The device's video and audio. Set soon after the device is `live`. A new stream comes only when the tracks change. [trackName](#trackname) gives each track's name. |
| error | `string` | Why the device does not play, such as `wake_timeout` or `viewer_limit`. |
| ipc | `boolean` | The device streams, and takes messages. |
| control | `RoomControl` | Who controls the device. See below. |
| canSend | `boolean` | You control the device and its `_reliable` channel is open. |

Each `state`:

- `offline`: the device is not connected.
- `sleeping`: the device is connected, and nobody watches it.
- `waking`: the device is starting to stream.
- `live`: the device streams. Its `stream` comes soon after.

`RoomControl`:

| Field | Type | Description |
| --- | --- | --- |
| controller | `RoomViewer` | The viewer who controls the device. Not set when nobody does. |
| handover | `RoomViewer` | The viewer who is taking over. Some servers skip this step. |
| waiting | `RoomViewer[]` | The viewers in line, in order. |
| mine | `boolean` | You control the device. |
| takingOver | `boolean` | You are taking over. |
| inLine | `boolean` | You wait in line. |

## RoomViewerInfo

| Field | Type | Description |
| --- | --- | --- |
| id | `string` | Unique in the room. Use it as the key of a list. |
| viewerId | `string` | The viewer's `viewerId`. It may have spaces and letters in any language. On some servers, two viewers may have the same one. |
| ipc | `boolean` | The viewer joined with `ipc: true`, so it can control devices. |
| away | `boolean` | The viewer's connection dropped. It may still come back. |
| me | `boolean` | This is you. |
| microphone | `boolean` | The viewer publishes its microphone. |
| muted | `boolean` | Its microphone is muted. |
| stream | `MediaStream` | Its voice, once it arrives. Never set for you. |

To see what a viewer controls, look at `control` of each device.

A `RoomViewer` is `{ room, viewerId }`. A viewer in another room can control the same device, because a device can join up to 4 rooms.
