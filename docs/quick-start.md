# Quick Start

Watch your Mazupo Cloud room in your own web page.

You need a device in a room on [Mazupo Cloud](https://cloud.mazupo.com). See [SFU: Cloudflare Realtime](https://mazupo.com/docs/pi-webrtc/signaling/sfu#cloudflare-realtime).

## 1. Get a viewer key

In Mazupo Cloud, open **Connect** and select **Create viewer key**. Copy the key.

## 2. Try the demo

Open the [live demo](https://mazupo.github.io/client-sdk-js/demo/), and enter the key and room. Its [source](https://github.com/mazupo/client-sdk-js/blob/main/demo/index.html) is one HTML file.

## 3. Build your page

```bash
npm create vite@latest my-robot-app -- --template vanilla --no-interactive
cd my-robot-app
npm install @mazupo/client
```

`.env.local`:

```bash
VITE_MAZUPO_VIEWER_KEY=your-viewer-key
```

`src/main.js`:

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

```bash
npm run dev
```

Anyone who opens the page can read the key. Keep the page private, or use a share link.

## With an AI assistant

Give it this page as Markdown: `https://mazupo.com/llms.mdx/docs/client-sdk-js/quick-start/content.md`. All docs in one file: [llms-full.txt](https://mazupo.com/llms-full.txt).

## Next steps

- [Cloudflare Realtime](guides/cloudflare.md): control, voice, and more cameras.
- [MQTT](guides/mqtt.md): peer to peer, without Mazupo Cloud.
- [CloudflareRoom](reference/cloudflare-room.md): every option, event and method.
