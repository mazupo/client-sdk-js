/** This viewer's microphone. The browser is asked once, and new connections publish the same track. */
export class Microphone {
  /** Set once the browser gives it. */
  stream?: MediaStream;
  /** The browser or the room refused it: this viewer only listens. */
  blocked = false;
  private asking = false;
  /** Counts the questions; `stop()` voids the one still open. */
  private asked = 0;

  constructor(
    private readonly wanted: boolean,
    /** Not muted. */
    private on: boolean,
    private readonly onReady: () => void,
  ) {
  }

  get muted(): boolean {
    return !this.on;
  }

  get track(): MediaStreamTrack | undefined {
    return this.stream?.getAudioTracks()[0];
  }

  /** Mutes or unmutes it, now or once the browser gives it. */
  turn(on: boolean): void {
    this.on = on;
    this.stream?.getAudioTracks().forEach((track) => (track.enabled = on));
  }

  /** Asks the browser for it, unless it did or the room was made without one. */
  async ask(): Promise<void> {
    if (!this.wanted || this.stream || this.blocked || this.asking) {
      return;
    }
    const question = ++this.asked;
    this.asking = true;
    let stream: MediaStream;
    try {
      if (!globalThis.navigator?.mediaDevices?.getUserMedia) {
        throw new Error('this browser cannot capture audio');
      }
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: false,
      });
    } catch (err) {
      if (question === this.asked) {
        this.asking = false;
        this.blocked = true;
        // Not an error: a viewer without a microphone still watches.
        console.debug(`SfuRoom: no microphone, so this viewer only listens: ${err instanceof Error ? err.message : String(err)}`);
      }
      return;
    }
    if (question !== this.asked) {
      // stop() came while the browser asked: nothing else would stop these tracks.
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    this.asking = false;
    this.stream = stream;
    this.turn(this.on);
    this.onReady();
  }

  /** Gives it back to the browser. */
  stop(): void {
    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = undefined;
    this.asked++;
    this.asking = false;
    this.blocked = false;
  }
}
