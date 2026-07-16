// Links a pressed button to its action name: glows the matching callout row and pops a
// label. The button itself is coloured on the 3D model (see hero3d.setButtonGlow), which
// tracks the turntable; a 2D wire would not.

interface ActionDef { label: string; sel: string | null; }

const ACTIONS: Record<string, ActionDef> = {
  cross: { label: 'Aprovar / confirmar', sel: '[data-btn~="cross"]' },
  circle: { label: 'Reprovar / cancelar', sel: '[data-btn~="circle"]' },
  square: { label: 'Slash-command palette', sel: '[data-btn~="square"]' },
  triangle: { label: 'Ciclar modelo', sel: '[data-btn~="triangle"]' },
  l1: { label: 'Sessao anterior', sel: '[data-btn~="l1"]' },
  l2: { label: 'Effort -', sel: '[data-btn~="l2"]' },
  r1: { label: 'Proxima sessao', sel: '[data-btn~="r1"]' },
  r2: { label: 'Effort +', sel: '[data-btn~="r2"]' },
  l3: { label: 'Mover selecao', sel: '[data-btn~="l3"]' },
  share: { label: 'Push-to-talk (Fase 2)', sel: '[data-btn~="share"]' },
  up: { label: 'Navegar: cima', sel: '[data-btn~="up"]' },
  down: { label: 'Navegar: baixo', sel: '[data-btn~="down"]' },
  left: { label: 'Navegar: esquerda', sel: '[data-btn~="up"]' },
  right: { label: 'Navegar: direita', sel: '[data-btn~="up"]' },
  options: { label: 'Settings / remap', sel: null },
  ps: { label: 'Sistema', sel: null },
  touch: { label: 'Mostra / esconde overlay', sel: null },
  r3: { label: 'Reservado', sel: null },
};

let popup: HTMLElement;
let popupTimer = 0;

export function initInteractive(): void {
  popup = document.getElementById('popup') as HTMLElement;
}

/** Highlight/clear the callout bound to a button code, and pop its action label. */
export function press(code: string, down: boolean): void {
  const def = ACTIONS[code];
  if (!def) return;
  if (def.sel) {
    const el = document.querySelector(def.sel) as HTMLElement | null;
    if (el) el.classList.toggle('hot', down);
  }
  if (down) showPopup(def.label);
}

function showPopup(label: string): void {
  popup.textContent = label;
  popup.hidden = false;
  popup.classList.add('show');
  clearTimeout(popupTimer);
  popupTimer = window.setTimeout(() => {
    popup.classList.remove('show');
    popupTimer = window.setTimeout(() => { popup.hidden = true; }, 220);
  }, 900);
}

// test hook so the visual can be exercised without a physical pad
(window as unknown as { __press: typeof press }).__press = press;
