const path = require('path');
const fs = require('fs/promises');
const fsSync = require('fs');
const { spawn, spawnSync } = require('child_process');
const {
  coordToGtp,
  gtpToCoord,
  buildKataGoQuery,
  buildTerminateMessage,
  buildVersionQuery,
  parseKataGoResponse,
} = require('./katago-protocol.cjs');

let electronApp = null;
try {
  electronApp = require('electron').app || null;
} catch {
  electronApp = null;
}

const MODEL_DISPLAY_NAME = 'KataGo v1.18 Native Eigen (b6c96)';
const DEFAULT_QUERY_TIMEOUT_MS = 18000;
const PREWARM_TIMEOUT_MS = 10000;
const STDERR_RING_BYTES = 4096;
const CRASH_WINDOW_MS = 30000;
const CRASH_THRESHOLD = 3;
const CIRCUIT_COOLDOWN_MS = 30000;

let activeState = null;
let prewarmPromise = null;
let queryCounter = 0;
let activeQueryId = null;
let permanentUnavailable = false;
let hooksInstalled = false;
let recentCrashes = [];
let circuitOpenUntil = 0;

function appendRingBuffer(state, chunk) {
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
  if (buf.length >= STDERR_RING_BYTES) {
    buf.copy(state.stderrRing, 0, buf.length - STDERR_RING_BYTES);
    state.stderrLen = STDERR_RING_BYTES;
    return;
  }
  const keep = Math.min(state.stderrLen, STDERR_RING_BYTES - buf.length);
  if (keep > 0) {
    state.stderrRing.copy(state.stderrRing, 0, state.stderrLen - keep, state.stderrLen);
  }
  buf.copy(state.stderrRing, keep);
  state.stderrLen = keep + buf.length;
}

function recordCrash() {
  const now = Date.now();
  recentCrashes = recentCrashes.filter((t) => now - t < CRASH_WINDOW_MS);
  recentCrashes.push(now);
  if (recentCrashes.length >= CRASH_THRESHOLD) {
    circuitOpenUntil = now + CIRCUIT_COOLDOWN_MS;
  }
}

function isCircuitOpen() {
  return circuitOpenUntil > Date.now();
}

function resolveKataGoPaths() {
  const candidates = [];
  if (electronApp && electronApp.isPackaged && process.resourcesPath) {
    candidates.push(path.join(process.resourcesPath, 'katago'));
  }
  if (process.resourcesPath) {
    candidates.push(path.join(process.resourcesPath, 'katago'));
  }
  candidates.push(path.join(__dirname, '../../vendor/katago'));
  candidates.push(path.join(process.cwd(), 'vendor', 'katago'));

  for (const dir of candidates) {
    if (!dir) continue;
    const exePath = path.join(dir, 'katago.exe');
    const modelPath = path.join(dir, 'kata1-b6c96.txt.gz');
    const configPath = path.join(dir, 'analysis.cfg');
    if (fsSync.existsSync(exePath) && fsSync.existsSync(modelPath) && fsSync.existsSync(configPath)) {
      return { dir, exePath, modelPath, configPath };
    }
  }
  return null;
}

function getKataGoStatus() {
  const paths = resolveKataGoPaths();
  return {
    nativeAvailable: Boolean(paths) && !permanentUnavailable && !isCircuitOpen(),
    modelName: MODEL_DISPLAY_NAME,
  };
}

function settlePending(state, id, value) {
  if (!state) return;
  const entry = state.pending.get(id);
  if (!entry) return;
  state.pending.delete(id);
  if (entry.timer) clearTimeout(entry.timer);
  if (activeQueryId === id) activeQueryId = null;
  entry.resolve(value);
}

function failAllPending(state, reason) {
  if (!state) return;
  for (const id of Array.from(state.pending.keys())) {
    settlePending(state, id, { available: false, reason });
  }
}

function handleStdoutLine(state, line) {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (!msg || typeof msg !== 'object') return;
  const id = msg.id;
  if (!id || !state.pending.has(id)) return;
  if (msg.isDuringSearch) return;
  if (msg.warning && !msg.moveInfos && !msg.error && !msg.version) return;
  recentCrashes = [];
  circuitOpenUntil = 0;
  settlePending(state, id, { available: true, raw: msg });
}

function terminateStateProcess(state, forceWindowsTaskkill) {
  if (!state) return;
  state.shuttingDown = true;
  failAllPending(state, 'terminated');
  if (activeState === state) {
    activeState = null;
    prewarmPromise = null;
  }
  const { proc } = state;
  const pid = proc.pid;
  try { proc.stdin.end(); } catch { /* ignore */ }
  try { proc.kill(); } catch { /* ignore */ }
  if (forceWindowsTaskkill && process.platform === 'win32' && pid && !state.exited) {
    try {
      spawnSync('taskkill', ['/F', '/PID', String(pid)], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 2000,
      });
    } catch { /* ignore */ }
  }
}

function installCleanupHooks() {
  if (hooksInstalled) return;
  hooksInstalled = true;
  const onExit = () => shutdownKataGo();
  const onSignal = (sig) => {
    shutdownKataGo();
    if (!electronApp && process.listenerCount(sig) === 0) {
      process.kill(process.pid, sig);
    }
  };
  if (electronApp && typeof electronApp.on === 'function') {
    electronApp.on('before-quit', onExit);
    electronApp.on('will-quit', onExit);
  }
  process.once('exit', onExit);
  process.once('SIGINT', () => onSignal('SIGINT'));
  process.once('SIGTERM', () => onSignal('SIGTERM'));
}

function ensureKataGoState() {
  if (permanentUnavailable || isCircuitOpen()) return null;
  if (activeState && !activeState.exited && !activeState.shuttingDown && activeState.proc.exitCode === null) {
    return activeState;
  }
  const paths = resolveKataGoPaths();
  if (!paths) return null;

  installCleanupHooks();
  try {
    const proc = spawn(
      paths.exePath,
      ['analysis', '-model', paths.modelPath, '-config', paths.configPath],
      { cwd: paths.dir, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
    );
    const state = {
      proc,
      stdoutBuffer: '',
      stderrRing: Buffer.alloc(STDERR_RING_BYTES),
      stderrLen: 0,
      pending: new Map(),
      exited: false,
      shuttingDown: false,
    };

    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      state.stdoutBuffer += chunk;
      let nlIdx = state.stdoutBuffer.indexOf('\n');
      while (nlIdx !== -1) {
        const line = state.stdoutBuffer.slice(0, nlIdx);
        state.stdoutBuffer = state.stdoutBuffer.slice(nlIdx + 1);
        handleStdoutLine(state, line);
        nlIdx = state.stdoutBuffer.indexOf('\n');
      }
    });
    proc.stderr.on('data', (chunk) => appendRingBuffer(state, chunk));

    const onDead = (reason) => {
      if (state.exited) return;
      state.exited = true;
      if (activeState === state) {
        activeState = null;
        prewarmPromise = null;
      }
      if (!state.shuttingDown) recordCrash();
      failAllPending(state, reason);
    };
    proc.on('error', () => onDead('process-error'));
    proc.on('exit', () => onDead('process-exit'));

    activeState = state;
    return state;
  } catch {
    permanentUnavailable = true;
    return null;
  }
}

function writeJsonMessage(state, payload) {
  state.proc.stdin.write(`${JSON.stringify(payload)}\n`);
}

function sendTerminate(state, id) {
  if (!state || !id || state.exited || state.shuttingDown) return;
  try { writeJsonMessage(state, buildTerminateMessage(id)); } catch { /* ignore */ }
}

function prewarmKataGo() {
  if (prewarmPromise) return prewarmPromise;
  const state = ensureKataGoState();
  if (!state) return Promise.resolve({ ok: false, modelName: MODEL_DISPLAY_NAME });
  const id = `ktg_ver_${++queryCounter}`;
  prewarmPromise = new Promise((resolve) => {
    const timer = setTimeout(() => {
      settlePending(state, id, { available: false, reason: 'prewarm-timeout' });
      if (activeState === state) terminateStateProcess(state, true);
    }, PREWARM_TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();

    state.pending.set(id, {
      timer,
      resolve: (res) => {
        if (res && res.available && res.raw && !res.raw.error) {
          resolve({ ok: true, version: res.raw.version, modelName: MODEL_DISPLAY_NAME });
        } else {
          prewarmPromise = null;
          resolve({ ok: false, modelName: MODEL_DISPLAY_NAME });
        }
      },
    });
    try { writeJsonMessage(state, buildVersionQuery(id)); } catch {
      settlePending(state, id, { available: false, reason: 'write-failed' });
    }
  });
  return prewarmPromise;
}

function cancelActiveAnalysis() {
  if (activeQueryId && activeState) {
    const id = activeQueryId;
    sendTerminate(activeState, id);
    settlePending(activeState, id, { available: false, canceled: true });
  }
}

function shutdownKataGo() {
  if (activeState) terminateStateProcess(activeState, true);
  activeQueryId = null;
  prewarmPromise = null;
}

async function analyzeBadukMove(reqPayload) {
  if (!reqPayload || reqPayload.gameType === 'omok') return { available: false };
  const state = ensureKataGoState();
  if (!state) return { available: false };
  if (activeQueryId) cancelActiveAnalysis();

  const id = `ktg_${++queryCounter}`;
  const { query } = buildKataGoQuery(id, reqPayload);
  const startTime = Date.now();

  const rawResult = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      sendTerminate(state, id);
      settlePending(state, id, { available: false, reason: 'timeout' });
      // Kill hung process so next query spawns cleanly
      if (activeState === state) terminateStateProcess(state, true);
    }, DEFAULT_QUERY_TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();

    activeQueryId = id;
    state.pending.set(id, { resolve, timer });
    try { writeJsonMessage(state, query); } catch {
      settlePending(state, id, { available: false, reason: 'write-failed' });
    }
  });

  if (!rawResult || !rawResult.available || !rawResult.raw) return { available: false };
  const parsed = parseKataGoResponse(rawResult.raw, reqPayload, Date.now() - startTime);
  if (!parsed) return { available: false };
  return { available: true, result: parsed };
}

async function readBundledWebWeights(extraCandidatePaths = []) {
  const candidates = [
    ...extraCandidatePaths,
    path.join(__dirname, '../../dist/models/katago-b6c96.ktg'),
    path.join(__dirname, '../../public/models/katago-b6c96.ktg'),
    path.join(process.cwd(), 'dist', 'models', 'katago-b6c96.ktg'),
    path.join(process.cwd(), 'public', 'models', 'katago-b6c96.ktg'),
  ];
  for (const filePath of candidates) {
    if (!filePath) continue;
    try {
      const buf = await fs.readFile(filePath);
      if (buf && buf.length > 0) return new Uint8Array(buf);
    } catch { /* next */ }
  }
  return null;
}

module.exports = {
  coordToGtp,
  gtpToCoord,
  getKataGoStatus,
  prewarmKataGo,
  analyzeBadukMove,
  analyzePosition: analyzeBadukMove,
  cancelActiveAnalysis,
  readBundledWebWeights,
  shutdownKataGo,
};
