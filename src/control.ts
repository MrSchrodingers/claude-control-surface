// Client for the local control helper (control-server/server.mjs). All calls are best-effort:
// if the helper is not running, they resolve to a disabled result instead of throwing.

const BASE = 'http://127.0.0.1:8791';

export interface Session { id: string; label: string; cwd: string; pid: number; }
export interface SessionsResult { sessions: Session[]; activeTarget: string | null; up: boolean; }

async function post(path: string, body: unknown): Promise<{ ok: boolean; reason?: string; [k: string]: unknown }> {
  try {
    const r = await fetch(`${BASE}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return r.json();
  } catch {
    return { ok: false, reason: 'helper offline' };
  }
}

export async function getSessions(): Promise<SessionsResult> {
  try {
    const r = await fetch(`${BASE}/sessions`);
    const j = await r.json();
    return { sessions: j.sessions ?? [], activeTarget: j.activeTarget ?? null, up: true };
  } catch {
    return { sessions: [], activeTarget: null, up: false };
  }
}

export const setTarget = (id: string) => post('/target', { id });
export const doAction = (action: string) => post('/action', { action });
export const doSwitch = (dir: 'next' | 'prev') => post('/switch', { dir });
export const doGoto = (id: string) => post('/goto', { id });
export const doSay = (text: string) => post('/say', { text });

// which button fires which terminal action; l1/r1 use doSwitch, not doAction
export const BUTTON_ACTION: Record<string, string> = {
  cross: 'approve',
  circle: 'reject',
  triangle: 'model',
  square: 'slash',
  up: 'up',
  down: 'down',
  left: 'left',
  right: 'right',
};
