# Snapshots

Take a still image from the device. With `datachannelOnly: true`, the device sends no video until you ask. The image comes as a data URL.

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

camera.onDatachannel = async (role) => {
  if (role === ChannelRole.Reliable) {
    const image = await camera.snapshot();
    console.log(image);
    camera.disconnect();
  }
};

camera.connect();
```

`snapshot(quality)` takes a JPEG quality from `0` to `100`. The default is `30`. In a room, give the device first: `room.snapshot('cam-1')`. See [Requests](../reference/connection.md#requests).
