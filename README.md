<p align=center>
    <img src="docs/icon.png" width="200" alt="JavaScript client SDK for pi-webrtc">
</p>
<h1 align="center">
    JavaScript client SDK for pi-webrtc
</h1>

<p align="center">
    <a href="https://www.npmjs.com/package/@mazupo/client"><img src="https://img.shields.io/npm/dt/@mazupo/client?color=yellow" alt="npm downloads"></a>
    <img src="https://img.shields.io/github/v/tag/mazupo/client-sdk-js?filter=v*&label=release&color=blue" alt="Release">
</p>

Web and React Native client for [pi-webrtc](https://github.com/mazupo/pi-webrtc) and [Mazupo Cloud](https://mazupo.com/cloud), with TypeScript typings and support for low-latency WebRTC streaming, P2P, SFU, DataChannel control, snapshots, gamepad input, and file transfer.

- **Try it now:** open the [live demo](https://mazupo.github.io/client-sdk-js/demo/), and paste a viewer key from Mazupo Cloud.
- Demo source: [demo/index.html](demo/index.html), one HTML file that you can copy.
- Docs: [mazupo.com/docs/client-sdk-js](https://mazupo.com/docs/client-sdk-js)

## Quick Start

Watch the devices in your Mazupo Cloud room in your own web page.

1. In [Mazupo Cloud](https://cloud.mazupo.com), open **Connect**, select **Create viewer key**, and copy the key.

2. Create a project and install the SDK:

   ```bash
   npm create vite@latest my-robot-app -- --template vanilla --no-interactive
   cd my-robot-app
   npm install @mazupo/client
   ```

3. Put your key in `.env.local`:

   ```bash
   VITE_MAZUPO_VIEWER_KEY=paste-your-viewer-key-here
   ```

4. Replace everything in `src/main.js` with this code. Change `yard` to your room.

   ```javascript
   import { CloudflareRoom } from '@mazupo/client';

   const room = new CloudflareRoom({
     apiUrl: 'https://api.mazupo.com/sfu',
     apiKey: import.meta.env.VITE_MAZUPO_VIEWER_KEY,
     roomId: 'yard', // your room
   });

   const app = document.querySelector('#app');

   // Called with every device in the room, after each change.
   room.onDevices = (devices) => {
     for (const device of devices) {
       let video = document.getElementById(device.deviceId);
       if (!video) {
         video = document.createElement('video');
         video.id = device.deviceId;
         video.autoplay = true;
         video.playsInline = true;
         video.muted = true;
         video.width = 640;
         app.append(video);
       }
       if (video.srcObject !== (device.stream ?? null)) {
         video.srcObject = device.stream ?? null;
       }
     }
   };

   room.onError = (error) => console.error(error.code, error.message);

   room.connect();
   ```

5. Run `npm run dev`, and open the link that it shows.

Anyone who can open the page can read the key, so do not put it online as it is. See the [Quick Start](docs/quick-start.md) for more.

### Without Mazupo Cloud

To connect to one device peer to peer through your own MQTT broker, on the web or in React Native, see [MQTT](docs/guides/mqtt.md).

### With an AI assistant

Every docs page is also plain Markdown. Point your assistant to the [Quick Start](https://mazupo.com/llms.mdx/docs/client-sdk-js/quick-start/content.md), or to [all the docs in one file](https://mazupo.com/llms-full.txt).

## Documentation

📚 **[Full documentation](https://mazupo.com/docs/client-sdk-js)**, also readable in [docs/](docs/README.md).

- [Quick Start](docs/quick-start.md): watch a Mazupo Cloud room in your own web page.
- [Guides](docs/guides/README.md): one complete example for each task.
- [API Reference](docs/reference/README.md): `CloudflareRoom`, `MqttCamera`, `LiveKitRoom`, DataChannels and the gamepad.
- [Migrating from 3.x](docs/migrating-from-3x.md): `PiCamera` became `MqttCamera` and `LiveKitRoom`, and Cloudflare Realtime moved to `CloudflareRoom`.
- [Migrating from 2.x](docs/migrating-from-2x.md): renamed exports, the new wire protocol, and what it means for your device.

## Examples

- [Watch a room through Cloudflare Realtime](docs/guides/cloudflare.md): every device in a room, with nothing to host, and control one of them.
- [Watch one device over MQTT](docs/guides/mqtt.md): peer to peer, in a web page or in React Native.
- [Watch a LiveKit room](docs/guides/livekit.md): many viewers, one uplink.
- [Trade buffering for latency](docs/guides/latency.md): `jitterBufferTarget` and how to measure it.
- [Cap the bitrate](docs/guides/bandwidth.md): `maxBitrate` for small tiles and metered links.
- [Drive a device with a gamepad](docs/guides/gamepad.md): read a controller and send each reading to the device, in JavaScript or React.
- [Send and receive IPC messages](docs/guides/ipc-messages.md): talk to a process on the device.
- [Take a snapshot](docs/guides/snapshots.md): a still image over the command DataChannel, with no video stream.
- [Start and stop recording, and download a file](docs/guides/recording.md): drive the device's on-demand recorder.
- [Adjust camera controls](docs/guides/camera-controls.md): brightness, contrast, and the rest of `CameraControlId`.

# License

Licensed under the Apache License, Version 2.0. See [LICENSE](LICENSE) for the full terms,
and [NOTICE](NOTICE) for the third-party components the published bundles include.
