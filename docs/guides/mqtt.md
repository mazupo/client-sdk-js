# MQTT

Use `MqttCamera` to connect to one device peer to peer. The device and the viewer find each other through an MQTT broker, and then the video goes straight between them. You do not need Mazupo Cloud. Snapshots, recording, files and camera controls work only over MQTT.

## Before you start

The device must run pi-webrtc with MQTT. See [MQTT in the pi-webrtc docs](https://mazupo.com/docs/pi-webrtc/signaling/mqtt). You need:

- The `--uid` that the device was started with.
- The MQTT broker host, and its **WebSocket** port and path. On EMQX Serverless, these are `8084` and `/mqtt`.
- The broker username and password.

## In a web page

Install the SDK:

```bash
npm install @mazupo/client
```

This is a complete page. Open it, and the video appears when the device answers.

```html
<!DOCTYPE html>
<html lang="en">
  <body>
    <video id="videoElement" autoplay playsinline controls></video>
    <script type="module">
      import { MqttCamera } from '@mazupo/client';

      const videoRef = document.getElementById('videoElement');
      const camera = new MqttCamera({
        deviceId: 'your-device-id',
        host: 'your.mqtt.cloud',
        port: 8084,
        username: 'hakunamatata',
        password: 'Wonderful',
        stunUrls: ['stun:stun1.l.google.com:19302'],
      });

      camera.onStream = (stream) => {
        videoRef.srcObject = stream ?? null;
      };

      camera.connect();
    </script>
  </body>
</html>
```

- `deviceId` must match the `--uid` of the device.
- The MQTT settings are for the broker that the device uses. `port` is the broker's WebSocket port, not the `8883` port of the device. `path` is `/mqtt` by default.

To try a device without code, open the [live demo](https://mazupo.github.io/client-sdk-js/demo/), and select **MQTT**.

## In React Native

Install and set up [react-native-webrtc](https://github.com/react-native-webrtc/react-native-webrtc) first. Then install both packages:

```bash
npm install react-native-webrtc @mazupo/client
```

`registerGlobals()` must run once when the app starts, before you create any `MqttCamera`. The stream arrives as an `RNMediaStream`. Its `toURL()` gives the URL for `RTCView`.

```tsx
import React, { useEffect, useState } from 'react';
import { RTCView, registerGlobals } from 'react-native-webrtc';
import { MqttCamera, RNMediaStream } from '@mazupo/client';

registerGlobals();

export default function App() {
  const [streamUrl, setStreamUrl] = useState<string | null>(null);

  useEffect(() => {
    const camera = new MqttCamera({
      deviceId: 'your-device-id',
      host: 'your.mqtt.cloud',
      port: 8084,
      username: 'hakunamatata',
      password: 'Wonderful',
      stunUrls: ['stun:stun1.l.google.com:19302'],
    });

    camera.onStream = (stream) => {
      setStreamUrl((stream as RNMediaStream).toURL());
    };

    camera.connect();

    return () => {
      camera.disconnect();
    };
  }, []);

  if (!streamUrl) {
    return null;
  }

  return <RTCView streamURL={streamUrl} style={{ flex: 1 }} />;
}
```

## Next steps

- [Snapshots](snapshots.md), [Recording](recording.md) and [Camera controls](camera-controls.md): what only MQTT can do.
- [MqttCamera](../reference/mqtt-camera.md): every option, event and method.
