// Electron shell for the HUD: hosts the Vite renderer in a frameless, always-on-top desktop
// widget controlled from the system tray. The renderer is unchanged and still talks to the
// local control server over HTTP; this process only owns the window and the tray.
//
// The window loads HUD_URL (default http://127.0.0.1:5174, the Vite dev server, which is on the
// control server's CORS allowlist), so start `node control-server/server.mjs` and `pnpm dev`
// first. Set HUD_URL to point at a preview/build server on another allowlisted port (4173).
//
// SMOKE=1 boots headless: it loads the HUD in a hidden window, reports whether the page and the
// icons loaded, and exits (0 on success). This verifies the process without showing a window.
'use strict';

const { app, BrowserWindow, Tray, Menu, nativeImage, shell } = require('electron');
const path = require('node:path');

const HUD_URL = process.env.HUD_URL || 'http://127.0.0.1:5174';
const SMOKE = process.env.SMOKE === '1';
const TRAY_ICON = path.join(__dirname, 'tray-icon.png');
const APP_ICON = path.join(__dirname, 'app-icon.png');

let win = null;
let tray = null;

function createWindow() {
  win = new BrowserWindow({
    width: 900,
    height: 620,
    minWidth: 480,
    minHeight: 360,
    show: false, // shown on ready-to-show to avoid a white flash
    frame: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    title: 'Claude Control Surface',
    icon: APP_ICON,
    backgroundColor: '#0b0f1a',
    webPreferences: {
      // the renderer is our own code and only reaches the localhost control server
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.setAlwaysOnTop(true, 'screen-saver'); // stay above full-screen apps too
  win.loadURL(HUD_URL);
  // external links open in the default browser, never inside the HUD window
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => {
    win = null;
  });
  return win;
}

function showWindow() {
  if (!win) createWindow();
  else {
    win.show();
    win.focus();
  }
}

function toggleWindow() {
  if (win && win.isVisible()) win.hide();
  else showWindow();
}

function buildTray() {
  const img = nativeImage.createFromPath(TRAY_ICON);
  tray = new Tray(img.isEmpty() ? nativeImage.createEmpty() : img);
  tray.setToolTip('Claude Control Surface');
  const menu = Menu.buildFromTemplate([
    { label: 'Mostrar / ocultar HUD', click: toggleWindow },
    {
      type: 'checkbox',
      label: 'Sempre no topo',
      checked: true,
      click: (item) => {
        if (win) win.setAlwaysOnTop(item.checked, 'screen-saver');
      },
    },
    { type: 'separator' },
    { label: 'Sair', role: 'quit' },
  ]);
  tray.setContextMenu(menu);
  tray.on('click', toggleWindow);
}

// SMOKE: load the HUD in a hidden window, report page + icon load, then exit. No visible window,
// no tray. Success (exit 0) means Electron booted and the renderer loaded from HUD_URL.
function runSmoke() {
  const trayImg = nativeImage.createFromPath(TRAY_ICON);
  const appImg = nativeImage.createFromPath(APP_ICON);
  const w = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, nodeIntegration: false } });
  let done = false;
  const finish = (code, msg) => {
    if (done) return;
    done = true;
    console.log(msg);
    try { w.destroy(); } catch { /* ignore */ }
    app.exit(code);
  };
  w.webContents.on('did-finish-load', () =>
    finish(
      0,
      `SMOKE OK: loaded ${HUD_URL}; tray-icon empty=${trayImg.isEmpty()} size=${JSON.stringify(trayImg.getSize())}; app-icon empty=${appImg.isEmpty()}`,
    ),
  );
  w.webContents.on('did-fail-load', (_e, code, desc) => finish(2, `SMOKE FAIL: did-fail-load ${code} ${desc} (is the HUD server on ${HUD_URL}?)`));
  setTimeout(() => finish(3, `SMOKE FAIL: timeout loading ${HUD_URL}`), 15000);
  w.loadURL(HUD_URL);
}

// single instance: a second launch focuses the existing window instead of opening another
const gotLock = SMOKE || app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      win.show();
      win.focus();
    }
  });

  app.whenReady().then(() => {
    if (SMOKE) return runSmoke();
    buildTray();
    createWindow();
    app.on('activate', () => {
      if (!win) createWindow();
    });
  });

  // tray app: closing the window keeps the process alive in the tray (use "Sair" to quit)
  app.on('window-all-closed', () => {
    /* stay resident in the tray */
  });
}
