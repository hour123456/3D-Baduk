const { ipcMain, dialog } = require('electron');
const path = require('path');
const fs = require('fs/promises');
const {
  getKataGoStatus,
  prewarmKataGo,
  analyzeBadukMove,
  cancelActiveAnalysis,
  readBundledWebWeights,
  shutdownKataGo,
} = require('./katago-bridge.cjs');
const { isAllowedAppUrl } = require('./windowFactory.cjs');

const MAX_SGF_BYTES = 5 * 1024 * 1024;
const VALID_BOARD_SIZES = new Set([9, 13, 15, 19]);

function assertTrustedSender(event, getWindow, urlOptions) {
  const win = typeof getWindow === 'function' ? getWindow() : null;
  if (!win || win.isDestroyed()) {
    throw new Error('Untrusted IPC sender: window unavailable.');
  }
  if (!event || event.sender !== win.webContents) {
    throw new Error('Untrusted IPC sender: unexpected webContents.');
  }
  const mainFrame = win.webContents.mainFrame;
  if (!event.senderFrame || event.senderFrame !== mainFrame) {
    throw new Error('Untrusted IPC sender: subframe IPC denied.');
  }
  if (urlOptions && !isAllowedAppUrl(event.senderFrame.url, urlOptions)) {
    throw new Error('Untrusted IPC sender: disallowed frame origin.');
  }
  return win;
}

function sanitizeSgfDefaultName(rawName) {
  const fallback = 'baduk-game.sgf';
  if (typeof rawName !== 'string' || !rawName.trim()) return fallback;
  const base = path.basename(rawName.trim()).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
  if (!base) return fallback;
  return base.toLowerCase().endsWith('.sgf') ? base : `${base}.sgf`;
}

function validateAnalyzePayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Invalid katago:analyze payload.');
  }
  const size = Number(payload.size);
  if (!VALID_BOARD_SIZES.has(size)) {
    throw new Error(`Invalid board size: ${String(payload.size)}`);
  }
  if (payload.gameType !== undefined && payload.gameType !== 'baduk' && payload.gameType !== 'omok') {
    throw new Error(`Invalid gameType: ${String(payload.gameType)}`);
  }
  if (payload.board !== undefined) {
    const isArrayLike = Array.isArray(payload.board) || ArrayBuffer.isView(payload.board);
    if (!isArrayLike || payload.board.length !== size * size) {
      throw new Error('Invalid board buffer length.');
    }
  }
  if (payload.difficulty !== undefined) {
    const diff = Number(payload.difficulty);
    if (!Number.isFinite(diff) || diff < 1 || diff > 5) {
      throw new Error(`Invalid difficulty: ${String(payload.difficulty)}`);
    }
  }
  return payload;
}

function registerCommonIpc({ getWindow, urlOptions, extraWeightPaths = [] }) {
  ipcMain.handle('sgf:save', async (event, payload) => {
    const win = assertTrustedSender(event, getWindow, urlOptions);
    if (!payload || typeof payload !== 'object' || typeof payload.content !== 'string') {
      throw new Error('Invalid sgf:save payload.');
    }
    const byteLen = Buffer.byteLength(payload.content, 'utf8');
    if (byteLen > MAX_SGF_BYTES) {
      throw new Error(`SGF file exceeds 5MB limit (${byteLen} bytes).`);
    }
    const result = await dialog.showSaveDialog(win, {
      title: '기보(SGF) 저장',
      defaultPath: sanitizeSgfDefaultName(payload.defaultName),
      filters: [{ name: 'Smart Game Format (*.sgf)', extensions: ['sgf'] }],
    });
    if (result.canceled || !result.filePath) {
      return { canceled: true };
    }
    await fs.writeFile(result.filePath, payload.content, 'utf8');
    return { canceled: false, filePath: result.filePath };
  });

  ipcMain.handle('sgf:open', async (event) => {
    const win = assertTrustedSender(event, getWindow, urlOptions);
    const result = await dialog.showOpenDialog(win, {
      title: '기보(SGF) 불러오기',
      properties: ['openFile'],
      filters: [{ name: 'Smart Game Format (*.sgf)', extensions: ['sgf'] }],
    });
    if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
      return { canceled: true };
    }
    const filePath = result.filePaths[0];
    const stat = await fs.stat(filePath);
    if (!stat.isFile() || stat.size > MAX_SGF_BYTES) {
      throw new Error('선택한 SGF 파일이 너무 큽니다 (최대 5MB).');
    }
    const content = await fs.readFile(filePath, 'utf8');
    return { canceled: false, content, fileName: path.basename(filePath) };
  });

  ipcMain.handle('window:toggleFullscreen', (event) => {
    const win = assertTrustedSender(event, getWindow, urlOptions);
    const next = !win.isFullScreen();
    win.setFullScreen(next);
    return next;
  });

  ipcMain.handle('katago:analyze', (event, payload) => {
    assertTrustedSender(event, getWindow, urlOptions);
    const validated = validateAnalyzePayload(payload);
    if (validated.gameType === 'omok') return { available: false };
    return analyzeBadukMove(validated);
  });

  ipcMain.handle('katago:cancel', (event) => {
    assertTrustedSender(event, getWindow, urlOptions);
    cancelActiveAnalysis();
    return true;
  });

  ipcMain.handle('katago:status', (event) => {
    assertTrustedSender(event, getWindow, urlOptions);
    return getKataGoStatus();
  });

  ipcMain.handle('katago:prewarm', async (event) => {
    assertTrustedSender(event, getWindow, urlOptions);
    const res = await prewarmKataGo();
    return Boolean(res && res.ok);
  });

  ipcMain.handle('katago:readWebWeights', (event) => {
    assertTrustedSender(event, getWindow, urlOptions);
    return readBundledWebWeights(extraWeightPaths);
  });
}

module.exports = {
  MAX_SGF_BYTES,
  VALID_BOARD_SIZES,
  assertTrustedSender,
  validateAnalyzePayload,
  registerCommonIpc,
  shutdownKataGo,
};
