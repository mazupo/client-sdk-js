# DataChannels

The SDK uses two DataChannels, `_lossy` and `_reliable`. Requests, their answers and IPC messages share them. On an `MqttCamera`, `onDatachannel` reports each one as a `ChannelRole` when it opens.

| Role | Label | SCTP id | Ordered | Delivery | Carries |
| --- | --- | --- | --- | --- | --- |
| `ChannelRole.Lossy` | `_lossy` | 2 | no | may drop | IPC, like UDP |
| `ChannelRole.Reliable` | `_reliable` | 3 | yes | reliable | Requests, answers and IPC, like TCP |

## Which connection has which channel

- **[`MqttCamera`](mqtt-camera.md):** both. They are set up out of band, on the fixed SCTP ids above: both sides open them locally, so `ondatachannel` never fires, and the ids must match the device's.
- **[`LiveKitRoom`](livekit-room.md):** both. The SFU opens its own channels in band, and every participant's messages share them. A request goes to its device alone, and only you get the answer.
- **[`CloudflareRoom`](cloudflare-room.md):** both, one pair for each device. The worker gives their ids. While you control a device, you also get its `reply` channel, and its answers come there.

On an `MqttCamera`, `onDatachannel` fires even when the device runs without `--enable-ipc`. It means that the channel is ready on this side, not that anything listens on the other side.

## How a message finds its way

Each request has a `request_id`, and its answer has the same id.

- Your own `request_id`: the answer to your request.
- No `request_id`: an IPC message, for `onMessage`.
- Someone else's `request_id`: dropped.

A message over 14 KiB goes in parts of 14 KiB, so each part fits a LiveKit data packet. Large answers take turns, so a snapshot that you ask for during a download does not wait for the whole file.

See also [DataChannels in the pi-webrtc docs](https://mazupo.com/docs/pi-webrtc/reference/datachannels).
