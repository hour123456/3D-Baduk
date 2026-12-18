import * as THREE from 'three';
import type { LightingTheme, LightingThemePreset, VisualQuality } from './types';

export const LIGHTING_THEME_PRESETS: Record<LightingTheme, LightingThemePreset> = {
  hanok_warm: {
    theme: 'hanok_warm',
    backgroundHex: 0x16110c,
    fogHex: 0x16110c,
    fogDensity: 0.036,
    environmentIntensity: 0.30,
    exposure: 0.88,
    hemiSkyHex: 0xffe9c8,
    hemiGroundHex: 0x3a2618,
    hemiIntensity: 0.44,
    keyColorHex: 0xfff0d4,
    keyIntensity: 1.35,
    fillColorHex: 0xffd7a3,
    fillIntensity: 0.38,
    lanternIntensity: 0.72,
  },
  studio_bright: {
    theme: 'studio_bright',
    backgroundHex: 0x282018,
    fogHex: 0x282018,
    fogDensity: 0.022,
    environmentIntensity: 0.36,
    exposure: 0.92,
    hemiSkyHex: 0xffffff,
    hemiGroundHex: 0x523c28,
    hemiIntensity: 0.54,
    keyColorHex: 0xfff9ee,
    keyIntensity: 1.52,
    fillColorHex: 0xffe8cb,
    fillIntensity: 0.34,
    lanternIntensity: 0.52,
  },
  night_lantern: {
    theme: 'night_lantern',
    backgroundHex: 0x0c0806,
    fogHex: 0x0c0806,
    fogDensity: 0.052,
    environmentIntensity: 0.22,
    exposure: 0.84,
    hemiSkyHex: 0xffcb8c,
    hemiGroundHex: 0x20130c,
    hemiIntensity: 0.28,
    keyColorHex: 0xffd9a0,
    keyIntensity: 0.92,
    fillColorHex: 0xffb45c,
    fillIntensity: 0.72,
    lanternIntensity: 0.96,
  },
};

const SHADOW_FRUSTUM_HALF = 4.4;

function getShadowMapSizeForQuality(quality: VisualQuality): number {
  if (quality === 'ultra') return 2048;
  if (quality === 'high') return 1024;
  return 512;
}

/**
 * Builds a lightweight custom Hanok procedural scene for PMREM IBL reflections:
 * warm backlit Changhoji screen wall, sage-straw tatami bounce, soft timber ceiling,
 * and an amber Hanji floor lantern accent (replaces generic white RoomEnvironment).
 */
function buildHanokEnvironmentRenderTarget(
  renderer: THREE.WebGLRenderer
): THREE.WebGLRenderTarget {
  const envScene = new THREE.Scene();
  envScene.background = new THREE.Color(0x1b120b);

  const disposables: Array<{ dispose: () => void }> = [];
  const addBox = (
    w: number,
    h: number,
    d: number,
    colorHex: number,
    intensity: number,
    x: number,
    y: number,
    z: number
  ): void => {
    const geo = new THREE.BoxGeometry(w, h, d);
    const col = new THREE.Color(colorHex).multiplyScalar(intensity);
    const mat = new THREE.MeshBasicMaterial({ color: col, side: THREE.DoubleSide });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(x, y, z);
    envScene.add(mesh);
    disposables.push(geo, mat);
  };

  // Backlit Changhoji shoji screen wall behind the goban (-Z)
  addBox(12.0, 5.2, 0.2, 0xffe4b8, 2.6, 0, 1.4, -6.2);
  // Subtle dark lattice shadow strips breaking up specular highlights on stones
  for (let i = -3; i <= 3; i += 2) {
    addBox(0.18, 5.2, 0.24, 0x2a180d, 1.0, i * 1.4, 1.4, -6.05);
  }
  addBox(12.0, 0.16, 0.24, 0x2a180d, 1.0, 0, 1.4, -6.05);

  // Soft warm sky/rafter diffuser overhead
  addBox(7.2, 0.2, 5.6, 0xfff0d4, 1.15, -0.6, 6.4, -0.8);
  // Opposite dim warm fill panel so white stone rims stay readable from White's view
  addBox(9.0, 3.6, 0.2, 0x9b7a58, 0.72, 0, 1.8, 6.4);
  // Warm tatami rush ground bounce
  addBox(12.0, 0.2, 12.0, 0x8a7c52, 0.52, 0, -4.4, 0);
  // Right-side timber wall reflection
  addBox(0.2, 6.0, 10.0, 0x4d321c, 0.65, 6.8, 1.2, 0);
  // Left-side Hanji stand lantern accent near (-3.5, -1.3, -3.1)
  addBox(1.1, 1.8, 1.1, 0xffb85e, 3.8, -0.4, -4.6, -4.2);

  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader();
  const rt = pmrem.fromScene(envScene, 0.045);

  for (const item of disposables) {
    item.dispose();
  }
  pmrem.dispose();
  return rt;
}

export class LightingRig {
  private readonly scene: THREE.Scene;
  private readonly renderer: THREE.WebGLRenderer;
  private envRT: THREE.WebGLRenderTarget | null = null;

  private readonly hemiLight: THREE.HemisphereLight;
  private readonly keyLight: THREE.DirectionalLight;
  private readonly fillLight: THREE.DirectionalLight;
  private readonly lanternLight: THREE.PointLight;
  private readonly bgColor = new THREE.Color();
  private readonly fog: THREE.FogExp2;

  private currentTheme: LightingTheme;
  private brightness: number;
  private currentExposure: number;
  private shadowQuality: VisualQuality;
  private shadowDirty = true;
  private shadowMapUpdates = 0;

  constructor(
    scene: THREE.Scene,
    renderer: THREE.WebGLRenderer,
    initialTheme: LightingTheme = 'hanok_warm',
    initialBrightness = 1.0,
    initialQuality: VisualQuality = 'high'
  ) {
    this.scene = scene;
    this.renderer = renderer;
    this.currentTheme = initialTheme;
    this.brightness = Math.max(0.5, Math.min(1.5, initialBrightness));
    this.shadowQuality = initialQuality;
    this.currentExposure = LIGHTING_THEME_PRESETS[initialTheme].exposure;

    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.shadowMap.autoUpdate = false;

    this.fog = new THREE.FogExp2(LIGHTING_THEME_PRESETS[initialTheme].fogHex, 0.036);
    this.scene.fog = this.fog;

    this.hemiLight = new THREE.HemisphereLight(0xffe9c8, 0x3a2618, 0.44);
    this.scene.add(this.hemiLight);

    const shadowSize = getShadowMapSizeForQuality(initialQuality);
    this.keyLight = new THREE.DirectionalLight(0xfff0d4, 1.35);
    this.keyLight.position.set(-3.6, 7.2, -3.8);
    this.keyLight.castShadow = true;
    this.keyLight.shadow.mapSize.set(shadowSize, shadowSize);
    this.keyLight.shadow.camera.near = 1.0;
    this.keyLight.shadow.camera.far = 18.0;
    this.keyLight.shadow.camera.left = -SHADOW_FRUSTUM_HALF;
    this.keyLight.shadow.camera.right = SHADOW_FRUSTUM_HALF;
    this.keyLight.shadow.camera.top = SHADOW_FRUSTUM_HALF;
    this.keyLight.shadow.camera.bottom = -SHADOW_FRUSTUM_HALF;
    this.keyLight.shadow.bias = -0.0004;
    this.keyLight.shadow.normalBias = 0.012;
    this.scene.add(this.keyLight);

    this.fillLight = new THREE.DirectionalLight(0xffd7a3, 0.38);
    this.fillLight.position.set(4.5, 4.2, 4.8);
    this.scene.add(this.fillLight);

    // Matches ornate Hanji stand lantern position (-3.65, -2.07, -3.25) + offset
    this.lanternLight = new THREE.PointLight(0xffba6b, 0.72, 10.5, 1.8);
    this.lanternLight.position.set(-3.5, -1.35, -3.1);
    this.lanternLight.castShadow = false;
    this.scene.add(this.lanternLight);

    this.rebuildEnvironment();
    this.applyThemeValues();
    this.invalidateShadows();
  }

  private applyThemeValues(): void {
    const preset = LIGHTING_THEME_PRESETS[this.currentTheme];
    const b = this.brightness;
    const expScale = 0.72 + 0.28 * b;

    this.bgColor.setHex(preset.backgroundHex);
    this.scene.background = this.bgColor;
    this.fog.color.setHex(preset.fogHex);
    this.fog.density = preset.fogDensity;
    this.scene.environmentIntensity = preset.environmentIntensity * b;

    this.hemiLight.color.setHex(preset.hemiSkyHex);
    this.hemiLight.groundColor.setHex(preset.hemiGroundHex);
    this.hemiLight.intensity = preset.hemiIntensity * b;

    this.keyLight.color.setHex(preset.keyColorHex);
    this.keyLight.intensity = preset.keyIntensity * b;

    this.fillLight.color.setHex(preset.fillColorHex);
    this.fillLight.intensity = preset.fillIntensity * b;

    this.lanternLight.intensity = preset.lanternIntensity * b;
    this.currentExposure = preset.exposure * expScale;
    this.renderer.toneMappingExposure = this.currentExposure;
  }

  public rebuildEnvironment(): void {
    if (this.envRT) {
      this.envRT.dispose();
      this.envRT = null;
    }
    this.envRT = buildHanokEnvironmentRenderTarget(this.renderer);
    this.scene.environment = this.envRT.texture;
  }

  public setTheme(theme: LightingTheme, brightness?: number): number {
    this.currentTheme = theme;
    if (brightness !== undefined) {
      this.brightness = Math.max(0.5, Math.min(1.5, brightness));
    }
    this.applyThemeValues();
    this.invalidateShadows();
    return this.currentExposure;
  }

  public setBrightness(brightness: number): number {
    this.brightness = Math.max(0.5, Math.min(1.5, brightness));
    this.applyThemeValues();
    return this.currentExposure;
  }

  public setShadowQuality(quality: VisualQuality): void {
    if (this.shadowQuality === quality) return;
    this.shadowQuality = quality;
    const size = getShadowMapSizeForQuality(quality);
    if (this.keyLight.shadow.mapSize.x !== size) {
      this.keyLight.shadow.mapSize.set(size, size);
      if (this.keyLight.shadow.map) {
        this.keyLight.shadow.map.dispose();
        (this.keyLight.shadow as { map: THREE.WebGLRenderTarget | null }).map = null;
      }
      this.invalidateShadows();
    }
  }

  public invalidateShadows(): void {
    this.shadowDirty = true;
    this.renderer.shadowMap.needsUpdate = true;
  }

  public flushShadowUpdate(): boolean {
    if (!this.shadowDirty) {
      this.renderer.shadowMap.needsUpdate = false;
      return false;
    }
    this.shadowDirty = false;
    this.renderer.shadowMap.needsUpdate = true;
    this.shadowMapUpdates += 1;
    return true;
  }

  public getShadowMapUpdates(): number {
    return this.shadowMapUpdates;
  }

  public getTheme(): LightingTheme {
    return this.currentTheme;
  }

  public getPreset(): LightingThemePreset {
    return LIGHTING_THEME_PRESETS[this.currentTheme];
  }

  public getBrightness(): number {
    return this.brightness;
  }

  public getExposure(): number {
    return this.currentExposure;
  }

  public getKeyLight(): THREE.DirectionalLight {
    return this.keyLight;
  }

  public updateLantern(elapsedSec: number, ornate: boolean): boolean {
    if (!ornate) {
      this.lanternLight.intensity = 0;
      return false;
    }
    const base = LIGHTING_THEME_PRESETS[this.currentTheme].lanternIntensity;
    const flicker =
      0.94 + Math.sin(elapsedSec * 4.2) * 0.045 + Math.sin(elapsedSec * 7.7) * 0.018;
    this.lanternLight.intensity = base * flicker * this.brightness;
    return true;
  }

  public dispose(): void {
    this.scene.remove(this.hemiLight, this.keyLight, this.fillLight, this.lanternLight);
    if (this.keyLight.shadow.map) {
      this.keyLight.shadow.map.dispose();
    }
    if (this.envRT) {
      this.envRT.dispose();
      this.envRT = null;
    }
    this.scene.environment = null;
    this.scene.fog = null;
  }
}
