import type { ReceivedTrack } from './session';

/** The tracks that arrive, as one stream for each device and each viewer. A stream is a new one only when its tracks change. */
export class ReceivedMedia {
  /** By device id. */
  readonly devices = new Map<string, MediaStream>();
  /** Their voices, by viewer `id`. */
  readonly viewers = new Map<string, MediaStream>();
  /** The name of each device track. */
  private names = new Map<MediaStreamTrack, string>();

  name(track: MediaStreamTrack): string | undefined {
    return this.names.get(track);
  }

  /** Takes the whole list, and says what changed. `streams`: each device's new one. */
  update(tracks: ReceivedTrack[]): { devices: boolean; viewers: boolean; streams: [string, MediaStream][] } {
    const fromDevices = tracks.filter(({ from }) => from === 'device');
    const names = new Map(fromDevices.map(({ track, name }) => [track, name]));
    // A track that only got a new name, e.g. in a transceiver used again: the same stream, a new list.
    const renamed = [...names].some(([track, name]) => this.names.get(track) !== name);
    this.names = names;
    const devices = regroup(this.devices, fromDevices);
    const viewers = regroup(this.viewers, tracks.filter(({ from }) => from === 'viewer'));
    return { devices: devices.changed || renamed, viewers: viewers.changed, streams: devices.added };
  }
}

function regroup(streams: Map<string, MediaStream>, tracks: ReceivedTrack[]): { changed: boolean; added: [string, MediaStream][] } {
  const byId = new Map<string, MediaStreamTrack[]>();
  for (const { id, track } of tracks) {
    byId.set(id, [...(byId.get(id) ?? []), track]);
  }
  let changed = false;
  const added: [string, MediaStream][] = [];
  for (const id of new Set([...streams.keys(), ...byId.keys()])) {
    const next = byId.get(id) ?? [];
    const current = streams.get(id)?.getTracks() ?? [];
    if (current.length === next.length && next.every((track) => current.includes(track))) {
      continue;
    }
    changed = true;
    if (next.length > 0) {
      const stream = new MediaStream(next);
      streams.set(id, stream);
      added.push([id, stream]);
    } else {
      streams.delete(id);
    }
  }
  return { changed, added };
}
