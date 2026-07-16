// Reads a connected DualShock 4 through the browser Gamepad API (works in Chrome/Electron
// with the pad connected), emitting button down/up transitions and axis values, and exposing
// rumble via the vibration actuator. No native code or permissions required.

// Standard-mapping button index -> normalized name (DS4 in "standard" gamepad mapping).
const BTN: readonly string[] = [
  'cross', 'circle', 'square', 'triangle',
  'l1', 'r1', 'l2', 'r2',
  'share', 'options', 'l3', 'r3',
  'up', 'down', 'left', 'right',
  'ps', 'touch',
];

export interface GamepadHooks {
  onConnect?(info: { id: string; index: number }): void;
  onDisconnect?(): void;
  onButton?(code: string, pressed: boolean): void;
  onAxes?(axes: number[]): void;
}

export interface GamepadHandle {
  stop(): void;
  /** Play a rumble effect on the active pad. Magnitudes 0..1, ms duration. */
  rumble(strong: number, weak: number, ms: number): void;
  connected(): boolean;
}

export function startGamepad(hooks: GamepadHooks): GamepadHandle {
  let activeIndex: number | null = null;
  const pressed = new Array(BTN.length).fill(false);
  let raf = 0;
  let running = true;

  const pickPad = (): Gamepad | null => {
    const pads = navigator.getGamepads();
    if (activeIndex !== null && pads[activeIndex]) return pads[activeIndex];
    for (const p of pads) {
      if (p && p.connected) { activeIndex = p.index; return p; }
    }
    return null;
  };

  window.addEventListener('gamepadconnected', (e) => {
    const gp = (e as GamepadEvent).gamepad;
    activeIndex = gp.index;
    hooks.onConnect?.({ id: gp.id, index: gp.index });
  });
  window.addEventListener('gamepaddisconnected', (e) => {
    const gp = (e as GamepadEvent).gamepad;
    if (gp.index === activeIndex) {
      activeIndex = null;
      pressed.fill(false);
      hooks.onDisconnect?.();
    }
  });

  const loop = () => {
    if (!running) return;
    raf = requestAnimationFrame(loop);
    const gp = pickPad();
    if (!gp) return;
    for (let i = 0; i < gp.buttons.length && i < BTN.length; i++) {
      const down = gp.buttons[i].pressed || gp.buttons[i].value > 0.5;
      if (down !== pressed[i]) {
        pressed[i] = down;
        hooks.onButton?.(BTN[i], down);
      }
    }
    hooks.onAxes?.(gp.axes.slice());
  };
  raf = requestAnimationFrame(loop);

  return {
    stop() { running = false; cancelAnimationFrame(raf); },
    connected() { return activeIndex !== null; },
    rumble(strong, weak, ms) {
      const gp = pickPad();
      const act = gp && (gp as Gamepad & { vibrationActuator?: GamepadHapticActuator }).vibrationActuator;
      if (!act || typeof (act as { playEffect?: unknown }).playEffect !== 'function') return;
      (act as unknown as { playEffect(t: string, o: object): Promise<string> })
        .playEffect('dual-rumble', {
          duration: ms,
          strongMagnitude: Math.min(1, Math.max(0, strong)),
          weakMagnitude: Math.min(1, Math.max(0, weak)),
        })
        .catch(() => { /* actuator busy or unsupported */ });
    },
  };
}
