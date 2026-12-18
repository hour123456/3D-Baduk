import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { SMAAPass } from 'three/examples/jsm/postprocessing/SMAAPass.js';
import type { RenderStats, VisualQuality } from './types';

export interface RenderPipelineOptions {
  quality?: VisualQuality;
  bloomEnabled?: boolean;
  maxDpr?: number;
  exposure?: number;
}

export interface RenderFrameExtras {
  activeStoneCount?: number;
  awakePhysicsCount?: number;
  shadowMapUpdates?: number;
  isIdle?: boolean;
  fps?: number;
}

function getTierMaxDpr(quality: VisualQuality, override?: number): number {
  const cap = quality === 'ultra' ? 2.0 : quality === 'high' ? 1.6 : 1.15;
  return override !== undefined ? Math.min(cap, Math.max(1.0, override)) : cap;
}

export class RenderPipeline {
  private readonly container: HTMLElement;
  private readonly renderer: THREE.WebGLRenderer;
  private composer: EffectComposer | null = null;
  private composerTarget: THREE.WebGLRenderTarget | null = null;
  private renderPass: RenderPass | null = null;
  private bloomPass: UnrealBloomPass | null = null;
  private outputPass: OutputPass | null = null;
  private smaaPass: SMAAPass | null = null;

  private quality: VisualQuality;
  private bloomEnabled: boolean;
  private maxDprOverride: number | undefined;
  private exposure: number;
  private width = 1;
  private height = 1;
  private pixelRatio = 1;
  private msaaSamples = 0;
  private halfFloatSupported = false;
  private usePostProcessing = false;
  private contextLost = false;
  private disposed = false;

  private lastFrameTimeMs = 0;
  private lastDrawCalls = 0;
  private lastTriangles = 0;
  private lastActiveStones = 0;
  private lastAwakePhysics = 0;
  private lastShadowUpdates = 0;
  private lastIsIdle = false;
  private lastFps = 0;

  private contextLostHandlers = new Set<() => void>();
  private contextRestoredHandlers = new Set<() => void>();

  private readonly handleContextLost = (e: Event): void => {
    e.preventDefault();
    this.contextLost = true;
    for (const cb of this.contextLostHandlers) cb();
  };

  private readonly handleContextRestored = (): void => {
    this.contextLost = false;
    this.detectCapabilities();
    this.rebuildComposer();
    for (const cb of this.contextRestoredHandlers) cb();
  };

  constructor(container: HTMLElement, options: RenderPipelineOptions = {}) {
    this.container = container;
    this.quality = options.quality ?? 'high';
    this.bloomEnabled = options.bloomEnabled ?? false;
    this.maxDprOverride = options.maxDpr;
    this.exposure = options.exposure ?? 0.88;

    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      powerPreference: 'high-performance',
      alpha: false,
    });
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = this.exposure;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.shadowMap.autoUpdate = false;
    this.renderer.info.autoReset = false;

    const el = this.renderer.domElement;
    el.style.touchAction = 'none';
    el.style.display = 'block';
    el.style.width = '100%';
    el.style.height = '100%';
    container.appendChild(el);
    el.addEventListener('webglcontextlost', this.handleContextLost, false);
    el.addEventListener('webglcontextrestored', this.handleContextRestored, false);

    this.detectCapabilities();
    this.width = Math.max(1, container.clientWidth);
    this.height = Math.max(1, container.clientHeight);
    this.applyPixelRatioAndSize();
    this.updatePostProcessingMode();
  }

  private detectCapabilities(): void {
    const gl = this.renderer.getContext();
    if (this.renderer.capabilities.isWebGL2) {
      const extHalf = gl.getExtension('EXT_color_buffer_half_float');
      const extFloat = gl.getExtension('EXT_color_buffer_float');
      this.halfFloatSupported = Boolean(extHalf || extFloat);
      this.msaaSamples = this.halfFloatSupported
        ? Math.min(4, Math.max(0, this.renderer.capabilities.maxSamples))
        : 0;
    } else {
      this.halfFloatSupported = false;
      this.msaaSamples = 0;
    }
  }

  private applyPixelRatioAndSize(): void {
    const devicePr = Math.max(1, window.devicePixelRatio || 1);
    this.pixelRatio = Math.min(devicePr, getTierMaxDpr(this.quality, this.maxDprOverride));
    this.renderer.setPixelRatio(this.pixelRatio);
    this.renderer.setSize(this.width, this.height, false);
    this.composer?.setPixelRatio(this.pixelRatio);
    this.composer?.setSize(this.width, this.height);
    this.bloomPass?.resolution.set(this.width, this.height);
    this.smaaPass?.setSize(
      Math.max(1, Math.floor(this.width * this.pixelRatio)),
      Math.max(1, Math.floor(this.height * this.pixelRatio))
    );
  }

  private disposeComposer(): void {
    this.bloomPass?.dispose();
    this.smaaPass?.dispose();
    this.outputPass?.dispose();
    this.renderPass?.dispose();
    this.composerTarget?.dispose();
    this.composer?.dispose();
    this.bloomPass = null;
    this.smaaPass = null;
    this.outputPass = null;
    this.renderPass = null;
    this.composerTarget = null;
    this.composer = null;
  }

  private rebuildComposer(): void {
    this.disposeComposer();
    if (!this.bloomEnabled || !this.halfFloatSupported || this.contextLost || this.disposed) {
      this.usePostProcessing = false;
      return;
    }

    const rtW = Math.max(1, Math.floor(this.width * this.pixelRatio));
    const rtH = Math.max(1, Math.floor(this.height * this.pixelRatio));
    const rt = new THREE.WebGLRenderTarget(rtW, rtH, {
      type: THREE.HalfFloatType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      samples: this.msaaSamples,
    });
    const composer = new EffectComposer(this.renderer, rt);
    composer.setPixelRatio(this.pixelRatio);
    composer.setSize(this.width, this.height);

    const renderPass = new RenderPass(new THREE.Scene(), new THREE.PerspectiveCamera());
    const bloomPass = new UnrealBloomPass(new THREE.Vector2(this.width, this.height), 0.1, 0.4, 0.98);
    const outputPass = new OutputPass();
    composer.addPass(renderPass);
    composer.addPass(bloomPass);
    composer.addPass(outputPass);

    let smaaPass: SMAAPass | null = null;
    if (this.quality === 'ultra' && this.msaaSamples === 0) {
      smaaPass = new SMAAPass(rtW, rtH);
      composer.addPass(smaaPass);
    }

    this.composerTarget = rt;
    this.composer = composer;
    this.renderPass = renderPass;
    this.bloomPass = bloomPass;
    this.outputPass = outputPass;
    this.smaaPass = smaaPass;
    this.usePostProcessing = true;
  }

  private updatePostProcessingMode(): void {
    if (this.bloomEnabled && this.halfFloatSupported && !this.contextLost) {
      const wantsSmaa = this.quality === 'ultra' && this.msaaSamples === 0;
      if (!this.composer || Boolean(this.smaaPass) !== wantsSmaa) this.rebuildComposer();
      this.usePostProcessing = this.composer !== null;
    } else {
      // Bypass EffectComposer so native hardware MSAA remains active
      this.disposeComposer();
      this.usePostProcessing = false;
    }
  }

  public getRenderer(): THREE.WebGLRenderer { return this.renderer; }
  public getDomElement(): HTMLCanvasElement { return this.renderer.domElement; }
  public getMaxAnisotropy(): number { return Math.max(1, this.renderer.capabilities.getMaxAnisotropy()); }
  public getQuality(): VisualQuality { return this.quality; }
  public isContextLost(): boolean { return this.contextLost; }
  public isPostProcessingActive(): boolean { return this.usePostProcessing; }

  public setSize(width: number, height: number): void {
    if (this.disposed) return;
    this.width = Math.max(1, Math.floor(width));
    this.height = Math.max(1, Math.floor(height));
    this.applyPixelRatioAndSize();
  }

  public setQuality(quality: VisualQuality, bloomEnabled: boolean, maxDprOverride?: number): void {
    if (this.disposed) return;
    this.quality = quality;
    this.bloomEnabled = bloomEnabled;
    if (maxDprOverride !== undefined) this.maxDprOverride = maxDprOverride;
    this.applyPixelRatioAndSize();
    this.updatePostProcessingMode();
  }

  public setExposure(exposure: number): void {
    this.exposure = Math.max(0.2, Math.min(2.5, exposure));
    this.renderer.toneMappingExposure = this.exposure;
  }

  public render(scene: THREE.Scene, camera: THREE.Camera, extras?: RenderFrameExtras): void {
    if (this.disposed || this.contextLost) {
      if (extras) this.recordExtras(extras);
      return;
    }
    const t0 = performance.now();
    this.renderer.info.reset();
    if (this.usePostProcessing && this.composer && this.renderPass) {
      this.renderPass.scene = scene;
      this.renderPass.camera = camera;
      this.composer.render();
    } else {
      this.renderer.render(scene, camera);
    }
    this.lastFrameTimeMs = performance.now() - t0;
    this.lastDrawCalls = this.renderer.info.render.calls;
    this.lastTriangles = this.renderer.info.render.triangles;
    if (extras) this.recordExtras(extras);
  }

  private recordExtras(extras: RenderFrameExtras): void {
    if (extras.activeStoneCount !== undefined) this.lastActiveStones = extras.activeStoneCount;
    if (extras.awakePhysicsCount !== undefined) this.lastAwakePhysics = extras.awakePhysicsCount;
    if (extras.shadowMapUpdates !== undefined) this.lastShadowUpdates = extras.shadowMapUpdates;
    if (extras.isIdle !== undefined) this.lastIsIdle = extras.isIdle;
    if (extras.fps !== undefined) this.lastFps = extras.fps;
  }

  public getRenderStats(): RenderStats {
    return {
      fps: this.lastFps,
      frameTimeMs: this.lastFrameTimeMs,
      drawCalls: this.lastDrawCalls,
      triangles: this.lastTriangles,
      activeStoneCount: this.lastActiveStones,
      awakePhysicsCount: this.lastAwakePhysics,
      shadowMapUpdates: this.lastShadowUpdates,
      isIdle: this.lastIsIdle,
      pixelRatio: this.pixelRatio,
      quality: this.quality,
      contextLost: this.contextLost,
    };
  }

  public onContextLost(cb: () => void): void { this.contextLostHandlers.add(cb); }
  public onContextRestored(cb: () => void): void { this.contextRestoredHandlers.add(cb); }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const el = this.renderer.domElement;
    el.removeEventListener('webglcontextlost', this.handleContextLost, false);
    el.removeEventListener('webglcontextrestored', this.handleContextRestored, false);
    this.contextLostHandlers.clear();
    this.contextRestoredHandlers.clear();
    this.disposeComposer();
    this.renderer.dispose();
    if (el.parentElement === this.container) this.container.removeChild(el);
  }
}
