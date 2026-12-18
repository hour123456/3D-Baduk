import type { AISearchRequest, AISearchResult, WorkerToMainMessage } from './types';
import '../types/electronApi';

function canUseSharedCancelFlag(): boolean {
  return (
    typeof crossOriginIsolated !== 'undefined' &&
    crossOriginIsolated &&
    typeof SharedArrayBuffer !== 'undefined' &&
    typeof Atomics !== 'undefined'
  );
}

/**
 * Coordinates native Electron KataGo IPC and the lazy Web Worker fallback.
 * - Queries `katagoStatus()` on boot: skips eager Worker spawn and 1.92MB `.ktg` IPC copy when native is available.
 * - Cancels cooperatively via `SharedArrayBuffer` `Int32Array` flag (when crossOriginIsolated) or `postMessage({type:'cancel'})`
 *   without terminating/respawning the Worker (`workerRespawnCount` stays `0` on cancel).
 */
export class AIController {
  private worker: Worker | null = null;
  private hasSpawnedWorker = false;
  private _workerRespawnCount = 0;
  private weightsSentToWorker = false;
  private bundledWeightsPromise: Promise<Uint8Array | null> | null = null;

  private nativeStatusKnown = false;
  private nativeAvailable = false;
  private nativeStatusPromise: Promise<boolean> | null = null;
  private nativeActive = false;

  private nextRequestId = 1;
  private activeId = 0;
  private activeResolve: ((res: AISearchResult | null) => void) | null = null;
  private activeCancelView: Int32Array | null = null;
  private disposed = false;

  constructor() {
    this.nativeStatusPromise = this.probeNativeStatus();
  }

  public get workerRespawnCount(): number {
    return this._workerRespawnCount;
  }

  public isNativeAvailable(): boolean {
    return this.nativeAvailable;
  }

  private async probeNativeStatus(): Promise<boolean> {
    if (this.nativeStatusKnown) return this.nativeAvailable;
    const statusFn = typeof window !== 'undefined' ? window.electronAPI?.katagoStatus : undefined;
    if (!statusFn) {
      this.nativeAvailable = false;
      this.nativeStatusKnown = true;
      return false;
    }
    try {
      const status = await statusFn();
      this.nativeAvailable = Boolean(status?.nativeAvailable);
    } catch {
      this.nativeAvailable = false;
    }
    this.nativeStatusKnown = true;
    return this.nativeAvailable;
  }

  public async prewarmNative(): Promise<boolean> {
    if (this.disposed) return false;
    const available = await this.ensureNativeStatus();
    if (!available || this.disposed) return false;
    const prewarmFn = typeof window !== 'undefined' ? window.electronAPI?.katagoPrewarm : undefined;
    if (!prewarmFn) return false;
    try {
      return Boolean(await prewarmFn());
    } catch {
      return false;
    }
  }

  private ensureNativeStatus(): Promise<boolean> {
    if (!this.nativeStatusPromise) {
      this.nativeStatusPromise = this.probeNativeStatus();
    }
    return this.nativeStatusPromise;
  }

  private getBundledWeightsOnce(): Promise<Uint8Array | null> {
    if (!this.bundledWeightsPromise) {
      const reader = typeof window !== 'undefined' ? window.electronAPI?.readKataGoWeights : undefined;
      this.bundledWeightsPromise = reader ? reader().catch(() => null) : Promise.resolve(null);
    }
    return this.bundledWeightsPromise!;
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    if (this.hasSpawnedWorker) {
      this._workerRespawnCount++;
    }
    this.hasSpawnedWorker = true;
    this.weightsSentToWorker = false;

    const worker = new Worker(new URL('./ai.worker.ts', import.meta.url), { type: 'module' });
    this.worker = worker;

    worker.onmessage = (event: MessageEvent<WorkerToMainMessage>) => {
      if (this.worker !== worker) return;
      const data = event.data;
      if (data.type === 'hydrated') return;
      if (data.id !== this.activeId || !this.activeResolve) return;

      const resolve = this.activeResolve;
      this.activeResolve = null;
      this.activeCancelView = null;
      if (data.type === 'result') {
        resolve(data.result);
      } else {
        resolve(null);
      }
    };

    worker.onerror = () => {
      if (this.worker !== worker) return;
      if (this.activeResolve) {
        const resolve = this.activeResolve;
        this.activeResolve = null;
        this.activeCancelView = null;
        resolve(null);
      }
      worker.onmessage = null;
      worker.onerror = null;
      worker.terminate();
      this.worker = null;
    };

    return worker;
  }

  private maybeHydrateWorkerWeights(worker: Worker): void {
    if (this.weightsSentToWorker || this.disposed) return;
    if (typeof window === 'undefined' || !window.electronAPI?.readKataGoWeights) return;
    this.weightsSentToWorker = true;
    void this.getBundledWeightsOnce().then((bytes) => {
      if (this.disposed || this.worker !== worker || !bytes || bytes.byteLength === 0) return;
      const copy = new Uint8Array(bytes);
      worker.postMessage({ type: 'hydrateWeights', bytes: copy }, [copy.buffer]);
    });
  }

  public async requestMove(payload: AISearchRequest): Promise<AISearchResult | null> {
    if (this.disposed) return null;
    if (this.activeResolve) {
      this.cancelPending();
    }

    const id = this.nextRequestId++;
    this.activeId = id;

    if (payload.gameType !== 'omok') {
      const nativeReady = await this.ensureNativeStatus();
      if (this.disposed || id !== this.activeId) return null;

      if (nativeReady && typeof window !== 'undefined' && window.electronAPI?.katagoAnalyze) {
        this.nativeActive = true;
        try {
          const nativeRes = await window.electronAPI.katagoAnalyze(payload);
          if (this.disposed || id !== this.activeId) return null;
          this.nativeActive = false;
          if (nativeRes?.available && nativeRes.result) {
            return nativeRes.result;
          }
        } catch {
          this.nativeActive = false;
          if (this.disposed || id !== this.activeId) return null;
        }
      }
    }

    if (this.disposed || id !== this.activeId) return null;

    const worker = this.ensureWorker();
    if (payload.gameType !== 'omok') {
      this.maybeHydrateWorkerWeights(worker);
    }

    let cancelFlag: SharedArrayBuffer | undefined;
    if (canUseSharedCancelFlag()) {
      cancelFlag = new SharedArrayBuffer(4);
      const view = new Int32Array(cancelFlag, 0, 1);
      Atomics.store(view, 0, 0);
      this.activeCancelView = view;
    } else {
      this.activeCancelView = null;
    }

    return new Promise<AISearchResult | null>((resolve) => {
      this.activeResolve = resolve;
      worker.postMessage({ type: 'search', id, payload, cancelFlag });
    });
  }

  /**
   * Cooperatively cancels any active native or Worker search without terminating the Worker.
   */
  public cancelPending(): void {
    const cancelledId = this.activeId;
    this.activeId = -1;

    if (this.nativeActive) {
      this.nativeActive = false;
      void window.electronAPI?.katagoCancel?.();
    }

    if (this.activeCancelView !== null) {
      Atomics.store(this.activeCancelView, 0, 1);
      this.activeCancelView = null;
    }

    if (this.worker !== null && cancelledId > 0) {
      this.worker.postMessage({ type: 'cancel', id: cancelledId });
    }

    if (this.activeResolve) {
      const resolve = this.activeResolve;
      this.activeResolve = null;
      resolve(null);
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelPending();
    if (this.worker) {
      this.worker.onmessage = null;
      this.worker.onerror = null;
      this.worker.terminate();
      this.worker = null;
    }
    this.bundledWeightsPromise = null;
  }
}
