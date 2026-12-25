# Camera Controls

Change image controls, such as brightness and contrast, while the camera runs. This works only for libcamera cameras on a Raspberry Pi.

The controls apply only after the connection is up, so set them in `onStatus`. The full list of controls is `CameraControlId`.

```javascript
import { CameraControlId, MqttCamera } from '@mazupo/client';

const camera = new MqttCamera({
  deviceId: 'your-device-id',
  host: 'your.mqtt.cloud',
  port: 8084,
  username: 'hakunamatata',
  password: 'Wonderful',
  stunUrls: ['stun:stun1.l.google.com:19302'],
});

camera.onStatus = (status) => {
  if (status === 'connected') {
    camera.setCameraControl(CameraControlId.BRIGHTNESS, 0.1);
    camera.setCameraControl(CameraControlId.CONTRAST, 1.2);
  }
};

camera.connect();
```

## Values

| Kind | What to send | Examples |
| --- | --- | --- |
| A number | The number. It can have a fraction. | `BRIGHTNESS`: `-1` to `1`. `CONTRAST`: `1` is normal. |
| On or off | `1` or `0` | `AE_ENABLE`, `AWB_ENABLE` |
| A mode | One of its values. `CameraValueLabels` lists them. | `AWB_MODE`, `AF_MODE` |

The range depends on the camera. The device ignores a control that its camera does not have, and a value out of range. It writes the reason in its log.
