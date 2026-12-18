import { BadukMctsEngine } from './baduk/BadukMctsEngine';
import { GomokuEngineAI } from './omok/GomokuEngineAI';
import { CancelToken, createCancelToken } from './core/TimeBudget';
import {
  ensureKataGoModelLoaded,
  gunzipModelBytes,
  hydrateKataGoModelFromBytes,
  isGzipBytes,
} from './katago/KataGoModelStore';
import type { MainToWorkerMessage, WorkerToMainMessage } from './types';

let badukEngine: BadukMctsEngine | null = null;
let gomokuEngine: GomokuEngineAI | null = null;
let hydrationPromise: Promise<boolean> | null = null;
let activeId = -1;
let activeCancelToken: CancelToken | null = null;
const cancelledIds = new Set<number>();

function getBadukEngine(): BadukMctsEngine {
  if (!badukEngine) badukEngine = new BadukMctsEngine();
  return badukEngine;
}

function getGomokuEngine(): GomokuEngineAI {
  if (!gomokuEngine) gomokuEngine = new GomokuEngineAI();
  return gomokuEngine;
}

function markCancelled(id: number): void {
  if (cancelledIds.size >= 64) {
    const oldest = cancelledIds.values().next().value;
    if (oldest !== undefined) cancelledIds.delete(oldest);
  }
  cancelledIds.add(id);
}

function post(msg: WorkerToMainMessage): void {
  self.postMessage(msg);
}

async function hydrateWeightsBytes(bytes: Uint8Array): Promise<boolean> {
  try {
    const raw = isGzipBytes(bytes) ? await gunzipModelBytes(bytes) : bytes;
    hydrateKataGoModelFromBytes(raw);
    return true;
  } catch {
    return false;
  }
}

self.onmessage = async (event: MessageEvent<MainToWorkerMessage>) => {
  const data = event.data;

  if ('type' in data && data.type === 'hydrateWeights') {
    if (data.bytes instanceof Uint8Array && data.bytes.byteLength > 0) {
      hydrationPromise = hydrateWeightsBytes(data.bytes);
      const ok = await hydrationPromise;
      post({ type: 'hydrated', ok });
    } else {
      post({ type: 'hydrated', ok: false });
    }
    return;
  }

  if ('type' in data && data.type === 'cancel') {
    if (data.id === undefined) {
      activeCancelToken?.cancel();
    } else {
      markCancelled(data.id);
      if (data.id === activeId) {
        activeCancelToken?.cancel();
      }
    }
    return;
  }

  const { id, payload, cancelFlag } = data;
  if (cancelledIds.delete(id)) {
    post({ type: 'cancelled', id });
    return;
  }

  const cancelToken = createCancelToken(cancelFlag);
  activeId = id;
  activeCancelToken = cancelToken;

  try {
    if (payload.gameType !== 'omok') {
      try {
        if (hydrationPromise) await hydrationPromise;
        await ensureKataGoModelLoaded();
      } catch {
        // Proceed cleanly; BadukMctsEngine falls back to heuristics if model load fails
      }
    }

    if (cancelToken.isCancelled() || cancelledIds.delete(id)) {
      post({ type: 'cancelled', id });
      return;
    }

    const result =
      payload.gameType === 'omok'
        ? getGomokuEngine().chooseMove(payload, cancelToken)
        : getBadukEngine().chooseMove(payload, cancelToken);

    if (cancelToken.isCancelled() || cancelledIds.delete(id)) {
      post({ type: 'cancelled', id });
      return;
    }

    post({ type: 'result', id, result });
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    post({ type: 'error', id, error });
  } finally {
    if (activeId === id) {
      activeId = -1;
      activeCancelToken = null;
    }
  }
};
