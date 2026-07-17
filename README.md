# Claude Control Surface

Drive your Claude Code sessions from a DualShock 4: switch between terminals, approve or
reject prompts, cycle model, dictate by voice, and feel the controller buzz when an agent
finishes. A minimalist HUD renders the controller in 3D and mirrors every input live.

Built for **KDE Plasma (Wayland) + Konsole**. Input is read at the kernel level (evdev), so
the controller works even when the app window is not focused.

![status: working prototype](https://img.shields.io/badge/status-working%20prototype-4d8dff)

## What it does

- **Switch sessions** — `L1`/`R1` cycle the Claude Code sessions running in your Konsole
  windows, selecting the tab and raising the window (a controller ALT+TAB).
- **Jump to attention** — `R1` double-tap jumps straight to the next session that finished or
  needs input.
- **Approve / reject / navigate** — `Cross` = Enter, `Circle` = Esc, D-pad = arrows.
- **Model / slash menu** — `Triangle` opens `/model`, `Square` opens the slash-command menu.
- **Push-to-talk** — hold `Share`, speak, release: local Whisper transcribes and types it into
  the target session's input (you review, then press Cross to send). A mic picker is provided.
- **Voice commands** — a short spoken phrase that matches the grammar ("aprovar", "reprovar",
  "proxima", "anterior", "interromper", "continuar", "compactar", "modelo") runs the action
  instead of being typed; anything longer than four words is dictated. The STT model is set by
  `STT_MODEL` (default `medium`; `large-v3` is more accurate but too slow to load on CPU here).
- **Feel when an agent finishes** — Claude Code hooks make the controller rumble (distinct
  patterns for done / waiting / error) and tint the lightbar; the session pulses on the rail
  and the buzz repeats until you view it.
- **Live 3D controller** — a real DualShock 4 model lights the pressed button and tilts the
  analog sticks with your input; battery and connection show in the header.

## Architecture

```
[DS4] --evdev--> ds4-sidecar (Rust)  --NDJSON stdout-->  control-server (Node)  --SSE-->  renderer (Vite + three.js)
                      ^  rumble/FF (stdin)                    |  ^                              (3D HUD, button glow, rail)
                      |                                       |  | HTTP (actions, /say, /transcribe)
[Claude Code hooks] --POST /hook-->  control-server  --D-Bus (Konsole/KWin)-->  target session
                                          |  spawns
                                          +--> stt/worker.py (faster-whisper, model kept warm)
```

- **`ds4-sidecar/`** (Rust, evdev) — owns the controller: reads buttons/axes, plays rumble.
  Focus-independent, unlike the browser Gamepad API (which is the fallback).
- **`control-server/`** (Node) — the brain: enumerates Konsole sessions over D-Bus, maps
  button actions to a fixed set of terminal sequences, hosts the hook endpoint, drives rumble
  and the lightbar, and runs the speech-to-text worker.
- **`src/`** (Vite + three.js) — the renderer/HUD. Receives input and status over SSE.
- **`stt/`** — a persistent faster-whisper worker for push-to-talk.

## Requirements

KDE Plasma 6 (Wayland), Konsole, a DualShock 4, and: Node 20+, Rust/cargo, Python 3 with venv,
`ffmpeg`, `qdbus-qt6`.

## Setup

1. **Allow Konsole D-Bus control** (required — without it, commands cannot reach the terminal):
   Configure Konsole -> General -> check *"Enable the security sensitive parts of the DBus API"*.

2. **Build the sidecar and install deps:**
   ```
   cargo build --manifest-path ds4-sidecar/Cargo.toml
   pnpm install
   python3 -m venv stt/venv && stt/venv/bin/pip install faster-whisper
   ```

3. **Provide the DS4 3D model** (CC-BY, not redistributed here): download a DualShock 4 glTF
   and save it as `public/ds4.glb`. See `public/DS4_MODEL_CREDIT.txt`.

4. **(Optional) Lightbar** — grant write access to the controller LEDs:
   ```
   sudo cp packaging/99-ds4-lightbar.rules /etc/udev/rules.d/
   sudo udevadm control --reload-rules   # then re-connect the controller
   ```

5. **(Optional) "Buzz when an agent finishes"** — add the hooks to `~/.claude/settings.json`
   (Stop / Notification / SubagentStop / UserPromptSubmit) pointing at
   `~/.claude/hooks/ds4-notify.sh` (a copy is in `packaging/`), which POSTs the event to the
   control server. It is best-effort and never blocks a session.

## Run

```
node control-server/server.mjs      # the brain (spawns the sidecar + STT worker)
pnpm dev                            # the HUD, at http://127.0.0.1:5174
```

Open the HUD, connect the DS4, and pick a target session on the rail (or with L1/R1).

### As a desktop widget (Electron)

Instead of a browser tab, run the HUD as a frameless, always-on-top window with a tray icon:

```
node control-server/server.mjs      # the brain
pnpm dev                            # the HUD server on 5174 (Electron loads this)
pnpm hud                            # the Electron shell
```

The tray menu shows/hides the window, toggles always-on-top, and quits; closing the window
keeps the app resident in the tray. Point it elsewhere with `HUD_URL` (must be a control-server
allowlisted origin, e.g. `http://127.0.0.1:4173` from `pnpm preview`). `pnpm hud:smoke` boots
headless (no window) to check the shell loads.

## Button map

| Control | Action |
|---|---|
| L1 / R1 | previous / next session (raises the window) |
| R1 double-tap | jump to the next session needing attention |
| D-pad up/down | navigate options (arrow keys) |
| Cross | approve / confirm (Enter) |
| Circle | reject / cancel (Esc) |
| Triangle | cycle model (`/model`) |
| Square | slash-command menu |
| Share (hold) | push-to-talk dictation |
| L2 + Circle / Cross / Square | control chord: interrupt (Ctrl-C) / approve-always / clear line |
| R2 + Cross / Square / Triangle / Circle | macro chord: continue / /compact / /cost / /help |
| Touchpad / Options | overlay / settings (reserved) |

## Roadmap

- Optimize the 3D model (the CC-BY glb is large) and calibrate shoulder-button glow.
- User-configurable chord/macro bindings.
- Package the Electron shell into a distributable (AppImage / installer).

## Credits & license

- 3D model: *"DualShock 4 PlayStation Controller"* by **shaielwolf** (CC-BY 4.0), Sketchfab.
- 2D controller reference: **daidr/dualsense-tester** (MIT).
- Speech-to-text: **faster-whisper**.

This project's own code is released under the MIT License (see `LICENSE`).
