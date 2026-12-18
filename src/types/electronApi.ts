import type { AISearchRequest, AISearchResult } from '../ai/types';

export interface ElectronSgfSaveResult {
  canceled: boolean;
  filePath?: string;
}

export interface ElectronSgfOpenResult {
  canceled: boolean;
  content?: string;
  fileName?: string;
}

export interface ElectronKataGoStatus {
  nativeAvailable: boolean;
  modelName: string;
}

export interface ElectronKataGoAnalyzeResult {
  available: boolean;
  result?: AISearchResult;
}

/**
 * Public-only renderer IPC bridge contract exposed by `electron/preload.cjs`.
 * Contains zero privileged admin signatures.
 */
export interface ElectronAPI {
  isElectron: boolean;
  saveSgf: (content: string, defaultName?: string) => Promise<ElectronSgfSaveResult>;
  openSgf: () => Promise<ElectronSgfOpenResult>;
  toggleFullscreen: () => Promise<boolean>;
  katagoStatus?: () => Promise<ElectronKataGoStatus>;
  katagoAnalyze?: (payload: AISearchRequest) => Promise<ElectronKataGoAnalyzeResult>;
  katagoCancel?: () => Promise<boolean>;
  readKataGoWeights?: () => Promise<Uint8Array | null>;
  katagoPrewarm?: () => Promise<boolean>;
}

declare global {
  interface Window {
    electronAPI?: ElectronAPI;
  }
}
