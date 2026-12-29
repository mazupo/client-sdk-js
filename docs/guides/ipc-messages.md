# IPC Messages

Send data to a program on the device and get its answers. The device runs pi-webrtc with `--enable-ipc`. See [IPC messages in the pi-webrtc docs](https://mazupo.com/docs/pi-webrtc/integrations/ipc).

You choose how each message goes:

- `resend` (the default) sends the message again until it arrives.
- `lossy` sends it once. Use it for steady input, such as steering.
- `reliable` uses the reliable channel. It can stop the gamepad for seconds when the network drops.

```javascript
import { ChannelRole, MqttCamera } from '@mazupo/client';

const camera = new MqttCamera({
  deviceId: 'your-device-id',
  host: 'your.mqtt.cloud',
  port: 8084,
  username: 'hakunamatata',
  password: 'Wonderful',
  stunUrls: ['stun:stun1.l.google.com:19302'],
  datachannelOnly: true,
});

camera.onDatachannel = (role) => {
  if (role === ChannelRole.Reliable) {
    camera.sendText('Hello! this is @mazupo/client!');
  }
};

camera.onMessage = (data, deviceId) => {
  const text = new TextDecoder('utf-8').decode(data);
  console.log(deviceId, text);
};

camera.connect();
```

Use `sendData()` to send binary data. `lossy` takes at most 14 KiB. See [sendText](../reference/connection.md#sendtext).

In a room, `sendText()` goes to every device it can reach, and `sendTextTo(deviceId, text)` to one. See [Rooms](rooms.md#send-messages-to-a-device).
