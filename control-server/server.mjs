// Local control helper: maps a fixed set of button actions to Konsole D-Bus sendText on a
// chosen Claude Code session. Read the design doc before changing the security posture.
//
// Safety posture (bypassPermissions is on in the user's sessions, so Enter is consequential):
//  - binds to 127.0.0.1 only
//  - only ever targets a session whose foreground process is `claude`
//  - translates a button action into a FIXED escape sequence; never sends free text
//  - requires an explicit target (no default) so no stray press reaches a real session

import http from 'node:http';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import readline from 'node:readline';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const execFileP = promisify(execFile);
const QDBUS = '/usr/bin/qdbus-qt6';
const PORT = 8791;

// Only the app's own origins may drive this helper. A browser ALWAYS sends Origin on a
// cross-origin request (JS cannot forge it), so rejecting foreign origins blocks drive-by
// attacks from any other site the user has open. Requests with no Origin (curl, same-process)
// are local and trusted. NEVER use a wildcard here: it would let any website POST /action or
// /say into a bypassPermissions session (drive-by RCE).
const ALLOWED_ORIGINS = new Set([
  'http://127.0.0.1:5174', 'http://localhost:5174', // Vite dev server
  'http://127.0.0.1:4173', 'http://localhost:4173', // vite preview
]);
function originOk(req) {
  const o = req.headers.origin;
  return { ok: !o || ALLOWED_ORIGINS.has(o), acao: o || '*' };
}

async function qdbus(...args) {
  try {
    const { stdout } = await execFileP(QDBUS, args, { timeout: 2500 });
    return stdout.trim();
  } catch {
    return '';
  }
}

// button action -> fixed sequence sent to the terminal (no free text from the client)
// NOTE: a raw-mode TUI (like the Claude CLI) reads Enter as carriage return (\r), not \n.
// Sending \n only inserts a newline into the input buffer; \r actually submits.
const SEQ = {
  approve: '\r',
  reject: '\x1b',
  up: '\x1b[A',
  down: '\x1b[B',
  left: '\x1b[D',
  right: '\x1b[C',
  model: '/model\r', // type the command and submit it, opening the model picker
  slash: '/',        // open the slash-command menu (no submit needed)
  // chord layer (L2 = control): reached only via a held-modifier gesture
  interrupt: '\x03',       // Ctrl-C: stop a runaway agent
  approve_always: '\x1b[B\r', // move to the 2nd option ("yes, don't ask again") and submit
  clearline: '\x15',       // Ctrl-U: clear the input line
  // macro layer (R2): canned commands that submit
  macro_continue: 'continue\r',
  macro_compact: '/compact\r',
  macro_cost: '/cost\r',
  macro_help: '/help\r',
};

// Parse a short spoken phrase into a control command (pt, accent-insensitive). Long phrases
// (> 4 words) are treated as dictation, not commands, to avoid hijacking free-form speech.
const vnorm = (s) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
function parseVoiceCommand(text) {
  const t = vnorm(text);
  if (!t || t.split(' ').length > 4) return null;
  const ACT = {
    approve: ['aprovar', 'aprova', 'aprovado', 'confirmar', 'confirma'],
    reject: ['reprovar', 'reprova', 'cancelar', 'cancela', 'negar', 'nega'],
    interrupt: ['interromper', 'interrompe', 'parar', 'para', 'pare', 'stop'],
    macro_continue: ['continuar', 'continua', 'continue', 'seguir', 'segue'],
    macro_compact: ['compactar', 'compacta', 'compact'],
    model: ['modelo', 'trocar modelo', 'mudar modelo'],
  };
  for (const [action, phrases] of Object.entries(ACT)) if (phrases.includes(t)) return { kind: 'action', action };
  if (['proxima', 'proximo', 'proxima sessao', 'avancar', 'avanca'].includes(t)) return { kind: 'nav', dir: 'next' };
  if (['anterior', 'voltar', 'volta', 'sessao anterior'].includes(t)) return { kind: 'nav', dir: 'prev' };
  if (['atencao', 'pendente', 'quem terminou', 'proxima atencao'].includes(t)) return { kind: 'attention' };
  return null;
}

async function listClaudeSessions() {
  const out = [];
  const services = (await qdbus())
    .split('\n')
    .map((s) => s.trim())
    .filter((s) => /^org\.kde\.konsole-\d+$/.test(s));
  for (const svc of services) {
    const objs = (await qdbus(svc)).split('\n').map((o) => o.trim());
    const sessions = objs.filter((o) => /^\/Sessions\/\d+$/.test(o));
    for (const sess of sessions) {
      const pid = await qdbus(svc, sess, 'org.kde.konsole.Session.foregroundProcessId');
      if (!pid) continue;
      let comm = '';
      let cwd = '';
      try { comm = fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim(); } catch { /* gone */ }
      try { cwd = fs.readlinkSync(`/proc/${pid}/cwd`); } catch { /* gone */ }
      if (comm === 'claude') {
        out.push({ id: `${svc}${sess}`, svc, sess, pid: Number(pid), cwd, label: cwd.split('/').pop() || cwd });
      }
    }
  }
  return out;
}

let activeTarget = null; // session id string, set explicitly via POST /target

// debounce identical actions (catches a physical double-tap AND two app tabs both firing)
const lastFire = new Map();
function fireOnce(key, ms) {
  const now = Date.now();
  if (now - (lastFire.get(key) ?? 0) < ms) return false;
  lastFire.set(key, now);
  return true;
}

// Raise + focus the Konsole window for a given konsole PID, via a one-shot KWin script
// (the only Wayland-safe way to activate an arbitrary window). Best-effort.
async function activateWindow(konsolePid) {
  if (!konsolePid) return;
  const js = [
    '(function(){',
    `  var pid = ${konsolePid};`,
    '  var ws = (typeof workspace.windowList === "function") ? workspace.windowList() : workspace.clientList();',
    '  for (var i = 0; i < ws.length; i++) {',
    '    if (ws[i].pid === pid) { workspace.activeWindow = ws[i]; print("DS4ACT ok " + ws[i].caption); return; }',
    '  }',
    '  print("DS4ACT none " + pid);',
    '})();',
  ].join('\n');
  const file = '/tmp/ds4-kwin-activate.js';
  try { fs.writeFileSync(file, js); } catch { return; }
  await qdbus('org.kde.KWin', '/Scripting', 'org.kde.kwin.Scripting.unloadScript', 'ds4activate');
  await qdbus('org.kde.KWin', '/Scripting', 'org.kde.kwin.Scripting.loadScript', file, 'ds4activate');
  await qdbus('org.kde.KWin', '/Scripting', 'org.kde.kwin.Scripting.start');
}

const konsolePidOf = (svc) => Number(String(svc).split('-').pop());

// Make a specific session the active target: select its tab and raise its konsole window.
async function gotoSession(t) {
  activeTarget = t.id;
  clearAttention(t.cwd); // viewing a session clears its recurring attention
  const n = Number(t.sess.split('/').pop());
  await qdbus(t.svc, '/Windows/1', 'org.kde.konsole.Window.setCurrentSession', String(n));
  await activateWindow(konsolePidOf(t.svc));
  return { ok: true, target: t.label, id: t.id };
}

async function switchTarget(dir) {
  if (!fireOnce('switch', 180)) return { ok: false, reason: 'debounced' };
  const sessions = await listClaudeSessions();
  if (!sessions.length) return { ok: false, reason: 'no sessions' };
  let idx = sessions.findIndex((s) => s.id === activeTarget);
  idx = idx < 0 ? 0 : (idx + (dir === 'prev' ? -1 : 1) + sessions.length) % sessions.length;
  return gotoSession(sessions[idx]);
}

async function sendAction(action) {
  const seq = SEQ[action];
  if (seq === undefined) return { ok: false, reason: `unknown action ${action}` };
  if (!activeTarget) return { ok: false, reason: 'no target set' };
  if (!fireOnce(`a:${action}`, 120)) return { ok: false, reason: 'debounced' };
  const sessions = await listClaudeSessions();
  const t = sessions.find((s) => s.id === activeTarget);
  if (!t) return { ok: false, reason: 'target no longer a claude session' };
  await qdbus(t.svc, t.sess, 'org.kde.konsole.Session.sendText', seq);
  return { ok: true, action, target: t.label };
}

function send(res, code, body, acao) {
  res.writeHead(code, {
    'content-type': 'application/json',
    'access-control-allow-origin': acao || '*',
    'access-control-allow-headers': 'content-type',
    'access-control-allow-methods': 'GET,POST,OPTIONS',
    vary: 'Origin',
  });
  res.end(JSON.stringify(body));
}

function readJson(req) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 1e4) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch { resolve({}); } });
  });
}

// ---- DS4 sidecar (evdev): focus-independent input + rumble ----
const SIDECAR_BIN = 'ds4-sidecar/target/debug/ds4-sidecar';
let sidecar = null;
let controllerUp = false;
const sseClients = new Set();

function sseBroadcast(obj) {
  const line = `data: ${JSON.stringify(obj)}\n\n`;
  for (const res of sseClients) { try { res.write(line); } catch { /* client gone */ } }
}

function rumbleSidecar(strong, weak, ms) {
  if (sidecar && sidecar.stdin.writable) {
    sidecar.stdin.write(`${JSON.stringify({ cmd: 'rumble', strong, weak, ms })}\n`);
    return true;
  }
  return false;
}

function startSidecar() {
  let p;
  try { p = spawn(SIDECAR_BIN, [], { stdio: ['pipe', 'pipe', 'pipe'] }); }
  catch { setTimeout(startSidecar, 3000); return; }
  sidecar = p;
  const rl = readline.createInterface({ input: p.stdout });
  rl.on('line', (line) => {
    let ev;
    try { ev = JSON.parse(line); } catch { return; }
    if (ev.t === 'caps') { controllerUp = true; sseBroadcast({ t: 'conn', up: true, name: ev.name, ff: ev.ff }); }
    sseBroadcast(ev);
  });
  p.stderr.on('data', () => { /* ignore */ });
  p.on('error', () => { /* spawn failed; exit handler retries */ });
  p.on('exit', () => {
    sidecar = null;
    if (controllerUp) sseBroadcast({ t: 'conn', up: false });
    controllerUp = false;
    setTimeout(startSidecar, 2500); // controller may (re)connect
  });
}
startSidecar();

// ---- speech-to-text worker (faster-whisper; model stays warm across utterances) ----
const STT_PY = 'stt/venv/bin/python';
const STT_WORKER = 'stt/worker.py';
let sttProc = null;
let sttReady = false;
const sttQueue = [];
let sttBuf = '';

function startStt() {
  let p;
  try {
    p = spawn(STT_PY, [STT_WORKER], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, STT_MODEL: process.env.STT_MODEL || 'medium' },
    });
  } catch { setTimeout(startStt, 5000); return; }
  sttProc = p;
  p.stdout.on('data', (d) => {
    sttBuf += d.toString();
    let idx;
    while ((idx = sttBuf.indexOf('\n')) >= 0) {
      const line = sttBuf.slice(0, idx);
      sttBuf = sttBuf.slice(idx + 1);
      if (line === 'READY') { sttReady = true; continue; }
      const resolve = sttQueue.shift();
      if (resolve) resolve(line);
    }
  });
  p.stderr.on('data', () => { /* model load / vad logs */ });
  p.on('error', () => {});
  p.on('exit', () => { sttReady = false; sttProc = null; sttQueue.splice(0).forEach((r) => r('')); setTimeout(startStt, 3000); });
}
startStt();

function transcribe(audioPath) {
  return new Promise((resolve) => {
    if (!sttProc || !sttProc.stdin.writable) return resolve('');
    sttQueue.push(resolve);
    sttProc.stdin.write(`${audioPath}\n`);
  });
}

function readBuffer(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size > 20e6) req.destroy(); else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', () => resolve(Buffer.alloc(0)));
  });
}

// ---- DS4 lightbar (sysfs LEDs; needs the udev rule for write access) + battery ----
function ledBase() {
  try {
    for (const d of fs.readdirSync('/sys/class/leds')) {
      if (!/:red$/.test(d)) continue;
      try { if (/054C/i.test(fs.realpathSync(`/sys/class/leds/${d}`))) return d.replace(/:red$/, ''); } catch { /* skip */ }
    }
  } catch { /* no leds */ }
  return null;
}
function setLightbar(r, g, b) {
  const base = ledBase();
  if (!base) return false;
  try {
    fs.writeFileSync(`/sys/class/leds/${base}:red/brightness`, String(r));
    fs.writeFileSync(`/sys/class/leds/${base}:green/brightness`, String(g));
    fs.writeFileSync(`/sys/class/leds/${base}:blue/brightness`, String(b));
    return true;
  } catch { return false; } // no write access until the udev rule is installed
}

function batteryInfo() {
  try {
    const bat = fs.readdirSync('/sys/class/power_supply').find((d) => /ps-controller-battery/.test(d));
    if (!bat) return null;
    return {
      pct: Number(fs.readFileSync(`/sys/class/power_supply/${bat}/capacity`, 'utf8').trim()),
      status: fs.readFileSync(`/sys/class/power_supply/${bat}/status`, 'utf8').trim(),
    };
  } catch { return null; }
}

// recurring attention: while a session is done/waiting and unseen, re-buzz + tint the lightbar
const pendingAttention = new Map(); // cwd -> 'done' | 'wait'
function rumblePattern(kind) {
  if (kind === 'done') { rumbleSidecar(0.85, 0.5, 240); setTimeout(() => rumbleSidecar(0.85, 0.5, 150), 360); }
  else if (kind === 'wait') { rumbleSidecar(0.4, 0.8, 480); }
  else if (kind === 'err') { for (let i = 0; i < 3; i++) setTimeout(() => rumbleSidecar(0.9, 0.6, 110), i * 190); }
}
function aggregate() {
  const vals = [...pendingAttention.values()];
  if (vals.includes('done')) return 'done';
  if (vals.includes('wait')) return 'wait';
  return 'idle';
}
function refreshLightbar() {
  const a = aggregate();
  if (a === 'done') setLightbar(0, 255, 40);
  else if (a === 'wait') setLightbar(255, 130, 0);
  else setLightbar(0, 0, 45); // idle: dim blue
}
function clearAttention(cwd) {
  if (pendingAttention.delete(cwd)) refreshLightbar();
}
setInterval(() => { if (pendingAttention.size) rumblePattern(aggregate()); refreshLightbar(); }, 18000);

let lastBatt = null;
function pollBattery() {
  const b = batteryInfo();
  if (b) { lastBatt = b; sseBroadcast({ t: 'batt', pct: b.pct, status: b.status }); }
}
setInterval(pollBattery, 30000);
setTimeout(pollBattery, 1500);

const server = http.createServer(async (req, res) => {
  const cors = originOk(req);
  if (!cors.ok) { res.writeHead(403, { 'content-type': 'text/plain' }); res.end('forbidden origin'); return; }
  const reply = (code, body) => send(res, code, body, cors.acao);
  if (req.method === 'OPTIONS') return reply(204, {});
  if (req.method === 'GET' && req.url === '/events') {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'access-control-allow-origin': cors.acao,
      vary: 'Origin',
    });
    res.write(`data: ${JSON.stringify({ t: 'conn', up: controllerUp })}\n\n`);
    if (lastBatt) res.write(`data: ${JSON.stringify({ t: 'batt', pct: lastBatt.pct, status: lastBatt.status })}\n\n`);
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    return;
  }
  try {
    if (req.method === 'GET' && req.url === '/sessions') {
      const sessions = await listClaudeSessions();
      return reply(200, { sessions, activeTarget });
    }
    if (req.method === 'POST' && req.url === '/target') {
      const { id } = await readJson(req);
      const t = (await listClaudeSessions()).find((s) => s.id === id);
      if (!t) return reply(400, { ok: false, reason: 'not a claude session' });
      activeTarget = id;
      clearAttention(t.cwd); // viewing clears attention
      return reply(200, { ok: true, activeTarget });
    }
    if (req.method === 'POST' && req.url === '/action') {
      const { action } = await readJson(req);
      // always 200: the client checks the ok field; non-2xx just spams the browser console
      return reply(200, await sendAction(action));
    }
    if (req.method === 'POST' && req.url === '/switch') {
      const { dir } = await readJson(req);
      return reply(200, await switchTarget(dir === 'prev' ? 'prev' : 'next'));
    }
    if (req.method === 'POST' && req.url === '/goto') {
      const { id } = await readJson(req);
      const t = (await listClaudeSessions()).find((s) => s.id === id);
      if (!t) return reply(400, { ok: false, reason: 'not a claude session' });
      return reply(200, await gotoSession(t));
    }
    // push-to-talk dictation: type the transcript into the target's input, WITHOUT submitting
    // (control chars incl. CR/LF stripped, capped) so the user reviews and presses Cross.
    if (req.method === 'POST' && req.url === '/say') {
      if (!activeTarget) return reply(200, { ok: false, reason: 'no target set' });
      const { text } = await readJson(req);
      // eslint-disable-next-line no-control-regex
      const clean = String(text || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 2000);
      if (!clean) return reply(200, { ok: false, reason: 'empty' });
      const t = (await listClaudeSessions()).find((s) => s.id === activeTarget);
      if (!t) return reply(409, { ok: false, reason: 'target gone' });
      await qdbus(t.svc, t.sess, 'org.kde.konsole.Session.sendText', clean);
      return reply(200, { ok: true, target: t.label, chars: clean.length });
    }
    // push-to-talk via local Whisper: raw audio body -> transcript -> inject (no submit)
    if (req.method === 'POST' && req.url === '/transcribe') {
      const buf = await readBuffer(req);
      if (!buf.length) return reply(200, { ok: false, reason: 'no audio' });
      if (!sttReady) return reply(200, { ok: false, reason: 'stt carregando (modelo baixando na 1a vez)' });
      const file = path.join(os.tmpdir(), `ds4-stt-${Date.now()}.webm`);
      fs.writeFileSync(file, buf);
      // eslint-disable-next-line no-control-regex
      const text = (await transcribe(file)).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 2000);
      try { fs.unlinkSync(file); } catch { /* ignore */ }
      if (!text) return reply(200, { ok: false, reason: 'nada captado' });
      // short phrase that matches the grammar -> execute as a voice command
      const cmd = parseVoiceCommand(text);
      if (cmd?.kind === 'action') {
        const r = await sendAction(cmd.action);
        return reply(200, { ok: r.ok, voice: true, command: cmd.action, target: r.target, reason: r.reason });
      }
      if (cmd?.kind === 'nav') {
        const r = await switchTarget(cmd.dir);
        return reply(200, { ok: r.ok, voice: true, command: `switch ${cmd.dir}`, target: r.target, reason: r.reason });
      }
      if (cmd?.kind === 'attention') {
        const firstCwd = [...pendingAttention.keys()][0];
        const t = firstCwd ? (await listClaudeSessions()).find((s) => s.cwd === firstCwd) : null;
        if (t) { const r = await gotoSession(t); return reply(200, { ok: true, voice: true, command: 'atencao', target: r.target }); }
        return reply(200, { ok: false, voice: true, reason: 'nada pedindo atencao' });
      }
      // otherwise, dictate the text into the target's input (no submit)
      let injected = false;
      let target = null;
      if (activeTarget) {
        const t = (await listClaudeSessions()).find((s) => s.id === activeTarget);
        if (t) { await qdbus(t.svc, t.sess, 'org.kde.konsole.Session.sendText', text); injected = true; target = t.label; }
      }
      return reply(200, { ok: true, text, injected, target });
    }
    if (req.method === 'POST' && req.url === '/rumble') {
      const { strong = 0.3, weak = 0.15, ms = 120 } = await readJson(req);
      return reply(200, { ok: rumbleSidecar(strong, weak, ms) });
    }
    // Claude Code hooks POST here (Stop / Notification / SubagentStop / UserPromptSubmit).
    // We map the event to a session status, rumble on completion, and push status to the UI.
    if (req.method === 'POST' && req.url === '/hook') {
      const body = await readJson(req);
      const evt = String(body.hook_event_name || body.event || '');
      const cwd = String(body.cwd || '');
      const label = cwd.split('/').pop() || cwd;
      // Only the main Stop means "your turn / done". SubagentStop fires while the main agent
      // is STILL running (subagents finish first), so it must NOT mark the session done.
      let status = null;
      if (evt === 'Stop') status = 'done';
      else if (evt === 'Notification') status = 'wait';
      else if (evt === 'UserPromptSubmit' || evt === 'SubagentStop') status = 'run';
      if (status) {
        sseBroadcast({ t: 'status', cwd, label, status, event: evt });
        if (status === 'done') { pendingAttention.set(cwd, 'done'); rumblePattern('done'); refreshLightbar(); }
        else if (status === 'wait') { pendingAttention.set(cwd, 'wait'); rumblePattern('wait'); refreshLightbar(); }
        else if (status === 'run') clearAttention(cwd); // active again -> no longer pending
      }
      return reply(200, { ok: true, status });
    }
    return reply(404, { ok: false, reason: 'not found' });
  } catch (e) {
    return reply(500, { ok: false, reason: String(e && e.message) });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  // eslint-disable-next-line no-console
  console.log(`[control] listening on http://127.0.0.1:${PORT}  (actions: ${Object.keys(SEQ).join(', ')})`);
});
