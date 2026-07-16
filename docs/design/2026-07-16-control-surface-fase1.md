# Control Surface — Fase 1 (design)

Data: 2026-07-16. Escopo: nucleo funcional de uma superficie de controle por DualShock 4
para operar sessoes do Claude Code em terminais Konsole (KDE/Wayland).

## 1. Objetivo

Operar as sessoes do Claude Code com o controle: trocar entre sessoes (estilo ALT+TAB),
aprovar/reprovar, navegar opcoes, ciclar modelo/effort, e receber feedback haptico quando
um agente termina — com um jump direto para ele que zera a vibracao ao ser visualizado.
UI ja construida (heroi 3D + rail de sessoes, layout Elite Dangerous).

## 2. Ambiente (fatos verificados)

- Controle: DualShock 4 v2 (`054c:09cc`), Bluetooth, nodes `js1` / `event27` (ACL de sessao).
- Sessao: Wayland + KDE Plasma. Konsole expoe D-Bus (`org.kde.konsole-<pid>`): `Session.sendText`,
  `Session.foregroundProcessId`, `Window.setCurrentSession`, `Window.sessionList`.
- KWin: `org.kde.kwin.Scripting.loadScript` (ativacao de janela Wayland-safe).
- Bateria do DS4: `/sys/class/power_supply/ps-controller-battery-<mac>`.
- Toolchain: node 22, rust 1.95/cargo, three 0.185, vite 8.

## 3. Arquitetura

Quatro processos/camadas, com responsabilidade isolada.

```
[DS4] --evdev--> ds4-sidecar (Rust) --NDJSON stdout--> Electron main (orquestrador)
                       ^                                     |  ^
                       | NDJSON stdin (rumble/led)           |  | IPC
                       +-------------------------------------+  v
[Claude Code hooks] --HTTP POST--> hook endpoint (no main)   renderer (UI 3D)
                                        |
                                   ControlBackend (D-Bus) --> Konsole / KWin
```

### 3.1 ds4-sidecar (Rust) — dono do dispositivo

- Abre `/dev/input/event27` (evdev) para leitura E escrita no mesmo fd. Auto-descobre o DS4
  por nome ("Wireless Controller") + vendor `0x054c`; sem hardcode do numero do event.
- Le `EV_KEY`/`EV_ABS`, normaliza e emite eventos NDJSON em stdout.
- Rumble via evdev Force-Feedback (`EVIOCSFF` + write de `EV_FF`): recebe comandos NDJSON em
  stdin. LED do lightbar (best-effort) idem.
- Le bateria por sysfs e emite periodicamente.
- Robusto a disconnect/reconnect (re-scan).
- **Contrato:**
  - stdout: `{"t":"btn","code":"cross","down":true}` · `{"t":"axis","code":"ry","v":0.42}` ·
    `{"t":"batt","pct":82,"status":"Discharging"}` · `{"t":"conn","up":true}`
  - stdin: `{"cmd":"rumble","strong":0.8,"weak":0.4,"ms":300}` · `{"cmd":"led","r":0,"g":200,"b":80}`
- Nomes de botao normalizados: cross, circle, square, triangle, l1, r1, l2, r2, l3, r3,
  share, options, ps, touch, up, down, left, right.

### 3.2 Electron main — orquestrador

- Spawna o sidecar; parseia eventos; roda a maquina de estados de input (mapa da secao 4,
  incluindo double-tap de R1 em <=350ms).
- Mantem o registro de sessoes e status (idle/run/done/wait/err) + qual pede atencao.
- Hospeda endpoint HTTP local (`127.0.0.1:<porta>`) que recebe hooks do Claude Code.
- Executa acoes via `ControlBackend`; dispara rumble via stdin do sidecar; envia estado ao
  renderer por IPC.

### 3.3 ControlBackend (D-Bus) — pluggable

Interface: `listSessions()`, `sendText(sessionRef, text)`, `activate(sessionRef)`,
`selectTab(sessionRef)`. Implementacao KDE:
- Enumera servicos `org.kde.konsole-*`; para cada `Window`, lista `Sessions`; para cada
  sessao, `foregroundProcessId()` -> checa `/proc/<pid>` para achar quais rodam `claude` e
  qual o `cwd` (para casar com o evento de hook).
- `sendText` para aprovar (`\n`), reprovar (`\x1b`), setas (`\x1b[A`/`\x1b[B`), slash-commands.
- Ativacao de janela: KWin `loadScript` de um `.js` que da `workspace.activeWindow` por pid/caption.
- Interface plugavel: backends `tmux` e `ydotool` cabem depois sem retrabalho.

### 3.4 Hook bridge

Hooks do Claude Code em `~/.claude/settings.json` que fazem POST do payload (session_id, cwd,
hook_event_name) para o endpoint:
- `Stop` -> sessao concluida (verde) + rumble + registra alvo de atencao.
- `Notification` -> aguardando input (ambar) + rumble distinto.
- `SubagentStop` -> subagente concluiu (pulso curto).
Visualizar a sessao (trocar o alvo para ela) zera a atencao -> para o rumble.

### 3.5 Renderer

Recebe estado por IPC: lista de sessoes + status, bateria, modelo/effort do alvo, e eventos
de input ao vivo (glow do botao pressionado via marcador projetado — os botoes sao um mesh
unico no glb, entao o glow e um overlay posicionado, nao material).

## 4. Mapa de botoes (Fase 1)

| Controle | Acao |
|---|---|
| L1 / R1 | sessao anterior / proxima (troca alvo + ativa janela) |
| R1 x2 (<=350ms) | pula para a proxima sessao que pede atencao; zera vibracao ao chegar |
| D-pad cima/baixo | navegar opcoes (envia setas para a sessao) |
| Cross | aprovar / confirmar (Enter) — so no alvo ativo |
| Circle | reprovar / cancelar (Esc) |
| Triangle | ciclar modelo (`/model`) |
| R2 / L2 | effort + / - (mecanismo exato no Claude Code a verificar) |
| Square | paleta de slash-command |
| Touchpad (clique) | mostra/esconde overlay |
| Options | settings / remap · Share | push-to-talk (Fase 2, reservado) |

## 5. Ordem de construcao (por verificabilidade — evidencia real, nao auto-avaliacao)

1. Sidecar Rust: leitura de input — testar com o DS4 real (apertar botoes -> ver eventos).
2. Sidecar Rust: rumble FF — testar (sentir a vibracao) e bateria por sysfs.
3. ControlBackend D-Bus: `sendText` a uma konsole de teste; ativacao de janela via KWin.
4. Electron main + endpoint de hooks + maquina de estados.
5. Config dos hooks em `~/.claude/settings.json` (POST ao endpoint) — testar com sessao real.
6. Integracao com o renderer (input ao vivo, estado real, rumble no fim do agente).

Cada passo so e "pronto" com execucao externa observada (evento visto, vibracao sentida,
texto injetado, hook recebido), nunca por auto-avaliacao.

## 6. Riscos / pendencias

- Ativacao de janela no Wayland (anti-focus-steal do KWin) — mitigar via KWin script.
- Mecanismo de "effort" no Claude Code TUI — verificar antes de mapear R2/L2.
- Permissao de escrita em `event27` para rumble (ACL de seat) — verificar em runtime.
- glb de 72MB (texturas 4K) — otimizar para <10MB (meshopt/downscale) antes de empacotar.
- Glow por-botao: mesh unico `Buttons_1` -> overlay projetado, nao emissive por botao.
- Injecao XSS no rail: escapar nomes de sessao vindos dos hooks (cwd) antes de render.

## 7. Fora de escopo (Fase 1)

Voz/push-to-talk (Fase 2); remap configuravel na UI; empacotamento/instalador; multi-backend
(tmux/ydotool) alem da interface plugavel.
