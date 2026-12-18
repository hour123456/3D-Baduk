import * as THREE from 'three';
import { BLACK, EMPTY, type Coord, type PlayerColor, type StoneColor } from '../rules/types';
import { coordToLabel, getStarPoints } from '../rules/topology';
import type { BoardGridMetrics, HoverFeedback, SceneAudioPort, SceneFacadeCallbacks } from './types';
import type { BoardOverlayLayer } from './BoardOverlayLayer';
import type { BowlAnchorLike, StoneAnimationController } from './StoneAnimationController';

export interface InputBowlTarget { side: 'black' | 'white'; collider: THREE.Mesh; anchor: BowlAnchorLike; }

export interface BoardInputControllerDeps {
  domElement: HTMLCanvasElement; container: HTMLElement;
  getCamera: () => THREE.Camera; setControlsEnabled: (enabled: boolean) => void;
  getMetrics: () => BoardGridMetrics; callbacks: SceneFacadeCallbacks;
  audio: SceneAudioPort | null; overlay: BoardOverlayLayer; stones: StoneAnimationController;
  bowls: [InputBowlTarget, InputBowlTarget];
  getBoardSnapshot?: () => { board: Uint8Array; size: number; lastMove: Coord | null } | null;
  onActivity: () => void;
}

const BOARD_PLANE = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
const LOUPE_PX = 144, LOUPE_CSS = 128;

/**
 * Analytic Y=0 board picking (zero board mesh raycast), bowl drag/flick,
 * occupied stone nudge, 280ms multi-touch pinch guard, and zero-readback 2D vector Loupe.
 */
export class BoardInputController {
  private readonly deps: BoardInputControllerDeps;
  private readonly raycaster = new THREE.Raycaster();
  private readonly pointerNdc = new THREE.Vector2(-99, -99);
  private readonly pointerDownPos = new THREE.Vector2();
  private readonly tmpHit = new THREE.Vector3();
  private readonly bowlColliders: THREE.Mesh[];

  private audio: SceneAudioPort | null;
  private lastBowlHoverMs = 0; private lastStoneNudgeMs = 0;
  private pointerDownOnBowl = false; private pointerDownOnOccupiedStone = false;
  private pointerDownBowlPoint: THREE.Vector3 | null = null;
  private lastBowlDragPoint: THREE.Vector3 | null = null;
  private pointerDownBoardPoint: THREE.Vector3 | null = null;
  private lastBoardDragPoint: THREE.Vector3 | null = null;
  private lastHoverCoordKey = '';

  private readonly activePointers = new Set<number>();
  private multiTouchGuardUntil = 0; private touchLoupeEnabled = true; private touchDraggingLoupe = false;
  private loupeClientX = 0; private loupeClientY = 0;
  private loupeCoord: Coord | null = null; private loupeFeedback: HoverFeedback | null = null;
  private readonly loupeCanvas: HTMLCanvasElement; private readonly loupeCtx: CanvasRenderingContext2D;

  constructor(deps: BoardInputControllerDeps) {
    this.deps = deps; this.audio = deps.audio;
    this.bowlColliders = [deps.bowls[0].collider, deps.bowls[1].collider];
    this.loupeCanvas = document.createElement('canvas');
    this.loupeCanvas.id = 'touch-loupe-canvas';
    this.loupeCanvas.width = this.loupeCanvas.height = LOUPE_PX;
    this.loupeCanvas.style.cssText = `position:fixed;width:${LOUPE_CSS}px;height:${LOUPE_CSS}px;border-radius:999px;pointer-events:none;z-index:26;display:none;border:2.5px solid rgba(236,194,114,0.92);box-shadow:0 10px 28px rgba(0,0,0,0.65),inset 0 0 12px rgba(255,224,160,0.2);background:#c99a56`;
    this.loupeCtx = this.loupeCanvas.getContext('2d')!;
    deps.container.appendChild(this.loupeCanvas);

    deps.domElement.addEventListener('pointermove', this.onPointerMove);
    deps.domElement.addEventListener('pointerleave', this.onPointerLeave);
    deps.domElement.addEventListener('pointerdown', this.onPointerDown);
    deps.domElement.addEventListener('pointerup', this.onPointerUp);
    deps.domElement.addEventListener('pointercancel', this.onPointerCancel);
  }

  public setAudioPort(audio: SceneAudioPort | null): void { this.audio = audio; }
  public clearHover(): void { this.deps.overlay.clearHover(); this.lastHoverCoordKey = ''; }
  public setTouchLoupeEnabled(enabled: boolean): void {
    this.touchLoupeEnabled = enabled;
    if (!enabled) { this.touchDraggingLoupe = false; this.loupeCanvas.style.display = 'none'; }
  }

  private updateNdc(clientX: number, clientY: number): void {
    const rect = this.deps.domElement.getBoundingClientRect();
    this.pointerNdc.set(((clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1, -((clientY - rect.top) / Math.max(1, rect.height)) * 2 + 1);
  }

  private pickBoardAnalytic(): { coord: Coord; point: THREE.Vector3 } | null {
    const hit = this.raycaster.ray.intersectPlane(BOARD_PLANE, this.tmpHit);
    if (!hit) return null;
    const m = this.deps.getMetrics();
    if (Math.abs(hit.x) > m.boardWidth * 0.5 || Math.abs(hit.z) > m.boardDepth * 0.5) return null;
    const fx = (hit.x + m.gridSpanX * 0.5) / m.cellX, fy = (hit.z + m.gridSpanZ * 0.5) / m.cellZ;
    const gx = Math.round(fx), gy = Math.round(fy);
    if (gx < 0 || gx >= m.size || gy < 0 || gy >= m.size || Math.abs(fx - gx) > 0.46 || Math.abs(fy - gy) > 0.46) return null;
    return { coord: { x: gx, y: gy }, point: hit.clone() };
  }

  private pickBowl(): { side: 'black' | 'white'; point: THREE.Vector3; anchor: BowlAnchorLike } | null {
    const hits = this.raycaster.intersectObjects(this.bowlColliders, false);
    if (hits.length === 0) return null;
    const target = hits[0].object === this.deps.bowls[0].collider ? this.deps.bowls[0] : this.deps.bowls[1];
    return { side: target.side, point: hits[0].point.clone(), anchor: target.anchor };
  }

  private readonly onPointerMove = (e: PointerEvent): void => {
    this.updateNdc(e.clientX, e.clientY);
    if (e.pointerType === 'touch') { this.loupeClientX = e.clientX; this.loupeClientY = e.clientY; }
    if (this.activePointers.size >= 2) { this.touchDraggingLoupe = false; this.clearHover(); this.drawLoupe(); return; }
    const coord = this.handleHover();
    if (e.pointerType === 'touch' && this.touchLoupeEnabled && this.activePointers.has(e.pointerId)) {
      this.loupeCoord = coord; this.touchDraggingLoupe = coord !== null;
    }
    this.drawLoupe(); this.deps.onActivity();
  };

  private readonly onPointerLeave = (): void => {
    this.clearHover(); this.touchDraggingLoupe = false; this.loupeCoord = null; this.loupeFeedback = null;
    this.lastBoardDragPoint = this.lastBowlDragPoint = null; this.drawLoupe();
    this.deps.callbacks.onHoverLeave();
    this.deps.callbacks.onHoverStatusChange?.({ coord: null, valid: false });
    this.deps.onActivity();
  };

  private readonly onPointerDown = (e: PointerEvent): void => {
    this.audio?.ensureReady?.(); this.activePointers.add(e.pointerId);
    this.pointerDownPos.set(e.clientX, e.clientY); this.updateNdc(e.clientX, e.clientY);
    if (this.activePointers.size >= 2) {
      this.multiTouchGuardUntil = performance.now() + 280;
      this.touchDraggingLoupe = false; this.loupeCoord = null;
      this.pointerDownOnBowl = this.pointerDownOnOccupiedStone = false;
      this.deps.setControlsEnabled(true); this.drawLoupe(); return;
    }
    this.raycaster.setFromCamera(this.pointerNdc, this.deps.getCamera());
    const bowlHit = this.pickBowl();
    this.pointerDownOnBowl = bowlHit !== null;
    this.pointerDownBowlPoint = bowlHit ? bowlHit.point : null;
    this.lastBowlDragPoint = bowlHit ? bowlHit.point.clone() : null;
    if (bowlHit) this.deps.setControlsEnabled(false);

    const boardHit = this.pickBoardAnalytic();
    this.pointerDownBoardPoint = boardHit ? boardHit.point : null;
    this.lastBoardDragPoint = boardHit ? boardHit.point.clone() : null;
    this.pointerDownOnOccupiedStone = Boolean(boardHit && this.deps.callbacks.isPointOccupied?.(boardHit.coord.x, boardHit.coord.y));

    if (e.pointerType === 'touch' && this.touchLoupeEnabled) {
      const coord = this.handleHover();
      this.loupeClientX = e.clientX; this.loupeClientY = e.clientY;
      this.loupeCoord = coord; this.touchDraggingLoupe = coord !== null; this.drawLoupe();
    }
    this.deps.onActivity();
  };

  private readonly onPointerUp = (e: PointerEvent): void => { this.handlePointerEnd(e, true); };
  private readonly onPointerCancel = (e: PointerEvent): void => { this.handlePointerEnd(e, false); };

  private handlePointerEnd(e: PointerEvent, triggerClick: boolean): void {
    this.activePointers.delete(e.pointerId);
    if (this.activePointers.size === 0) {
      this.pointerDownOnBowl = this.pointerDownOnOccupiedStone = false;
      this.deps.setControlsEnabled(true);
    }
    this.touchDraggingLoupe = false; this.loupeCoord = null; this.drawLoupe();
    if (!triggerClick || (e.pointerType === 'mouse' && e.button !== 0)) return;
    if (this.activePointers.size > 0 || performance.now() < this.multiTouchGuardUntil) return;

    const threshold = e.pointerType === 'touch' ? 14 : 7;
    if (Math.hypot(e.clientX - this.pointerDownPos.x, e.clientY - this.pointerDownPos.y) > threshold) {
      if (this.lastBowlDragPoint && this.pointerDownBowlPoint) {
        this.updateNdc(e.clientX, e.clientY); this.raycaster.setFromCamera(this.pointerNdc, this.deps.getCamera());
        const bHit = this.pickBowl();
        if (bHit) {
          const dx = bHit.point.x - this.pointerDownBowlPoint.x, dz = bHit.point.z - this.pointerDownBowlPoint.z;
          if (Math.hypot(dx, dz) > 0.02) this.deps.stones.stirBowl(bHit.side, 0.9, true, dx, dz);
        }
      }
      this.deps.onActivity(); return;
    }
    this.updateNdc(e.clientX, e.clientY); this.handleClick(e.pointerType); this.deps.onActivity();
  }

  private handleHover(): Coord | null {
    this.raycaster.setFromCamera(this.pointerNdc, this.deps.getCamera());
    const bowlHit = this.pickBowl();
    if (bowlHit) {
      if (this.pointerDownOnBowl && this.activePointers.size === 1) {
        const now = performance.now();
        if (this.lastBowlDragPoint) {
          const dx = bowlHit.point.x - this.lastBowlDragPoint.x, dz = bowlHit.point.z - this.lastBowlDragPoint.z, dist = Math.hypot(dx, dz);
          if (dist > 0.025 && now - this.lastBowlHoverMs > 85) {
            this.lastBowlHoverMs = now; this.lastBowlDragPoint = bowlHit.point;
            this.deps.stones.stirBowl(bowlHit.side, Math.max(0.45, Math.min(1.15, dist * 7.5)), true, dx, dz);
          }
        } else this.lastBowlDragPoint = bowlHit.point;
      }
      this.deps.domElement.style.cursor = 'pointer'; this.clearHover(); return null;
    }

    const hit = this.pickBoardAnalytic();
    if (!hit) {
      this.lastBoardDragPoint = null; this.deps.domElement.style.cursor = 'default'; this.loupeFeedback = null;
      if (this.lastHoverCoordKey !== '') {
        this.clearHover(); this.deps.callbacks.onHoverLeave();
        this.deps.callbacks.onHoverStatusChange?.({ coord: null, valid: false });
      }
      return null;
    }
    const { coord, point } = hit;
    if (!this.deps.callbacks.isScoringPhase?.() && this.deps.callbacks.isPointOccupied?.(coord.x, coord.y) && this.lastBoardDragPoint) {
      const dx = point.x - this.lastBoardDragPoint.x, dz = point.z - this.lastBoardDragPoint.z, dist = Math.hypot(dx, dz), now = performance.now();
      if (dist > 0.014 && now - this.lastStoneNudgeMs > 65) {
        this.lastStoneNudgeMs = now;
        this.deps.stones.nudgeBoardStone(coord.x, coord.y, dx, dz, Math.max(0.4, Math.min(1.35, dist * 9.5)));
      }
    }
    this.lastBoardDragPoint = point;
    const info = this.deps.callbacks.onIntersectionHover(coord.x, coord.y);
    this.loupeFeedback = info;
    this.deps.overlay.setHoverState(coord, info.valid, info.showGhost, info.color, info.reason);
    this.deps.domElement.style.cursor = info.valid ? 'pointer' : info.reason && info.reason !== 'OCCUPIED' && info.reason !== 'GAME_NOT_ACTIVE' ? 'not-allowed' : 'default';
    const key = `${coord.x},${coord.y}`;
    if (key !== this.lastHoverCoordKey) {
      this.lastHoverCoordKey = key;
      this.deps.callbacks.onHoverStatusChange?.({ coord, valid: info.valid, reason: info.reason });
    }
    return coord;
  }

  private handleClick(pointerType?: string): void {
    this.raycaster.setFromCamera(this.pointerNdc, this.deps.getCamera());
    const bowlHit = this.pickBowl();
    if (bowlHit) {
      let dirX = this.pointerDownBowlPoint ? bowlHit.point.x - this.pointerDownBowlPoint.x : 0;
      let dirZ = this.pointerDownBowlPoint ? bowlHit.point.z - this.pointerDownBowlPoint.z : 0;
      if (Math.hypot(dirX, dirZ) <= 0.025) { dirX = bowlHit.anchor.bowlCenter.x - bowlHit.point.x; dirZ = bowlHit.anchor.bowlCenter.z - bowlHit.point.z; }
      this.deps.stones.stirBowl(bowlHit.side, 0.95, true, dirX, dirZ); return;
    }
    const hit = this.pickBoardAnalytic();
    if (!hit) return;
    if (!this.deps.callbacks.isScoringPhase?.() && (this.deps.callbacks.isPointOccupied?.(hit.coord.x, hit.coord.y) || this.pointerDownOnOccupiedStone)) {
      const sp = this.deps.stones.gridToWorld(hit.coord.x, hit.coord.y);
      let dirX = sp.x - hit.point.x, dirZ = sp.z - hit.point.z;
      if (this.pointerDownBoardPoint) {
        const sx = hit.point.x - this.pointerDownBoardPoint.x, sz = hit.point.z - this.pointerDownBoardPoint.z;
        if (Math.hypot(sx, sz) > 0.015) { dirX = sx; dirZ = sz; }
      }
      if (Math.hypot(dirX, dirZ) < 1e-4) dirZ = -1;
      this.deps.stones.nudgeBoardStone(hit.coord.x, hit.coord.y, dirX, dirZ, 0.85);
    }
    this.deps.callbacks.onIntersectionClick(hit.coord.x, hit.coord.y, pointerType);
  }

  /** Zero-readback crisp 2D vector mini-board Touch Magnifier Loupe. */
  public drawLoupe(): void {
    if (!this.touchDraggingLoupe || !this.touchLoupeEnabled || !this.loupeCoord) {
      if (this.loupeCanvas.style.display !== 'none') this.loupeCanvas.style.display = 'none';
      return;
    }
    const coord = this.loupeCoord, half = LOUPE_PX * 0.5, cell = 30, size = this.deps.getMetrics().size;
    const snap = this.deps.getBoardSnapshot?.() ?? null;
    this.loupeCanvas.style.left = `${Math.round(Math.max(10, Math.min(window.innerWidth - LOUPE_CSS - 10, this.loupeClientX - LOUPE_CSS * 0.5)))}px`;
    this.loupeCanvas.style.top = `${Math.round(Math.max(54, this.loupeClientY - LOUPE_CSS - 56))}px`;
    this.loupeCanvas.style.display = 'block';

    const ctx = this.loupeCtx;
    ctx.clearRect(0, 0, LOUPE_PX, LOUPE_PX); ctx.save();
    ctx.beginPath(); ctx.arc(half, half, half, 0, Math.PI * 2); ctx.clip();
    const wood = ctx.createLinearGradient(0, 0, LOUPE_PX, LOUPE_PX);
    wood.addColorStop(0, '#dcaf68'); wood.addColorStop(0.5, '#cf9d52'); wood.addColorStop(1, '#bd8940');
    ctx.fillStyle = wood; ctx.fillRect(0, 0, LOUPE_PX, LOUPE_PX);

    ctx.strokeStyle = 'rgba(26,18,10,0.85)'; ctx.lineWidth = 1.6;
    for (let d = -3; d <= 3; d++) {
      const gy = coord.y + d;
      if (gy >= 0 && gy < size) {
        const py = half + d * cell;
        ctx.beginPath(); ctx.moveTo(Math.max(0, half - coord.x * cell), py); ctx.lineTo(Math.min(LOUPE_PX, half + (size - 1 - coord.x) * cell), py); ctx.stroke();
      }
      const gx = coord.x + d;
      if (gx >= 0 && gx < size) {
        const px = half + d * cell;
        ctx.beginPath(); ctx.moveTo(px, Math.max(0, half - coord.y * cell)); ctx.lineTo(px, Math.min(LOUPE_PX, half + (size - 1 - coord.y) * cell)); ctx.stroke();
      }
    }
    ctx.fillStyle = '#1d140c';
    for (const s of getStarPoints(size)) {
      if (Math.abs(s.x - coord.x) <= 3 && Math.abs(s.y - coord.y) <= 3) {
        ctx.beginPath(); ctx.arc(half + (s.x - coord.x) * cell, half + (s.y - coord.y) * cell, 3.2, 0, Math.PI * 2); ctx.fill();
      }
    }

    const r = cell * 0.45;
    const drawStone = (px: number, py: number, color: PlayerColor, alpha = 1) => {
      ctx.save(); ctx.globalAlpha = alpha;
      const g = ctx.createRadialGradient(px - r * 0.3, py - r * 0.3, r * 0.1, px, py, r);
      if (color === BLACK) { g.addColorStop(0, '#5a606c'); g.addColorStop(0.45, '#1d2026'); g.addColorStop(1, '#090a0d'); }
      else { g.addColorStop(0, '#ffffff'); g.addColorStop(0.7, '#f2ecdf'); g.addColorStop(1, '#c8bfa9'); }
      ctx.fillStyle = g; ctx.beginPath(); ctx.arc(px, py, r, 0, Math.PI * 2); ctx.fill(); ctx.restore();
    };
    if (snap && snap.size === size) {
      for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) {
        const gx = coord.x + dx, gy = coord.y + dy;
        if (gx < 0 || gx >= size || gy < 0 || gy >= size) continue;
        const st = snap.board[gy * size + gx] as StoneColor;
        if (st === EMPTY) continue;
        const px = half + dx * cell, py = half + dy * cell;
        drawStone(px, py, st, 1);
        if (snap.lastMove && snap.lastMove.x === gx && snap.lastMove.y === gy) {
          ctx.strokeStyle = st === BLACK ? '#f2b857' : '#d93b2b'; ctx.lineWidth = 2;
          ctx.beginPath(); ctx.arc(px, py, r * 0.46, 0, Math.PI * 2); ctx.stroke();
        }
      }
    }
    if (this.loupeFeedback?.showGhost && this.loupeFeedback.valid) drawStone(half, half, this.loupeFeedback.color, 0.72);
    else if (this.loupeFeedback && !this.loupeFeedback.valid && this.loupeFeedback.reason !== 'OCCUPIED') {
      ctx.strokeStyle = '#d93829'; ctx.lineWidth = 3;
      ctx.beginPath(); ctx.moveTo(half - 9, half - 9); ctx.lineTo(half + 9, half + 9); ctx.moveTo(half + 9, half - 9); ctx.lineTo(half - 9, half + 9); ctx.stroke();
    }
    ctx.strokeStyle = 'rgba(255,224,138,0.9)'; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(half - 13, half); ctx.lineTo(half + 13, half); ctx.moveTo(half, half - 13); ctx.lineTo(half, half + 13); ctx.stroke();
    ctx.fillStyle = 'rgba(18,13,9,0.86)'; ctx.fillRect(half - 28, LOUPE_PX - 26, 56, 20);
    ctx.fillStyle = '#f6d695'; ctx.font = '700 12px "Pretendard", sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(coordToLabel(coord.x, coord.y, size), half, LOUPE_PX - 16);
    ctx.restore();
  }

  public dispose(): void {
    const dom = this.deps.domElement;
    dom.removeEventListener('pointermove', this.onPointerMove); dom.removeEventListener('pointerleave', this.onPointerLeave);
    dom.removeEventListener('pointerdown', this.onPointerDown); dom.removeEventListener('pointerup', this.onPointerUp);
    dom.removeEventListener('pointercancel', this.onPointerCancel); this.loupeCanvas.remove();
  }
}
