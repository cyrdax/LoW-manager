const elements = {
  statusText: document.querySelector('#status-text'),
  logDirectory: document.querySelector('#log-directory'),
  soundEnabled: document.querySelector('#sound-enabled'),
  notificationsEnabled: document.querySelector('#notifications-enabled'),
  startAtLogin: document.querySelector('#start-at-login'),
  latestEventText: document.querySelector('#latest-event-text'),
  warning: document.querySelector('#warning'),
  chooseFolder: document.querySelector('#choose-folder'),
  testAlert: document.querySelector('#test-alert'),
  eveConnect: document.querySelector('#eve-connect'),
  eveStatus: document.querySelector('#eve-status'),
  evePilots: document.querySelector('#eve-pilots'),
  eveReset: document.querySelector('#eve-reset'),
};

let eveBusy = false;
let knownPilots = null;
let eveError = '';
let activeChime = null;

function renderEve(state) {
  knownPilots = state;
  elements.eveConnect.disabled = eveBusy || Boolean(state.connectionMessage);
  elements.eveReset.hidden = !state.canReset;
  elements.eveStatus.textContent = eveError || (eveBusy ? 'Finish signing in in your browser.' : state.connectionMessage) || '';
  const rows = state.pilots.map(pilot => {
    const row = document.createElement('li');
    row.className = 'pilot-entry';
    const detail = document.createElement('div');
    const name = document.createElement('strong');
    name.textContent = pilot.name;
    const status = document.createElement('small');
    status.textContent = pilot.status === 'reconnect' ? 'Reconnect this pilot with EVE sign-in'
      : pilot.status === 'unavailable' ? 'Implant status unavailable'
        : pilot.checkedAt ? `Last checked ${new Date(pilot.checkedAt).toLocaleTimeString()}` : 'Linked';
    detail.append(name, status);
    const disconnect = document.createElement('button');
    disconnect.type = 'button';
    disconnect.textContent = 'Disconnect';
    disconnect.setAttribute('aria-label', `Disconnect ${pilot.name}`);
    disconnect.addEventListener('click', async () => {
      disconnect.disabled = true;
      eveError = '';
      try {
        renderEve(await window.cloakWatch.disconnectEvePilot(pilot.id));
      } catch {
        eveError = 'Could not disconnect this pilot. Try again.';
        renderEve(knownPilots);
      }
    });
    row.append(detail, disconnect);
    return row;
  });
  elements.evePilots.replaceChildren(...rows);
}

elements.eveReset.addEventListener('click', async () => {
  elements.eveReset.disabled = true;
  eveError = '';
  try {
    renderEve(await window.cloakWatch.resetEvePilots());
  } catch {
    eveError = 'Could not back up the old pilot links. Try again.';
    renderEve(knownPilots);
  } finally {
    elements.eveReset.disabled = false;
  }
});

elements.eveConnect.addEventListener('click', async () => {
  if (eveBusy || !knownPilots) return;
  eveBusy = true;
  eveError = '';
  renderEve(knownPilots);
  try {
    const state = await window.cloakWatch.connectEvePilot();
    eveError = state.error || '';
    knownPilots = state;
  } catch {
    eveError = 'Could not connect to EVE. Try again.';
  } finally {
    eveBusy = false;
    renderEve(knownPilots);
  }
});

function render(state) {
  elements.statusText.textContent = state.statusText;
  elements.logDirectory.textContent = state.logDirectory || 'No log folder selected';
  elements.soundEnabled.checked = state.soundEnabled;
  elements.notificationsEnabled.checked = state.notificationsEnabled;
  elements.startAtLogin.checked = state.startAtLogin;
  elements.latestEventText.textContent = state.latestEventText || 'No decloak detected this session.';
  elements.warning.textContent = state.warning || '';
  elements.warning.hidden = !state.warning;
}

async function run(button, action) {
  button.disabled = true;
  try {
    const state = await action();
    if (state) render(state);
  } catch (error) {
    elements.warning.textContent = error instanceof Error ? error.message : String(error);
    elements.warning.hidden = false;
  } finally {
    button.disabled = false;
  }
}

elements.chooseFolder.addEventListener('click', () => {
  void run(elements.chooseFolder, () => window.cloakWatch.chooseLogDirectory());
});
elements.testAlert.addEventListener('click', () => {
  void run(elements.testAlert, () => window.cloakWatch.testAlert());
});
elements.soundEnabled.addEventListener('change', () => {
  void window.cloakWatch.setSoundEnabled(elements.soundEnabled.checked).then(render);
});
elements.notificationsEnabled.addEventListener('change', () => {
  void window.cloakWatch.setNotificationsEnabled(elements.notificationsEnabled.checked).then(render);
});
elements.startAtLogin.addEventListener('change', () => {
  void window.cloakWatch.setStartAtLogin(elements.startAtLogin.checked).then(render);
});

window.cloakWatch.onState(render);
window.cloakWatch.onEvePilots(renderEve);
void window.cloakWatch.getEvePilots().then(renderEve).catch(() => {});
window.cloakWatch.onPlayPing(playPing);
void window.cloakWatch.getState().then(render);

function playPing() {
  if (!activeChime) {
    activeChime = playChime().finally(() => { activeChime = null; });
  }
  return activeChime;
}

async function playChime() {
  const AudioContext = window.AudioContext || window.webkitAudioContext;
  const context = new AudioContext();
  try {
    await context.resume();
    const start = context.currentTime + 0.02;
    tone(context, 740, start, 0.25);
    tone(context, 988, start + 0.31, 0.25);
    const lastNote = tone(context, 1175, start + 0.62, 0.56);
    await new Promise(resolve => lastNote.addEventListener('ended', resolve, { once: true }));
  } finally {
    await context.close();
  }
}

function tone(context, frequency, start, duration) {
  const oscillator = context.createOscillator();
  const gain = context.createGain();
  oscillator.type = 'sine';
  oscillator.frequency.value = frequency;
  gain.gain.setValueAtTime(0.0001, start);
  gain.gain.exponentialRampToValueAtTime(0.46, start + 0.025);
  gain.gain.setValueAtTime(0.46, start + duration - 0.11);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
  oscillator.connect(gain).connect(context.destination);
  oscillator.start(start);
  oscillator.stop(start + duration);
  return oscillator;
}
