# JavaScript Client SDK

`@mazupo/client` connects a web or React Native app to [pi-webrtc](https://github.com/mazupo/pi-webrtc). It plays the video, and it sends commands and data to the device. It comes with TypeScript types.

New here? See the [Quick Start](quick-start.md), or try the [live demo](https://mazupo.github.io/client-sdk-js/demo/) with a viewer key.

## Sections

- [Quick Start](quick-start.md): watch a Mazupo Cloud room in your own page.
- [Guides](guides/README.md): Cloudflare Realtime, MQTT, LiveKit, gamepads, IPC messages and more.
- [API Reference](reference/README.md): every class, option, event and method.
- [Migrating from 4.x](migrating-from-4x.md): snapshots, recordings and files return Promises, work in rooms too, and need pi-webrtc 5.
- [Migrating from 3.x](migrating-from-3x.md): `PiCamera` became `MqttCamera` and `LiveKitRoom`, and Cloudflare moved to `CloudflareRoom`.
- [Migrating from 2.x](migrating-from-2x.md): renamed exports and the new wire protocol.

## Three ways to connect

Use the class that matches how the device connects. All three are [connections](reference/connection.md): they share the same status, IPC, gamepad, microphone and speaker API.

| Class | Connects through | What works |
| --- | --- | --- |
| [`CloudflareRoom`](reference/cloudflare-room.md) | [Mazupo Cloud](https://cloud.mazupo.com) | A room of devices that stream only while someone watches. One viewer at a time controls each device, and can ask it for snapshots, recordings and files. |
| [`MqttCamera`](reference/mqtt-camera.md) | An MQTT broker, then peer to peer | One device. Video, audio both ways, IPC, snapshots, recording, files and camera controls. |
| [`LiveKitRoom`](reference/livekit-room.md) | A LiveKit SFU | A room of devices for many viewers. IPC to the room or to one device, and snapshots, recordings and files from one device. |

Snapshots, recordings, files and camera controls need pi-webrtc 5. IPC also works with a 3.x or 4.x device. A 2.x device does not understand a 3.x or later client. See [Migrating from 2.x](migrating-from-2x.md).

## For AI assistants

Every page is also Markdown: [llms.txt](https://mazupo.com/llms.txt) lists them, and [llms-full.txt](https://mazupo.com/llms-full.txt) has them all in one file.
