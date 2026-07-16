// Receives DS4 input from the local helper's evdev sidecar over SSE (focus-independent,
// unlike the Gamepad API) and sends rumble back. Mirrors the gamepad hook interface so
// main.ts can treat it as the primary source with the Gamepad API as a fallback.

import type { GamepadHooks } from './gamepad';

const BASE = 'http://127.0.0.1:8791';

export interface SidecarHandle {
  stop(): void;
  rumble(strong: number, weak: number, ms: number): void;
  connected(): boolean;
}

export interface StatusEvent { cwd: string; label: string; status: string; event: string; }

export interface SidecarHooks extends GamepadHooks {
  // Claude Code hook status pushed from the server (agent finished / needs input / running)
  onStatus?(s: StatusEvent): void;
  onBatt?(pct: number, status: string): void;
}

export function startSidecar(hooks: SidecarHooks): SidecarHandle {
  let up = false;
  const axes = [0, 0, 0, 0]; // lx, ly, rx, ry
  const dpad = { x: 0, y: 0 };
  let es: EventSource | null = new EventSource(`${BASE}/events`);

  const norm = (raw: number) => Math.max(-1, Math.min(1, (raw - 128) / 128));

  // hat axis -> synthesized directional button transitions
  function setDpad(nx: number, ny: number): void {
    if (nx !== dpad.x) {
      if (dpad.x < 0) hooks.onButton?.('left', false);
      if (dpad.x > 0) hooks.onButton?.('right', false);
      if (nx < 0) hooks.onButton?.('left', true);
      if (nx > 0) hooks.onButton?.('right', true);
      dpad.x = nx;
    }
    if (ny !== dpad.y) {
      if (dpad.y < 0) hooks.onButton?.('up', false);
      if (dpad.y > 0) hooks.onButton?.('down', false);
      if (ny < 0) hooks.onButton?.('up', true);
      if (ny > 0) hooks.onButton?.('down', true);
      dpad.y = ny;
    }
  }

  es.onmessage = (e) => {
    let ev: { t: string; [k: string]: unknown };
    try { ev = JSON.parse(e.data); } catch { return; }
    if (ev.t === 'conn') {
      up = !!ev.up;
      if (up) hooks.onConnect?.({ id: String(ev.name ?? 'DualShock 4 (evdev)'), index: 0 });
      else hooks.onDisconnect?.();
    } else if (ev.t === 'status') {
      hooks.onStatus?.({ cwd: String(ev.cwd), label: String(ev.label), status: String(ev.status), event: String(ev.event) });
    } else if (ev.t === 'batt') {
      hooks.onBatt?.(Number(ev.pct), String(ev.status));
    } else if (ev.t === 'btn') {
      hooks.onButton?.(String(ev.code), !!ev.down);
    } else if (ev.t === 'axis') {
      const raw = Number(ev.raw);
      switch (ev.code) {
        case 'lx': axes[0] = norm(raw); hooks.onAxes?.(axes.slice()); break;
        case 'ly': axes[1] = norm(raw); hooks.onAxes?.(axes.slice()); break;
        case 'rx': axes[2] = norm(raw); hooks.onAxes?.(axes.slice()); break;
        case 'ry': axes[3] = norm(raw); hooks.onAxes?.(axes.slice()); break;
        case 'dpad_x': setDpad(Math.sign(raw), dpad.y); break;
        case 'dpad_y': setDpad(dpad.x, Math.sign(raw)); break;
        default: break;
      }
    }
  };
  es.onerror = () => { /* EventSource auto-reconnects; helper may be down */ };

  return {
    stop() { es?.close(); es = null; },
    connected() { return up; },
    rumble(strong, weak, ms) {
      fetch(`${BASE}/rumble`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ strong, weak, ms }),
      }).catch(() => { /* helper offline */ });
    },
  };
}
