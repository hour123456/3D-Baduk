const { app, BrowserWindow, Menu, dialog, session } = require('electron');
const path = require('path');
const fs = require('fs/promises');
const { pathToFileURL, fileURLToPath } = require('url');

const PUBLIC_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "media-src 'self' data: blob:",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'none'",
  "connect-src 'self' data: blob: wss://broker.emqx.io:8084 wss://broker.hivemq.com:8884 wss://test.mosquitto.org:8081 https://api.ipify.org https://www.cloudflare.com",
].join('; ');

const ADMIN_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "media-src 'self' data: blob:",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'none'",
  "connect-src 'self' data: blob: wss://broker.emqx.io:8084 wss://broker.hivemq.com:8884 wss://test.mosquitto.org:8081",
].join('; ');

function getOrigin(rawUrl) {
  try {
    return new URL(rawUrl).origin;
  } catch {
    return '';
  }
}

function isFileInsideDir(targetUrl, rootDir) {
  try {
    const filePath = path.resolve(fileURLToPath(targetUrl));
    const normalizedRoot = path.resolve(rootDir);
    const rel = path.relative(normalizedRoot, filePath);
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  } catch {
    return false;
  }
}

function isAllowedAppUrl(targetUrl, options) {
  if (typeof targetUrl !== 'string' || !targetUrl) return false;
  const { distRootDir, devServerUrl, allowDevServer } = options;
  if (targetUrl.startsWith('file://')) {
    return isFileInsideDir(targetUrl, distRootDir);
  }
  if (allowDevServer && devServerUrl) {
    const devOrigin = getOrigin(devServerUrl);
    if (devOrigin && getOrigin(targetUrl) === devOrigin) {
      return true;
    }
  }
  return false;
}

function installSingleInstanceLock(getWindow) {
  const locked = app.requestSingleInstanceLock();
  if (!locked) {
    app.quit();
    return false;
  }
  app.on('second-instance', () => {
    const win = typeof getWindow === 'function' ? getWindow() : null;
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
    win.focus();
  });
  return true;
}

function installSessionSecurity(targetSession, cspHeader, urlOptions) {
  if (!targetSession) return;
  targetSession.setPermissionRequestHandler((_wc, _permission, callback) => {
    callback(false);
  });
  targetSession.setPermissionCheckHandler(() => false);

  targetSession.webRequest.onHeadersReceived((details, callback) => {
    const isDocument =
      details.resourceType === 'mainFrame' || details.resourceType === 'subFrame';
    if (!isDocument || !isAllowedAppUrl(details.url, urlOptions)) {
      callback({ responseHeaders: details.responseHeaders });
      return;
    }
    const headers = { ...(details.responseHeaders || {}) };
    delete headers['content-security-policy'];
    delete headers['Content-Security-Policy'];
    headers['Content-Security-Policy'] = [cspHeader];
    callback({ responseHeaders: headers });
  });
}

async function resolveAndLoadEntry(win, options) {
  const { distHtmlPath, devServerUrl, allowDevServer } = options;

  if (app.isPackaged) {
    try {
      await fs.access(distHtmlPath);
    } catch {
      const msg = `필수 앱 리소스(${path.basename(distHtmlPath)})를 찾을 수 없어 안전을 위해 종료합니다.`;
      dialog.showErrorBox('앱 리소스 누락', msg);
      app.quit();
      throw new Error(msg);
    }
    await win.loadFile(distHtmlPath);
    return;
  }

  const forceDevServer =
    allowDevServer &&
    (process.argv.includes('--dev-server') || process.env.USE_VITE_DEV === '1');
  if (forceDevServer) {
    await win.loadURL(devServerUrl);
    return;
  }

  try {
    await fs.access(distHtmlPath);
    await win.loadFile(distHtmlPath);
  } catch {
    if (!allowDevServer) {
      throw new Error(`Missing built entry file: ${distHtmlPath}`);
    }
    await win.loadURL(devServerUrl);
  }
}

function createHardenedWindow(config) {
  const {
    preloadPath,
    title,
    width,
    height,
    minWidth,
    minHeight,
    backgroundColor = '#14100c',
    distHtmlPath,
    devServerUrl,
    csp = PUBLIC_CSP,
    onClosed,
  } = config;

  const allowDevServer = !app.isPackaged && Boolean(devServerUrl);
  const distRootDir = path.dirname(distHtmlPath);
  const urlOptions = { distRootDir, devServerUrl, allowDevServer };

  Menu.setApplicationMenu(null);
  installSessionSecurity(session.defaultSession, csp, urlOptions);

  const win = new BrowserWindow({
    width,
    height,
    minWidth,
    minHeight,
    backgroundColor,
    title,
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false,
      navigateOnDragDrop: false,
      backgroundThrottling: false,
    },
  });

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  win.webContents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });

  win.webContents.on('will-navigate', (event, targetUrl) => {
    if (!isAllowedAppUrl(targetUrl, urlOptions)) {
      event.preventDefault();
    }
  });

  win.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && input.key === 'F11' && !win.isDestroyed()) {
      win.setFullScreen(!win.isFullScreen());
      event.preventDefault();
    }
  });

  win.once('ready-to-show', () => {
    if (!win.isDestroyed()) win.show();
  });

  win.on('closed', () => {
    if (typeof onClosed === 'function') onClosed();
  });

  void resolveAndLoadEntry(win, { distHtmlPath, devServerUrl, allowDevServer }).catch(() => {
    // Error dialog & quit handled inside resolveAndLoadEntry when packaged.
  });

  return { win, urlOptions, entryFileUrl: pathToFileURL(distHtmlPath).toString() };
}

module.exports = {
  PUBLIC_CSP,
  ADMIN_CSP,
  isAllowedAppUrl,
  installSingleInstanceLock,
  installSessionSecurity,
  createHardenedWindow,
};
