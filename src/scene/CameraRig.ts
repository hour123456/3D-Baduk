import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { CameraPreset } from './types';

const PAN_LIMIT_XZ = 1.85;
const PAN_LIMIT_Y_MIN = -0.6;
const PAN_LIMIT_Y_MAX = 0.6;
const ORBIT_DURATION_SEC = 0.58;
const MOVE_EPS_SQ = 1e-7;

interface SphericalTransition {
  elapsed: number;
  duration: number;
  fromSph: THREE.Spherical;
  toSph: THREE.Spherical;
  dTheta: number;
  fromTarget: THREE.Vector3;
  toTarget: THREE.Vector3;
}

function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

function wrapShortestAngleDelta(fromTheta: number, toTheta: number): number {
  let d = toTheta - fromTheta;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  // Consistent side orbit around the board for exact 180° Black ↔ White flips
  return Math.abs(Math.abs(d) - Math.PI) < 1e-4 ? Math.PI : d;
}

export class CameraRig {
  private readonly perspectiveCamera: THREE.PerspectiveCamera;
  private readonly orthoCamera: THREE.OrthographicCamera;
  private readonly controls: OrbitControls;
  private activeCamera: THREE.Camera;
  private currentPreset: CameraPreset;
  private lockVerticalRotation: boolean;
  private width: number;
  private height: number;
  private transition: SphericalTransition | null = null;
  private dirty = false;
  private prevOrthoZoom = 1;
  private changeListener: (() => void) | null = null;

  private readonly scratchOffset = new THREE.Vector3();
  private readonly scratchSph = new THREE.Spherical();
  private readonly scratchPrevPos = new THREE.Vector3();
  private readonly scratchPrevTarget = new THREE.Vector3();
  private readonly scratchBeforePos = new THREE.Vector3();

  private readonly handleControlsChange = (): void => {
    this.clampPanBounds();
    this.dirty = true;
    this.changeListener?.();
  };

  private readonly handleControlsStart = (): void => {
    if (this.transition) this.transition = null;
    this.dirty = true;
    this.changeListener?.();
  };

  constructor(
    domElement: HTMLElement,
    width: number,
    height: number,
    initialPreset: CameraPreset = 'default',
    lockVerticalRotation = true
  ) {
    this.width = Math.max(1, width);
    this.height = Math.max(1, height);
    this.currentPreset = initialPreset;
    this.lockVerticalRotation = lockVerticalRotation;

    this.perspectiveCamera = new THREE.PerspectiveCamera(
      38,
      Math.max(0.25, this.width / this.height),
      0.1,
      50
    );
    this.perspectiveCamera.position.set(0, 5.35, 4.55);

    this.orthoCamera = new THREE.OrthographicCamera(-3, 3, 3, -3, 0.1, 40);
    this.orthoCamera.position.set(0, 12, 0);
    this.orthoCamera.up.set(0, 0, -1);
    this.updateOrthoFrustum();

    this.activeCamera = this.perspectiveCamera;
    this.controls = new OrbitControls(this.perspectiveCamera, domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.065;
    this.controls.target.set(0, -0.12, 0.08);
    this.controls.minDistance = 2.6;
    this.controls.maxDistance = 11.5;
    this.controls.minPolarAngle = 0.04;
    this.controls.maxPolarAngle = Math.PI * 0.465;

    this.controls.addEventListener('change', this.handleControlsChange);
    this.controls.addEventListener('start', this.handleControlsStart);
    this.setPreset(initialPreset, true);
    this.capturePrevState();
  }

  private isPortraitMobile(): boolean {
    return this.width <= 820 && this.height > this.width;
  }

  private updateOrthoFrustum(): void {
    const aspect = Math.max(0.25, this.width / this.height);
    const portrait = this.isPortraitMobile();
    const halfH = Math.max(portrait ? 2.95 : 2.68, (portrait ? 2.32 : 2.95) / aspect);
    const halfW = halfH * aspect;
    this.orthoCamera.left = -halfW;
    this.orthoCamera.right = halfW;
    this.orthoCamera.top = halfH;
    this.orthoCamera.bottom = -halfH;
    this.orthoCamera.updateProjectionMatrix();
  }

  private applyOrthoConstraints(): void {
    const targetZ = this.isPortraitMobile() ? 0.14 : 0;
    this.orthoCamera.position.set(0, 12, targetZ);
    this.orthoCamera.up.set(0, 0, -1);
    this.orthoCamera.zoom = 1;
    this.orthoCamera.updateProjectionMatrix();

    this.controls.object = this.orthoCamera;
    this.controls.target.set(0, 0, targetZ);
    this.controls.enableRotate = !this.lockVerticalRotation;
    this.controls.enablePan = this.controls.enableZoom = true;
    this.controls.minZoom = 0.78;
    this.controls.maxZoom = 3.2;
    this.controls.minPolarAngle = 0;
    this.controls.maxPolarAngle = this.lockVerticalRotation ? 0.001 : Math.PI * 0.42;
    this.controls.touches = this.lockVerticalRotation
      ? { ONE: THREE.TOUCH.PAN, TWO: THREE.TOUCH.DOLLY_PAN }
      : { ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN };
    this.controls.update();
  }

  private applyPerspectiveConstraints(): void {
    this.controls.object = this.perspectiveCamera;
    this.controls.enableRotate = this.controls.enablePan = this.controls.enableZoom = true;
    this.controls.minDistance = 2.6;
    this.controls.maxDistance = 11.5;
    this.controls.minPolarAngle = 0.04;
    this.controls.maxPolarAngle = Math.PI * 0.465;
    this.controls.touches = { ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN };
  }

  private getPresetPose(preset: Exclude<CameraPreset, 'true_top'>): {
    pos: THREE.Vector3;
    target: THREE.Vector3;
  } {
    const p = this.isPortraitMobile();
    if (preset === 'white') {
      return { pos: new THREE.Vector3(0, p ? 6.8 : 5.35, p ? -5.6 : -4.55), target: new THREE.Vector3(0, -0.12, -0.08) };
    }
    if (preset === 'top') {
      return { pos: new THREE.Vector3(0, p ? 9.2 : 6.85, 0.03), target: new THREE.Vector3(0, 0, p ? 0.12 : 0) };
    }
    if (preset === 'cinema') {
      return { pos: new THREE.Vector3(3.65, 4.15, 4.35), target: new THREE.Vector3(0.15, -0.18, 0.1) };
    }
    return { pos: new THREE.Vector3(0, p ? 6.8 : 5.35, p ? 5.6 : 4.55), target: new THREE.Vector3(0, -0.12, 0.08) };
  }

  private clampPanBounds(): void {
    const t = this.controls.target;
    const cx = Math.max(-PAN_LIMIT_XZ, Math.min(PAN_LIMIT_XZ, t.x));
    const cy = Math.max(PAN_LIMIT_Y_MIN, Math.min(PAN_LIMIT_Y_MAX, t.y));
    const cz = Math.max(-PAN_LIMIT_XZ, Math.min(PAN_LIMIT_XZ, t.z));
    if (cx !== t.x || cy !== t.y || cz !== t.z) {
      this.activeCamera.position.x += cx - t.x;
      this.activeCamera.position.y += cy - t.y;
      this.activeCamera.position.z += cz - t.z;
      t.set(cx, cy, cz);
    }
  }

  private capturePrevState(): void {
    this.scratchPrevPos.copy(this.activeCamera.position);
    this.scratchPrevTarget.copy(this.controls.target);
    this.prevOrthoZoom = this.orthoCamera.zoom;
  }

  public getActiveCamera(): THREE.Camera { return this.activeCamera; }
  public getPerspectiveCamera(): THREE.PerspectiveCamera { return this.perspectiveCamera; }
  public getOrthoCamera(): THREE.OrthographicCamera { return this.orthoCamera; }
  public getControls(): OrbitControls { return this.controls; }
  public getPreset(): CameraPreset { return this.currentPreset; }
  public isVerticalRotationLocked(): boolean { return this.lockVerticalRotation; }
  public setInteractionEnabled(enabled: boolean): void { this.controls.enabled = enabled; }
  public onChange(cb: (() => void) | null): void { this.changeListener = cb; }

  public setLockVerticalRotation(locked: boolean): void {
    this.lockVerticalRotation = locked;
    if (this.currentPreset === 'true_top') {
      this.applyOrthoConstraints();
      this.dirty = true;
    }
  }

  public setViewport(width: number, height: number): void {
    this.width = Math.max(1, width);
    this.height = Math.max(1, height);
    this.perspectiveCamera.aspect = Math.max(0.25, this.width / this.height);
    this.perspectiveCamera.updateProjectionMatrix();
    this.updateOrthoFrustum();
    this.dirty = true;
  }

  public setPreset(preset: CameraPreset, instant = false): void {
    this.currentPreset = preset;
    if (preset === 'true_top') {
      this.transition = null;
      this.activeCamera = this.orthoCamera;
      this.updateOrthoFrustum();
      this.applyOrthoConstraints();
      this.capturePrevState();
      this.dirty = true;
      this.changeListener?.();
      return;
    }

    const fromOrtho = this.activeCamera !== this.perspectiveCamera;
    if (fromOrtho) {
      this.activeCamera = this.perspectiveCamera;
      this.applyPerspectiveConstraints();
    }

    const { pos: toPos, target: toTarget } = this.getPresetPose(preset);
    if (instant || fromOrtho) {
      this.transition = null;
      this.perspectiveCamera.position.copy(toPos);
      this.controls.target.copy(toTarget);
      this.controls.update();
      this.capturePrevState();
      this.dirty = true;
      this.changeListener?.();
      return;
    }

    const fromTarget = this.controls.target.clone();
    const fromSph = new THREE.Spherical().setFromVector3(
      this.scratchOffset.copy(this.perspectiveCamera.position).sub(fromTarget)
    ).makeSafe();
    const toSph = new THREE.Spherical().setFromVector3(
      this.scratchOffset.copy(toPos).sub(toTarget)
    ).makeSafe();

    this.transition = {
      elapsed: 0,
      duration: ORBIT_DURATION_SEC,
      fromSph,
      toSph,
      dTheta: wrapShortestAngleDelta(fromSph.theta, toSph.theta),
      fromTarget,
      toTarget,
    };
    this.dirty = true;
    this.changeListener?.();
  }

  public isAnimating(): boolean {
    if (this.transition !== null || this.dirty) return true;
    return (
      this.activeCamera.position.distanceToSquared(this.scratchPrevPos) > MOVE_EPS_SQ ||
      this.controls.target.distanceToSquared(this.scratchPrevTarget) > MOVE_EPS_SQ ||
      (this.activeCamera === this.orthoCamera && Math.abs(this.orthoCamera.zoom - this.prevOrthoZoom) > 1e-4)
    );
  }

  public update(dt: number): boolean {
    const clampedDt = Math.min(0.05, Math.max(0, dt));
    this.dirty = false;

    if (this.transition) {
      const tr = this.transition;
      tr.elapsed += clampedDt;
      const rawT = Math.min(1, tr.elapsed / tr.duration);
      const t = easeInOutCubic(rawT);
      this.scratchSph.set(
        THREE.MathUtils.lerp(tr.fromSph.radius, tr.toSph.radius, t),
        THREE.MathUtils.lerp(tr.fromSph.phi, tr.toSph.phi, t),
        tr.fromSph.theta + tr.dTheta * t
      ).makeSafe();
      this.controls.target.lerpVectors(tr.fromTarget, tr.toTarget, t);
      this.perspectiveCamera.position.copy(this.controls.target).add(this.scratchOffset.setFromSpherical(this.scratchSph));
      if (rawT >= 1) this.transition = null;
      this.controls.update();
      this.clampPanBounds();
      this.capturePrevState();
      return true;
    }

    this.scratchBeforePos.copy(this.activeCamera.position);
    const tx = this.controls.target.x;
    const ty = this.controls.target.y;
    const tz = this.controls.target.z;
    const prevZoom = this.orthoCamera.zoom;

    this.controls.update();
    this.clampPanBounds();
    const moved =
      this.activeCamera.position.distanceToSquared(this.scratchBeforePos) > MOVE_EPS_SQ ||
      Math.abs(this.controls.target.x - tx) > 1e-4 ||
      Math.abs(this.controls.target.y - ty) > 1e-4 ||
      Math.abs(this.controls.target.z - tz) > 1e-4 ||
      (this.activeCamera === this.orthoCamera && Math.abs(this.orthoCamera.zoom - prevZoom) > 1e-4);

    this.capturePrevState();
    return moved;
  }

  public dispose(): void {
    this.transition = null;
    this.changeListener = null;
    this.controls.removeEventListener('change', this.handleControlsChange);
    this.controls.removeEventListener('start', this.handleControlsStart);
    this.controls.dispose();
  }
}
