# DataChannels

The SDK uses two DataChannels, `_lossy` and `_reliable`. Requests, their answers and IPC messages share them. On an `MqttCamera`, `onDatachannel` reports each one as a `ChannelRole` when it opens.

| Role | Label | SCTP id | Ordered | Delivery | Carries |
| --- | --- | --- | --- | --- | --- |
| `ChannelRole.Lossy` | `_lossy` | 2 | no | may drop | The gamepad, `lossy` messages, requests, and other messages |
| `ChannelRole.Reliable` | `_reliable` | 3 | yes | reliable | Answers, and IPC in `reliable` mode |

## Which connection has which channel

- **[`MqttCamera`](mqtt-camera.md):** both. They are set up out of band, on the fixed SCTP ids above: both sides open them locally, so `ondatachannel` never fires, and the ids must match the device's.
- **[`SfuRoom`](sfu-room.md):** both, with `ipc: true`. The server sets them up. What you send goes only to the devices that you control. A request goes to its device alone, and only you get the answer.

On an `MqttCamera`, `onDatachannel` fires even when the device runs without `--enable-ipc`. It means that the channel is ready on this side, not that anything listens on the other side.

## How a message finds its way

Each request has a `request_id`, and its answer has the same id.

- Your own `request_id`: the answer to your request.
- No `request_id`: an IPC message, for `onMessage`.
- Someone else's `request_id`: dropped.

## After a network drop

Old gamepad input and `lossy` messages are dropped, so control is back at once. The SDK sends requests and other messages again, and the device runs each one once, in order. This needs pi-webrtc 5.1 on the device.

## Large messages

A large message goes in parts. Large answers take turns, so a snapshot that you ask for during a download does not wait for the whole file.

See also [DataChannels in the pi-webrtc docs](https://mazupo.com/docs/pi-webrtc/reference/datachannels).
