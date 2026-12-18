import * as THREE from 'three';
import type { VisualQuality } from './types';

export type StonePoolKey =
  | 'liveBlack' | 'liveWhite' | 'deadBlack' | 'deadWhite'
  | 'bowlBlack' | 'bowlWhite' | 'lidBlack' | 'lidWhite';

export interface StoneTexturesInput {
  slateMap?: THREE.Texture | null;
  slateNormalMap?: THREE.Texture | null;
  shellMap?: THREE.Texture | null;
  shellNormalMap?: THREE.Texture | null;
}

export interface RippleSlotState {
  active: boolean; x: number; z: number; scale: number; opacity: number; isBlack: boolean;
}

const MAX_BOARD = 361;
const MAX_BOWL = 36;
const MAX_LID = 45;
const RIPPLE_POOL_SIZE = 4;

/** 30x15 biconvex 36-go lens geometry (~840 tris vs 1,920 legacy). */
export function createBiconvexStoneGeometry(): THREE.BufferGeometry {
  const profile: THREE.Vector2[] = [];
  for (let i = 0; i <= 15; i++) {
    const angle = (i / 15 - 0.5) * Math.PI;
    profile.push(new THREE.Vector2(Math.max(0, Math.cos(angle)), Math.sin(angle) * 0.46 * (0.88 + 0.12 * Math.cos(angle * 0.6))));
  }
  const geo = new THREE.LatheGeometry(profile, 30);
  geo.computeVertexNormals();
  return geo;
}

function attachStoneSeedVariation(mat: THREE.MeshPhysicalMaterial, isBlack: boolean): void {
  mat.customProgramCacheKey = () => (isBlack ? 'sudam_stone_slate_v6' : 'sudam_stone_shell_v6');
  mat.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aSeed;\nvarying float vStoneSeed;\nvarying vec3 vStoneLocalPos;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvStoneSeed = aSeed;\nvStoneLocalPos = position;');
    const snippet = isBlack
      ? 'float g = sin(vStoneLocalPos.x*16.0+vStoneSeed*43.0)*sin(vStoneLocalPos.z*19.0+vStoneSeed*27.0); diffuseColor.rgb *= 0.94+0.08*fract(vStoneSeed*7.31)+g*0.025;'
      : 'float bp = vStoneLocalPos.x*14.0+vStoneLocalPos.z*4.5+vStoneSeed*25.13; float st = 0.972+0.028*sin(bp)*sin(bp*0.37+vStoneSeed*9.0); diffuseColor.rgb *= st*mix(vec3(0.985,0.982,0.975),vec3(1.01,0.992,0.962),fract(vStoneSeed*13.73));';
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vStoneSeed;\nvarying vec3 vStoneLocalPos;')
      .replace('#include <color_fragment>', `#include <color_fragment>\n${snippet}`);
  };
}

function createInstancedGeometry(base: THREE.BufferGeometry, capacity: number, seedOffset: number): THREE.BufferGeometry {
  const geo = new THREE.BufferGeometry();
  for (const attr of ['position', 'normal', 'uv'] as const) {
    const a = base.getAttribute(attr);
    if (a) geo.setAttribute(attr, a);
  }
  const index = base.getIndex();
  if (index) geo.setIndex(index);
  const seeds = new Float32Array(capacity);
  let state = (0x9e3779b9 + seedOffset * 7919) >>> 0;
  for (let i = 0; i < capacity; i++) {
    state = (Math.imul(state ^ (state >>> 15), 2246822519) + 3266489917) >>> 0;
    seeds[i] = (state >>> 0) / 4294967296;
  }
  geo.setAttribute('aSeed', new THREE.InstancedBufferAttribute(seeds, 1));
  return geo;
}

function createContactAoMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, blending: THREE.MultiplyBlending,
    polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1,
    vertexShader: `attribute vec2 aAoParams; varying vec2 vUv; varying vec2 vAoParams;
      void main(){ vUv=uv; vAoParams=aAoParams; gl_Position=projectionMatrix*modelViewMatrix*instanceMatrix*vec4(position,1.0); }`,
    fragmentShader: `varying vec2 vUv; varying vec2 vAoParams;
      void main(){ float d=length(vUv*2.0-1.0); float t=mix(1.0,0.86,vAoParams.y);
      float f=smoothstep(t,0.16,d); float k=clamp(vAoParams.x,0.0,1.0)*0.60*f*f;
      gl_FragColor=vec4(mix(vec3(1.0),vec3(0.32,0.23,0.16),k),1.0); }`,
  });
}

/** Instanced renderer for live/dead board stones, bowl/lid pools, 2.02*R MultiplyBlending AO, and 4 ripples. */
export class InstancedStoneRenderer {
  public readonly baseStoneGeo: THREE.BufferGeometry;
  public readonly blackMat: THREE.MeshPhysicalMaterial;
  public readonly whiteMat: THREE.MeshPhysicalMaterial;
  private readonly deadBlackMat: THREE.MeshPhysicalMaterial;
  private readonly deadWhiteMat: THREE.MeshPhysicalMaterial;
  private readonly aoGeo: THREE.PlaneGeometry;
  private readonly aoMat: THREE.ShaderMaterial;
  private readonly aoAttr: THREE.InstancedBufferAttribute;
  private readonly rippleGeo: THREE.RingGeometry;
  private readonly rippleMeshes: THREE.Mesh[] = [];
  private readonly group = new THREE.Group();
  private readonly pools: Record<StonePoolKey, THREE.InstancedMesh>;
  private readonly poolGeos: THREE.BufferGeometry[] = [];
  private readonly aoMesh: THREE.InstancedMesh;
  private activeBoardStoneCount = 0;

  constructor(parent: THREE.Group, textures?: StoneTexturesInput) {
    this.group.name = 'instanced_stones_root';
    parent.add(this.group);
    this.baseStoneGeo = createBiconvexStoneGeometry();

    this.blackMat = new THREE.MeshPhysicalMaterial({
      color: 0x17191d, map: textures?.slateMap ?? null, normalMap: textures?.slateNormalMap ?? null,
      normalScale: new THREE.Vector2(0.18, 0.18), roughness: 0.28, metalness: 0.03,
      clearcoat: 0.26, clearcoatRoughness: 0.26, sheen: 0.14, sheenRoughness: 0.42, sheenColor: new THREE.Color(0xcfd7e6),
    });
    attachStoneSeedVariation(this.blackMat, true);

    this.whiteMat = new THREE.MeshPhysicalMaterial({
      color: 0xf9f6ef, map: textures?.shellMap ?? null, normalMap: textures?.shellNormalMap ?? null,
      normalScale: new THREE.Vector2(0.14, 0.14), roughness: 0.15, metalness: 0.02,
      clearcoat: 0.65, clearcoatRoughness: 0.11, iridescence: 0.16, iridescenceIOR: 1.36,
      sheen: 0.22, sheenRoughness: 0.28, sheenColor: new THREE.Color(0xfff4df),
    });
    attachStoneSeedVariation(this.whiteMat, false);

    this.deadBlackMat = this.blackMat.clone();
    this.deadBlackMat.transparent = true; this.deadBlackMat.opacity = 0.36; this.deadBlackMat.depthWrite = false;
    attachStoneSeedVariation(this.deadBlackMat, true);

    this.deadWhiteMat = this.whiteMat.clone();
    this.deadWhiteMat.transparent = true; this.deadWhiteMat.opacity = 0.4; this.deadWhiteMat.depthWrite = false;
    attachStoneSeedVariation(this.deadWhiteMat, false);

    const makePool = (name: string, mat: THREE.Material, cap: number, castShadow: boolean, seedOff: number) => {
      const geo = createInstancedGeometry(this.baseStoneGeo, cap, seedOff);
      this.poolGeos.push(geo);
      const m = new THREE.InstancedMesh(geo, mat, cap);
      m.name = name; m.count = 0; m.castShadow = castShadow; m.receiveShadow = true; m.frustumCulled = false;
      this.group.add(m);
      return m;
    };

    this.pools = {
      liveBlack: makePool('stones_live_black', this.blackMat, MAX_BOARD, true, 1),
      liveWhite: makePool('stones_live_white', this.whiteMat, MAX_BOARD, true, 2),
      deadBlack: makePool('stones_dead_black', this.deadBlackMat, MAX_BOARD, false, 3),
      deadWhite: makePool('stones_dead_white', this.deadWhiteMat, MAX_BOARD, false, 4),
      bowlBlack: makePool('stones_bowl_black', this.blackMat, MAX_BOWL, true, 5),
      bowlWhite: makePool('stones_bowl_white', this.whiteMat, MAX_BOWL, true, 6),
      lidBlack: makePool('stones_lid_black', this.blackMat, MAX_LID, true, 7),
      lidWhite: makePool('stones_lid_white', this.whiteMat, MAX_LID, true, 8),
    };

    this.aoGeo = new THREE.PlaneGeometry(2.02, 2.02);
    this.aoGeo.rotateX(-Math.PI / 2);
    this.aoAttr = new THREE.InstancedBufferAttribute(new Float32Array(MAX_BOARD * 2), 2);
    this.aoGeo.setAttribute('aAoParams', this.aoAttr);
    this.aoMat = createContactAoMaterial();
    this.aoMesh = new THREE.InstancedMesh(this.aoGeo, this.aoMat, MAX_BOARD);
    this.aoMesh.name = 'stones_contact_ao'; this.aoMesh.count = 0; this.aoMesh.frustumCulled = false; this.aoMesh.renderOrder = 1;
    this.group.add(this.aoMesh);

    this.rippleGeo = new THREE.RingGeometry(0.92, 1.14, 32);
    this.rippleGeo.rotateX(-Math.PI / 2);
    for (let i = 0; i < RIPPLE_POOL_SIZE; i++) {
      const m = new THREE.Mesh(this.rippleGeo, new THREE.MeshBasicMaterial({ color: 0xffe4b8, transparent: true, opacity: 0, depthWrite: false }));
      m.visible = false; m.renderOrder = 2;
      this.group.add(m); this.rippleMeshes.push(m);
    }
  }

  public setStoneTextures(textures: StoneTexturesInput): void {
    const apply = (mat: THREE.MeshPhysicalMaterial, map?: THREE.Texture | null, norm?: THREE.Texture | null) => {
      if (map !== undefined) mat.map = map;
      if (norm !== undefined) mat.normalMap = norm;
      mat.needsUpdate = true;
    };
    apply(this.blackMat, textures.slateMap, textures.slateNormalMap);
    apply(this.deadBlackMat, textures.slateMap, textures.slateNormalMap);
    apply(this.whiteMat, textures.shellMap, textures.shellNormalMap);
    apply(this.deadWhiteMat, textures.shellMap, textures.shellNormalMap);
  }

  public applyVisualQuality(quality: VisualQuality, maxAnisotropy: number): void {
    const aniso = Math.max(1, Math.min(16, maxAnisotropy));
    for (const tex of [this.blackMat.map, this.whiteMat.map, this.blackMat.normalMap, this.whiteMat.normalMap]) {
      if (tex) { tex.anisotropy = aniso; tex.needsUpdate = true; }
    }
    const [wIr, wSh, wCc, bSh, bCc] =
      quality === 'ultra' ? [0.28, 0.30, 0.78, 0.20, 0.34]
        : quality === 'high' ? [0.14, 0.18, 0.65, 0.12, 0.26] : [0, 0, 0.42, 0, 0.20];
    this.whiteMat.iridescence = wIr; this.whiteMat.sheen = wSh; this.whiteMat.clearcoat = wCc;
    this.blackMat.sheen = bSh; this.blackMat.clearcoat = bCc;
    this.deadWhiteMat.iridescence = wIr; this.deadWhiteMat.clearcoat = wCc; this.deadBlackMat.clearcoat = bCc;
    this.whiteMat.needsUpdate = this.blackMat.needsUpdate = this.deadWhiteMat.needsUpdate = this.deadBlackMat.needsUpdate = true;
  }

  public setPoolMatrix(key: StonePoolKey, index: number, matrix: THREE.Matrix4): void {
    const pool = this.pools[key];
    if (index < pool.instanceMatrix.count) pool.setMatrixAt(index, matrix);
  }

  public setPoolCount(key: StonePoolKey, count: number): void {
    const pool = this.pools[key];
    pool.count = Math.max(0, Math.min(pool.instanceMatrix.count, count));
    pool.instanceMatrix.needsUpdate = true;
  }

  public setAoInstance(index: number, matrix: THREE.Matrix4, strength: number, tightness: number): void {
    if (index >= MAX_BOARD) return;
    this.aoMesh.setMatrixAt(index, matrix);
    const arr = this.aoAttr.array as Float32Array;
    arr[index * 2] = strength; arr[index * 2 + 1] = tightness;
  }

  public commitAoCount(count: number): void {
    const c = Math.max(0, Math.min(MAX_BOARD, count));
    this.aoMesh.count = c; this.aoMesh.instanceMatrix.needsUpdate = true; this.aoAttr.needsUpdate = true;
    this.activeBoardStoneCount = c;
  }

  public updateRipples(slots: ReadonlyArray<RippleSlotState>): void {
    for (let i = 0; i < RIPPLE_POOL_SIZE; i++) {
      const m = this.rippleMeshes[i], s = slots[i];
      if (!s || !s.active || s.opacity <= 0.004) { m.visible = false; continue; }
      m.visible = true; m.position.set(s.x, 0.0032, s.z); m.scale.setScalar(s.scale);
      const mat = m.material as THREE.MeshBasicMaterial;
      mat.color.setHex(s.isBlack ? 0xffe4b8 : 0xfff5de); mat.opacity = s.opacity;
    }
  }

  public getActiveStoneCount(): number { return this.activeBoardStoneCount; }

  public dispose(): void {
    this.group.parent?.remove(this.group);
    for (const g of this.poolGeos) g.dispose();
    this.baseStoneGeo.dispose(); this.aoGeo.dispose(); this.aoMat.dispose(); this.rippleGeo.dispose();
    for (const r of this.rippleMeshes) (r.material as THREE.Material).dispose();
    this.blackMat.dispose(); this.whiteMat.dispose(); this.deadBlackMat.dispose(); this.deadWhiteMat.dispose();
  }
}
