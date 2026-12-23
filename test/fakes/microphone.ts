// The browser's microphone.

import { FakeStream, FakeTrack } from "./webrtc";

export const mic = {
  /** What the browser does when it is asked. */
  result: "grant" as "grant" | "deny",
  /** How often it was asked. */
  requests: 0,
  /** While true, the browser keeps asking: each request waits for its function in `held`. */
  hold: false,
  held: [] as (() => void)[],
  /** Every microphone track the browser gave. */
  tracks: [] as FakeTrack[],
};

Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  writable: true,
  value: {
    mediaDevices: {
      async getUserMedia() {
        mic.requests++;
        if (mic.result === "deny") {
          throw new Error("Permission denied");
        }
        const track = new FakeTrack(`mic-${mic.requests}`, "audio");
        mic.tracks.push(track);
        const stream = new FakeStream([track]);
        return mic.hold ? new Promise((resolve) => mic.held.push(() => resolve(stream))) : stream;
      },
    },
  },
});
