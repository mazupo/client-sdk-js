# Cloud API

Manage your Mazupo Cloud devices and rooms from your own program, over HTTPS. For example, to build your own dashboard.

## Make an API token

1. In [Mazupo Cloud](https://cloud.mazupo.com), open **Connect** and select **Create API token**.
2. Choose what the token may do.
3. Copy the token. It is shown once.

| Scope | What it allows |
| --- | --- |
| `devices:read` | See devices |
| `devices:write` | Add, rename and delete devices, and give them new keys |
| `rooms:read` | See rooms and the devices in them |
| `rooms:join` | Make short-lived room keys for your own pages |

Keep the token on your server. A web page can call the API too, but anyone who opens the page can read the token.

## Call the API

Every address starts with `https://cloud.mazupo.com/api/v1`. Send the token in each call:

```bash
export TOKEN=mza_your_token

curl https://cloud.mazupo.com/api/v1/devices \
  -H "Authorization: Bearer $TOKEN"
```

To try the calls in your browser, open [cloud.mazupo.com/api-docs](https://cloud.mazupo.com/api-docs), select **Authorize**, and paste the token. The page reads [openapi.json](https://cloud.mazupo.com/api/v1/openapi.json), which other tools can import too.

Bodies and answers are JSON. Times are in UTC, such as `2026-12-23T20:15:00.000Z`. Later versions may add fields. They do not change or remove one.

## Devices

### List devices

`GET /devices`, with `devices:read`

```bash
curl https://cloud.mazupo.com/api/v1/devices \
  -H "Authorization: Bearer $TOKEN"
```

```json
{
  "devices": [
    {
      "id": "cam-1",
      "name": "Front door",
      "state": "live",
      "rooms": ["yard"],
      "paused": false,
      "createdAt": "2026-12-01T08:00:00.000Z",
      "lastSeenAt": "2026-12-23T20:15:00.000Z"
    }
  ],
  "limit": 20
}
```

| Field | Meaning |
| --- | --- |
| `name` | The name you gave it, or `null` |
| `state` | `offline`, `sleeping` (connected, nobody watches), `waking` or `live` |
| `rooms` | The rooms it is in, or was in last |
| `paused` | The plan allows fewer devices, so this one cannot connect |
| `lastSeenAt` | Now while it is connected. `null` if it never was |
| `limit` | How many devices the plan allows. `null`: no limit |

### Get one device

`GET /devices/{id}`, with `devices:read`

```bash
curl https://cloud.mazupo.com/api/v1/devices/cam-1 \
  -H "Authorization: Bearer $TOKEN"
```

### Add a device

`POST /devices`, with `devices:write`

```bash
curl https://cloud.mazupo.com/api/v1/devices \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"id": "cam-2", "name": "Back door"}'
```

```json
{
  "id": "cam-2",
  "key": "mzd_...",
  "apiUrl": "https://api.mazupo.com/sfu"
}
```

- `id`: 1 to 64 letters, digits, `.`, `_` or `-`. It cannot change later.
- `name` is optional.
- `key` is the device's key. It is shown once.

Put the key in the device's `config.yml`:

```yaml
uid: cam-2
use-cloudflare: true
api-url: https://api.mazupo.com/sfu
api-key: mzd_...
cloudflare-room: [yard]
enable-ipc: true
```

### Rename a device

`PATCH /devices/{id}`, with `devices:write`

```bash
curl -X PATCH https://cloud.mazupo.com/api/v1/devices/cam-2 \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"name": "Garage"}'
```

`null` removes the name. The answer is `204` with no body.

### Give a device a new key

`POST /devices/{id}/rotate`, with `devices:write`

```bash
curl -X POST https://cloud.mazupo.com/api/v1/devices/cam-2/rotate \
  -H "Authorization: Bearer $TOKEN"
```

The answer is the same as for a new device. The old key stops at once.

### Delete a device

`DELETE /devices/{id}`, with `devices:write`

```bash
curl -X DELETE https://cloud.mazupo.com/api/v1/devices/cam-2 \
  -H "Authorization: Bearer $TOKEN"
```

The answer is `204` with no body.

## Rooms

### List rooms

`GET /rooms`, with `rooms:read`

```bash
curl https://cloud.mazupo.com/api/v1/rooms \
  -H "Authorization: Bearer $TOKEN"
```

```json
{
  "rooms": [{ "id": "yard", "devices": ["cam-1"], "viewers": 2 }]
}
```

### Open a room in your own page

`POST /rooms/{id}/token`, with `rooms:join`

Your server asks for a key to one room, and gives the answer to your page:

```bash
curl https://cloud.mazupo.com/api/v1/rooms/yard/token \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"expiresIn": 3600}'
```

```json
{
  "apiUrl": "https://api.mazupo.com/sfu",
  "apiKey": "mzv_...",
  "roomId": "yard",
  "expiresAt": "2026-12-23T21:15:00.000Z"
}
```

Your page passes it to the SDK as it is:

```javascript
import { CloudflareRoom } from '@mazupo/client';

const answer = await fetch('/my-server/room/yard').then((response) => response.json());
const room = new CloudflareRoom({ ...answer, ipc: true });
room.onDevices = (devices) => { /* ... */ };
room.connect();
```

- `expiresIn` is in seconds: `60` to `86400`. The default is one hour. If your token ends sooner, the key ends with it.
- When the key ends, whoever watches with it is disconnected. Ask for a new one before that.
- The key can watch the room and control its devices.

See [Cloudflare Realtime](cloudflare.md) for what your page can do in a room.

## Errors

```json
{ "error": { "code": "scope_missing", "message": "This API token does not have devices:write." } }
```

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `body_invalid` | The body has a wrong or missing field |
| 401 | `token_required` | The call has no token |
| 401 | `token_invalid` | The token was deleted, or it ended |
| 403 | `scope_missing` | The token may not do this |
| 403 | `device_limit` | The plan allows no more devices |
| 403 | `account_suspended` | The workspace is suspended |
| 404 | `device_not_found`, `room_not_found` | There is no such device or room |
| 409 | `device_exists` | Another device has this `id` |
| 429 | `rate_limited` | More than 60 calls in a minute with one token. Wait, then try again |
| 503 | `state_unavailable` | It cannot see what is live now. Try again in a moment |

## When a token stops

If you delete a token on **Connect**, it stops at once. So do the room keys that it made.

If the person who made a token leaves your workspace, the token still works. When you remove someone on **Members**, you can delete their tokens too.
