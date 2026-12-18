export type StoneMotionStyle = 'realistic' | 'classic_bowl' | 'instant';
export type PlacementInputMode = 'auto' | 'instant' | 'confirm' | 'double_tap';
export type EffectiveInputMode = 'instant' | 'confirm' | 'double_tap';
export type PhysicsIntensity = 'realistic' | 'subtle' | 'minimal';
export type LightingTheme = 'hanok_warm' | 'studio_bright' | 'night_lantern';
export type VisualQuality = 'ultra' | 'high' | 'standard';
export type BoardGrainIntensity = 'classic' | 'soft' | 'plain';
export type GridLineContrast = 'normal' | 'bold' | 'high';
export type UILayoutMode = 'auto' | 'desktop' | 'mobile';

export interface UserSettings {
  stoneMotionStyle: StoneMotionStyle;
  trueVerticalView: boolean;
  autoMobileVerticalView: boolean;
  lockVerticalRotation: boolean;
  inputMode: PlacementInputMode;
  touchLoupeEnabled: boolean;
  physicsIntensity: PhysicsIntensity;
  lightingTheme: LightingTheme;
  lightingBrightness: number; // 0.5 ~ 1.5
  visualQuality: VisualQuality;
  boardGrainIntensity: BoardGrainIntensity;
  gridLineContrast: GridLineContrast;
  uiLayoutMode: UILayoutMode;
  bloomEnabled: boolean;
  ornateFinishEnabled: boolean;
  showCoordinates: boolean;
  showMoveNumbers: boolean;
  showForbiddenPoints: boolean;
  soundVolume: number;
  soundMuted: boolean;
}

export type SettingsListener = (
  settings: UserSettings,
  changedKeys: ReadonlyArray<keyof UserSettings>
) => void;

export const DEFAULT_USER_SETTINGS: UserSettings = {
  stoneMotionStyle: 'realistic',
  trueVerticalView: false,
  autoMobileVerticalView: true,
  lockVerticalRotation: true,
  inputMode: 'auto',
  touchLoupeEnabled: true,
  physicsIntensity: 'realistic',
  lightingTheme: 'hanok_warm',
  lightingBrightness: 1.0,
  visualQuality: 'ultra',
  boardGrainIntensity: 'classic',
  gridLineContrast: 'normal',
  uiLayoutMode: 'auto',
  bloomEnabled: true,
  ornateFinishEnabled: true,
  showCoordinates: true,
  showMoveNumbers: false,
  showForbiddenPoints: true,
  soundVolume: 0.78,
  soundMuted: false,
};

const STORAGE_KEY = 'sudam_user_settings_v1';

const SETTINGS_KEYS = Object.keys(DEFAULT_USER_SETTINGS) as ReadonlyArray<keyof UserSettings>;
const VALID_MOTIONS = new Set<StoneMotionStyle>(['realistic', 'classic_bowl', 'instant']);
const VALID_INPUTS = new Set<PlacementInputMode>(['auto', 'instant', 'confirm', 'double_tap']);
const VALID_PHYSICS = new Set<PhysicsIntensity>(['realistic', 'subtle', 'minimal']);
const VALID_THEMES = new Set<LightingTheme>(['hanok_warm', 'studio_bright', 'night_lantern']);
const VALID_QUALITIES = new Set<VisualQuality>(['ultra', 'high', 'standard']);
const VALID_GRAINS = new Set<BoardGrainIntensity>(['classic', 'soft', 'plain']);
const VALID_LINE_CONTRASTS = new Set<GridLineContrast>(['normal', 'bold', 'high']);
const VALID_UI_LAYOUTS = new Set<UILayoutMode>(['auto', 'desktop', 'mobile']);

type ViewportHost = {
  window?: {
    localStorage?: Storage;
    innerWidth?: number;
    matchMedia?: (query: string) => { matches: boolean };
  };
  navigator?: { maxTouchPoints?: number };
  localStorage?: Storage;
  innerWidth?: number;
  matchMedia?: (query: string) => { matches: boolean };
};

function getSafeLocalStorage(): Storage | null {
  try {
    const host = globalThis as unknown as ViewportHost;
    return host.window?.localStorage ?? host.localStorage ?? null;
  } catch {
    return null;
  }
}

export function isMobileOrTouchViewport(): boolean {
  const host = globalThis as unknown as ViewportHost;
  const win = host.window;
  if (!win && typeof host.innerWidth !== 'number') return false;
  const width = win?.innerWidth ?? host.innerWidth ?? Number.POSITIVE_INFINITY;
  const smallViewport = width <= 820;
  const matchMedia = win?.matchMedia ?? host.matchMedia;
  const coarsePointer =
    typeof matchMedia === 'function' && Boolean(matchMedia('(pointer: coarse)')?.matches);
  const maxTouchPoints = host.navigator?.maxTouchPoints ?? 0;
  const touchCapable = maxTouchPoints > 0 && width <= 1024;
  return smallViewport || coarsePointer || touchCapable;
}

export function getDefaultVisualQuality(): VisualQuality {
  return isMobileOrTouchViewport() ? 'high' : 'ultra';
}

export function getDefaultBoardGrain(): BoardGrainIntensity {
  return isMobileOrTouchViewport() ? 'soft' : 'classic';
}

export function getDefaultGridLineContrast(): GridLineContrast {
  return isMobileOrTouchViewport() ? 'high' : 'normal';
}

export function resolveEffectiveInputMode(mode: PlacementInputMode): EffectiveInputMode {
  if (mode === 'auto') {
    return isMobileOrTouchViewport() ? 'confirm' : 'instant';
  }
  return mode;
}

export function resolveEffectiveUiLayout(mode: UILayoutMode): 'desktop' | 'mobile' {
  if (mode === 'auto') {
    return isMobileOrTouchViewport() ? 'mobile' : 'desktop';
  }
  return mode;
}

function createPlatformDefaults(): UserSettings {
  return {
    ...DEFAULT_USER_SETTINGS,
    visualQuality: getDefaultVisualQuality(),
    boardGrainIntensity: getDefaultBoardGrain(),
    gridLineContrast: getDefaultGridLineContrast(),
  };
}

function clampBrightness(value: number): number {
  return Math.max(0.5, Math.min(1.5, Math.round(value * 100) / 100));
}

function sanitizeSettings(raw: Partial<UserSettings> | null | undefined): UserSettings {
  const base = createPlatformDefaults();
  if (!raw || typeof raw !== 'object') return base;

  if (raw.stoneMotionStyle && VALID_MOTIONS.has(raw.stoneMotionStyle)) {
    base.stoneMotionStyle = raw.stoneMotionStyle;
  }
  if (typeof raw.trueVerticalView === 'boolean') base.trueVerticalView = raw.trueVerticalView;
  if (typeof raw.autoMobileVerticalView === 'boolean') {
    base.autoMobileVerticalView = raw.autoMobileVerticalView;
  }
  if (typeof raw.lockVerticalRotation === 'boolean') {
    base.lockVerticalRotation = raw.lockVerticalRotation;
  }
  if (raw.inputMode && VALID_INPUTS.has(raw.inputMode)) base.inputMode = raw.inputMode;
  if (typeof raw.touchLoupeEnabled === 'boolean') base.touchLoupeEnabled = raw.touchLoupeEnabled;
  if (raw.physicsIntensity && VALID_PHYSICS.has(raw.physicsIntensity)) {
    base.physicsIntensity = raw.physicsIntensity;
  }
  if (raw.lightingTheme && VALID_THEMES.has(raw.lightingTheme)) {
    base.lightingTheme = raw.lightingTheme;
  }
  if (typeof raw.lightingBrightness === 'number' && Number.isFinite(raw.lightingBrightness)) {
    base.lightingBrightness = clampBrightness(raw.lightingBrightness);
  }
  if (raw.visualQuality && VALID_QUALITIES.has(raw.visualQuality)) {
    base.visualQuality = raw.visualQuality;
  }
  if (raw.boardGrainIntensity && VALID_GRAINS.has(raw.boardGrainIntensity)) {
    base.boardGrainIntensity = raw.boardGrainIntensity;
  }
  if (raw.gridLineContrast && VALID_LINE_CONTRASTS.has(raw.gridLineContrast)) {
    base.gridLineContrast = raw.gridLineContrast;
  }
  if (raw.uiLayoutMode && VALID_UI_LAYOUTS.has(raw.uiLayoutMode)) {
    base.uiLayoutMode = raw.uiLayoutMode;
  }
  if (typeof raw.bloomEnabled === 'boolean') base.bloomEnabled = raw.bloomEnabled;
  if (typeof raw.ornateFinishEnabled === 'boolean') {
    base.ornateFinishEnabled = raw.ornateFinishEnabled;
  }
  if (typeof raw.showCoordinates === 'boolean') base.showCoordinates = raw.showCoordinates;
  if (typeof raw.showMoveNumbers === 'boolean') base.showMoveNumbers = raw.showMoveNumbers;
  if (typeof raw.showForbiddenPoints === 'boolean') {
    base.showForbiddenPoints = raw.showForbiddenPoints;
  }
  if (typeof raw.soundVolume === 'number' && Number.isFinite(raw.soundVolume)) {
    base.soundVolume = Math.max(0, Math.min(1, raw.soundVolume));
  }
  if (typeof raw.soundMuted === 'boolean') base.soundMuted = raw.soundMuted;

  return base;
}

function diffSettingsKeys(prev: UserSettings, next: UserSettings): Array<keyof UserSettings> {
  const changed: Array<keyof UserSettings> = [];
  for (const key of SETTINGS_KEYS) {
    if (prev[key] !== next[key]) {
      changed.push(key);
    }
  }
  return changed;
}

export class SettingsManager {
  private settings: UserSettings;
  private listeners = new Set<SettingsListener>();

  constructor() {
    this.settings = this.loadFromStorage();
  }

  private loadFromStorage(): UserSettings {
    try {
      const storage = getSafeLocalStorage();
      if (!storage) return createPlatformDefaults();
      const raw = storage.getItem(STORAGE_KEY);
      if (!raw) return createPlatformDefaults();
      const parsed = JSON.parse(raw) as Partial<UserSettings>;
      return sanitizeSettings(parsed);
    } catch {
      return createPlatformDefaults();
    }
  }

  private saveToStorage(): void {
    try {
      const storage = getSafeLocalStorage();
      if (!storage) return;
      storage.setItem(STORAGE_KEY, JSON.stringify(this.settings));
    } catch {
      // Ignore storage quota or private browsing errors
    }
  }

  public get(): Readonly<UserSettings> {
    return this.settings;
  }

  public update(patch: Partial<UserSettings>): UserSettings {
    const next = sanitizeSettings({ ...this.settings, ...patch });
    const changedKeys = diffSettingsKeys(this.settings, next);
    if (changedKeys.length === 0) {
      return this.settings;
    }

    this.settings = next;
    this.saveToStorage();
    for (const listener of this.listeners) {
      try {
        listener(next, changedKeys);
      } catch {
        // Isolate subscriber errors
      }
    }
    return next;
  }

  public resetDefaults(): UserSettings {
    return this.update(createPlatformDefaults());
  }

  public subscribe(listener: SettingsListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}
