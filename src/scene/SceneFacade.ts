import * as THREE from 'three';
import { BLACK, type BoardSize, type Coord, type MoveRecord, type PlayerColor } from '../rules/types';
import { RenderPipeline } from './RenderPipeline';
import { CameraRig } from './CameraRig';
import { LightingRig } from './LightingRig';
import { ProceduralTextureFactory } from './ProceduralTextureFactory';
import { GobanAndRoomBuilder, computeBoardGridMetrics } from './GobanAndRoomBuilder';
import { StoneAnimationController } from './StoneAnimationController';
import { BoardOverlayLayer } from './BoardOverlayLayer';
import { BoardInputController } from './BoardInputController';
import type {
  BoardGridMetrics, BoardGrainIntensity, CameraPreset, GridLineContrast,
  LightingTheme, RenderStats, SceneAudioPort, SceneFacadeCallbacks, SceneInitOptions,
  SceneOverlaySnapshot, SceneSuggestion, TutorialTargetHighlight, VisualQuality,
} from './types';

const AMBIENT_INTERVAL_MS = 75; // ~13Hz ambient when idle (steam, dust, lantern)
const BOOST_MS = 200;

/**
 * Thin v6.0 3D scene orchestrator: single-pass boot config, demand-driven RAF
 * (60-120Hz active, ~13Hz ambient idle, 0Hz hidden), deferred shadows, context-loss recovery.
 */
export class SceneFacade {
  private readonly container: HTMLElement;
  private readonly scene = new THREE.Scene();
  private readonly pipeline: RenderPipeline; private readonly cameraRig: CameraRig;
  private readonly lighting: LightingRig; private readonly textures: ProceduralTextureFactory;
  private readonly room: GobanAndRoomBuilder; public readonly stoneAnimator: StoneAnimationController;
  private readonly overlay: BoardOverlayLayer; private readonly input: BoardInputController;
  private metrics: BoardGridMetrics; private audio: SceneAudioPort | null;
  private showCoordinates: boolean; private grainIntensity: BoardGrainIntensity; private lineContrast: GridLineContrast;
  private lastMove: Coord | null = null; private readonly loupeBoardBuf = new Uint8Array(361);
  private boardSnapshotProvider: (() => { board: Uint8Array; size: number; lastMove: Coord | null } | null) | null = null;
  private rafId = 0; private ambientTimer = 0; private needsRender = true; private pendingVisible = false;
  private isIdleState = false; private boostUntilMs = 0; private lastRenderMs = 0;
  private elapsedSec = 0; private smoothedFps = 0; private disposed = false;
  private resizeObserver: ResizeObserver | null = null;

  constructor(container: HTMLElement, callbacks: SceneFacadeCallbacks, options: SceneInitOptions = {}) {
    this.container = container;
    const s = options.initialSettings ?? {};
    const quality: VisualQuality = s.visualQuality ?? 'high';
    const bloom = s.bloomEnabled ?? false;
    const ornate = s.ornateFinishEnabled ?? true;
    const theme: LightingTheme = s.lightingTheme ?? 'hanok_warm';
    const brightness = s.lightingBrightness ?? 1.0;
    const preset: CameraPreset = s.trueVerticalView ? 'true_top' : 'default';
    const lockVert = s.lockVerticalRotation ?? true;
    this.grainIntensity = s.boardGrainIntensity ?? 'classic';
    this.lineContrast = s.gridLineContrast ?? 'normal';
    this.showCoordinates = s.showCoordinates ?? true;
    this.audio = options.audio ?? null;
    this.metrics = computeBoardGridMetrics(options.boardSize ?? 19);

    const w = Math.max(1, container.clientWidth), h = Math.max(1, container.clientHeight);
    this.pipeline = new RenderPipeline(container, { quality, bloomEnabled: bloom, maxDpr: options.maxDpr });
    this.lighting = new LightingRig(this.scene, this.pipeline.getRenderer(), theme, brightness, quality);
    this.pipeline.setExposure(this.lighting.getExposure());

    this.cameraRig = new CameraRig(this.pipeline.getDomElement(), w, h, preset, lockVert);
    this.cameraRig.onChange(() => this.wake(true));

    this.textures = new ProceduralTextureFactory(
      this.metrics, quality, this.showCoordinates,
      { grainIntensity: this.grainIntensity, lineContrast: this.lineContrast },
      this.pipeline.getMaxAnisotropy()
    );
    this.room = new GobanAndRoomBuilder(this.textures, this.metrics, ornate);
    this.room.setLightingBrightness(brightness);
    this.scene.add(this.room.root);

    const blackBowl = { bowlCenter: this.room.blackBowlCenter, stonePileOrigin: this.room.blackStoneOrigin, lidCenter: this.room.blackLidCenter, lidMesh: this.room.blackLidMesh };
    const whiteBowl = { bowlCenter: this.room.whiteBowlCenter, stonePileOrigin: this.room.whiteStoneOrigin, lidCenter: this.room.whiteLidCenter, lidMesh: this.room.whiteLidMesh };
    this.stoneAnimator = new StoneAnimationController({ parent: this.room.root, metrics: this.metrics, blackBowl, whiteBowl, audio: this.audio ?? undefined, stoneTextures: this.textures.getStoneTextures() });
    if (s.stoneMotionStyle) this.stoneAnimator.setMotionStyle(s.stoneMotionStyle);
    if (s.physicsIntensity) this.stoneAnimator.setPhysicsIntensity(s.physicsIntensity);
    this.stoneAnimator.applyVisualQuality(quality, this.pipeline.getMaxAnisotropy());
    this.textures.onUpdate(() => { this.stoneAnimator.setStoneTextures(this.textures.getStoneTextures()); this.lighting.invalidateShadows(); this.wake(false); });
    this.overlay = new BoardOverlayLayer(this.scene, this.metrics, this.stoneAnimator.baseStoneGeo);
    this.input = new BoardInputController({
      domElement: this.pipeline.getDomElement(), container, getCamera: () => this.cameraRig.getActiveCamera(),
      setControlsEnabled: (en) => this.cameraRig.setInteractionEnabled(en), getMetrics: () => this.metrics,
      callbacks, audio: this.audio, overlay: this.overlay, stones: this.stoneAnimator,
      bowls: [{ side: 'black', collider: this.room.blackBowlHit, anchor: blackBowl }, { side: 'white', collider: this.room.whiteBowlHit, anchor: whiteBowl }],
      getBoardSnapshot: () => this.resolveLoupeSnapshot(), onActivity: () => this.wake(true),
    });
    if (s.touchLoupeEnabled !== undefined) this.input.setTouchLoupeEnabled(s.touchLoupeEnabled);

    this.pipeline.onContextLost(() => {
      this.cancelScheduled();
      this.input.clearHover();
    });
    this.pipeline.onContextRestored(() => {
      this.textures.reuploadAll();
      this.lighting.rebuildEnvironment();
      this.lighting.invalidateShadows();
      this.wake(true);
    });

    document.addEventListener('visibilitychange', this.onVisibilityChange);
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.handleResize());
      this.resizeObserver.observe(container);
    } else {
      window.addEventListener('resize', this.handleResize);
    }
    this.lighting.invalidateShadows();
    this.lastRenderMs = performance.now();
    this.wake(true);
  }

  private resolveLoupeSnapshot(): { board: Uint8Array; size: number; lastMove: Coord | null } {
    if (this.boardSnapshotProvider) {
      const provided = this.boardSnapshotProvider();
      if (provided) return provided;
    }
    const size = this.metrics.size;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const b = this.stoneAnimator.getBoardStoneBody(x, y);
        this.loupeBoardBuf[y * size + x] = b ? b.color : 0;
      }
    }
    return { board: this.loupeBoardBuf, size, lastMove: this.lastMove };
  }

  public setBoardSnapshotProvider(fn: (() => { board: Uint8Array; size: number; lastMove: Coord | null } | null) | null): void {
    this.boardSnapshotProvider = fn;
  }

  public setAudioPort(audio: SceneAudioPort | null): void {
    this.audio = audio;
    this.stoneAnimator.setAudioPort(audio);
    this.input.setAudioPort(audio);
  }

  public setVisualQuality(quality: VisualQuality, bloomEnabled: boolean, ornateEnabled: boolean): void {
    this.pipeline.setQuality(quality, bloomEnabled);
    this.lighting.setShadowQuality(quality);
    this.textures.setQuality(quality, this.pipeline.getMaxAnisotropy());
    this.room.setOrnateFinish(ornateEnabled);
    this.stoneAnimator.applyVisualQuality(quality, this.pipeline.getMaxAnisotropy());
    this.lighting.invalidateShadows();
    this.wake(false);
  }

  public setLightingTheme(theme: LightingTheme): void { this.setLightingConfig(theme, this.lighting.getBrightness()); }
  public setLightingConfig(theme: LightingTheme, brightness = 1.0): void {
    const exp = this.lighting.setTheme(theme, brightness);
    this.pipeline.setExposure(exp);
    this.room.setLightingBrightness(this.lighting.getBrightness());
    this.lighting.invalidateShadows();
    this.wake(false);
  }

  public setBoardVisualStyle(grainIntensity: BoardGrainIntensity, lineContrast: GridLineContrast): void {
    if (this.grainIntensity === grainIntensity && this.lineContrast === lineContrast) return;
    this.grainIntensity = grainIntensity;
    this.lineContrast = lineContrast;
    this.room.updateBoardTop(this.metrics, this.showCoordinates, { grainIntensity, lineContrast });
    this.wake(false);
  }

  public setTouchLoupeEnabled(enabled: boolean): void { this.input.setTouchLoupeEnabled(enabled); this.wake(false); }
  public setLockVerticalRotation(locked: boolean): void { this.cameraRig.setLockVerticalRotation(locked); this.wake(false); }
  public getCameraPreset(): CameraPreset { return this.cameraRig.getPreset(); }
  public setCameraPreset(preset: CameraPreset, instant = false): void { this.cameraRig.setPreset(preset, instant); this.wake(true); }

  public setBoardSize(size: BoardSize): void {
    this.metrics = computeBoardGridMetrics(size);
    this.room.updateBoardTop(this.metrics, this.showCoordinates, { grainIntensity: this.grainIntensity, lineContrast: this.lineContrast });
    this.stoneAnimator.setMetrics(this.metrics);
    this.overlay.setMetrics(this.metrics);
    this.input.clearHover();
    this.setPendingMove(null);
    this.overlay.clearTerritoryMarkers();
    this.overlay.clearMoveNumbers();
    this.overlay.clearTutorialTargets();
    this.overlay.renderPersistentForbiddenPoints([]);
    this.overlay.renderHintSuggestions([]);
    this.overlay.renderOmokWinningLine(null);
    this.lastMove = null;
    this.lighting.invalidateShadows();
    this.wake(true);
  }

  public toggleCoordinates(): boolean { this.setCoordinatesVisible(!this.showCoordinates); return this.showCoordinates; }
  public setCoordinatesVisible(visible: boolean): void {
    if (this.showCoordinates === visible) return;
    this.showCoordinates = visible;
    this.room.updateBoardTop(this.metrics, this.showCoordinates, { grainIntensity: this.grainIntensity, lineContrast: this.lineContrast });
    this.wake(false);
  }

  public setPendingMove(coord: Coord | null, color: PlayerColor = BLACK): void {
    this.pendingVisible = coord !== null;
    this.overlay.setPendingMove(coord, color);
    this.wake(coord !== null);
  }
  public updateMarkers(lastMove: Coord | null, lastColor: PlayerColor | null, koPoint: Coord | null): void {
    this.lastMove = lastMove;
    this.overlay.updateMarkers(lastMove, lastColor, koPoint);
    this.wake(false);
  }
  public renderPersistentForbiddenPoints(points: ReadonlyArray<Coord>): void { this.overlay.renderPersistentForbiddenPoints(points); this.wake(false); }
  public renderHintSuggestions(hints: ReadonlyArray<SceneSuggestion>): void { this.overlay.renderHintSuggestions(hints); this.wake(false); }
  public renderOmokWinningLine(line: ReadonlyArray<Coord> | null): void { this.overlay.renderOmokWinningLine(line); this.wake(false); }
  public renderMoveNumbers(history: ReadonlyArray<MoveRecord>, upToMoveCount: number, currentBoard: Uint8Array): void {
    this.overlay.renderMoveNumbers(history, upToMoveCount, currentBoard); this.wake(false);
  }
  public clearMoveNumbers(): void { this.overlay.clearMoveNumbers(); this.wake(false); }
  public renderTerritoryMap(territoryMap: Int8Array | null): void { this.overlay.renderTerritoryMap(territoryMap); this.wake(false); }
  public clearTerritoryMarkers(): void { this.overlay.clearTerritoryMarkers(); this.wake(false); }
  public renderTutorialTargets(targets: ReadonlyArray<TutorialTargetHighlight>): void { this.overlay.renderTutorialTargets(targets); this.wake(false); }
  public clearTutorialTargets(): void { this.overlay.clearTutorialTargets(); this.wake(false); }
  public clearHover(): void { this.input.clearHover(); this.wake(false); }

  public applyOverlaySnapshot(snap: SceneOverlaySnapshot): void {
    this.updateMarkers(snap.lastMove, snap.lastColor, snap.koPoint);
    this.setPendingMove(snap.pendingMove?.coord ?? null, snap.pendingMove?.color ?? BLACK);
    this.renderPersistentForbiddenPoints(snap.forbiddenPoints);
    this.renderHintSuggestions(snap.hints);
    this.renderOmokWinningLine(snap.winningLine);
    this.renderTerritoryMap(snap.territoryMap);
    this.renderTutorialTargets(snap.tutorialTargets);
  }

  public requestRender(): void { this.wake(false); }

  public getRenderStats(): RenderStats {
    const base = this.pipeline.getRenderStats();
    return {
      ...base,
      activeStoneCount: this.stoneAnimator.getActiveStoneCount(),
      awakePhysicsCount: this.stoneAnimator.getAwakePhysicsCount(),
      shadowMapUpdates: this.lighting.getShadowMapUpdates(),
      isIdle: this.isIdleState,
    };
  }

  private readonly handleResize = (): void => {
    if (this.disposed) return;
    const w = this.container.clientWidth, h = this.container.clientHeight;
    if (w <= 0 || h <= 0) return;
    this.cameraRig.setViewport(w, h);
    this.pipeline.setSize(w, h);
    this.wake(false);
  };

  private readonly onVisibilityChange = (): void => {
    if (document.hidden) this.cancelScheduled();
    else { this.lastRenderMs = performance.now(); this.wake(false); }
  };

  private cancelScheduled(): void {
    if (this.rafId) { cancelAnimationFrame(this.rafId); this.rafId = 0; }
    if (this.ambientTimer) { window.clearTimeout(this.ambientTimer); this.ambientTimer = 0; }
  }

  private wake(boost: boolean): void {
    if (this.disposed || document.hidden || this.pipeline.isContextLost()) return;
    this.needsRender = true;
    if (boost) this.boostUntilMs = performance.now() + BOOST_MS;
    if (this.ambientTimer) { window.clearTimeout(this.ambientTimer); this.ambientTimer = 0; }
    if (!this.rafId) this.rafId = requestAnimationFrame(this.renderLoop);
  }

  private readonly renderLoop = (): void => {
    this.rafId = 0;
    if (this.disposed || document.hidden || this.pipeline.isContextLost()) return;

    const now = performance.now();
    const dt = Math.min(0.05, Math.max(0.001, (now - this.lastRenderMs) / 1000));
    this.lastRenderMs = now;
    this.elapsedSec += dt;
    this.smoothedFps = this.smoothedFps ? this.smoothedFps * 0.88 + (1 / dt) * 0.12 : 1 / dt;

    const camMoving = this.cameraRig.update(dt);
    const shadowDirty = this.stoneAnimator.update(dt, this.audio ?? undefined);
    const pulsing = this.pendingVisible && this.overlay.updatePulse(this.elapsedSec);
    this.lighting.updateLantern(this.elapsedSec, this.room.isOrnateEnabled());
    this.room.updateAtmosphere(this.elapsedSec);

    if (shadowDirty) this.lighting.invalidateShadows();
    this.lighting.flushShadowUpdate();

    const active = camMoving || this.stoneAnimator.isActive() || pulsing || now < this.boostUntilMs;
    this.isIdleState = !active;
    this.needsRender = false;

    this.pipeline.render(this.scene, this.cameraRig.getActiveCamera(), {
      activeStoneCount: this.stoneAnimator.getActiveStoneCount(),
      awakePhysicsCount: this.stoneAnimator.getAwakePhysicsCount(),
      shadowMapUpdates: this.lighting.getShadowMapUpdates(),
      isIdle: this.isIdleState,
      fps: this.smoothedFps,
    });

    if (active || this.needsRender) {
      this.rafId = requestAnimationFrame(this.renderLoop);
    } else {
      this.ambientTimer = window.setTimeout(() => {
        this.ambientTimer = 0;
        if (!this.disposed && !document.hidden && !this.pipeline.isContextLost()) {
          this.rafId = requestAnimationFrame(this.renderLoop);
        }
      }, AMBIENT_INTERVAL_MS);
    }
  };

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelScheduled();
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    if (this.resizeObserver) { this.resizeObserver.disconnect(); this.resizeObserver = null; }
    else window.removeEventListener('resize', this.handleResize);
    this.input.dispose(); this.overlay.dispose(); this.stoneAnimator.dispose(); this.room.dispose();
    this.textures.dispose(); this.lighting.dispose(); this.cameraRig.dispose(); this.pipeline.dispose();
  }
}
