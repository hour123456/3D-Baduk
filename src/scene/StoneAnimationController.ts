import * as THREE from 'three';
import { BLACK, EMPTY, WHITE, type Coord, type PlayerColor, type StoneColor } from '../rules/types';
import type { BoardGridMetrics, PhysicsIntensity, SceneAudioPort, StoneMotionStyle, VisualQuality } from './types';
import { InstancedStoneRenderer, type RippleSlotState, type StoneTexturesInput } from './InstancedStoneRenderer';
import { StonePhysicsWorld, type BowlPhysicsParticle, type StonePhysicsBody } from './StonePhysicsWorld';

export interface BowlAnchorLike {
  bowlCenter: THREE.Vector3; stonePileOrigin: THREE.Vector3;
  lidCenter: THREE.Vector3; lidMesh: THREE.Group;
}

interface BoardStoneEntry {
  idx: number; body: StonePhysicsBody; color: PlayerColor; gridX: number; gridY: number;
  boardSurfaceY: number; capturedCount: number; adjacentCount: number; isDead: boolean;
}
interface FlyingPrisoner {
  color: PlayerColor; startPos: THREE.Vector3; endPos: THREE.Vector3; endRot: THREE.Euler;
  scale: number; delay: number; elapsed: number; duration: number; lidTarget: 'black' | 'white';
}
interface SettledPrisoner { pos: THREE.Vector3; rot: THREE.Euler; scale: number; }

const MAX_LID_STONES = 45, BOWL_STONE_COUNT = 36, BOWL_STONE_RADIUS = 0.104;

export class StoneAnimationController {
  private readonly renderer: InstancedStoneRenderer;
  private readonly physicsWorld: StonePhysicsWorld;
  private metrics: BoardGridMetrics;
  private readonly blackBowl: BowlAnchorLike;
  private readonly whiteBowl: BowlAnchorLike;
  private audio: SceneAudioPort | null;

  private readonly bowlParticlesBlack: BowlPhysicsParticle[] = []; private readonly bowlParticlesWhite: BowlPhysicsParticle[] = [];
  private bowlAwakeTimerBlack = 0; private bowlAwakeTimerWhite = 0;
  private bowlDirtyBlack = true; private bowlDirtyWhite = true;
  private readonly boardStones = new Map<number, BoardStoneEntry>();
  private readonly flyingPrisoners: FlyingPrisoner[] = [];
  private readonly settledLidBlack: SettledPrisoner[] = []; private readonly settledLidWhite: SettledPrisoner[] = [];
  private readonly bodiesScratch: StonePhysicsBody[] = [];
  private readonly rippleSlots: RippleSlotState[] = Array.from({ length: 4 }, () => ({ active: false, x: 0, z: 0, scale: 1, opacity: 0, isBlack: true }));
  private lidShakeBlack = 0; private lidShakeWhite = 0; private shakeClock = 0; private lastBoardNudgeSoundMs = 0;
  private boardVisualsDirty = true; private lidVisualsDirty = true; private physicsActiveCount = 0;
  private readonly tmpMat = new THREE.Matrix4(); private readonly tmpPos = new THREE.Vector3();
  private readonly tmpQuat = new THREE.Quaternion(); private readonly tmpScale = new THREE.Vector3(); private readonly tmpEuler = new THREE.Euler();

  constructor(params: {
    parent: THREE.Group; metrics: BoardGridMetrics;
    blackBowl: BowlAnchorLike; whiteBowl: BowlAnchorLike;
    audio?: SceneAudioPort; stoneTextures?: StoneTexturesInput;
  }) {
    this.metrics = params.metrics; this.blackBowl = params.blackBowl; this.whiteBowl = params.whiteBowl;
    this.audio = params.audio ?? null;
    this.renderer = new InstancedStoneRenderer(params.parent, params.stoneTextures);
    this.physicsWorld = new StonePhysicsWorld({
      onBoardImpact: (body, impactEnergy) => {
        const entry = this.boardStones.get(Number(body.key));
        if (!entry || !this.audio?.playStonePlace) return;
        const half = Math.max(1, (this.metrics.size - 1) / 2);
        const force = entry.capturedCount > 0 ? 1.18 : entry.adjacentCount >= 2 ? 1.06 : 0.88 * impactEnergy;
        this.audio.playStonePlace({ normX: (entry.gridX - half) / half, normY: (entry.gridY - half) / half, force, isBlack: entry.color === BLACK, adjacentStones: entry.adjacentCount });
      },
      onStoneClink: (relSpeed, color, worldX) => {
        this.audio?.playStoneCollisionClink?.(relSpeed, color === BLACK, Math.max(-0.75, Math.min(0.75, worldX / 2.2)));
      },
    });
    this.populateBowlParticles(this.blackBowl, this.bowlParticlesBlack);
    this.populateBowlParticles(this.whiteBowl, this.bowlParticlesWhite);
    this.uploadBowlPool('bowlBlack', this.blackBowl, this.bowlParticlesBlack);
    this.uploadBowlPool('bowlWhite', this.whiteBowl, this.bowlParticlesWhite);
    this.bowlDirtyBlack = this.bowlDirtyWhite = false;
  }

  public get blackMat(): THREE.MeshPhysicalMaterial { return this.renderer.blackMat; }
  public get whiteMat(): THREE.MeshPhysicalMaterial { return this.renderer.whiteMat; }
  public get baseStoneGeo(): THREE.BufferGeometry { return this.renderer.baseStoneGeo; }
  public setAudioPort(a: SceneAudioPort | null): void { this.audio = a; }
  public setStoneTextures(t: StoneTexturesInput): void { this.renderer.setStoneTextures(t); }
  public applyVisualQuality(q: VisualQuality, maxAniso: number): void { this.renderer.applyVisualQuality(q, maxAniso); }
  public setMotionStyle(s: StoneMotionStyle): void { this.physicsWorld.setMotionStyle(s); }
  public setPhysicsIntensity(i: PhysicsIntensity): void { this.physicsWorld.setPhysicsIntensity(i); }
  public setMetrics(m: BoardGridMetrics): void { this.metrics = m; }
  public isBowlAwake(w: 'black' | 'white'): boolean { return w === 'black' ? this.bowlAwakeTimerBlack > 0 : this.bowlAwakeTimerWhite > 0; }
  public getActiveStoneCount(): number { return this.renderer.getActiveStoneCount(); }
  public getAwakePhysicsCount(): number { return this.physicsActiveCount + (this.bowlAwakeTimerBlack > 0 ? 1 : 0) + (this.bowlAwakeTimerWhite > 0 ? 1 : 0); }
  public getBoardStoneBody(x: number, y: number): Readonly<StonePhysicsBody> | null { return this.boardStones.get(y * this.metrics.size + x)?.body ?? null; }
  public nudgeStone(x: number, y: number, dx: number, dz: number, s = 1): boolean { return this.nudgeBoardStone(x, y, dx, dz, s); }
  public isActive(): boolean { return this.physicsActiveCount > 0 || this.boardVisualsDirty || this.lidVisualsDirty || this.bowlAwakeTimerBlack > 0 || this.bowlAwakeTimerWhite > 0 || this.flyingPrisoners.length > 0 || this.lidShakeBlack > 0.001 || this.lidShakeWhite > 0.001; }
  public gridToWorld(x: number, y: number): THREE.Vector3 { return new THREE.Vector3(-this.metrics.gridSpanX / 2 + x * this.metrics.cellX, this.metrics.stoneRadius * 0.44, -this.metrics.gridSpanZ / 2 + y * this.metrics.cellZ); }

  private populateBowlParticles(anchor: BowlAnchorLike, out: BowlPhysicsParticle[]): void {
    out.length = 0;
    for (let i = 0; i < BOWL_STONE_COUNT; i++) {
      const layer = Math.floor(i / 12), inL = i % 12;
      const ringR = inL === 0 ? 0.0 : inL < 5 ? 0.16 : 0.29, ang = inL * 1.65 + layer * 0.9;
      const rx = Math.cos(ang) * ringR + (this.physicsWorld.nextRandom() - 0.5) * 0.025;
      const rz = Math.sin(ang) * ringR + (this.physicsWorld.nextRandom() - 0.5) * 0.025;
      const ry = anchor.stonePileOrigin.y - 0.12 + layer * 0.068 + (1 - ringR) * 0.03;
      const rotX = (this.physicsWorld.nextRandom() - 0.5) * 0.42, rotZ = (this.physicsWorld.nextRandom() - 0.5) * 0.42;
      out.push({ x: rx, y: ry, z: rz, restX: rx, restY: ry, restZ: rz, vx: 0, vy: 0, vz: 0, rotX, rotY: this.physicsWorld.nextRandom() * Math.PI * 2, rotZ, restRotX: rotX, restRotZ: rotZ, angVx: 0, angVz: 0 });
    }
    for (let iter = 0; iter < 30; iter++) this.physicsWorld.stepContainerStones(out, 0.02, 0.36, BOWL_STONE_RADIUS, 0.045);
    for (const p of out) { p.vx = p.vy = p.vz = p.angVx = p.angVz = 0; p.restX = p.x; p.restY = p.y; p.restZ = p.z; p.restRotX = p.rotX; p.restRotZ = p.rotZ; }
  }

  public stirBowl(which: 'black' | 'white', intensity = 0.8, playSound = true, dirX?: number, dirZ?: number): void {
    const items = which === 'black' ? this.bowlParticlesBlack : this.bowlParticlesWhite;
    const clamped = Math.max(0.25, Math.min(1.25, intensity));
    if (which === 'black') { this.bowlAwakeTimerBlack = 0.92; this.bowlDirtyBlack = true; }
    else { this.bowlAwakeTimerWhite = 0.92; this.bowlDirtyWhite = true; }
    const len = dirX !== undefined && dirZ !== undefined ? Math.hypot(dirX, dirZ) : 0;
    const hasDir = len > 1e-4, ux = hasDir ? (dirX as number) / len : 0, uz = hasDir ? (dirZ as number) / len : 0;
    for (let i = 0; i < items.length; i++) {
      const p = items[i], amp = 0.095 * clamped * (0.45 + (i / items.length) * 0.85);
      if (hasDir) {
        p.vx += ux * amp * 12.2 + (this.physicsWorld.nextRandom() - 0.5) * amp * 2.1;
        p.vz += uz * amp * 12.2 + (this.physicsWorld.nextRandom() - 0.5) * amp * 2.1;
        p.vy += (0.35 + this.physicsWorld.nextRandom() * 0.65) * amp * 6.5;
        p.angVx += uz * clamped * 7.8; p.angVz -= ux * clamped * 7.8;
      } else {
        const ang = Math.atan2(p.z, p.x) + Math.PI * 0.5;
        p.vx += Math.cos(ang) * amp * 9.5 + (this.physicsWorld.nextRandom() - 0.5) * amp * 3.5;
        p.vz += Math.sin(ang) * amp * 9.5 + (this.physicsWorld.nextRandom() - 0.5) * amp * 3.5;
        p.vy += this.physicsWorld.nextRandom() * amp * 5.5;
        p.angVx += Math.sin(ang) * clamped * 5.0; p.angVz -= Math.cos(ang) * clamped * 5.0;
      }
    }
    if (playSound) this.audio?.playBowlRattle?.(which === 'black' ? 'right' : 'left', clamped, which === 'black');
  }

  public nudgeBoardStone(x: number, y: number, dirX: number, dirZ: number, strength = 1.0): boolean {
    const entry = this.boardStones.get(y * this.metrics.size + x);
    if (!entry || !this.physicsWorld.nudgeStone(entry.body, dirX, dirZ, strength)) return false;
    this.boardVisualsDirty = true; this.physicsActiveCount = Math.max(1, this.physicsActiveCount);
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (now - this.lastBoardNudgeSoundMs > 95) {
      this.lastBoardNudgeSoundMs = now;
      this.audio?.playStoneCollisionClink?.(Math.min(0.42, 0.18 * strength), entry.color === BLACK, Math.max(-0.75, Math.min(0.75, entry.body.x / 2.2)));
    }
    return true;
  }

  private humanJitter(x: number, y: number): [number, number] {
    const h1 = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453;
    const h2 = Math.sin(x * 39.3468 + y * 11.135) * 24634.6345;
    return [((h1 - Math.floor(h1)) - 0.5) * this.metrics.stoneRadius * 0.065, ((h2 - Math.floor(h2)) - 0.5) * this.metrics.stoneRadius * 0.065];
  }

  public animateMovePlacement(params: { x: number; y: number; color: PlayerColor; captured: ReadonlyArray<Coord>; adjacentCount: number }): void {
    const { x, y, color, captured, adjacentCount } = params;
    const idx = y * this.metrics.size + x;
    this.boardStones.delete(idx);
    const bowl = color === BLACK ? this.blackBowl : this.whiteBowl;
    this.audio?.playStonePickup?.(color === BLACK ? 'right' : 'left', color === BLACK);
    const restPos = this.gridToWorld(x, y), [jx, jz] = this.humanJitter(x, y), r = this.metrics.stoneRadius;
    const body = this.physicsWorld.spawnPlacementBody({
      key: String(idx), color, targetX: restPos.x, targetZ: restPos.z,
      bowlX: bowl.stonePileOrigin.x, bowlY: bowl.stonePileOrigin.y + 0.25, bowlZ: bowl.stonePileOrigin.z,
      radius: r, halfHeight: r * 0.44, jitterX: jx, jitterZ: jz, boardSurfaceY: restPos.y,
    });
    this.boardStones.set(idx, { idx, body, color, gridX: x, gridY: y, boardSurfaceY: restPos.y, capturedCount: captured.length, adjacentCount, isDead: false });
    this.boardVisualsDirty = true; this.physicsActiveCount = Math.max(1, this.physicsActiveCount);
    if (body.impactFired) {
      const half = Math.max(1, (this.metrics.size - 1) / 2);
      this.audio?.playStonePlace?.({ normX: (x - half) / half, normY: (y - half) / half, force: captured.length > 0 ? 1.15 : 0.9, isBlack: color === BLACK, adjacentStones: adjacentCount });
    }
    if (captured.length > 0) this.launchCaptures(captured, color);
  }

  private launchCaptures(captured: ReadonlyArray<Coord>, capturingColor: PlayerColor): void {
    const lidKey: 'black' | 'white' = capturingColor === BLACK ? 'black' : 'white';
    const anchor = capturingColor === BLACK ? this.blackBowl : this.whiteBowl;
    const existingCount = (capturingColor === BLACK ? this.settledLidBlack : this.settledLidWhite).length;
    const capturedColor: PlayerColor = capturingColor === BLACK ? WHITE : BLACK;
    const lidScale = Math.min(0.105, this.metrics.stoneRadius);

    for (let i = 0; i < captured.length; i++) {
      const pt = captured[i], cIdx = pt.y * this.metrics.size + pt.x, ex = this.boardStones.get(cIdx);
      const startPos = ex ? new THREE.Vector3(ex.body.x, ex.boardSurfaceY + ex.body.y, ex.body.z) : this.gridToWorld(pt.x, pt.y);
      if (ex) this.boardStones.delete(cIdx);
      const slot = existingCount + i, layer = Math.floor(slot / 9), inL = slot % 9;
      const rad = inL === 0 ? 0.0 : inL < 5 ? 0.145 : 0.255, theta = slot * 2.15;
      this.flyingPrisoners.push({
        color: capturedColor, startPos, scale: lidScale, lidTarget: lidKey,
        delay: 0.12 + i * 0.055, elapsed: 0, duration: 0.34,
        endPos: new THREE.Vector3(anchor.lidCenter.x + Math.cos(theta) * rad + (this.physicsWorld.nextRandom() - 0.5) * 0.02, anchor.lidCenter.y + lidScale * 0.44 + layer * (lidScale * 0.72), anchor.lidCenter.z + Math.sin(theta) * rad + (this.physicsWorld.nextRandom() - 0.5) * 0.02),
        endRot: new THREE.Euler((this.physicsWorld.nextRandom() - 0.5) * 0.24, this.physicsWorld.nextRandom() * Math.PI * 2, (this.physicsWorld.nextRandom() - 0.5) * 0.24),
      });
    }
    this.audio?.playCaptureToLid?.(captured.length, existingCount, capturingColor === BLACK ? 'right' : 'left', capturingColor !== BLACK);
    if (capturingColor === BLACK) this.lidShakeBlack = Math.min(1.4, this.lidShakeBlack + 0.65 + captured.length * 0.15);
    else this.lidShakeWhite = Math.min(1.4, this.lidShakeWhite + 0.65 + captured.length * 0.15);
    this.lidVisualsDirty = this.boardVisualsDirty = true;
  }

  public syncBoardSnapshot(board: Uint8Array, size: number, captures: { black: number; white: number }, deadStoneMask?: Uint8Array | null): void {
    this.flyingPrisoners.length = 0; this.boardStones.clear(); this.physicsWorld.resetAccumulator();
    const r = this.metrics.stoneRadius, halfH = r * 0.44;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const idx = y * size + x, c = board[idx] as StoneColor;
        if (c === EMPTY) continue;
        const restPos = this.gridToWorld(x, y), [jx, jz] = this.humanJitter(x, y);
        const rx = restPos.x + jx, rz = restPos.z + jz, yaw = ((x * 73 + y * 137) % 360) * (Math.PI / 180);
        this.boardStones.set(idx, {
          idx, color: c, gridX: x, gridY: y, boardSurfaceY: restPos.y, capturedCount: 0, adjacentCount: 0,
          isDead: Boolean(deadStoneMask && deadStoneMask[idx] === 1),
          body: { key: String(idx), color: c, x: rx, y: 0, z: rz, restX: rx, restZ: rz, vx: 0, vy: 0, vz: 0, rotX: 0, rotY: yaw, rotZ: 0, angVx: 0, angVz: 0, radius: r, halfHeight: halfH, motionStyle: 'instant', phaseElapsed: 0, flightDuration: 0, flightActive: false, startPosX: rx, startPosY: 0, startPosZ: rz, ctrlPosX: rx, ctrlPosY: 0, ctrlPosZ: rz, impactFired: true, aoAlpha: 1, rippleAge: -1, hasMoved: false },
        });
      }
    }
    this.fillLidList(this.settledLidBlack, Math.min(40, captures.black), this.blackBowl);
    this.fillLidList(this.settledLidWhite, Math.min(40, captures.white), this.whiteBowl);
    this.physicsActiveCount = 0; this.boardVisualsDirty = this.lidVisualsDirty = true;
  }

  private fillLidList(list: SettledPrisoner[], target: number, anchor: BowlAnchorLike): void {
    list.length = 0;
    const s = Math.min(0.105, this.metrics.stoneRadius);
    for (let i = 0; i < target; i++) {
      const layer = Math.floor(i / 9), inL = i % 9, rad = inL === 0 ? 0.0 : inL < 5 ? 0.145 : 0.255, theta = i * 2.15;
      list.push({ pos: new THREE.Vector3(anchor.lidCenter.x + Math.cos(theta) * rad, anchor.lidCenter.y + s * 0.44 + layer * (s * 0.72), anchor.lidCenter.z + Math.sin(theta) * rad), rot: new THREE.Euler((this.physicsWorld.nextRandom() - 0.5) * 0.2, i * 1.1, (this.physicsWorld.nextRandom() - 0.5) * 0.2), scale: s });
    }
  }

  public updateDeadMaskVisuals(deadMask: Uint8Array | null): void {
    for (const [idx, st] of this.boardStones.entries()) st.isDead = Boolean(deadMask && deadMask[idx] === 1);
    this.boardVisualsDirty = true;
  }

  public snapAllToRest(): void {
    for (const st of this.boardStones.values()) {
      const b = st.body;
      b.flightActive = false; b.x = b.restX; b.y = 0; b.z = b.restZ; b.vx = b.vy = b.vz = b.rotX = b.rotZ = b.angVx = b.angVz = 0;
      b.aoAlpha = 1; b.rippleAge = -1; b.hasMoved = false;
    }
    this.physicsWorld.resetAccumulator(); this.physicsActiveCount = 0; this.boardVisualsDirty = true;
  }

  public update(dt: number, audio?: SceneAudioPort): boolean {
    if (audio) this.audio = audio;
    const clampedDt = Math.min(0.05, Math.max(0, dt));
    let shadowDirty = false;
    if (this.bowlAwakeTimerBlack > 0) { this.bowlAwakeTimerBlack = this.stepBowl('bowlBlack', this.blackBowl, this.bowlParticlesBlack, this.bowlAwakeTimerBlack, clampedDt); shadowDirty = true; }
    else if (this.bowlDirtyBlack) { this.uploadBowlPool('bowlBlack', this.blackBowl, this.bowlParticlesBlack); this.bowlDirtyBlack = false; }
    if (this.bowlAwakeTimerWhite > 0) { this.bowlAwakeTimerWhite = this.stepBowl('bowlWhite', this.whiteBowl, this.bowlParticlesWhite, this.bowlAwakeTimerWhite, clampedDt); shadowDirty = true; }
    else if (this.bowlDirtyWhite) { this.uploadBowlPool('bowlWhite', this.whiteBowl, this.bowlParticlesWhite); this.bowlDirtyWhite = false; }

    if (this.physicsActiveCount > 0 || this.boardVisualsDirty) {
      this.bodiesScratch.length = 0;
      for (const st of this.boardStones.values()) this.bodiesScratch.push(st.body);
      const prev = this.physicsActiveCount;
      this.physicsActiveCount = this.physicsWorld.stepBoardStones(this.bodiesScratch, clampedDt);
      if (this.boardVisualsDirty || prev > 0 || this.physicsActiveCount > 0) { this.uploadBoardPools(); this.boardVisualsDirty = false; shadowDirty = true; }
    }
    if (this.flyingPrisoners.length > 0 || this.lidVisualsDirty) {
      for (let i = this.flyingPrisoners.length - 1; i >= 0; i--) {
        const fp = this.flyingPrisoners[i]; fp.elapsed += clampedDt;
        if (fp.elapsed >= fp.delay && fp.elapsed - fp.delay >= fp.duration) {
          const list = fp.lidTarget === 'black' ? this.settledLidBlack : this.settledLidWhite;
          if (list.length < MAX_LID_STONES) list.push({ pos: fp.endPos, rot: fp.endRot, scale: fp.scale });
          this.flyingPrisoners.splice(i, 1);
        }
      }
      this.uploadLidPools(); this.lidVisualsDirty = this.flyingPrisoners.length > 0; shadowDirty = true;
    }
    this.shakeClock += clampedDt;
    if (this.lidShakeBlack > 0.001) { this.lidShakeBlack *= Math.exp(-14 * clampedDt); this.blackBowl.lidMesh.rotation.z = Math.sin(this.shakeClock * 65) * 0.035 * this.lidShakeBlack; }
    else if (this.blackBowl.lidMesh.rotation.z !== 0) this.blackBowl.lidMesh.rotation.z = 0;
    if (this.lidShakeWhite > 0.001) { this.lidShakeWhite *= Math.exp(-14 * clampedDt); this.whiteBowl.lidMesh.rotation.z = Math.sin(this.shakeClock * 65) * 0.035 * this.lidShakeWhite; }
    else if (this.whiteBowl.lidMesh.rotation.z !== 0) this.whiteBowl.lidMesh.rotation.z = 0;
    return shadowDirty;
  }

  private stepBowl(poolKey: 'bowlBlack' | 'bowlWhite', anchor: BowlAnchorLike, items: BowlPhysicsParticle[], timer: number, dt: number): number {
    const next = Math.max(0, timer - dt);
    this.physicsWorld.stepContainerStones(items, dt, 0.36, BOWL_STONE_RADIUS, 0.045);
    const tail = next < 0.25 ? Math.max(0, next / 0.25) : 1;
    for (const p of items) {
      if (next <= 0) { p.x = p.restX; p.y = p.restY; p.z = p.restZ; p.vx = p.vy = p.vz = p.angVx = p.angVz = 0; p.rotX = p.restRotX; p.rotZ = p.restRotZ; }
      else if (tail < 1) { p.vx *= 0.8; p.vy *= 0.8; p.vz *= 0.8; p.angVx *= 0.8; p.angVz *= 0.8; p.x = p.restX + (p.x - p.restX) * tail; p.y = p.restY + (p.y - p.restY) * tail; p.z = p.restZ + (p.z - p.restZ) * tail; p.rotX = p.restRotX + (p.rotX - p.restRotX) * tail; p.rotZ = p.restRotZ + (p.rotZ - p.restRotZ) * tail; }
    }
    this.uploadBowlPool(poolKey, anchor, items);
    return next;
  }

  private uploadBowlPool(poolKey: 'bowlBlack' | 'bowlWhite', anchor: BowlAnchorLike, items: BowlPhysicsParticle[]): void {
    this.tmpScale.setScalar(BOWL_STONE_RADIUS);
    for (let i = 0; i < items.length; i++) {
      const p = items[i];
      this.tmpPos.set(anchor.stonePileOrigin.x + p.x, p.y, anchor.stonePileOrigin.z + p.z);
      this.tmpQuat.setFromEuler(this.tmpEuler.set(p.rotX, p.rotY, p.rotZ));
      this.renderer.setPoolMatrix(poolKey, i, this.tmpMat.compose(this.tmpPos, this.tmpQuat, this.tmpScale));
    }
    this.renderer.setPoolCount(poolKey, items.length);
  }

  private uploadBoardPools(): void {
    let lb = 0, lw = 0, db = 0, dw = 0, aoCount = 0, ripCount = 0;
    for (const st of this.boardStones.values()) {
      const b = st.body;
      this.tmpPos.set(b.x, st.boardSurfaceY + b.y, b.z);
      this.tmpQuat.setFromEuler(this.tmpEuler.set(b.rotX, b.rotY, b.rotZ));
      this.tmpMat.compose(this.tmpPos, this.tmpQuat, this.tmpScale.setScalar(b.radius));
      if (st.isDead) this.renderer.setPoolMatrix(st.color === BLACK ? 'deadBlack' : 'deadWhite', st.color === BLACK ? db++ : dw++, this.tmpMat);
      else this.renderer.setPoolMatrix(st.color === BLACK ? 'liveBlack' : 'liveWhite', st.color === BLACK ? lb++ : lw++, this.tmpMat);

      const tight = Math.max(0, Math.min(1, 1 - b.y / Math.max(0.08, b.radius * 3.5)));
      this.tmpMat.compose(this.tmpPos.set(b.x, 0.002, b.z), this.tmpQuat.identity(), this.tmpScale.setScalar(b.radius * (1.28 - 0.28 * tight)));
      this.renderer.setAoInstance(aoCount++, this.tmpMat, (st.isDead ? 0.24 : 1.0) * b.aoAlpha * Math.max(0.28, 1 - b.y * 1.4), tight);
      if (b.rippleAge >= 0 && ripCount < this.rippleSlots.length) {
        const u = Math.min(1, b.rippleAge / 0.42), slot = this.rippleSlots[ripCount++];
        slot.active = true; slot.x = b.restX; slot.z = b.restZ; slot.scale = b.radius * (1.05 + u * 1.15); slot.opacity = (1 - u) * 0.48; slot.isBlack = st.color === BLACK;
      }
    }
    for (let i = ripCount; i < this.rippleSlots.length; i++) this.rippleSlots[i].active = false;
    this.renderer.setPoolCount('liveBlack', lb); this.renderer.setPoolCount('liveWhite', lw);
    this.renderer.setPoolCount('deadBlack', db); this.renderer.setPoolCount('deadWhite', dw);
    this.renderer.commitAoCount(aoCount); this.renderer.updateRipples(this.rippleSlots);
  }

  private uploadLidPools(): void {
    let lidW = 0, lidB = 0;
    const push = (list: ReadonlyArray<SettledPrisoner>, blk: boolean) => {
      for (const s of list) {
        if ((blk ? lidB : lidW) >= MAX_LID_STONES) break;
        this.renderer.setPoolMatrix(blk ? 'lidBlack' : 'lidWhite', blk ? lidB++ : lidW++, this.tmpMat.compose(s.pos, this.tmpQuat.setFromEuler(s.rot), this.tmpScale.setScalar(s.scale)));
      }
    };
    push(this.settledLidBlack, false); push(this.settledLidWhite, true);
    for (const fp of this.flyingPrisoners) {
      if (fp.elapsed < fp.delay) continue;
      const u = Math.min(1, (fp.elapsed - fp.delay) / fp.duration), ease = u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2;
      this.tmpPos.lerpVectors(fp.startPos, fp.endPos, ease); this.tmpPos.y += Math.sin(Math.PI * u) * 0.72;
      this.tmpQuat.setFromEuler(this.tmpEuler.set(fp.endRot.x + (1 - u) * 0.8, fp.endRot.y, fp.endRot.z + (1 - u) * 0.6));
      this.renderer.setPoolMatrix(fp.color === BLACK ? 'lidBlack' : 'lidWhite', fp.color === BLACK ? lidB++ : lidW++, this.tmpMat.compose(this.tmpPos, this.tmpQuat, this.tmpScale.setScalar(fp.scale)));
    }
    this.renderer.setPoolCount('lidBlack', lidB); this.renderer.setPoolCount('lidWhite', lidW);
  }

  public dispose(): void { this.renderer.dispose(); }
}
