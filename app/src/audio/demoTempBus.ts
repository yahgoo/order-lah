// BEGIN TEMP record-driver event bus (default-off consumer only; delete after
// recording). Zero behaviour change: playback.ts calls fire() only to notify.
type DemoListener = (name: string, data?: unknown) => void;

const listeners = new Set<DemoListener>();

export function onDemoEvent(fn: DemoListener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function fireDemoEvent(name: string, data?: unknown): void {
  // BEGIN TEMP record-driver logging (delete after recording)
  console.log(`DEMOEV ${JSON.stringify({ name, wall: Date.now(), data })}`);
  // END TEMP record-driver logging
  for (const fn of listeners) {
    try {
      fn(name, data);
    } catch {}
  }
}
// END TEMP record-driver event bus
