# API Reference

Everything that `@mazupo/client` exports. Pick the class for the way your device connects. All three are [connections](connection.md), so most of their API is the same.

| Class | Connects through | Use it for |
| --- | --- | --- |
| [CloudflareRoom](cloudflare-room.md) | [Mazupo Cloud](https://cloud.mazupo.com) | A room of devices that stream only while someone watches. One viewer at a time controls each device, and can ask it for snapshots, recordings and files. |
| [MqttCamera](mqtt-camera.md) | An MQTT broker, then peer to peer | One device: video, audio both ways, IPC, snapshots, recording, files, camera controls. |
| [LiveKitRoom](livekit-room.md) | A LiveKit SFU | A room of devices that many people watch. IPC to the room or to one device, and snapshots, recordings and files from one device. |

```javascript
import { CloudflareRoom } from '@mazupo/client';

const room = new CloudflareRoom({ apiUrl: 'https://api.mazupo.com/sfu', apiKey: 'YOUR_VIEWER_KEY', roomId: 'yard' });
room.onDevices = (devices) => { /* ... */ };
room.connect();
```

- [Connection](connection.md): the options, events, methods and requests that every class has, and what the two rooms add.
- [CloudflareRoom](cloudflare-room.md), [MqttCamera](mqtt-camera.md), [LiveKitRoom](livekit-room.md): what each class adds.
- [DataChannels](data-channels.md): the two channels, and how each answer finds its way.
- [Gamepad](gamepad.md): `gamepad()`, and the `@mazupo/client/gamepad` entry points.
