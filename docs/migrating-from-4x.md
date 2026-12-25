# Migrating from 4.x to 5.0

5.0 moves every message onto two DataChannels. Snapshots, recordings and files return Promises, and work in rooms too. `CloudflareRoom` is now `SfuRoom`, the only room class: `LiveKitRoom` is gone.

Update the device and the SDK together. Requests from a 5.0 SDK need pi-webrtc 5, and a 4.x SDK gets no answers from a pi-webrtc 5 device. IPC messages still work across versions.

## On the device

- The SFU options have new names: `use-cloudflare`, `api-url`, `api-key` and `cloudflare-room` are now `use-sfu`, `sfu-url`, `sfu-key` and `sfu-room`. In a config file, the old names do nothing.
- One gamepad drives at a time. A program that reads the gamepad socket now gets one `gamepad`, with its `sender`, or `null`. Before, it got `gamepads`, with an entry for each sender. See [Snapshots](https://mazupo.com/docs/pi-webrtc/integrations/gamepad#snapshots).

## CloudflareRoom is now SfuRoom

`SfuRoom` takes the same options, and works the same.

| 4.x | 5.0 |
| --- | --- |
| `new CloudflareRoom(options)` | `new SfuRoom(options)` |
| The type `CloudflareRoomOptions` | `SfuRoomOptions` |
| The type `SfuRoom`, which both rooms shared | The class `SfuRoom` |
| The types `SfuRoomDevice` and `SfuRoomViewer` | `RoomDevice` and `RoomViewerInfo` |
| `viewer.viewerId` as the key of a list | `viewer.id`. Some servers let two viewers have the same `viewerId`. |
| `device.generation` | Gone. A new `stream` tells you that the device streams again. |

## LiveKitRoom is gone

An app no longer connects to a LiveKit server with its key, and neither does pi-webrtc 5. Move to `SfuRoom` and a [Mazupo Cloud room](guides/rooms.md): the server signs each viewer's token.

| 4.x | 5.0 |
| --- | --- |
| `new LiveKitRoom({ url, apiKey, roomId })` | `new SfuRoom({ apiUrl, apiKey, roomId })`, with a viewer key |
| Anyone in the room can send to a device | Pass `ipc: true`, and [take control](reference/sfu-room.md#takecontrol) of the device first |
| `onError` with the code `left` | Gone. `SfuRoom` connects again by itself. |
| `onRoomInfo`, `onQuality`, `onSpeaking` | Gone. |

To keep your LiveKit server for now, stay on pi-webrtc 4 and SDK 4.x: `npm install @mazupo/client@4`.

## Requests return Promises

| 4.x | 5.0 |
| --- | --- |
| `camera.snapshot(quality)`, then `onSnapshot` | `await camera.snapshot(quality)` |
| `camera.fetchVideoList(options)`, then `onVideoListLoaded` | `await camera.listRecordings(options)` |
| `camera.downloadVideoFile(path)`, then `onVideoDownloaded` | `await camera.downloadFile(path)` |
| `camera.startRecording()`, then `onRecording` | `await camera.startRecording()` |
| `camera.stopRecording()`, then `onRecording` | `await camera.stopRecording()` |
| `camera.setCameraControl(key, value)` | The same. A value can have a fraction now, such as `0.1`. It returns `false` if it went nowhere. |

```javascript
// 4.x
camera.onSnapshot = (image) => show(image);
camera.snapshot(100);

// 5.0
show(await camera.snapshot(100));
```

A request that fails rejects with a `RequestError`, which has a `code`, a `message` and the `deviceId`. See [When a request fails](reference/connection.md#when-a-request-fails). 4.x waited forever. 5.0 asks once more, then fails with `timeout`.

## In a room

Rooms have the same methods, with the device first: `room.snapshot('cam-1')`. In an `SfuRoom`, take control of the device first.

## onProgress

`onProgress` is on every connection now. Its last argument is the `deviceId`, not a request id. A file reports once for each part.

## DataChannels

| 4.x | 5.0 |
| --- | --- |
| `ChannelRole.Command`, `ChannelRole.Stream` | Gone. Requests and answers go on `_reliable`. |
| `ChannelRole.Lossy`, `ChannelRole.Reliable` | The same, on SCTP ids 2 and 3. |
| Wait for `ChannelRole.Command` before a request | Wait for `ChannelRole.Reliable`. A request before it opens fails with `not_connected`. |

An IPC message over 14 KiB now goes in parts of 14 KiB on every connection, as the device sends them. Before, only a message over 64 KiB went in parts.

On `lossy`, or to an endpoint, a message over 14 KiB is refused, and `sendText()` or `sendData()` returns `false`. In 4.x the limit was 64 KiB, and they returned `true`.
