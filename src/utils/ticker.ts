/** Calls onTick every intervalMs, from a dedicated worker in a browser: hidden tabs run their own timers once a minute. */
export function startTicker(intervalMs: number, onTick: () => void): () => void {
  if (typeof Worker !== 'undefined' && typeof Blob !== 'undefined' && typeof URL?.createObjectURL === 'function') {
    try {
      const source = `setInterval(() => postMessage(0), ${intervalMs});`;
      const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
      const worker = new Worker(url);
      URL.revokeObjectURL(url);
      worker.onmessage = onTick;
      return () => worker.terminate();
    } catch {
      // A page whose CSP blocks blob: workers. Fall through.
    }
  }
  const timer = setInterval(onTick, intervalMs);
  return () => clearInterval(timer);
}
