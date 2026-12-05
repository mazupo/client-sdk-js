# Quick Start

See the devices in your Mazupo Cloud room in your own web page. It takes about 5 minutes.

You need a device that streams to a room on [Mazupo Cloud](https://cloud.mazupo.com). To add one, see [SFU: Cloudflare Realtime](https://mazupo.com/docs/pi-webrtc/signaling/sfu#cloudflare-realtime).

## 1. Get a viewer key

In Mazupo Cloud, open **Connect**, and select **Create viewer key**. Pick your room, and copy the key. Mazupo Cloud shows it only once.

## 2. Try it in the demo

Open the [live demo](https://mazupo.github.io/client-sdk-js/demo/). Paste your key, type your room, and select **Connect**. You see every device in the room.

The demo is one HTML file. You can copy [its source](https://github.com/mazupo/client-sdk-js/blob/main/demo/index.html) to start your own page.

## 3. Make your own page

Create a project with [Vite](https://vite.dev), and install the SDK:

```bash
npm create vite@latest my-robot-app -- --template vanilla --no-interactive
cd my-robot-app
npm install @mazupo/client
```

Make a file named `.env.local` in `my-robot-app`, and put your key in it. Git does not commit this file.

```bash
VITE_MAZUPO_VIEWER_KEY=paste-your-viewer-key-here
```

Replace everything in `src/main.js` with this code. Change `yard` to your room.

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

Start it:

```bash
npm run dev
```

Open the link that it shows. A device starts to stream when someone watches, so its video comes after a few seconds.

The browser asks for your microphone, so that you can talk with other viewers. You can say no and still watch.

## Keep the key safe

Anyone who can open your page can read the key, and use it to watch and control the room. This is fine on your own computer. Before you put the page online, give the key only to people who sign in to your app. To show a room to everyone, use a share link from Mazupo Cloud.

## Build it with an AI assistant

Every page of these docs is also plain Markdown. Give your assistant the link to this page, and tell it what to build. For example:

```text
Show every camera in my Mazupo Cloud room "yard" with @mazupo/client.
Follow https://mazupo.com/llms.mdx/docs/client-sdk-js/quick-start/content.md
```

For all the docs in one file, use [llms-full.txt](https://mazupo.com/llms-full.txt).

## Next steps

- [Cloudflare Realtime](guides/cloudflare.md): control a device, talk with other viewers, and show each camera of a device.
- [MQTT](guides/mqtt.md): connect to one device peer to peer, without Mazupo Cloud. On the web or in React Native.
- [CloudflareRoom](reference/cloudflare-room.md): every option, event and method.
