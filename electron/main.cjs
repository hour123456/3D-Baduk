const { app, BrowserWindow } = require('electron');
const path = require('path');
const {
  PUBLIC_CSP,
  installSingleInstanceLock,
  createHardenedWindow,
} = require('./core/windowFactory.cjs');
const { registerCommonIpc, shutdownKataGo } = require('./core/commonIpc.cjs');

let mainWindow = null;
let urlOptions = null;

function createWindow() {
  const created = createHardenedWindow({
    preloadPath: path.join(__dirname, 'preload.cjs'),
    title: `3D 정통 바둑 — 수담(手談) v${app.getVersion()}`,
    width: 1480,
    height: 940,
    minWidth: 1024,
    minHeight: 680,
    distHtmlPath: path.join(__dirname, '../dist/index.html'),
    devServerUrl: process.env.VITE_DEV_SERVER_URL || 'http://localhost:5173',
    csp: PUBLIC_CSP,
    onClosed: () => {
      mainWindow = null;
    },
  });
  mainWindow = created.win;
  urlOptions = created.urlOptions;
  return created;
}

if (installSingleInstanceLock(() => mainWindow)) {
  app.whenReady().then(() => {
    const { urlOptions: initialUrlOptions } = createWindow();
    registerCommonIpc({
      getWindow: () => mainWindow,
      urlOptions: urlOptions || initialUrlOptions,
    });

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('before-quit', () => {
    shutdownKataGo();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
