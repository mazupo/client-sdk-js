# Migrating from 4.x to 5.0

5.0 moves every message onto two DataChannels. Snapshots, recordings and files return Promises, and work in rooms too.

Update the device and the SDK together. Requests from a 5.0 SDK need pi-webrtc 5, and a 4.x SDK gets no answers from a pi-webrtc 5 device. IPC messages still work across versions.

## Requests return Promises

| 4.x | 5.0 |
| --- | --- |
| `camera.snapshot(quality)`, then `onSnapshot` | `await camera.snapshot(quality)` |
| `camera.fetchVideoList(options)`, then `onVideoListLoaded` | `await camera.listRecordings(options)` |
| `camera.downloadVideoFile(path)`, then `onVideoDownloaded` | `await camera.downloadFile(path)` |
| `camera.startRecording()`, then `onRecording` | `await camera.startRecording()` |
| `camera.stopRecording()`, then `onRecording` | `await camera.stopRecording()` |
| `camera.setCameraControl(key, value)` | The same. It returns `false` if it went nowhere. |

```javascript
// 4.x
camera.onSnapshot = (image) => show(image);
camera.snapshot(100);

// 5.0
show(await camera.snapshot(100));
```

A request that fails rejects with a `RequestError`, which has a `code`, a `message` and the `deviceId`. See [When a request fails](reference/connection.md#when-a-request-fails). 4.x waited forever. 5.0 asks once more, then fails with `timeout`.

## In a room

`LiveKitRoom` and `CloudflareRoom` have the same methods, with the device first: `room.snapshot('cam-1')`. In a `CloudflareRoom`, take control of the device first.

In a `LiveKitRoom`, `canSend()` and `canSendTo()` turn `true` a little later now: once what the device sends back can reach you too. LiveKit drops it before that.

## onProgress

`onProgress` is on every connection now. Its last argument is the `deviceId`, not a request id. A file reports once for each part.

## DataChannels

| 4.x | 5.0 |
| --- | --- |
| `ChannelRole.Command`, `ChannelRole.Stream` | Gone. Requests and answers go on `_reliable`. |
| `ChannelRole.Lossy`, `ChannelRole.Reliable` | The same, on SCTP ids 2 and 3. |
| Wait for `ChannelRole.Command` before a request | Wait for `ChannelRole.Reliable`. A request before it opens fails with `not_connected`. |

An IPC message over 14 KiB now goes in parts of 14 KiB on every connection, as the device sends them. Before, only a message over 64 KiB went in parts, and never over LiveKit, which drops a message over 15 KiB.

On `lossy`, or to an endpoint, a message over 14 KiB is refused, and `sendText()` or `sendData()` returns `false`. In 4.x the limit was 64 KiB, and they returned `true`.
