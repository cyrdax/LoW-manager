import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const [exe, kind] = process.argv.slice(2);
const logDirectory = process.env.SMOKE_LOG_DIR;
const profile = process.env.SMOKE_PROFILE;
assert.ok(exe && ['portable', 'installed'].includes(kind) && logDirectory && profile);

const log = join(logDirectory, '20261206_123456.txt');
const character = 'Windows Smoke Pilot';
const historical = 'Your cloak deactivates due to a pulse from a Mobile Observatory.';
const failed = 'You cannot cloak your ship as you are being targeted by someone.';
const decloak = 'Your cloak deactivates due to proximity to a nearby ship.';
const entry = (message) => `[ 2026.12.06 12:34:56 ] (notify) ${message}\r\n`;
const renderPort = kind === 'portable' ? 19341 : 19343;
const mainPort = renderPort + 1;

await mkdir(logDirectory, { recursive: true });
await mkdir(profile, { recursive: true });
await writeFile(log, `\uFEFF  Listener: ${character}\r\n${entry(historical)}`, 'utf16le');
await writeFile(join(profile, 'settings.json'), JSON.stringify({
  version: 1,
  logDirectory: null,
  soundEnabled: true,
  notificationsEnabled: true,
  startAtLogin: false,
}));

const app = spawn(exe, [
  `--user-data-dir=${profile}`,
  `--remote-debugging-port=${renderPort}`,
  `--inspect=127.0.0.1:${mainPort}`,
], { stdio: ['ignore', 'inherit', 'inherit'] });
await once(app, 'spawn');

async function until(label, operation, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  let last;
  do {
    try {
      last = await operation();
      if (last) return last;
    } catch (error) {
      last = error.message;
    }
    await delay(200);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${label}. Last result: ${JSON.stringify(last)}`);
}

async function attach(port, match) {
  const address = await until(`debug target on port ${port}`, async () => {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`);
    return (await response.json()).find(match)?.webSocketDebuggerUrl;
  });
  const socket = new WebSocket(address);
  await once(socket, 'open');
  const pending = new Map();
  let sequence = 0;
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    const settle = pending.get(message.id);
    if (settle) {
      pending.delete(message.id);
      settle(message);
    }
  });
  return {
    close: () => socket.close(),
    async evaluate(expression) {
      const id = ++sequence;
      const message = await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          pending.delete(id);
          reject(new Error('Debug evaluation timed out'));
        }, 5000);
        pending.set(id, (result) => { clearTimeout(timeout); resolve(result); });
        socket.send(JSON.stringify({
          id, method: 'Runtime.evaluate',
          params: { expression, awaitPromise: true, returnByValue: true },
        }));
      });
      if (message.error) throw new Error(message.error.message);
      if (message.result.exceptionDetails) {
        throw new Error(message.result.exceptionDetails.exception?.description ?? message.result.exceptionDetails.text);
      }
      return message.result.result.value;
    },
  };
}

let renderer;
let main;
try {
  renderer = await attach(renderPort, target => target.url.endsWith('/dist/ui/index.html'));
  const state = () => renderer.evaluate('window.cloakWatch.getState()');
  const ready = await until('the default GameLogs watch', async () => {
    const value = await state();
    return value?.activeLogs === 1 && value;
  });
  assert.equal(ready.logDirectory.toLowerCase(), logDirectory.toLowerCase());
  assert.equal(ready.latestEventText, '', 'historical decloak was replayed');
  console.log(`Default GameLogs discovered: ${ready.logDirectory} (${ready.statusText})`);

  if (process.env.SMOKE_EXPECT_EVE_SIGN_IN === 'true') {
    const pilots = await renderer.evaluate('window.cloakWatch.getEvePilots()');
    assert.equal(pilots.connectionMessage, null, 'the build did not enable EVE sign-in');
  }

  await renderer.evaluate(`(() => {
    globalThis.smokeChime = { notes: [], peaks: [], ended: 0 };
    const start = OscillatorNode.prototype.start;
    const stop = OscillatorNode.prototype.stop;
    const ramp = AudioParam.prototype.exponentialRampToValueAtTime;
    OscillatorNode.prototype.start = function (time) {
      start.call(this, time);
      globalThis.smokeChime.notes.push({ frequency: this.frequency.value, start: time });
      this.addEventListener('ended', () => { globalThis.smokeChime.ended += 1; }, { once: true });
    };
    OscillatorNode.prototype.stop = function (time) {
      stop.call(this, time);
      globalThis.smokeChime.notes.at(-1).stop = time;
    };
    AudioParam.prototype.exponentialRampToValueAtTime = function (value, time) {
      globalThis.smokeChime.peaks.push(value);
      return ramp.call(this, value, time);
    };
  })()`);

  main = await attach(mainPort, target => target.type === 'node');
  const native = await main.evaluate(`(() => {
    const require = process.getBuiltinModule('module').createRequire(process.execPath);
    const { Notification } = require('electron');
    const show = Notification.prototype.show;
    globalThis.smokeNotifications = [];
    Notification.prototype.show = function (...args) {
      const event = { title: this.title, body: this.body, silent: this.silent, status: 'requested' };
      globalThis.smokeNotifications.push(event);
      this.once('show', () => { event.status = 'shown'; });
      this.once('failed', (_, message) => { event.status = 'failed'; event.error = message; });
      return show.apply(this, args);
    };
    return { supported: Notification.isSupported(), platform: process.platform, version: process.versions.electron };
  })()`);
  assert.equal(native.platform, 'win32');
  assert.equal(native.supported, true);
  console.log(`Windows native alert backend: ${JSON.stringify(native)}`);

  await appendFile(log, entry(failed), 'utf16le');
  await delay(2500);
  assert.equal((await state()).latestEventText, '', 'failed cloak activation triggered an alert');
  assert.deepEqual(await renderer.evaluate('globalThis.smokeChime.notes'), []);
  assert.deepEqual(await main.evaluate('globalThis.smokeNotifications'), []);
  console.log('Historical decloak and new failed activation were ignored');

  await appendFile(log, entry(decloak), 'utf16le');
  const latest = await until('the appended decloak', async () => {
    const value = await state();
    return value.latestEventText && value;
  });
  assert.equal(latest.latestEventText, `${character} — ${decloak}`);
  console.log(`Detected: ${latest.latestEventText}`);

  const chime = await until('the chime to finish', async () => {
    const result = await renderer.evaluate('globalThis.smokeChime');
    return result.ended >= 3 && result;
  });
  const frequencies = chime.notes.map(note => note.frequency);
  assert.deepEqual(frequencies, [740, 988, 1175]);
  assert.equal(chime.ended, 3);
  const seconds = chime.notes.at(-1).stop - chime.notes[0].start;
  assert.ok(Math.abs(seconds - 1.18) < 0.001, `Unexpected chime duration: ${seconds}`);
  const peak = Math.max(...chime.peaks);
  assert.equal(peak, 0.46);
  console.log(`Chime completed: ${frequencies.join(' Hz, ')} Hz, ${seconds.toFixed(2)} seconds, peak gain ${peak}`);

  const notifications = await until('the native notification to settle', async () => {
    const result = await main.evaluate('globalThis.smokeNotifications');
    return result.some(notification => notification.status !== 'requested') && result;
  });
  const final = await state();
  console.log(`Native notifications: ${JSON.stringify(notifications)}`);
  console.log(`Final warning: ${JSON.stringify(final.warning)}`);
  assert.deepEqual(notifications, [{
    title: `EVE decloak detected — ${character}`,
    body: decloak,
    silent: true,
    status: 'shown',
  }]);
  assert.equal(final.warning, null);
  console.log(`Windows ${kind} smoke test passed`);
} finally {
  main?.close();
  renderer?.close();
  if (app.pid && app.exitCode === null) {
    await new Promise(resolve => {
      spawn('taskkill.exe', ['/PID', String(app.pid), '/T', '/F'], { stdio: 'ignore' })
        .once('exit', resolve)
        .once('error', resolve);
    });
  }
}
