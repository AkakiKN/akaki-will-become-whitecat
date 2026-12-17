'use strict';

const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { app, BrowserWindow, dialog, ipcMain, Menu, session, utilityProcess } = require('electron');

const origin = 'http://127.0.0.1:43170';
const desktopToken = randomBytes(32).toString('hex');
let backend;
let window;
let quitting = false;

app.setAppUserModelId('app.orbit.aimcoach');

function showStartupError(error) {
  if (quitting) return;
  dialog.showErrorBox('Akaki will Become WhiteCat with this', error.message);
  app.quit();
}

async function showWindow() {
  const orbitSession = session.fromPartition('persist:orbit');
  orbitSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  orbitSession.setPermissionCheckHandler(() => false);
  orbitSession.webRequest.onBeforeSendHeaders({urls:[origin + '/*']}, (details, callback) => {
    callback({requestHeaders:{...details.requestHeaders, 'X-Orbit-Desktop':desktopToken}});
  });

  window = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 720,
    minHeight: 540,
    title: 'Starting Akaki will Become WhiteCat with this…',
    icon: path.join(__dirname, 'assets', 'whitecat.ico'),
    backgroundColor: '#101114',
    webPreferences: {
      session: orbitSession,
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({action:'deny'}));
  window.webContents.on('will-navigate', (event, url) => {
    if (new URL(url).origin !== origin) event.preventDefault();
  });
  window.webContents.on('will-redirect', (event, url) => {
    if (new URL(url).origin !== origin) event.preventDefault();
  });
  await window.loadURL(origin);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!window || window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    window.focus();
  });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => {
    quitting = true;
    backend?.kill();
  });

  app.whenReady().then(() => {
    Menu.setApplicationMenu(null);
    ipcMain.handle('orbit:choose-folder', async (event, client, current) => {
      if (event.senderFrame?.url !== origin + '/' || !window || window.isDestroyed()) return null;
      if (client !== 'stable' && client !== 'lazer') return null;
      const {canceled, filePaths} = await dialog.showOpenDialog(window, {
        title: `Choose the osu!${client} data folder`,
        defaultPath: typeof current === 'string' && current ? current : undefined,
        properties: ['openDirectory'],
      });
      return canceled ? null : filePaths[0] ?? null;
    });
    backend = utilityProcess.fork(path.join(__dirname, 'server.js'), [], {
      env: {
        ...process.env,
        OSU_AIM_COACH_PORT: new URL(origin).port,
        OSU_AIM_COACH_NO_BROWSER: '1',
        ORBIT_DESKTOP_TOKEN: desktopToken,
        UV_THREADPOOL_SIZE: '8',
      },
    });
    const timer = setTimeout(() => showStartupError(new Error('The local replay service took too long to start.')), 15000);
    backend.once('message', message => {
      clearTimeout(timer);
      if (message.error) showStartupError(new Error(message.error));
      else if (message.url === origin) void showWindow().catch(showStartupError);
      else showStartupError(new Error('The local replay service did not start as expected.'));
    });
    backend.once('exit', code => {
      clearTimeout(timer);
      showStartupError(new Error(`The local replay service stopped (code ${code}). Restart the app to continue.`));
    });
  }).catch(showStartupError);
}
