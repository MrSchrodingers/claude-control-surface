import './style.css';
import { createHero } from './hero3d';
import { startGamepad } from './gamepad';
import { startSidecar } from './sidecar';
import { initInteractive, press } from './interactive';
import { getSessions, setTarget, doAction, doSwitch, doGoto, BUTTON_ACTION, type Session } from './control';

const canvas = document.getElementById('hero') as HTMLCanvasElement;
const hint = document.getElementById('hint') as HTMLElement;
const hero = createHero(canvas, (info) => {
  // eslint-disable-next-line no-console
  console.log('[hero]', info);
  if (info.startsWith('ERRO')) hint.hidden = false;
});

initInteractive();

// ----- connection state in the header -----
const conn = document.getElementById('conn') as HTMLElement;
const connState = document.getElementById('conn-state') as HTMLElement;
function setConnected(on: boolean): void {
  conn.dataset.connected = String(on);
  connState.textContent = on ? 'controle conectado' : 'controle desconectado';
}

const battWrap = document.getElementById('batt-wrap') as HTMLElement;
const battEl = document.getElementById('batt') as HTMLElement;
function updateBattery(pct: number, status: string): void {
  battWrap.hidden = false;
  battEl.textContent = `${pct}%${status === 'Charging' ? '+' : ''}`;
  battWrap.classList.toggle('low', pct <= 15 && status !== 'Charging');
}

// ----- transient toast -----
const toast = document.createElement('div');
toast.className = 'toast';
document.body.appendChild(toast);
let toastTimer = 0;
function showToast(msg: string, kind: 'ok' | 'warn' = 'ok'): void {
  toast.textContent = msg;
  toast.dataset.kind = kind;
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toast.classList.remove('show'), 1400);
}

// ----- apply a button press to the whole UI (callout + popup + 3D glow) -----
function applyPress(code: string, down: boolean): void {
  press(code, down);
  hero.setButtonGlow(code, down);
}
(window as unknown as { __press: typeof applyPress }).__press = applyPress;
(window as unknown as { __btn: (code: string, down: boolean) => void }).__btn = (c, d) => handleButton(c, d);
(window as unknown as { __stick: (s: 'l' | 'r', ax: number, ay: number) => void }).__stick =
  (s, ax, ay) => hero.setStick(s, ax, ay);

// ----- analog sticks -----
const dz = (v: number) => (Math.abs(v) < 0.12 ? 0 : v);
function applyAxes(axes: number[]): void {
  hero.setStick('l', dz(axes[0] ?? 0), dz(axes[1] ?? 0));
  hero.setStick('r', dz(axes[2] ?? 0), dz(axes[3] ?? 0));
}

// ----- fire real terminal actions for the mapped buttons -----
const lastFire = new Map<string, number>();
function debounced(key: string, ms: number): boolean {
  const now = performance.now();
  if (now - (lastFire.get(key) ?? 0) < ms) return false;
  lastFire.set(key, now);
  return true;
}

function markActive(id: string): void {
  rail.querySelectorAll('.scard').forEach((c) => {
    const el = c as HTMLElement;
    const isActive = el.dataset.id === id;
    el.classList.toggle('active', isActive);
    // viewing a session clears its attention (the "stops vibrating once seen" behaviour)
    if (isActive) {
      el.classList.remove('pulse');
      if (el.dataset.st === 'done' || el.dataset.st === 'wait') el.dataset.st = 'idle';
    }
  });
}

// Claude Code hook status -> update the matching rail chip(s)
function updateStatus(s: { cwd: string; label: string; status: string }): void {
  rail.querySelectorAll<HTMLElement>('.scard').forEach((c) => {
    if (c.dataset.cwd !== s.cwd) return;
    if (c.classList.contains('active')) return; // do not nag about the session in view
    c.dataset.st = s.status;
    c.classList.toggle('pulse', s.status === 'done' || s.status === 'wait');
  });
  if (s.status === 'done') showToast(`${s.label}: concluido`, 'ok');
  else if (s.status === 'wait') showToast(`${s.label}: aguardando voce`, 'warn');
}

async function runAction(action: string): Promise<void> {
  if (!action) return;
  if (!debounced(`a:${action}`, 140)) return; // client-side guard (server also debounces)
  const r = await doAction(action);
  if (r.ok) showToast(`${action} -> ${String(r.target)}`, 'ok');
  else if (r.reason === 'debounced') { /* duplicate within the window; ignore quietly */ }
  else if (r.reason === 'no target set') showToast('escolha uma sessao-alvo (clique na rail)', 'warn');
  else if (r.reason === 'helper offline') showToast('helper offline: node control-server/server.mjs', 'warn');
  else showToast(String(r.reason), 'warn');
}
const fireAction = (code: string): Promise<void> => runAction(BUTTON_ACTION[code]);

async function fireSwitch(dir: 'next' | 'prev'): Promise<void> {
  if (!debounced('switch', 220)) return;
  const r = await doSwitch(dir);
  if (r.ok) { markActive(String(r.id)); showToast(`alvo: ${String(r.target)}`, 'ok'); }
  else if (r.reason === 'helper offline') showToast('helper offline', 'warn');
}

// ----- input: evdev sidecar (primary, focus-independent + real rumble) + Gamepad API fallback -----
let sidecarConnected = false;

function doRumble(): void {
  // tuned to be felt: the earlier weak/short tick was imperceptible on this DS4
  if (sidecarConnected) side.rumble(0.6, 0.35, 150); // real FF via the sidecar
  else pad.rumble(0.4, 0.2, 90);                     // browser best-effort (DS4/BT often ignores)
}

// chord layers: hold L2 (control) or R2 (macros) + a face button for a second action set
const CHORD_L2: Record<string, string> = { circle: 'interrupt', cross: 'approve_always', square: 'clearline' };
const CHORD_R2: Record<string, string> = { cross: 'macro_continue', square: 'macro_compact', triangle: 'macro_cost', circle: 'macro_help' };
let l2Held = false;
let r2Held = false;

function handleButton(code: string, down: boolean): void {
  setConnected(true);
  applyPress(code, down);
  if (code === 'share') { pttToggle(down); return; } // push-to-talk needs both edges
  if (code === 'l2') { l2Held = down; return; }      // control modifier
  if (code === 'r2') { r2Held = down; return; }      // macro modifier
  if (!down) return;
  doRumble();
  if (l2Held && CHORD_L2[code]) { void runAction(CHORD_L2[code]); return; }
  if (r2Held && CHORD_R2[code]) { void runAction(CHORD_R2[code]); return; }
  if (code === 'l1') void fireSwitch('prev');
  else if (code === 'r1') handleR1();
  else void fireAction(code);
}

// R1: single tap -> next session; double tap (<=350ms) -> jump to the next session that
// needs attention (done/wait). Single is delayed slightly so a double can pre-empt it.
let r1Last = 0;
let r1Timer = 0;
function handleR1(): void {
  const now = performance.now();
  if (now - r1Last < 350) {
    clearTimeout(r1Timer);
    r1Last = 0;
    void fireAttentionJump();
  } else {
    r1Last = now;
    clearTimeout(r1Timer);
    r1Timer = window.setTimeout(() => { r1Last = 0; void fireSwitch('next'); }, 320);
  }
}

async function fireAttentionJump(): Promise<void> {
  const chips = Array.from(rail.querySelectorAll<HTMLElement>('.scard'));
  const attention = chips.filter((c) => c.dataset.st === 'done' || c.dataset.st === 'wait');
  if (!attention.length) { showToast('nada pedindo atencao', 'warn'); return; }
  const target = attention.find((c) => !c.classList.contains('active')) ?? attention[0];
  const id = target.dataset.id as string;
  const r = await doGoto(id);
  if (r.ok) { markActive(id); showToast(`atencao: ${target.querySelector('.snm')?.textContent ?? ''}`, 'ok'); }
}

// ----- push-to-talk (Share held): record with a mic-gain boost, transcribe via local Whisper -----
let pttActive = false;
let micStream: MediaStream | null = null;
let mediaRec: MediaRecorder | null = null;
let recChunks: Blob[] = [];
let selectedMicId = '';

function cleanupPtt(): void {
  pttActive = false;
  micStream?.getTracks().forEach((t) => t.stop());
  micStream = null;
  mediaRec = null;
}

async function pttStart(): Promise<void> {
  if (pttActive) return;
  pttActive = true;
  try {
    // source-level autoGainControl boosts a quiet mic cleanly; a post gain node clipped/
    // distorted the signal and wrecked accuracy, so we record the raw mic stream.
    const audio: MediaTrackConstraints = { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 };
    if (selectedMicId) audio.deviceId = { exact: selectedMicId };
    micStream = await navigator.mediaDevices.getUserMedia({ audio });
    void refreshMics(); // device labels become available once permission is granted
  } catch {
    pttActive = false;
    showToast('sem acesso ao microfone', 'warn');
    return;
  }
  recChunks = [];
  mediaRec = new MediaRecorder(micStream, { mimeType: 'audio/webm', audioBitsPerSecond: 128000 });
  mediaRec.ondataavailable = (e) => { if (e.data.size) recChunks.push(e.data); };
  mediaRec.onstop = async () => {
    const blob = new Blob(recChunks, { type: 'audio/webm' });
    cleanupPtt();
    if (blob.size < 1400) { showToast('nada captado (fale mais / segure mais)', 'warn'); return; }
    showToast('transcrevendo...', 'ok');
    try {
      const r = await fetch('http://127.0.0.1:8791/transcribe', { method: 'POST', headers: { 'content-type': 'audio/webm' }, body: blob });
      const j = await r.json();
      if (j.ok && j.voice) showToast(`comando: ${String(j.command)} -> ${String(j.target ?? '')}`, 'ok');
      else if (j.ok) showToast(`ditado -> ${String(j.target ?? 'sem alvo')}: "${String(j.text).slice(0, 50)}"`, 'ok');
      else showToast(`voz: ${String(j.reason ?? 'falhou')}`, 'warn');
    } catch { showToast('helper offline', 'warn'); }
  };
  mediaRec.start();
  doRumble();
  showToast('gravando... (segure Share)', 'ok');
}

function pttToggle(down: boolean): void {
  if (down) { void pttStart(); return; }
  if (mediaRec && mediaRec.state === 'recording') {
    const rec = mediaRec;
    setTimeout(() => { try { rec.stop(); } catch { /* already stopped */ } }, 250); // catch trailing words
  }
}

// The sidecar becomes the ACTIVE source only once it delivers a real input event, not on
// mere connection. Until then the Gamepad API stays live, so a silent sidecar never regresses
// input that previously worked.
const side = startSidecar({
  onConnect: () => setConnected(true),
  onDisconnect: () => { sidecarConnected = false; },
  onButton: (code, down) => { sidecarConnected = true; handleButton(code, down); },
  onAxes: (axes) => { sidecarConnected = true; applyAxes(axes); },
  onStatus: updateStatus,
  onBatt: updateBattery,
});

const pad = startGamepad({
  onConnect: () => setConnected(true),
  onDisconnect: () => { if (!sidecarConnected) setConnected(false); },
  onButton: (code, down) => { if (!sidecarConnected) handleButton(code, down); },
  onAxes: (axes) => { if (!sidecarConnected) applyAxes(axes); },
});
if (pad.connected()) setConnected(true);

// ----- session rail = target picker (real claude sessions from the helper) -----
const rail = document.getElementById('rail') as HTMLElement;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string));

function renderRail(sessions: Session[], active: string | null): void {
  if (!sessions.length) {
    rail.innerHTML = '<div class="rail-empty">helper offline ou sem sessoes claude &mdash; inicie: <code>node control-server/server.mjs</code></div>';
    return;
  }
  rail.innerHTML = sessions.map((s) => `
    <button class="scard${s.id === active ? ' active' : ''}" data-id="${esc(s.id)}" data-cwd="${esc(s.cwd)}" data-st="idle" type="button">
      <div class="sb"></div>
      <div><div class="snm">${esc(s.label)}</div><div class="sst">${esc(s.cwd)}</div></div>
    </button>`).join('');
  rail.querySelectorAll<HTMLElement>('.scard').forEach((el) => {
    el.addEventListener('click', async () => {
      const id = el.dataset.id as string;
      const r = await setTarget(id);
      if (r.ok) {
        markActive(id); // sets active + clears that chip's attention pulse
        showToast(`alvo: ${esc(el.querySelector('.snm')?.textContent ?? '')}`, 'ok');
      }
    });
  });
}

async function refreshSessions(): Promise<void> {
  const { sessions, activeTarget } = await getSessions();
  renderRail(sessions, activeTarget);
}
void refreshSessions();
setInterval(() => void refreshSessions(), 8000);

// ----- microphone picker (system default is often the wrong input; e.g. line-in vs headset) -----
const micSel = document.getElementById('mic') as HTMLSelectElement;
micSel.addEventListener('change', () => { selectedMicId = micSel.value; });

async function refreshMics(): Promise<void> {
  if (!navigator.mediaDevices?.enumerateDevices) return;
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const mics = devices.filter((d) => d.kind === 'audioinput');
    const cur = micSel.value;
    micSel.innerHTML = '<option value="">mic: padrao</option>'
      + mics.map((d, i) => `<option value="${esc(d.deviceId)}">${esc(d.label || `mic ${i + 1}`)}</option>`).join('');
    if (cur && mics.some((m) => m.deviceId === cur)) micSel.value = cur;
  } catch { /* ignore */ }
}
void refreshMics();
navigator.mediaDevices?.addEventListener?.('devicechange', () => void refreshMics());
