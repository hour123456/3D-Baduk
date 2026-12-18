import * as THREE from 'three';
import { BLACK, EMPTY, WHITE, type Coord, type MoveRecord, type PlayerColor, type StoneColor } from '../rules/types';
import type { BoardGridMetrics, SceneSuggestion, TutorialTargetHighlight } from './types';

const MAX_CELLS = 361, ATLAS_SIZE = 512, ATLAS_COLS = 20, CELL_PX = 25, MAX_ATLAS_NUM = 396;
const HINT_COLORS = [0x4be096, 0x67b6ff, 0xf2c15a];

function removeAllChildren(group: THREE.Group): void {
  while (group.children.length > 0) group.remove(group.children[0]);
}

function buildCrossXGeometry(): THREE.BufferGeometry {
  const mk = (ang: number) => { const g = new THREE.PlaneGeometry(1.15, 0.22); g.rotateX(-Math.PI / 2); g.rotateY(ang); return g; };
  const b1 = mk(Math.PI / 4), b2 = mk(-Math.PI / 4);
  const p1 = b1.getAttribute('position').array as Float32Array, p2 = b2.getAttribute('position').array as Float32Array;
  const pos = new Float32Array(p1.length + p2.length); pos.set(p1, 0); pos.set(p2, p1.length);
  const i1 = b1.getIndex()!.array, i2 = b2.getIndex()!.array, idx = new Uint16Array(i1.length + i2.length);
  idx.set(i1, 0);
  for (let i = 0; i < i2.length; i++) idx[i1.length + i] = i2[i] + p1.length / 3;
  const merged = new THREE.BufferGeometry();
  merged.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  merged.setIndex(new THREE.BufferAttribute(idx, 1));
  b1.dispose(); b2.dispose();
  return merged;
}

function createLabelAtlasTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = ATLAS_SIZE;
  const ctx = canvas.getContext('2d')!;
  ctx.clearRect(0, 0, ATLAS_SIZE, ATLAS_SIZE);
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  for (let n = 1; n <= MAX_ATLAS_NUM; n++) {
    const cx = (n % ATLAS_COLS) * CELL_PX + CELL_PX * 0.5, cy = Math.floor(n / ATLAS_COLS) * CELL_PX + CELL_PX * 0.52;
    ctx.fillStyle = '#ffffff';
    ctx.font = `700 ${n >= 100 ? 11 : n >= 10 ? 13 : 15}px "Pretendard", "Malgun Gothic", sans-serif`;
    ctx.fillText(String(n), cx, cy);
  }
  for (let i = 0; i < 3; i++) {
    const slot = MAX_ATLAS_NUM + 1 + i;
    const cx = (slot % ATLAS_COLS) * CELL_PX + CELL_PX * 0.5, cy = Math.floor(slot / ATLAS_COLS) * CELL_PX + CELL_PX * 0.5;
    ctx.fillStyle = `#${HINT_COLORS[i].toString(16).padStart(6, '0')}`;
    ctx.beginPath(); ctx.arc(cx, cy, CELL_PX * 0.44, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#0e0c0a'; ctx.font = '800 13px "Pretendard", sans-serif'; ctx.fillText(String(i + 1), cx, cy + 0.5);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace; tex.minFilter = tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false; tex.needsUpdate = true;
  return tex;
}

export class BoardOverlayLayer {
  private readonly root = new THREE.Group();
  private metrics: BoardGridMetrics;
  private readonly hoverGhostMesh: THREE.Mesh;
  private readonly hoverGhostBlackMat = new THREE.MeshPhysicalMaterial({ color: 0x16181c, roughness: 0.25, transparent: true, opacity: 0.56, depthWrite: false });
  private readonly hoverGhostWhiteMat = new THREE.MeshPhysicalMaterial({ color: 0xfaf7f0, roughness: 0.18, transparent: true, opacity: 0.62, depthWrite: false });
  private readonly hoverRingMesh: THREE.Mesh;
  private readonly hoverForbidGroup = new THREE.Group();
  private readonly pendingGroup = new THREE.Group();
  private readonly pendingGhostMesh: THREE.Mesh;
  private readonly pendingGhostMat: THREE.MeshPhysicalMaterial;
  private readonly pendingRingMesh: THREE.Mesh;
  private readonly lastMoveMarker: THREE.Mesh;
  private readonly koPointMarker: THREE.Mesh;

  private readonly territoryGeo = new THREE.BoxGeometry(1, 0.35, 1);
  private readonly territoryBlackMat = new THREE.MeshStandardMaterial({ color: 0x15171a, roughness: 0.3, transparent: true, opacity: 0.88 });
  private readonly territoryWhiteMat = new THREE.MeshStandardMaterial({ color: 0xf7f3ea, roughness: 0.2, transparent: true, opacity: 0.9 });
  private readonly territoryBlackMesh: THREE.InstancedMesh;
  private readonly territoryWhiteMesh: THREE.InstancedMesh;
  private readonly crossXGeo = buildCrossXGeometry();
  private readonly forbidMat = new THREE.MeshBasicMaterial({ color: 0xd93829, transparent: true, opacity: 0.74, side: THREE.DoubleSide });
  private readonly forbidMesh: THREE.InstancedMesh;

  private readonly atlasTex = createLabelAtlasTexture();
  private readonly labelGeo = new THREE.PlaneGeometry(1, 1);
  private readonly labelMat: THREE.ShaderMaterial;
  private readonly labelMesh: THREE.InstancedMesh;
  private readonly labelUvAttr: THREE.InstancedBufferAttribute;
  private readonly labelTintAttr: THREE.InstancedBufferAttribute;
  private cachedMoveEntries = 0;

  private readonly hintRingGeo = new THREE.RingGeometry(0.74, 0.98, 28);
  private readonly hintRingMat = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.9, side: THREE.DoubleSide, depthTest: false });
  private readonly hintRingMesh: THREE.InstancedMesh;
  private cachedHints: ReadonlyArray<SceneSuggestion> = [];

  private readonly winGroup = new THREE.Group();
  private winBeamGeo: THREE.CylinderGeometry | null = null;
  private readonly winMat = new THREE.MeshBasicMaterial({ color: 0xffd66e, transparent: true, opacity: 0.92, depthTest: false });
  private readonly winRingGeo = new THREE.RingGeometry(0.98, 1.24, 32);
  private readonly tutorialGroup = new THREE.Group();
  private readonly tutRingGeo = new THREE.RingGeometry(0.72, 1.04, 32);
  private readonly tutDotGeo = new THREE.CircleGeometry(0.28, 24);
  private readonly tutTargetMat = new THREE.MeshBasicMaterial({ color: 0x4be096, transparent: true, opacity: 0.92, side: THREE.DoubleSide, depthTest: false });
  private readonly tutWarnMat = new THREE.MeshBasicMaterial({ color: 0xe64833, transparent: true, opacity: 0.9, side: THREE.DoubleSide, depthTest: false });
  private readonly tutInfoMat = new THREE.MeshBasicMaterial({ color: 0x67b6ff, transparent: true, opacity: 0.92, side: THREE.DoubleSide, depthTest: false });

  private readonly tmpMat = new THREE.Matrix4(); private readonly tmpPos = new THREE.Vector3();
  private readonly tmpQuat = new THREE.Quaternion(); private readonly tmpScale = new THREE.Vector3();
  private readonly tmpColor = new THREE.Color();
  private readonly diagQuat = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 4);
  private readonly sharedGeos: THREE.BufferGeometry[] = []; private readonly sharedMats: THREE.Material[] = [];

  constructor(scene: THREE.Scene, metrics: BoardGridMetrics, stoneGeo: THREE.BufferGeometry) {
    this.metrics = metrics; this.root.name = 'board_overlay_layer'; scene.add(this.root);
    this.hoverGhostMesh = new THREE.Mesh(stoneGeo, this.hoverGhostBlackMat); this.hoverGhostMesh.visible = false;

    const flatRing = (iR: number, oR: number, seg: number, mat: THREE.MeshBasicMaterial, rotY = 0) => {
      const g = new THREE.RingGeometry(iR, oR, seg); g.rotateX(-Math.PI / 2); if (rotY) g.rotateY(rotY);
      this.sharedGeos.push(g); this.sharedMats.push(mat); return new THREE.Mesh(g, mat);
    };
    this.hoverRingMesh = flatRing(0.86, 1.04, 32, new THREE.MeshBasicMaterial({ color: 0xf4cf86, side: THREE.DoubleSide, transparent: true, opacity: 0.65 }));
    this.hoverRingMesh.visible = false;
    const hForbRing = new THREE.RingGeometry(0.72, 0.9, 28); hForbRing.rotateX(-Math.PI / 2); this.sharedGeos.push(hForbRing);
    this.hoverForbidGroup.add(new THREE.Mesh(this.crossXGeo, this.forbidMat), new THREE.Mesh(hForbRing, this.forbidMat));
    this.hoverForbidGroup.visible = false;

    this.pendingGhostMat = this.hoverGhostBlackMat.clone(); this.pendingGhostMat.opacity = 0.78;
    this.pendingGhostMesh = new THREE.Mesh(stoneGeo, this.pendingGhostMat);
    this.pendingRingMesh = flatRing(0.92, 1.18, 36, new THREE.MeshBasicMaterial({ color: 0xffd268, side: THREE.DoubleSide, transparent: true, opacity: 0.94, depthTest: false }));
    this.pendingRingMesh.renderOrder = 11;
    this.pendingGroup.add(this.pendingGhostMesh, this.pendingRingMesh); this.pendingGroup.visible = false;

    this.lastMoveMarker = flatRing(0.32, 0.5, 32, new THREE.MeshBasicMaterial({ color: 0xe64833, side: THREE.DoubleSide, depthTest: false }));
    this.lastMoveMarker.renderOrder = 10; this.lastMoveMarker.visible = false;
    this.koPointMarker = flatRing(0.42, 0.58, 4, new THREE.MeshBasicMaterial({ color: 0xd94e34, side: THREE.DoubleSide, transparent: true, opacity: 0.78 }), Math.PI / 4);
    this.koPointMarker.visible = false;

    const mkInst = (g: THREE.BufferGeometry, m: THREE.Material, cap: number, ro = 0) => {
      const mesh = new THREE.InstancedMesh(g, m, cap); mesh.count = 0; mesh.frustumCulled = false; if (ro) mesh.renderOrder = ro; return mesh;
    };
    this.territoryBlackMesh = mkInst(this.territoryGeo, this.territoryBlackMat, MAX_CELLS);
    this.territoryWhiteMesh = mkInst(this.territoryGeo, this.territoryWhiteMat, MAX_CELLS);
    this.forbidMesh = mkInst(this.crossXGeo, this.forbidMat, MAX_CELLS);

    this.labelGeo.rotateX(-Math.PI / 2);
    this.labelUvAttr = new THREE.InstancedBufferAttribute(new Float32Array((MAX_CELLS + 3) * 4), 4);
    this.labelTintAttr = new THREE.InstancedBufferAttribute(new Float32Array((MAX_CELLS + 3) * 3), 3);
    this.labelGeo.setAttribute('aUvRect', this.labelUvAttr); this.labelGeo.setAttribute('aTint', this.labelTintAttr);
    this.labelMat = new THREE.ShaderMaterial({
      transparent: true, depthTest: false, uniforms: { uAtlas: { value: this.atlasTex } },
      vertexShader: 'attribute vec4 aUvRect; attribute vec3 aTint; varying vec2 vUv; varying vec3 vTint; void main(){ vUv=aUvRect.xy+uv*aUvRect.zw; vTint=aTint; gl_Position=projectionMatrix*modelViewMatrix*instanceMatrix*vec4(position,1.0); }',
      fragmentShader: 'uniform sampler2D uAtlas; varying vec2 vUv; varying vec3 vTint; void main(){ vec4 t=texture2D(uAtlas,vUv); if(t.a<0.04) discard; gl_FragColor=vec4(t.rgb*vTint,t.a); }',
    });
    this.labelMesh = mkInst(this.labelGeo, this.labelMat, MAX_CELLS + 3, 12);

    this.hintRingGeo.rotateX(-Math.PI / 2); this.winRingGeo.rotateX(-Math.PI / 2);
    this.tutRingGeo.rotateX(-Math.PI / 2); this.tutDotGeo.rotateX(-Math.PI / 2);
    this.hintRingMesh = mkInst(this.hintRingGeo, this.hintRingMat, 3, 13);

    this.root.add(
      this.hoverGhostMesh, this.hoverRingMesh, this.hoverForbidGroup, this.pendingGroup,
      this.lastMoveMarker, this.koPointMarker, this.territoryBlackMesh, this.territoryWhiteMesh,
      this.forbidMesh, this.labelMesh, this.hintRingMesh, this.winGroup, this.tutorialGroup
    );
  }

  public setMetrics(metrics: BoardGridMetrics): void { this.metrics = metrics; }
  private cellPos(x: number, y: number): [number, number, number] {
    return [-this.metrics.gridSpanX / 2 + x * this.metrics.cellX, this.metrics.stoneRadius * 0.44, -this.metrics.gridSpanZ / 2 + y * this.metrics.cellZ];
  }

  public setHoverState(coord: Coord | null, valid: boolean, showGhost: boolean, color: PlayerColor, reason?: string): void {
    if (!coord) { this.clearHover(); return; }
    const [wx, wy, wz] = this.cellPos(coord.x, coord.y), r = this.metrics.stoneRadius;
    if (showGhost && valid) {
      this.hoverGhostMesh.material = color === BLACK ? this.hoverGhostBlackMat : this.hoverGhostWhiteMat;
      this.hoverGhostMesh.scale.setScalar(r); this.hoverGhostMesh.position.set(wx, wy + 0.035, wz); this.hoverGhostMesh.visible = true;
      this.hoverRingMesh.scale.setScalar(r); this.hoverRingMesh.position.set(wx, 0.003, wz); this.hoverRingMesh.visible = true;
      this.hoverForbidGroup.visible = false;
    } else if (!valid && reason && reason !== 'OCCUPIED' && reason !== 'GAME_NOT_ACTIVE') {
      this.hoverGhostMesh.visible = this.hoverRingMesh.visible = false;
      this.hoverForbidGroup.scale.setScalar(r); this.hoverForbidGroup.position.set(wx, 0.005, wz); this.hoverForbidGroup.visible = true;
    } else {
      this.hoverGhostMesh.visible = this.hoverForbidGroup.visible = false; this.hoverRingMesh.visible = valid;
      if (valid) { this.hoverRingMesh.scale.setScalar(r * 1.08); this.hoverRingMesh.position.set(wx, 0.005, wz); }
    }
  }

  public clearHover(): void { this.hoverGhostMesh.visible = this.hoverRingMesh.visible = this.hoverForbidGroup.visible = false; }

  public setPendingMove(coord: Coord | null, color: PlayerColor = BLACK): void {
    if (!coord) { this.pendingGroup.visible = false; return; }
    const [wx, wy, wz] = this.cellPos(coord.x, coord.y);
    this.pendingGhostMat.color.setHex(color === BLACK ? 0x16181c : 0xfaf7f0);
    this.pendingGhostMesh.scale.setScalar(this.metrics.stoneRadius); this.pendingGhostMesh.position.set(wx, wy + 0.035, wz);
    this.pendingRingMesh.scale.setScalar(this.metrics.stoneRadius); this.pendingRingMesh.position.set(wx, 0.008, wz);
    this.pendingGroup.visible = true;
  }

  public updatePulse(elapsed: number): boolean {
    if (!this.pendingGroup.visible) return false;
    this.pendingRingMesh.scale.setScalar(this.metrics.stoneRadius * (1 + Math.sin(elapsed * 5.2) * 0.06));
    return true;
  }

  public updateMarkers(lastMove: Coord | null, lastColor: PlayerColor | null, koPoint: Coord | null): void {
    if (lastMove && lastColor) {
      const [wx, wy, wz] = this.cellPos(lastMove.x, lastMove.y);
      this.lastMoveMarker.position.set(wx, wy + this.metrics.stoneRadius * 0.47, wz);
      this.lastMoveMarker.scale.setScalar(this.metrics.stoneRadius);
      (this.lastMoveMarker.material as THREE.MeshBasicMaterial).color.setHex(lastColor === BLACK ? 0xf2b857 : 0xd93b2b);
      this.lastMoveMarker.visible = true;
    } else this.lastMoveMarker.visible = false;
    if (koPoint) {
      const [wx, , wz] = this.cellPos(koPoint.x, koPoint.y);
      this.koPointMarker.position.set(wx, 0.004, wz); this.koPointMarker.scale.setScalar(this.metrics.stoneRadius); this.koPointMarker.visible = true;
    } else this.koPointMarker.visible = false;
  }

  public renderPersistentForbiddenPoints(points: ReadonlyArray<Coord>): void {
    const n = Math.min(MAX_CELLS, points.length);
    for (let i = 0; i < n; i++) {
      const [wx, , wz] = this.cellPos(points[i].x, points[i].y);
      this.forbidMesh.setMatrixAt(i, this.tmpMat.compose(this.tmpPos.set(wx, 0.004, wz), this.tmpQuat.identity(), this.tmpScale.setScalar(this.metrics.stoneRadius)));
    }
    this.forbidMesh.count = n; this.forbidMesh.instanceMatrix.needsUpdate = true;
  }

  public renderTerritoryMap(territoryMap: Int8Array | null): void {
    if (!territoryMap) { this.clearTerritoryMarkers(); return; }
    const size = this.metrics.size, w = this.metrics.stoneRadius * 0.56;
    this.tmpScale.set(w, w, w);
    let nb = 0, nw = 0;
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      const owner = territoryMap[y * size + x];
      if (owner !== BLACK && owner !== WHITE) continue;
      const [wx, , wz] = this.cellPos(x, y);
      this.tmpMat.compose(this.tmpPos.set(wx, w * 0.18, wz), this.diagQuat, this.tmpScale);
      if (owner === BLACK && nb < MAX_CELLS) this.territoryBlackMesh.setMatrixAt(nb++, this.tmpMat);
      else if (owner === WHITE && nw < MAX_CELLS) this.territoryWhiteMesh.setMatrixAt(nw++, this.tmpMat);
    }
    this.territoryBlackMesh.count = nb; this.territoryWhiteMesh.count = nw;
    this.territoryBlackMesh.instanceMatrix.needsUpdate = this.territoryWhiteMesh.instanceMatrix.needsUpdate = true;
  }

  public clearTerritoryMarkers(): void { this.territoryBlackMesh.count = this.territoryWhiteMesh.count = 0; }

  private setAtlasInstance(index: number, slot: number, wx: number, wy: number, wz: number, scale: number, hex: number): void {
    this.labelMesh.setMatrixAt(index, this.tmpMat.compose(this.tmpPos.set(wx, wy, wz), this.tmpQuat.identity(), this.tmpScale.setScalar(scale)));
    const uv = this.labelUvAttr.array as Float32Array, tint = this.labelTintAttr.array as Float32Array;
    const span = CELL_PX / ATLAS_SIZE;
    uv[index * 4] = (slot % ATLAS_COLS) * span; uv[index * 4 + 1] = 1 - (Math.floor(slot / ATLAS_COLS) + 1) * span;
    uv[index * 4 + 2] = uv[index * 4 + 3] = span;
    this.tmpColor.setHex(hex); tint[index * 3] = this.tmpColor.r; tint[index * 3 + 1] = this.tmpColor.g; tint[index * 3 + 2] = this.tmpColor.b;
  }

  private commitHintTail(): void {
    const count = Math.min(3, this.cachedHints.length), r = this.metrics.stoneRadius;
    for (let i = 0; i < count; i++) {
      const [wx, , wz] = this.cellPos(this.cachedHints[i].coord.x, this.cachedHints[i].coord.y);
      this.hintRingMesh.setMatrixAt(i, this.tmpMat.compose(this.tmpPos.set(wx, 0.009, wz), this.tmpQuat.identity(), this.tmpScale.setScalar(r)));
      this.hintRingMesh.setColorAt(i, this.tmpColor.setHex(HINT_COLORS[i] ?? 0x67b6ff));
      this.setAtlasInstance(this.cachedMoveEntries + i, MAX_ATLAS_NUM + 1 + i, wx, 0.012, wz, r * 1.4, 0xffffff);
    }
    this.hintRingMesh.count = count; this.hintRingMesh.instanceMatrix.needsUpdate = true;
    if (this.hintRingMesh.instanceColor) this.hintRingMesh.instanceColor.needsUpdate = true;
    this.labelMesh.count = this.cachedMoveEntries + count;
    this.labelMesh.instanceMatrix.needsUpdate = this.labelUvAttr.needsUpdate = this.labelTintAttr.needsUpdate = true;
  }

  public renderMoveNumbers(history: ReadonlyArray<MoveRecord>, upToMoveCount: number, currentBoard: Uint8Array): void {
    const size = this.metrics.size, latest = new Int16Array(size * size), limit = Math.min(upToMoveCount, history.length);
    for (let i = 0; i < limit; i++) { const c = history[i].coord; if (c) latest[c.y * size + c.x] = history[i].moveNumber; }
    let idx = 0; const s = this.metrics.stoneRadius * 1.48;
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      const cell = y * size + x, st = currentBoard[cell] as StoneColor, num = latest[cell];
      if (st === EMPTY || num <= 0 || idx >= MAX_CELLS) continue;
      const [wx, wy, wz] = this.cellPos(x, y);
      this.setAtlasInstance(idx++, num <= MAX_ATLAS_NUM ? num : ((num - 1) % MAX_ATLAS_NUM) + 1, wx, wy + this.metrics.stoneRadius * 0.48, wz, s, num === limit ? 0xff6a4d : st === BLACK ? 0xf5efe4 : 0x181410);
    }
    this.cachedMoveEntries = idx; this.commitHintTail();
  }

  public clearMoveNumbers(): void { this.cachedMoveEntries = 0; this.commitHintTail(); }
  public renderHintSuggestions(hints: ReadonlyArray<SceneSuggestion>): void { this.cachedHints = hints.slice(0, 3); this.commitHintTail(); }

  public renderOmokWinningLine(line: ReadonlyArray<Coord> | null): void {
    removeAllChildren(this.winGroup);
    if (this.winBeamGeo) { this.winBeamGeo.dispose(); this.winBeamGeo = null; }
    if (!line || line.length < 2) return;
    const [x0, y0, z0] = this.cellPos(line[0].x, line[0].y), [x1, , z1] = this.cellPos(line[line.length - 1].x, line[line.length - 1].y);
    const r = this.metrics.stoneRadius, start = new THREE.Vector3(x0, y0 + r * 0.5, z0), end = new THREE.Vector3(x1, y0 + r * 0.5, z1);
    const dir = new THREE.Vector3().subVectors(end, start);
    this.winBeamGeo = new THREE.CylinderGeometry(r * 0.16, r * 0.16, dir.length(), 12);
    const beam = new THREE.Mesh(this.winBeamGeo, this.winMat);
    beam.position.copy(start).addScaledVector(dir, 0.5); beam.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize()); beam.renderOrder = 15;
    this.winGroup.add(beam);
    for (const pt of line) {
      const [wx, , wz] = this.cellPos(pt.x, pt.y), m = new THREE.Mesh(this.winRingGeo, this.winMat);
      m.scale.setScalar(r); m.position.set(wx, 0.008, wz); m.renderOrder = 14; this.winGroup.add(m);
    }
  }

  public renderTutorialTargets(targets: ReadonlyArray<TutorialTargetHighlight>): void {
    removeAllChildren(this.tutorialGroup);
    const r = this.metrics.stoneRadius;
    for (const t of targets) {
      const [wx, , wz] = this.cellPos(t.x, t.y);
      if (t.kind === 'warning') {
        const m = new THREE.Mesh(this.crossXGeo, this.tutWarnMat); m.scale.setScalar(r); m.position.set(wx, 0.011, wz); m.renderOrder = 15;
        this.tutorialGroup.add(m);
      } else {
        const mat = t.kind === 'target' ? this.tutTargetMat : this.tutInfoMat;
        const outer = new THREE.Mesh(this.tutRingGeo, mat); outer.scale.setScalar(r); outer.position.set(wx, 0.011, wz); outer.renderOrder = 15;
        const dot = new THREE.Mesh(this.tutDotGeo, mat); dot.scale.setScalar(r); dot.position.set(wx, 0.012, wz); dot.renderOrder = 15;
        this.tutorialGroup.add(outer, dot);
      }
    }
  }

  public clearTutorialTargets(): void { removeAllChildren(this.tutorialGroup); }

  public dispose(): void {
    removeAllChildren(this.winGroup); removeAllChildren(this.tutorialGroup); removeAllChildren(this.hoverForbidGroup);
    this.root.parent?.remove(this.root);
    if (this.winBeamGeo) this.winBeamGeo.dispose();
    for (const g of this.sharedGeos) g.dispose();
    for (const m of this.sharedMats) m.dispose();
    this.territoryGeo.dispose(); this.territoryBlackMat.dispose(); this.territoryWhiteMat.dispose();
    this.crossXGeo.dispose(); this.forbidMat.dispose(); this.labelGeo.dispose(); this.labelMat.dispose(); this.atlasTex.dispose();
    this.hintRingGeo.dispose(); this.hintRingMat.dispose(); this.winRingGeo.dispose(); this.winMat.dispose();
    this.tutRingGeo.dispose(); this.tutDotGeo.dispose(); this.tutTargetMat.dispose(); this.tutWarnMat.dispose(); this.tutInfoMat.dispose();
    this.hoverGhostBlackMat.dispose(); this.hoverGhostWhiteMat.dispose(); this.pendingGhostMat.dispose();
  }
}
