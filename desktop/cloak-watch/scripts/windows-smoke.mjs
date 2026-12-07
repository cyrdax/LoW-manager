import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const [exe] = process.argv.slice(2);
const logDirectory = process.env.SMOKE_LOG_DIR;
const profile = process.env.SMOKE_PROFILE;
assert.ok(exe && logDirectory && profile);

const log = join(logDirectory, '20261206_123456.txt');
const character = 'Windows Smoke Pilot';
const historical = 'Your cloak deactivates due to a pulse from a Mobile Observatory.';
const failed = 'You cannot cloak your ship as you are being targeted by someone.';
const decloak = 'Your cloak deactivates due to proximity to a nearby ship.';
const entry = (message) => `[ 2026.12.06 12:34:56 ] (notify) ${message}\r\n`;
const renderPort = 19341;
const mainPort = 19342;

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

  await renderer.evaluate(`(() => {
    globalThis.smokeTones = [];
    const start = OscillatorNode.prototype.start;
    OscillatorNode.prototype.start = function (...args) {
      const result = start.apply(this, args);
      globalThis.smokeTones.push(this.frequency.value);
      return result;
    };
  })()`);

  main = await attach(mainPort, target => target.type === 'node');
  const native = await main.evaluate(`(() => {
    const require = process.getBuiltinModule('module').createRequire(process.execPath);
    const { Notification } = require('electron');
    const show = Notification.prototype.show;
    globalThis.smokeNotifications = [];
    Notification.prototype.show = function (...args) {
      const event = { title: this.title, body: this.body, status: 'requested' };
      globalThis.smokeNotifications.push(event);
      this.once('show', () => { event.status = 'shown'; });
      this.once('failed', (_, message) => { event.status = 'failed'; event.error = message; });
      return show.apply(this, args);
    };
    return { supported: Notification.isSupported(), platform: process.platform, version: process.versions.electron };
  })()`);
  assert.equal(native.platform, 'win32');
  console.log(`Windows native alert backend: ${JSON.stringify(native)}`);

  await appendFile(log, entry(failed), 'utf16le');
  await delay(2500);
  assert.equal((await state()).latestEventText, '', 'failed cloak activation triggered an alert');
  assert.deepEqual(await renderer.evaluate('globalThis.smokeTones'), []);
  assert.deepEqual(await main.evaluate('globalThis.smokeNotifications'), []);
  console.log('Historical decloak and new failed activation were ignored');

  await appendFile(log, entry(decloak), 'utf16le');
  const latest = await until('the appended decloak', async () => {
    const value = await state();
    return value.latestEventText && value;
  });
  assert.equal(latest.latestEventText, `${character} — ${decloak}`);
  console.log(`Detected: ${latest.latestEventText}`);

  const tones = await until('the two-tone warning', async () => {
    const result = await renderer.evaluate('globalThis.smokeTones');
    return result.length >= 2 && result;
  });
  assert.deepEqual(tones, [740, 988]);
  console.log(`Audio warning scheduled: ${tones.join(' Hz, ')} Hz`);

  await delay(5500);
  const notifications = await main.evaluate('globalThis.smokeNotifications');
  const final = await state();
  console.log(`Native notifications: ${JSON.stringify(notifications)}`);
  console.log(`Final warning: ${JSON.stringify(final.warning)}`);
  assert.deepEqual(notifications, [{
    title: `EVE decloak detected — ${character}`,
    body: decloak,
    status: 'shown',
  }]);
  assert.equal(final.warning, null);
  console.log('Windows smoke test passed');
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
