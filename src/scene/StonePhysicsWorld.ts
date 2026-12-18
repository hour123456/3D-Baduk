import { BLACK, PlayerColor } from '../rules/types';
import type { PhysicsIntensity, StoneMotionStyle } from '../settings/SettingsManager';

export interface StonePhysicsBody {
  key: string; color: PlayerColor;
  x: number; y: number; z: number; restX: number; restZ: number;
  vx: number; vy: number; vz: number;
  rotX: number; rotY: number; rotZ: number; angVx: number; angVz: number;
  radius: number; halfHeight: number;
  motionStyle: StoneMotionStyle;
  phaseElapsed: number; flightDuration: number; flightActive: boolean;
  startPosX: number; startPosY: number; startPosZ: number;
  ctrlPosX: number; ctrlPosY: number; ctrlPosZ: number;
  impactFired: boolean; aoAlpha: number; rippleAge: number;
  hasMoved: boolean; nudgeAllowance?: number;
}

export interface BowlPhysicsParticle {
  x: number; y: number; z: number; restX: number; restY: number; restZ: number;
  vx: number; vy: number; vz: number;
  rotX: number; rotY: number; rotZ: number; restRotX: number; restRotZ: number;
  angVx: number; angVz: number;
}

export interface StonePhysicsCallbacks {
  onBoardImpact?: (body: StonePhysicsBody, impactEnergy: number) => void;
  onStoneClink?: (relSpeed: number, color: PlayerColor, worldX: number) => void;
}

const FIXED_DT = 1 / 240, MAX_DT = 0.04, MAX_SUBSTEPS = 12, GRAVITY = 28.0, GRID_DIM = 19, GRID_CELLS = 361;

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Pure headless TypeScript 2.5D rigid-body solver (zero Three.js or DOM imports).
 * Fixed 1/240s accumulator, O(1) idle early-out, 19x19 spatial broadphase, seeded PRNG.
 */
export class StonePhysicsWorld {
  private motionStyle: StoneMotionStyle = 'realistic'; private physicsIntensity: PhysicsIntensity = 'realistic';
  private callbacks: StonePhysicsCallbacks; private clinkCooldown = 0; private rng: () => number;
  private accumulator = 0; private containerAccumulator = 0; private awakeCount = 0; private dirtyScanNeeded = false;
  private readonly gridHead = new Int32Array(GRID_CELLS); private gridNext = new Int32Array(400);
  constructor(callbacks: StonePhysicsCallbacks = {}, seed = 0x5d19b307) { this.callbacks = callbacks; this.rng = createMulberry32(seed); }
  public nextRandom(): number { return this.rng(); }
  public setMotionStyle(style: StoneMotionStyle): void { this.motionStyle = style; }
  public getMotionStyle(): StoneMotionStyle { return this.motionStyle; }
  public setPhysicsIntensity(intensity: PhysicsIntensity): void { this.physicsIntensity = intensity; }
  public getPhysicsIntensity(): PhysicsIntensity { return this.physicsIntensity; }
  public getAwakeCount(): number { return this.awakeCount; }
  public markDirty(): void { this.dirtyScanNeeded = true; }
  public resetAccumulator(): void { this.accumulator = this.containerAccumulator = this.awakeCount = 0; this.dirtyScanNeeded = false; }
  private getIntensityScale(): number { return this.physicsIntensity === 'realistic' ? 1.0 : this.physicsIntensity === 'subtle' ? 0.45 : 0.0; }

  public spawnPlacementBody(params: {
    key: string; color: PlayerColor; targetX: number; targetZ: number;
    bowlX: number; bowlY: number; bowlZ: number; radius: number; halfHeight: number;
    jitterX: number; jitterZ: number; boardSurfaceY: number;
  }): StonePhysicsBody {
    const { key, color, targetX, targetZ, bowlX, bowlY, bowlZ, radius, halfHeight, jitterX, jitterZ, boardSurfaceY } = params;
    const restX = targetX + jitterX, restZ = targetZ + jitterZ, signZ = color === BLACK ? 1 : -1;
    const yaw = this.rng() * Math.PI * 2;
    this.dirtyScanNeeded = true;
    const base: StonePhysicsBody = {
      key, color, x: restX, y: 0.012, z: restZ, restX, restZ,
      vx: 0, vy: -0.6, vz: 0, rotX: 0, rotY: yaw, rotZ: 0, angVx: 0, angVz: 0,
      radius, halfHeight, motionStyle: this.motionStyle, phaseElapsed: 0, flightDuration: 0, flightActive: false,
      startPosX: restX, startPosY: 0, startPosZ: restZ, ctrlPosX: restX, ctrlPosY: 0, ctrlPosZ: restZ,
      impactFired: true, aoAlpha: 1, rippleAge: 0, hasMoved: true,
    };
    if (this.motionStyle === 'instant') return base;
    if (this.motionStyle === 'classic_bowl') {
      const sy = Math.max(0.08, bowlY - boardSurfaceY + 0.09), dist = Math.hypot(restX - bowlX, restZ - bowlZ);
      return Object.assign(base, {
        x: bowlX, y: sy, z: bowlZ, vy: 0, rotX: signZ * 0.16, angVx: -signZ * 1.4,
        flightDuration: 0.275, flightActive: true, startPosX: bowlX, startPosY: sy, startPosZ: bowlZ,
        ctrlPosX: (bowlX + restX) * 0.5 + (color === BLACK ? -0.18 : 0.18),
        ctrlPosY: Math.max(sy, 0.2) + Math.max(0.75, dist * 0.22), ctrlPosZ: (bowlZ + restZ) * 0.5,
        impactFired: false, aoAlpha: 0.12, rippleAge: -1,
      });
    }
    const sx = restX + (this.rng() - 0.5) * radius * 0.18, sy = Math.max(0.32, radius * 3.8);
    const sz = restZ + signZ * radius * 0.36, dur = 0.088;
    return Object.assign(base, {
      x: sx, y: sy, z: sz, vx: (restX - sx) / dur, vy: -2.4, vz: (restZ - sz) / dur,
      rotX: signZ * 0.34, angVx: -signZ * 3.8, flightDuration: dur, flightActive: true,
      startPosX: sx, startPosY: sy, startPosZ: sz, ctrlPosX: (sx + restX) * 0.5, ctrlPosY: sy * 0.62, ctrlPosZ: (sz + restZ) * 0.5,
      impactFired: false, aoAlpha: 0.08, rippleAge: -1,
    });
  }

  /** Fixed 1/240s board step with O(1) idle early-out when awakeCount === 0. */
  public stepBoardStones(stones: StonePhysicsBody[], dtRaw: number): number {
    if (this.awakeCount === 0 && !this.dirtyScanNeeded) return 0;
    const dt = Math.min(MAX_DT, Math.max(0, dtRaw));
    if (dt <= 0) return this.awakeCount;
    if (this.awakeCount === 0) this.accumulator = 0;
    this.dirtyScanNeeded = false;
    this.accumulator += dt;

    const intensity = this.getIntensityScale();
    let steps = 0;
    while (this.accumulator >= FIXED_DT && steps < MAX_SUBSTEPS) {
      this.accumulator -= FIXED_DT;
      this.fixedStepBoard(stones, FIXED_DT, intensity);
      steps++;
    }
    if (steps === MAX_SUBSTEPS) this.accumulator = Math.min(this.accumulator, FIXED_DT);

    let awake = 0;
    for (let i = 0; i < stones.length; i++) {
      const s = stones[i];
      if (s.flightActive || s.hasMoved || s.rippleAge >= 0 || s.y > 0 || s.vy !== 0 || s.vx !== 0 || s.vz !== 0) awake++;
    }
    this.awakeCount = awake;
    if (awake === 0) this.accumulator = 0;
    return awake;
  }

  private fixedStepBoard(stones: StonePhysicsBody[], subDt: number, intensity: number): void {
    if (this.clinkCooldown > 0) this.clinkCooldown = Math.max(0, this.clinkCooldown - subDt);
    const n = stones.length;
    if (n === 0) return;

    let maxRadius = 0.1;
    for (let i = 0; i < n; i++) {
      const s = stones[i];
      if (s.radius > maxRadius) maxRadius = s.radius;
      if (s.rippleAge >= 0) { s.rippleAge += subDt; if (s.rippleAge > 0.42) s.rippleAge = -1; }
      if (!s.flightActive) continue;

      s.phaseElapsed += subDt;
      const t = Math.min(1, s.phaseElapsed / Math.max(0.01, s.flightDuration));
      if (s.motionStyle === 'classic_bowl') {
        const omt = 1 - t;
        s.x = omt * omt * s.startPosX + 2 * omt * t * s.ctrlPosX + t * t * s.restX;
        s.y = omt * omt * s.startPosY + 2 * omt * t * s.ctrlPosY;
        s.z = omt * omt * s.startPosZ + 2 * omt * t * s.ctrlPosZ + t * t * s.restZ;
        const damp = 1 - Math.min(0.85, subDt * 11);
        s.rotX *= damp; s.rotZ *= damp; s.aoAlpha = 0.15 + 0.85 * t * t;
        if (t >= 1) {
          s.flightActive = false; s.y = 0.002; s.vy = -1.9 * (0.45 + 0.55 * intensity);
          s.impactFired = true; s.rippleAge = 0; s.aoAlpha = 1; s.hasMoved = true;
          this.applyImpactShockwave(stones, s, intensity * 0.9);
          this.callbacks.onBoardImpact?.(s, 0.85);
        }
      } else {
        const ease = t * t * (0.35 + 0.65 * t);
        s.x = s.startPosX + (s.restX - s.startPosX) * ease;
        s.y = s.startPosY * (1 - ease);
        s.z = s.startPosZ + (s.restZ - s.startPosZ) * ease;
        const keep = Math.pow(0.86 + 0.12 * (1 - Math.pow(t, 1.8)), subDt * 60);
        s.rotX *= keep; s.rotZ *= keep; s.aoAlpha = 0.1 + 0.9 * ease;
        if (t >= 1) {
          s.flightActive = false; s.x = s.restX; s.y = 0.001; s.z = s.restZ;
          s.vx = (s.restX - s.startPosX) * 0.55; s.vy = -2.35 * (0.35 + 0.65 * intensity);
          s.vz = (s.restZ - s.startPosZ) * 0.55;
          s.angVx = (s.color === BLACK ? 1 : -1) * 8.5 * (0.4 + 0.6 * intensity); s.angVz = 0;
          s.impactFired = true; s.rippleAge = 0; s.aoAlpha = 1; s.hasMoved = true;
          this.applyImpactShockwave(stones, s, intensity);
          this.callbacks.onBoardImpact?.(s, 1.0);
        }
      }
    }

    if (intensity <= 0.001) {
      const k = Math.min(1, subDt * 24), decay = Math.pow(0.5, subDt * 60);
      for (let i = 0; i < n; i++) {
        const s = stones[i];
        if (s.flightActive) continue;
        s.x += (s.restX - s.x) * k; s.z += (s.restZ - s.z) * k;
        s.y *= decay; s.rotX *= decay; s.rotZ *= decay;
        if (Math.hypot(s.x - s.restX, s.z - s.restZ) < 0.0008 && s.y < 0.0005) {
          s.x = s.restX; s.z = s.restZ; s.y = 0; s.vy = 0; s.vx = 0; s.vz = 0;
          s.rotX = 0; s.rotZ = 0; s.angVx = 0; s.angVz = 0; s.hasMoved = false;
        }
      }
      return;
    }

    if (this.gridNext.length < n) this.gridNext = new Int32Array(n + 32);
    this.gridHead.fill(-1);
    const cellSize = Math.max(0.3, maxRadius * 2.1), halfGrid = cellSize * GRID_DIM * 0.5, invCell = 1 / cellSize;
    for (let i = 0; i < n; i++) {
      const s = stones[i];
      if (s.flightActive) continue;
      const cell = Math.max(0, Math.min(GRID_DIM - 1, Math.floor((s.z + halfGrid) * invCell))) * GRID_DIM
        + Math.max(0, Math.min(GRID_DIM - 1, Math.floor((s.x + halfGrid) * invCell)));
      this.gridNext[i] = this.gridHead[cell]; this.gridHead[cell] = i;
    }
    for (let i = 0; i < n; i++) {
      const a = stones[i];
      if (a.flightActive || (!a.hasMoved && a.vx === 0 && a.vz === 0)) continue;
      const cx = Math.max(0, Math.min(GRID_DIM - 1, Math.floor((a.x + halfGrid) * invCell)));
      const cz = Math.max(0, Math.min(GRID_DIM - 1, Math.floor((a.z + halfGrid) * invCell)));
      for (let gz = Math.max(0, cz - 1), z1 = Math.min(GRID_DIM - 1, cz + 1); gz <= z1; gz++) {
        for (let gx = Math.max(0, cx - 1), x1 = Math.min(GRID_DIM - 1, cx + 1); gx <= x1; gx++) {
          for (let j = this.gridHead[gz * GRID_DIM + gx]; j !== -1; j = this.gridNext[j]) {
            const b = stones[j];
            if (j === i || b.flightActive || (j < i && (b.hasMoved || b.vx !== 0 || b.vz !== 0))) continue;
            this.resolvePairCollision(a, b, intensity);
          }
        }
      }
    }
    const drag = Math.exp(-13.5 * subDt);
    for (let i = 0; i < n; i++) {
      const s = stones[i];
      if (s.flightActive || (!s.hasMoved && Math.abs(s.y) < 0.0004 && Math.abs(s.rotX) < 0.001 && Math.abs(s.rotZ) < 0.001)) continue;
      if (s.y > 0 || s.vy !== 0) {
        s.vy -= GRAVITY * subDt; s.y += s.vy * subDt;
        if (s.y <= 0) { s.y = 0; s.vy = Math.abs(s.vy) > 0.28 ? -s.vy * (0.21 * intensity) : 0; }
      }
      s.angVx += (-195 * s.rotX - 24 * s.angVx) * subDt; s.angVz += (-195 * s.rotZ - 24 * s.angVz) * subDt;
      s.rotX += s.angVx * subDt; s.rotZ += s.angVz * subDt;
      if (s.nudgeAllowance && s.nudgeAllowance > 0) s.nudgeAllowance = Math.max(0, s.nudgeAllowance - subDt * 1.35);
      const dx = s.restX - s.x, dz = s.restZ - s.z, nr = s.nudgeAllowance ?? 0, ak = nr > 0.05 ? 20 : 36;
      s.vx += dx * ak * subDt; s.vz += dz * ak * subDt;
      if (Math.hypot(s.vx, s.vz) > 0.0005) { s.vx *= drag; s.vz *= drag; }
      else if (Math.hypot(dx, dz) < 0.0008) { s.x = s.restX; s.z = s.restZ; s.vx = s.vz = 0; }
      s.x += s.vx * subDt; s.z += s.vz * subDt;
      const drX = s.x - s.restX, drZ = s.z - s.restZ, maxDr = s.radius * (0.11 + 0.17 * nr), drD = Math.hypot(drX, drZ);
      if (drD > maxDr) { const sc = maxDr / drD; s.x = s.restX + drX * sc; s.z = s.restZ + drZ * sc; }
      if (s.y === 0 && s.vy === 0 && Math.abs(s.vx) < 0.001 && Math.abs(s.vz) < 0.001 && Math.abs(s.rotX) < 0.0015 && Math.abs(s.rotZ) < 0.0015 && Math.hypot(s.x - s.restX, s.z - s.restZ) < 0.0008) {
        s.x = s.restX; s.z = s.restZ; s.vx = s.vz = s.rotX = s.rotZ = s.angVx = s.angVz = 0; s.hasMoved = false;
      }
    }
  }

  private resolvePairCollision(a: StonePhysicsBody, b: StonePhysicsBody, intensity: number): void {
    const maxReach = (a.radius + b.radius) * 1.02;
    const dx = b.x - a.x, dz = b.z - a.z;
    if (dx > maxReach || dx < -maxReach || dz > maxReach || dz < -maxReach) return;
    if (Math.abs(a.y - b.y) > a.halfHeight * 2.1) return;
    const minDist = (a.radius + b.radius) * 0.992, distSq = dx * dx + dz * dz;
    if (distSq >= minDist * minDist) return;
    if (Math.abs(a.vx) + Math.abs(a.vz) + Math.abs(b.vx) + Math.abs(b.vz) < 0.004 && distSq > (minDist * 0.96) ** 2) return;

    const dist = Math.sqrt(Math.max(1e-8, distSq)), nx = dx / dist, nz = dz / dist;
    const ov = (minDist - dist) * 0.52;
    a.x -= nx * ov; a.z -= nz * ov; b.x += nx * ov; b.z += nz * ov;
    a.hasMoved = true; b.hasMoved = true;
    const vn = (b.vx - a.vx) * nx + (b.vz - a.vz) * nz;
    if (vn < 0) {
      const imp = -(1 + 0.58 * intensity) * vn * 0.5;
      a.vx -= imp * nx; a.vz -= imp * nz; b.vx += imp * nx; b.vz += imp * nz;
      a.angVz -= imp * nx * 2.4; a.angVx += imp * nz * 2.4;
      b.angVz += imp * nx * 2.4; b.angVx -= imp * nz * 2.4;
      if (-vn > 0.16 && this.clinkCooldown <= 0) {
        this.clinkCooldown = 0.038;
        this.callbacks.onStoneClink?.(Math.min(1.0, -vn / 1.4), this.rng() < 0.5 ? a.color : b.color, a.x);
      }
    }
  }

  public nudgeStone(stone: StonePhysicsBody, dirX: number, dirZ: number, strength = 1.0): boolean {
    if (stone.flightActive) return false;
    const len = Math.hypot(dirX, dirZ);
    if (len < 1e-4) return false;
    const nx = dirX / len, nz = dirZ / len;
    const scale = Math.max(0.2, Math.min(1.8, strength)) * Math.max(0.45, this.getIntensityScale());
    stone.vx = Math.max(-1.6, Math.min(1.6, stone.vx + nx * 0.48 * scale));
    stone.vz = Math.max(-1.6, Math.min(1.6, stone.vz + nz * 0.48 * scale));
    stone.vy = Math.max(stone.vy, 0.085 * scale);
    stone.angVx += nz * 8.2 * scale; stone.angVz -= nx * 8.2 * scale;
    stone.nudgeAllowance = 1.0; stone.hasMoved = true; this.dirtyScanNeeded = true;
    return true;
  }

  private applyImpactShockwave(stones: StonePhysicsBody[], source: StonePhysicsBody, intensity: number): void {
    if (intensity <= 0.05) return;
    const maxR = source.radius * 2.55;
    for (let i = 0; i < stones.length; i++) {
      const o = stones[i];
      if (o === source || o.flightActive) continue;
      const dx = o.x - source.x, dz = o.z - source.z, dist = Math.hypot(dx, dz);
      if (dist > 0.001 && dist < maxR) {
        const f = (1 - dist / maxR) * intensity, nx = dx / dist, nz = dz / dist;
        o.vx += nx * 0.34 * f; o.vz += nz * 0.34 * f; o.vy += 0.38 * f;
        o.angVx += nz * 2.1 * f; o.angVz -= nx * 2.1 * f; o.hasMoved = true;
      }
    }
  }

  public stepContainerStones(particles: BowlPhysicsParticle[], dtRaw: number, containerRadius: number, stoneRadius: number, dishCurve: number): boolean {
    const n = particles.length, dt = Math.min(MAX_DT, Math.max(0, dtRaw));
    if (n === 0 || dt <= 0) return false;
    const minDist = stoneRadius * 1.92, minDistSq = minDist * minDist;
    const maxR = Math.max(stoneRadius, containerRadius - stoneRadius * 0.9);

    const baseA = (p: BowlPhysicsParticle) => Math.abs(p.vx) > 1e-7 || Math.abs(p.vy) > 1e-7 || Math.abs(p.vz) > 1e-7 ||
      Math.abs(p.angVx) > 1e-7 || Math.abs(p.angVz) > 1e-7 || Math.abs(p.x - p.restX) > 1e-7 ||
      Math.abs(p.y - p.restY) > 1e-7 || Math.abs(p.z - p.restZ) > 1e-7 || Math.abs(p.rotX - p.restRotX) > 1e-7 || Math.abs(p.rotZ - p.restRotZ) > 1e-7;
    let active = false;
    for (let i = 0; i < n && !active; i++) active = baseA(particles[i]);
    if (!active) for (let i = 0; i < n && !active; i++) for (let j = i + 1; j < n; j++) {
      const a = particles[i], b = particles[j];
      if (Math.abs(b.y - a.y) <= stoneRadius * 1.2) { const dSq = (b.x - a.x) ** 2 + (b.z - a.z) ** 2; if (dSq > 1e-6 && dSq < minDistSq) { active = true; break; } }
    }
    if (!active) { this.containerAccumulator = 0; return false; }
    this.containerAccumulator += dt;
    let steps = 0;
    while (this.containerAccumulator >= FIXED_DT && steps < MAX_SUBSTEPS) {
      this.containerAccumulator -= FIXED_DT;
      for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
        const a = particles[i], b = particles[j];
        if (Math.abs(b.y - a.y) > stoneRadius * 1.2) continue;
        const dx = b.x - a.x, dz = b.z - a.z, dSq = dx * dx + dz * dz;
        if (dSq > 1e-6 && dSq < minDistSq) {
          const d = Math.sqrt(dSq), nx = dx / d, nz = dz / d, ov = (minDist - d) * 0.42;
          a.x -= nx * ov; a.z -= nz * ov; b.x += nx * ov; b.z += nz * ov;
          const vn = (b.vx - a.vx) * nx + (b.vz - a.vz) * nz;
          if (vn < 0) { const jI = -0.62 * vn; a.vx -= nx * jI; a.vz -= nz * jI; b.vx += nx * jI; b.vz += nz * jI; }
        }
      }
      for (let i = 0; i < n; i++) {
        const p = particles[i];
        p.vx += ((p.restX - p.x) * 34 - p.vx * 14) * FIXED_DT; p.vy += ((p.restY - p.y) * 185 - p.vy * 18) * FIXED_DT; p.vz += ((p.restZ - p.z) * 34 - p.vz * 14) * FIXED_DT;
        p.x += p.vx * FIXED_DT; p.y += p.vy * FIXED_DT; p.z += p.vz * FIXED_DT;
        const r = Math.hypot(p.x, p.z);
        if (r > maxR) { const s = maxR / r; p.x *= s; p.z *= s; p.vx *= -0.3; p.vz *= -0.3; }
        const fl = p.restY - 0.014 + (r / maxR) ** 2 * dishCurve * 0.2;
        if (p.y < fl) { p.y = fl; if (p.vy < 0) p.vy = -p.vy * 0.22; }
        p.angVx += ((p.restRotX - p.rotX) * 145 - p.angVx * 18) * FIXED_DT; p.angVz += ((p.restRotZ - p.rotZ) * 145 - p.angVz * 18) * FIXED_DT;
        p.rotX += p.angVx * FIXED_DT; p.rotZ += p.angVz * FIXED_DT;
      }
      steps++;
    }
    if (steps === MAX_SUBSTEPS) this.containerAccumulator = Math.min(this.containerAccumulator, FIXED_DT);
    return true;
  }
}
