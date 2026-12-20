# Recording

Start and stop the device's recorder, and download recorded files. The examples use an `MqttCamera`. In a room, give the device first, such as `room.startRecording('cam-1')`. See [Requests](../reference/connection.md#requests).

## Start and stop recording

The device must run with `--record-mode=on-demand` (or `both`). Recording runs until you call `stopRecording()`, or until you leave. Each call answers with the path of the file.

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
    const started = await camera.startRecording();
    console.log('recording to', started.filepath);

    // Here a 10-second timer stops the recording. In your app, use a button, a motion event
    // or a page unload instead.
    setTimeout(async () => {
      const stopped = await camera.stopRecording();
      console.log('isRecording:', stopped.isRecording);
    }, 10000);
  }
};

camera.connect();
```

## Download a recorded file

This lists the recordings, downloads the newest file, and saves it as a normal browser download. The file comes in parts, and `onProgress` reports each one.

```javascript
import { ChannelRole, MqttCamera } from '@mazupo/client';

const camera = new MqttCamera({
  deviceId: 'your-device-id',
  host: 'your.mqtt.cloud',
  port: 8084,
  username: 'hakunamatata',
  password: 'Wonderful',
  datachannelOnly: true,
  stunUrls: ['stun:stun1.l.google.com:19302'],
});

camera.onProgress = (received, total, type) => {
  console.log('progress', { received, total, type });
};

camera.onDatachannel = async (role) => {
  if (role !== ChannelRole.Reliable) {
    return;
  }
  const list = await camera.listRecordings();
  const file = await camera.downloadFile(list.files[0].filepath);

  const blob = new Blob([file], { type: 'video/mp4' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');

  anchor.href = url;
  anchor.download = 'video_filename.mp4';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);

  camera.disconnect();
};

camera.connect();
```

To page through older files, see [listRecordings](../reference/connection.md#listrecordings). For the files on the device, see [Recording in the pi-webrtc docs](https://mazupo.com/docs/pi-webrtc/recording).
