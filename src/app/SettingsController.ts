import type { AcousticStoneAudioEngine } from '../audio/AcousticStoneAudioEngine';
import type { SceneFacade } from '../scene/SceneFacade';
import type { CameraPreset } from '../scene/types';
import {
  SettingsManager,
  isMobileOrTouchViewport,
  resolveEffectiveUiLayout,
  type UserSettings,
} from '../settings/SettingsManager';
import { WHITE, type GameConfig } from '../rules/types';
import type { AppStore } from './AppStore';
import type { UpdateSettingsOptions } from './types';

const RESIZE_DEBOUNCE_MS = 120;
const PERSIST_DEBOUNCE_MS = 180;

export interface SettingsControllerCallbacks {
  onShowForbiddenChanged?: () => void;
  onInputModeChanged?: () => void;
  onMoveNumbersChanged?: (visible: boolean) => void;
  getGameConfig: () => GameConfig;
  isSpectating: () => boolean;
}

/**
 * Manages persisted user settings with selective changedKeys-driven scene/audio updates,
 * rAF-throttled live preview, debounced slider persistence, and debounced resize layout.
 */
export class SettingsController {
  private readonly manager: SettingsManager;
  private readonly scene: SceneFacade;
  private readonly audio: AcousticStoneAudioEngine;
  private readonly store: AppStore;
  private readonly cb: SettingsControllerCallbacks;
  private readonly unsubManager: () => void;
  private resizeTimer: ReturnType<typeof setTimeout> | null = null;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingPersistPatch: Partial<UserSettings> = {};
  private previewRafId = 0;
  private pendingPreviewPatch: Partial<UserSettings> = {};
  private disposed = false;

  constructor(
    manager: SettingsManager,
    scene: SceneFacade,
    audio: AcousticStoneAudioEngine,
    store: AppStore,
    callbacks: SettingsControllerCallbacks
  ) {
    this.manager = manager;
    this.scene = scene;
    this.audio = audio;
    this.store = store;
    this.cb = callbacks;

    const initial = manager.get();
    this.applyBodyAttributes(initial);
    this.store.setSlice('settings', { ...initial });
    this.store.patchSlice('game', { showMoveNumbers: initial.showMoveNumbers });

    this.unsubManager = this.manager.subscribe((next, changedKeys) => {
      if (this.disposed) return;
      this.store.setSlice('settings', { ...next });
      this.applyChangedKeys(next, changedKeys);
    });

    if (typeof window !== 'undefined') {
      window.addEventListener('resize', this.onWindowResize);
    }
  }

  public getManager(): SettingsManager {
    return this.manager;
  }

  public get(): UserSettings {
    return this.manager.get();
  }

  public pickPreferredCameraPreset(cfg: GameConfig): CameraPreset {
    const s = this.manager.get();
    const isPortraitMobile =
      typeof window !== 'undefined' &&
      isMobileOrTouchViewport() &&
      window.innerHeight >= window.innerWidth;
    if (s.trueVerticalView || (s.autoMobileVerticalView && isPortraitMobile)) {
      return 'true_top';
    }
    if (!this.cb.isSpectating() && (cfg.mode === 'ai' || cfg.mode === 'online') && cfg.humanColor === WHITE) {
      return 'white';
    }
    return 'default';
  }

  public update(patch: Partial<UserSettings>, options?: UpdateSettingsOptions): UserSettings {
    if (options?.persist === false) {
      const merged: UserSettings = { ...this.manager.get(), ...patch };
      this.pendingPreviewPatch = { ...this.pendingPreviewPatch, ...patch };
      this.pendingPersistPatch = { ...this.pendingPersistPatch, ...patch };
      this.store.setSlice('settings', merged);
      this.schedulePreviewFlush();
      this.schedulePersistFlush();
      return merged;
    }

    this.clearPendingPreview(patch);
    const prev = this.manager.get();
    const next = this.manager.update(patch);
    if (prev === next) return next;
    return next;
  }

  public resetDefaults(): UserSettings {
    this.cancelTimers();
    this.pendingPreviewPatch = {};
    this.pendingPersistPatch = {};
    const reset = this.manager.resetDefaults();
    this.applyAllToScene(reset, true);
    this.cb.onShowForbiddenChanged?.();
    this.cb.onMoveNumbersChanged?.(reset.showMoveNumbers);
    return reset;
  }

  public setVolume(volume: number, persist = true): void {
    const clamped = Math.max(0, Math.min(1, Math.round(volume * 100) / 100));
    this.audio.setVolume(clamped);
    this.update({ soundVolume: clamped }, { persist });
  }

  public toggleMute(): boolean {
    const nextMuted = !this.audio.isMuted();
    this.audio.setMuted(nextMuted);
    this.update({ soundMuted: nextMuted });
    return nextMuted;
  }

  public toggleCoordinates(): boolean {
    const next = !this.manager.get().showCoordinates;
    this.update({ showCoordinates: next });
    return next;
  }

  public setShowMoveNumbers(visible: boolean, persist = true): void {
    this.store.patchSlice('game', { showMoveNumbers: visible });
    if (persist) {
      this.update({ showMoveNumbers: visible });
    }
  }

  public applyCameraPreset(preset: CameraPreset): void {
    this.scene.setCameraPreset(preset);
    this.store.patchSlice('game', { activeCameraPreset: preset });
  }

  public syncLayoutAttribute(): void {
    const layout = resolveEffectiveUiLayout(this.manager.get().uiLayoutMode);
    if (typeof document !== 'undefined') {
      document.body.dataset.uiLayout = layout;
    }
    this.store.patchSlice('ui', { effectiveLayout: layout });
  }

  private applyBodyAttributes(s: UserSettings): void {
    const layout = resolveEffectiveUiLayout(s.uiLayoutMode);
    if (typeof document !== 'undefined') {
      document.body.dataset.visualQuality = s.visualQuality;
      document.body.dataset.uiLayout = layout;
    }
    this.store.patchSlice('ui', { effectiveLayout: layout });
  }

  private applyAllToScene(s: UserSettings, updateCamera: boolean): void {
    this.scene.setVisualQuality(s.visualQuality, s.bloomEnabled, s.ornateFinishEnabled);
    this.scene.stoneAnimator.setMotionStyle(s.stoneMotionStyle);
    this.scene.stoneAnimator.setPhysicsIntensity(s.physicsIntensity);
    this.scene.setLockVerticalRotation(s.lockVerticalRotation);
    this.scene.setTouchLoupeEnabled(s.touchLoupeEnabled);
    this.scene.setLightingConfig(s.lightingTheme, s.lightingBrightness);
    this.scene.setBoardVisualStyle(s.boardGrainIntensity, s.gridLineContrast);
    this.scene.setCoordinatesVisible(s.showCoordinates);
    this.audio.setVolume(s.soundVolume);
    this.audio.setMuted(s.soundMuted);
    this.applyBodyAttributes(s);

    if (updateCamera) {
      const preset = this.pickPreferredCameraPreset(this.cb.getGameConfig());
      this.applyCameraPreset(preset);
    }
  }

  private applyChangedKeys(next: UserSettings, keys: ReadonlyArray<keyof UserSettings>): void {
    if (keys.length === 0) return;
    const set = new Set<keyof UserSettings>(keys);

    if (set.has('visualQuality') || set.has('bloomEnabled') || set.has('ornateFinishEnabled')) {
      this.scene.setVisualQuality(next.visualQuality, next.bloomEnabled, next.ornateFinishEnabled);
      if (typeof document !== 'undefined') {
        document.body.dataset.visualQuality = next.visualQuality;
      }
    }
    if (set.has('stoneMotionStyle')) {
      this.scene.stoneAnimator.setMotionStyle(next.stoneMotionStyle);
    }
    if (set.has('physicsIntensity')) {
      this.scene.stoneAnimator.setPhysicsIntensity(next.physicsIntensity);
    }
    if (set.has('lockVerticalRotation')) {
      this.scene.setLockVerticalRotation(next.lockVerticalRotation);
    }
    if (set.has('touchLoupeEnabled')) {
      this.scene.setTouchLoupeEnabled(next.touchLoupeEnabled);
    }
    if (set.has('lightingTheme') || set.has('lightingBrightness')) {
      this.scene.setLightingConfig(next.lightingTheme, next.lightingBrightness);
    }
    if (set.has('boardGrainIntensity') || set.has('gridLineContrast')) {
      this.scene.setBoardVisualStyle(next.boardGrainIntensity, next.gridLineContrast);
    }
    if (set.has('showCoordinates')) {
      this.scene.setCoordinatesVisible(next.showCoordinates);
    }
    if (set.has('soundVolume')) {
      this.audio.setVolume(next.soundVolume);
    }
    if (set.has('soundMuted')) {
      this.audio.setMuted(next.soundMuted);
    }
    if (set.has('uiLayoutMode')) {
      this.syncLayoutAttribute();
    }
    if (set.has('trueVerticalView') || set.has('autoMobileVerticalView')) {
      const preset = this.pickPreferredCameraPreset(this.cb.getGameConfig());
      this.applyCameraPreset(preset);
    }
    if (set.has('showForbiddenPoints')) {
      this.cb.onShowForbiddenChanged?.();
    }
    if (set.has('inputMode')) {
      this.cb.onInputModeChanged?.();
    }
    if (set.has('showMoveNumbers')) {
      this.store.patchSlice('game', { showMoveNumbers: next.showMoveNumbers });
      this.cb.onMoveNumbersChanged?.(next.showMoveNumbers);
    }
  }

  private schedulePreviewFlush(): void {
    if (this.previewRafId || typeof requestAnimationFrame !== 'function') {
      if (typeof requestAnimationFrame !== 'function') this.flushPreview();
      return;
    }
    this.previewRafId = requestAnimationFrame(() => {
      this.previewRafId = 0;
      this.flushPreview();
    });
  }

  private flushPreview(): void {
    if (this.disposed) return;
    const patch = this.pendingPreviewPatch;
    this.pendingPreviewPatch = {};
    const keys = Object.keys(patch) as Array<keyof UserSettings>;
    if (keys.length === 0) return;
    const previewState: UserSettings = { ...this.manager.get(), ...patch };
    this.applyChangedKeys(previewState, keys);
  }

  private schedulePersistFlush(): void {
    if (this.persistTimer !== null) clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      if (this.disposed) return;
      const patch = this.pendingPersistPatch;
      this.pendingPersistPatch = {};
      if (Object.keys(patch).length > 0) {
        this.manager.update(patch);
      }
    }, PERSIST_DEBOUNCE_MS);
  }

  private clearPendingPreview(patch: Partial<UserSettings>): void {
    for (const k of Object.keys(patch) as Array<keyof UserSettings>) {
      delete this.pendingPreviewPatch[k];
      delete this.pendingPersistPatch[k];
    }
  }

  private readonly onWindowResize = (): void => {
    if (this.disposed) return;
    if (this.resizeTimer !== null) clearTimeout(this.resizeTimer);
    this.resizeTimer = setTimeout(() => {
      this.resizeTimer = null;
      if (!this.disposed) this.syncLayoutAttribute();
    }, RESIZE_DEBOUNCE_MS);
  };

  private cancelTimers(): void {
    if (this.resizeTimer !== null) {
      clearTimeout(this.resizeTimer);
      this.resizeTimer = null;
    }
    if (this.persistTimer !== null) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    if (this.previewRafId && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.previewRafId);
      this.previewRafId = 0;
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelTimers();
    this.unsubManager();
    if (typeof window !== 'undefined') {
      window.removeEventListener('resize', this.onWindowResize);
    }
  }
}
