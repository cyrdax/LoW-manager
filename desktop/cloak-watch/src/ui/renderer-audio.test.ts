import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

test('the renderer schedules a louder chime that lasts over a second and shares it across overlapping alerts', async () => {
  const source = await readFile(new URL('./renderer.js', import.meta.url), 'utf8');
  const notes: { oscillator: Oscillator; peak: number }[] = [];
  let contexts = 0;
  let closed = 0;
  let peak = 0;
  let play!: () => Promise<void>;

  class Oscillator extends EventTarget {
    frequency = { value: 0 };
    endedAt = 0;
    connect(gain: { connect(): void }) { return gain; }
    start() { notes.push({ oscillator: this, peak }); }
    stop(at: number) { this.endedAt = at; }
  }
  class AudioContext {
    currentTime = 10;
    destination = {};
    constructor() { contexts++; }
    async resume() {}
    async close() { closed++; }
    createOscillator() { return new Oscillator(); }
    createGain() {
      peak = 0;
      return {
        gain: {
          setValueAtTime: () => {},
          exponentialRampToValueAtTime: (value: number) => { peak = Math.max(peak, value); },
        },
        connect: () => {},
      };
    }
  }
  const bridge = {
    onState: () => {},
    onEvePilots: () => {},
    getEvePilots: () => new Promise(() => {}),
    getState: () => new Promise(() => {}),
    onPlayPing: (callback: typeof play) => { play = callback; },
  };
  runInNewContext(source, {
    document: { querySelector: () => ({ addEventListener: () => {} }) },
    window: { AudioContext, cloakWatch: bridge, setTimeout: () => {} },
  });

  const first = play();
  const overlapping = play();
  await new Promise(resolve => setImmediate(resolve));
  const last = notes.at(-1)?.oscillator;
  assert.ok(last);
  assert.ok(last.endedAt - 10 >= 1.1, 'the audible sequence lasts at least 1.1 seconds');
  assert.ok(notes.every(note => note.peak > 0.35 && note.peak < 1), 'each note peaks safely above the previous 0.18 gain');
  assert.equal(contexts, 1);
  assert.equal(closed, 0);

  last.dispatchEvent(new Event('ended'));
  await Promise.all([first, overlapping]);
  assert.equal(closed, 1);
});
