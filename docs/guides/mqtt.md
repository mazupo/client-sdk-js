# MQTT

Use `MqttCamera` to connect to one device peer to peer, through your MQTT broker. Snapshots, recording, files and camera controls need it.

## Before you start

The device must run pi-webrtc with [MQTT](https://mazupo.com/docs/pi-webrtc/signaling/mqtt). You need:

- The device's `--uid`.
- The broker host, and its **WebSocket** port and path. On EMQX Serverless: `8084` and `/mqtt`.
- The broker username and password.

## Web

```bash
npm install @mazupo/client
```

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

`deviceId` is the device's `--uid`. `port` is the broker's WebSocket port, not the device's `8883`.

## React Native

Set up [react-native-webrtc](https://github.com/react-native-webrtc/react-native-webrtc) first.

```bash
npm install react-native-webrtc @mazupo/client
```

Call `registerGlobals()` once, before any `MqttCamera`. `toURL()` gives `RTCView` the stream.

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

- [Snapshots](snapshots.md), [Recording](recording.md), [Camera controls](camera-controls.md)
- [MqttCamera](../reference/mqtt-camera.md): every option, event and method.
