# Guides

Short, complete examples for each task. New here? See the [Quick Start](../quick-start.md).

- [Rooms](rooms.md): watch a room, control a device, talk with viewers, and show each camera.
- [Cloud API](cloud-api.md): manage devices and rooms from your own program.
- [MQTT](mqtt.md): one device, peer to peer, on the web or in React Native.
- [Latency](latency.md): trade buffering for a lower delay.
- [Bandwidth](bandwidth.md): cap the bitrate that the device sends to this viewer.
- [Gamepad](gamepad.md): drive a device with a gamepad, in plain JavaScript or React.
- [IPC messages](ipc-messages.md): send data to a program on the device, and receive its answers.
- [Snapshots](snapshots.md): take a still image, without a video stream.
- [Recording](recording.md): start and stop the device's recorder, and download a file.
- [Camera controls](camera-controls.md): change brightness, contrast and other image controls.

IPC messages, snapshots, recording and camera controls use an [`MqttCamera`](mqtt.md) in their examples. In a room, give the device first: `room.snapshot('cam-1')`.
