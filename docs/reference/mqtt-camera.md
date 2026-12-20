# MqttCamera

`MqttCamera` connects to one device, peer to peer, through an MQTT broker.

It is a [connection](connection.md): `connect()`, `disconnect()`, `onStatus`, `onStream`, `onMessage`, `sendText()`, `gamepad()`, [requests](connection.md#requests) such as `snapshot()`, and the rest work as described there.

```javascript
import { MqttCamera } from '@mazupo/client';

const camera = new MqttCamera({
  deviceId: 'your-device-id',
  host: 'your.mqtt.cloud',
  port: 8084,
  username: 'hakunamatata',
  password: 'Wonderful',
  stunUrls: ['stun:stun1.l.google.com:19302'],
});
camera.onStream = (stream) => { video.srcObject = stream; };
camera.connect();
```

## Options

Next to the [options of every connection](connection.md#options).

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| deviceId | `string` | | **Required.** The device's `--uid`. |
| host | `string` | | **Required.** The MQTT broker host. |
| port | `number` | | The broker's WebSocket port, such as `8084` on EMQX Serverless. |
| path | `string` | `/mqtt` | The broker's WebSocket path. |
| protocol | `string` | `wss` | The protocol for the broker. |
| username | `string` | | The broker username. |
| password | `string` | | The broker password. |
| stunUrls | `string[]` | | STUN server URLs. Leave it out on a local network or a VPN. |
| turnUrls | `string[]` | | TURN server URLs. |
| turnUsername | `string` | | The TURN username. |
| turnPassword | `string` | | The TURN password. |
| datachannelOnly | `boolean` | `false` | Connect for data only, without video or audio. |
| codec | `string` | | The video codec to ask the device for: `H264`, `VP8`, `VP9` or `AV1`. |
| maxBitrate | `number` | | The most video bitrate the device may send to you, in kbps. See [Bandwidth](../guides/bandwidth.md). |

Your microphone goes to the device, and the device's audio comes to you, unless `datachannelOnly` is set.

## Events

Next to the [events of every connection](connection.md#events).

### onDatachannel

`= (role: ChannelRole) => {}`

Called when a DataChannel opens. See [DataChannels](data-channels.md).

## Methods

Next to the [methods of every connection](connection.md#methods).

### deviceId

`.deviceId: string`

The device's `--uid`.
