import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { BoardSize } from '../rules/types';
import type { BoardGridMetrics, GobanVisualOptions } from './types';
import type { ProceduralTextureFactory } from './ProceduralTextureFactory';

type MergePart = { geo: THREE.BufferGeometry; x?: number; y?: number; z?: number; rx?: number; ry?: number };
type V3 = [number, number, number];
type V2 = [number, number];

export function computeBoardGridMetrics(size: BoardSize): BoardGridMetrics {
  const boardWidth = 4.36, boardDepth = 4.64, slabThickness = 1.32;
  let gridSpanX = 3.78, gridSpanZ = 4.02, stoneRadius = 0.1015;
  if (size === 15) { gridSpanX = 3.66; gridSpanZ = 3.88; stoneRadius = 0.123; }
  else if (size === 13) { gridSpanX = 3.54; gridSpanZ = 3.76; stoneRadius = 0.138; }
  else if (size === 9) { gridSpanX = 3.28; gridSpanZ = 3.48; stoneRadius = 0.184; }
  const intervals = size - 1;
  return { size, boardWidth, boardDepth, slabThickness, gridSpanX, gridSpanZ, cellX: gridSpanX / intervals, cellZ: gridSpanZ / intervals, stoneRadius, stoneHeight: stoneRadius * 0.92 };
}

function mergeStatic(parts: MergePart[]): THREE.BufferGeometry {
  const normList: THREE.BufferGeometry[] = [];
  const mat = new THREE.Matrix4(), quat = new THREE.Quaternion(), euler = new THREE.Euler(), pos = new THREE.Vector3(), scl = new THREE.Vector3(1, 1, 1);
  for (const p of parts) {
    const g = p.geo.index ? p.geo.toNonIndexed() : p.geo.clone();
    if (!g.getAttribute('normal')) g.computeVertexNormals();
    if (!g.getAttribute('uv')) g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(g.getAttribute('position').count * 2), 2));
    pos.set(p.x ?? 0, p.y ?? 0, p.z ?? 0); euler.set(p.rx ?? 0, p.ry ?? 0, 0);
    g.applyMatrix4(mat.compose(pos, quat.setFromEuler(euler), scl));
    normList.push(g);
    p.geo.dispose();
  }
  const merged = mergeGeometries(normList, false);
  for (const g of normList) g.dispose();
  if (!merged) throw new Error('Failed to merge static Hanok geometries.');
  return merged;
}

/** Chamfered Kaya goban slab (~0.015 bevel) with undistorted UVs and 4 material groups (side/end/top/bottom). */
function createChamferedGobanGeometry(w: number, t: number, d: number, b = 0.015): THREE.BufferGeometry {
  const hw = w * 0.5, hd = d * 0.5, iW = hw - b, iD = hd - b, s7 = 0.7071;
  const pos: number[] = [], norm: number[] = [], uv: number[] = [];
  const geo = new THREE.BufferGeometry();
  const uT = (x: number): number => (x + hw) / w, vT = (z: number): number => 1 - (z + hd) / d;
  const quad = (p0: V3, p1: V3, p2: V3, p3: V3, n: V3, q0: V2, q1: V2, q2: V2, q3: V2): void => {
    pos.push(...p0, ...p1, ...p2, ...p0, ...p2, ...p3);
    for (let i = 0; i < 6; i++) norm.push(n[0], n[1], n[2]);
    uv.push(...q0, ...q1, ...q2, ...q0, ...q2, ...q3);
  };
  let s = 0;
  quad([hw, -b, iD], [hw, -t + b, iD], [hw, -t + b, -iD], [hw, -b, -iD], [1, 0, 0], [0, 1], [0, 0], [1, 0], [1, 1]);
  quad([-hw, -b, -iD], [-hw, -t + b, -iD], [-hw, -t + b, iD], [-hw, -b, iD], [-1, 0, 0], [0, 1], [0, 0], [1, 0], [1, 1]);
  quad([iW, 0, -iD], [iW, 0, iD], [hw, -b, iD], [hw, -b, -iD], [s7, s7, 0], [uT(iW), vT(-iD)], [uT(iW), vT(iD)], [1, vT(iD)], [1, vT(-iD)]);
  quad([-iW, 0, iD], [-iW, 0, -iD], [-hw, -b, -iD], [-hw, -b, iD], [-s7, s7, 0], [uT(-iW), vT(iD)], [uT(-iW), vT(-iD)], [0, vT(-iD)], [0, vT(iD)]);
  quad([hw, -b, -iD], [hw, -t + b, -iD], [iW, -t + b, -hd], [iW, -b, -hd], [s7, 0, -s7], [0, 1], [0, 0], [1, 0], [1, 1]);
  quad([iW, -b, hd], [iW, -t + b, hd], [hw, -t + b, iD], [hw, -b, iD], [s7, 0, s7], [0, 1], [0, 0], [1, 0], [1, 1]);
  quad([-hw, -b, iD], [-hw, -t + b, iD], [-iW, -t + b, hd], [-iW, -b, hd], [-s7, 0, s7], [0, 1], [0, 0], [1, 0], [1, 1]);
  quad([-iW, -b, -hd], [-iW, -t + b, -hd], [-hw, -t + b, -iD], [-hw, -b, -iD], [-s7, 0, -s7], [0, 1], [0, 0], [1, 0], [1, 1]);
  geo.addGroup(s, pos.length / 3 - s, 0); s = pos.length / 3;
  quad([-iW, -b, hd], [-iW, -t + b, hd], [iW, -t + b, hd], [iW, -b, hd], [0, 0, 1], [0, 1], [0, 0], [1, 0], [1, 1]);
  quad([iW, -b, -hd], [iW, -t + b, -hd], [-iW, -t + b, -hd], [-iW, -b, -hd], [0, 0, -1], [0, 1], [0, 0], [1, 0], [1, 1]);
  quad([-iW, 0, iD], [-iW, -b, hd], [iW, -b, hd], [iW, 0, iD], [0, s7, s7], [uT(-iW), vT(iD)], [uT(-iW), 0], [uT(iW), 0], [uT(iW), vT(iD)]);
  quad([iW, 0, -iD], [iW, -b, -hd], [-iW, -b, -hd], [-iW, 0, -iD], [0, s7, -s7], [uT(iW), vT(-iD)], [uT(iW), 1], [uT(-iW), 1], [uT(-iW), vT(-iD)]);
  geo.addGroup(s, pos.length / 3 - s, 1); s = pos.length / 3;
  quad([-iW, 0, -iD], [-iW, 0, iD], [iW, 0, iD], [iW, 0, -iD], [0, 1, 0], [uT(-iW), vT(-iD)], [uT(-iW), vT(iD)], [uT(iW), vT(iD)], [uT(iW), vT(-iD)]);
  geo.addGroup(s, pos.length / 3 - s, 2); s = pos.length / 3;
  quad([-iW, -t, iD], [-iW, -t, -iD], [iW, -t, -iD], [iW, -t, iD], [0, -1, 0], [0, 0], [0, 1], [1, 1], [1, 0]);
  quad([-iW, -t + b, hd], [-iW, -t, iD], [iW, -t, iD], [iW, -t + b, hd], [0, -s7, s7], [0, 1], [0, 0], [1, 0], [1, 1]);
  quad([iW, -t + b, -hd], [iW, -t, -iD], [-iW, -t, -iD], [-iW, -t + b, -hd], [0, -s7, -s7], [1, 1], [1, 0], [0, 0], [0, 1]);
  quad([hw, -t + b, iD], [iW, -t, iD], [iW, -t, -iD], [hw, -t + b, -iD], [s7, -s7, 0], [1, 0], [0, 0], [0, 1], [1, 1]);
  quad([-hw, -t + b, -iD], [-iW, -t, -iD], [-iW, -t, iD], [-hw, -t + b, iD], [-s7, -s7, 0], [0, 1], [1, 1], [1, 0], [0, 0]);
  geo.addGroup(s, pos.length / 3 - s, 3);
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(norm, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  return geo;
}

function makeParticleShader(isSteam: boolean): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: { uTime: { value: 0 } },
    vertexShader: isSteam
      ? `attribute float aPhase,aSeed;attribute vec2 aOffset;uniform float uTime;varying float vLife;void main(){float p=fract(aPhase+uTime*0.24);vLife=p;vec3 q=position+vec3(aOffset.x+sin(uTime*1.35+aSeed*6.28)*0.05*p,p*0.62,aOffset.y+cos(uTime*1.05+aSeed*9.42)*0.05*p);vec4 mv=modelViewMatrix*vec4(q,1.);gl_PointSize=clamp((130.+p*70.)/-mv.z,4.,56.);gl_Position=projectionMatrix*mv;}`
      : `attribute float aPhase,aSeed;uniform float uTime;varying float vTw;void main(){vec3 q=position+vec3(sin(uTime*0.35+aPhase*12.)*0.16,cos(uTime*0.28+aSeed*9.)*0.12,sin(uTime*0.31+aSeed*15.)*0.16);vTw=0.45+0.55*sin(uTime*1.6+aPhase*25.);vec4 mv=modelViewMatrix*vec4(q,1.);gl_PointSize=clamp(32./-mv.z,2.,14.);gl_Position=projectionMatrix*mv;}`,
    fragmentShader: isSteam
      ? `varying float vLife;void main(){float d=length(gl_PointCoord-0.5)*2.;if(d>1.)discard;gl_FragColor=vec4(1.,0.96,0.91,smoothstep(1.,0.12,d)*sin(vLife*3.14159)*0.18);}`
      : `varying float vTw;void main(){float d=length(gl_PointCoord-0.5)*2.;if(d>1.)discard;gl_FragColor=vec4(1.,0.89,0.66,smoothstep(1.,0.05,d)*vTw*0.26);}`,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
}

export class GobanAndRoomBuilder {
  public readonly root = new THREE.Group();
  public readonly ornateGroup = new THREE.Group();
  public readonly gobanTopMesh: THREE.Mesh;
  public readonly blackBowlHit: THREE.Mesh;
  public readonly whiteBowlHit: THREE.Mesh;
  public readonly blackLidMesh = new THREE.Group();
  public readonly whiteLidMesh = new THREE.Group();

  public readonly blackBowlCenter = new THREE.Vector3(3.18, -0.78, 1.35);
  public readonly whiteBowlCenter = new THREE.Vector3(-3.18, -0.78, -1.35);
  public readonly blackStoneOrigin = new THREE.Vector3(3.18, -0.47, 1.35);
  public readonly whiteStoneOrigin = new THREE.Vector3(-3.18, -0.47, -1.35);
  public readonly blackLidCenter = new THREE.Vector3(3.16, -0.705, 0.0);
  public readonly whiteLidCenter = new THREE.Vector3(-3.16, -0.705, 0.0);
  public readonly bowlRadius = 0.60;
  public readonly lidRadius = 0.54;

  private readonly textures: ProceduralTextureFactory;
  private readonly topMat: THREE.MeshPhysicalMaterial;
  private readonly paperMat: THREE.MeshStandardMaterial;
  private readonly lanternCoreMat: THREE.MeshStandardMaterial;
  private readonly steamMat: THREE.ShaderMaterial;
  private readonly dustMat: THREE.ShaderMaterial;
  private readonly geometries: THREE.BufferGeometry[] = [];
  private readonly materials: THREE.Material[] = [];
  private ornateEnabled: boolean;

  constructor(textures: ProceduralTextureFactory, initialMetrics: BoardGridMetrics, ornateEnabled = true) {
    this.textures = textures;
    this.ornateEnabled = ornateEnabled;
    this.root.add(this.ornateGroup);

    const tex = textures.getRoomTextures(), floorY = -2.1, standTopY = -0.78;
    const tGeo = <T extends THREE.BufferGeometry>(g: T): T => (this.geometries.push(g), g);
    const tMat = <T extends THREE.Material>(m: T): T => (this.materials.push(m), m);
    const addMesh = (g: THREE.BufferGeometry, m: THREE.Material, parent: THREE.Group, cs = false, rs = false): THREE.Mesh => {
      const mesh = new THREE.Mesh(tGeo(g), tMat(m)); mesh.castShadow = cs; mesh.receiveShadow = rs; parent.add(mesh); return mesh;
    };

    const maru = addMesh(new THREE.PlaneGeometry(30, 30), new THREE.MeshStandardMaterial({ map: tex.maruMap, roughness: 0.62, metalness: 0.04 }), this.root, false, true);
    maru.rotation.x = -Math.PI / 2; maru.position.y = floorY - 0.012;
    const tatami = addMesh(new THREE.BoxGeometry(9.4, 0.045, 8.2), new THREE.MeshStandardMaterial({ map: tex.tatamiMap, roughness: 0.78 }), this.root, true, true);
    tatami.position.set(0, floorY + 0.01, 0);

    const cushionGeo = tGeo(new THREE.CylinderGeometry(0.95, 1.02, 0.14, 28));
    for (const [z, map] of [[3.38, tex.blackSilkMap], [-3.38, tex.whiteSilkMap]] as const) {
      const c = new THREE.Mesh(cushionGeo, tMat(new THREE.MeshPhysicalMaterial({ map, roughness: 0.58, metalness: 0.04, sheen: 0.6, sheenRoughness: 0.45, sheenColor: 0xe5c488 })));
      c.scale.set(1.15, 1, 0.92); c.position.set(0, floorY + 0.09, z); c.castShadow = c.receiveShadow = true; this.root.add(c);
    }

    this.paperMat = tMat(new THREE.MeshStandardMaterial({ color: 0xf0dec0, emissive: 0xffcf88, emissiveIntensity: 0.14, roughness: 0.94 }));
    const paper = new THREE.Mesh(tGeo(new THREE.PlaneGeometry(13.5, 6.2)), this.paperMat);
    paper.position.set(0, 0.6, -5.6); this.root.add(paper);

    const frameParts: MergePart[] = [{ geo: new THREE.ConeGeometry(0.32, 0.22, 4), y: -initialMetrics.slabThickness + 0.09, ry: Math.PI / 4 }];
    for (let vx = -6.0; vx <= 6.01; vx += 1.5) frameParts.push({ geo: new THREE.BoxGeometry(0.06, 6.2, 0.06), x: vx, y: 0.6, z: -5.57 });
    for (let hy = -2.7; hy <= 2.71; hy += 0.9) frameParts.push({ geo: new THREE.BoxGeometry(13.5, 0.045, 0.05), y: 0.6 + hy, z: -5.57 });
    const frameWoodMat = tMat(new THREE.MeshStandardMaterial({ color: 0x382214, roughness: 0.55 }));
    this.root.add(new THREE.Mesh(tGeo(mergeStatic(frameParts)), frameWoodMat));

    this.topMat = tMat(new THREE.MeshPhysicalMaterial({ map: tex.top.map, normalMap: tex.top.normalMap, normalScale: new THREE.Vector2(0.85, 0.85), roughnessMap: tex.top.roughnessMap, aoMap: tex.top.aoMap, aoMapIntensity: 0.35, roughness: 1.0, clearcoat: 0.14, clearcoatRoughness: 0.42 }));
    const slab = new THREE.Mesh(
      tGeo(createChamferedGobanGeometry(initialMetrics.boardWidth, initialMetrics.slabThickness, initialMetrics.boardDepth)),
      [tMat(new THREE.MeshStandardMaterial({ map: tex.sideMap, roughness: 0.42, metalness: 0.02 })), tMat(new THREE.MeshStandardMaterial({ map: tex.endMap, roughness: 0.46, metalness: 0.02 })), this.topMat, tMat(new THREE.MeshStandardMaterial({ color: 0x9b6728, roughness: 0.65 }))]
    );
    slab.castShadow = slab.receiveShadow = true; this.root.add(slab);
    this.gobanTopMesh = addMesh(new THREE.PlaneGeometry(initialMetrics.boardWidth, initialMetrics.boardDepth), new THREE.MeshBasicMaterial({ visible: false }), this.root);
    this.gobanTopMesh.rotation.x = -Math.PI / 2; this.gobanTopMesh.position.y = 0.0005;

    const legProf = [[0, 0], [0.14, 0], [0.17, 0.05], [0.12, 0.12], [0.24, 0.34], [0.26, 0.5], [0.17, 0.68], [0.21, 0.75], [0.22, 0.82], [0, 0.82]].map(([x, y]) => new THREE.Vector2(x, y));
    const legOffsets: ReadonlyArray<V2> = [[-1.62, -1.74], [1.62, -1.74], [-1.62, 1.74], [1.62, 1.74]];
    addMesh(mergeStatic(legOffsets.map(([x, z]) => ({ geo: new THREE.LatheGeometry(legProf, 8), x, y: floorY + 0.03, z, ry: Math.PI / 8 }))), new THREE.MeshStandardMaterial({ map: tex.sideMap, color: 0xc5893e, roughness: 0.45 }), this.root, true, true);

    const standParts: MergePart[] = [], legH = standTopY - 0.09 - (floorY + 0.03);
    for (const [cx, cz, dz] of [[3.18, 0.68, 2.85], [-3.18, -0.25, 4.15]] as const) {
      standParts.push({ geo: new THREE.BoxGeometry(1.48, 0.09, dz), x: cx, y: standTopY - 0.045, z: cz });
      for (const sx of [-0.58, 0.58]) for (const sz of [-dz * 0.42, dz * 0.42]) standParts.push({ geo: new THREE.BoxGeometry(0.11, legH, 0.11), x: cx + sx, y: floorY + 0.03 + legH / 2, z: cz + sz });
    }
    addMesh(mergeStatic(standParts), new THREE.MeshStandardMaterial({ map: tex.maruMap, color: 0x4b2e1b, roughness: 0.76 }), this.root, true, true);

    const bowlMat = tMat(new THREE.MeshPhysicalMaterial({ map: tex.jujubeMap, roughness: 0.24, clearcoat: 0.78, clearcoatRoughness: 0.16, side: THREE.FrontSide }));
    const bowlProf = [[0, 0], [0.36, 0], [0.52, 0.1], [0.6, 0.26], [0.58, 0.44], [0.49, 0.58], [0.44, 0.6], [0.4, 0.58], [0.49, 0.42], [0.5, 0.24], [0.38, 0.11], [0, 0.08]].map(([x, y]) => new THREE.Vector2(x, y));
    const bowls = new THREE.Mesh(tGeo(mergeStatic([{ geo: new THREE.LatheGeometry(bowlProf, 36), x: 3.18, y: standTopY, z: 1.35 }, { geo: new THREE.LatheGeometry(bowlProf, 36), x: -3.18, y: standTopY, z: -1.35 }])), bowlMat);
    bowls.castShadow = bowls.receiveShadow = true; this.root.add(bowls);

    const lidProf = [[0, 0.02], [0.22, 0.02], [0.26, 0.05], [0.46, 0.11], [0.54, 0.21], [0.5, 0.22], [0.43, 0.13], [0.22, 0.07], [0, 0.065]].map(([x, y]) => new THREE.Vector2(x, y));
    const lidGeo = tGeo(new THREE.LatheGeometry(lidProf, 36));
    this.blackLidMesh.position.set(3.16, standTopY, 0); this.whiteLidMesh.position.set(-3.16, standTopY, 0);
    for (const grp of [this.blackLidMesh, this.whiteLidMesh]) { const m = new THREE.Mesh(lidGeo, bowlMat); m.castShadow = m.receiveShadow = true; grp.add(m); this.root.add(grp); }

    const hitGeo = tGeo(new THREE.SphereGeometry(0.64, 12, 10)), hitMat = tMat(new THREE.MeshBasicMaterial({ visible: false }));
    this.blackBowlHit = new THREE.Mesh(hitGeo, hitMat); this.blackBowlHit.position.set(3.18, standTopY + 0.34, 1.35); this.blackBowlHit.userData = { bowlSide: 'black' };
    this.whiteBowlHit = new THREE.Mesh(hitGeo, hitMat); this.whiteBowlHit.position.set(-3.18, standTopY + 0.34, -1.35); this.whiteBowlHit.userData = { bowlSide: 'white' };
    this.root.add(this.blackBowlHit, this.whiteBowlHit);

    const teaPos = new THREE.Vector3(-3.18, standTopY, 1.28);
    addMesh(new THREE.CylinderGeometry(0.28, 0.24, 0.035, 24), new THREE.MeshStandardMaterial({ color: 0x2b170c, roughness: 0.45 }), this.root, true).position.set(teaPos.x, teaPos.y + 0.018, teaPos.z);
    const cupProf = [[0, 0.035], [0.11, 0.035], [0.18, 0.14], [0.2, 0.28], [0.185, 0.285], [0.165, 0.15], [0, 0.06]].map(([x, y]) => new THREE.Vector2(x, y));
    addMesh(new THREE.LatheGeometry(cupProf, 28), new THREE.MeshPhysicalMaterial({ color: 0x8fa998, roughness: 0.15, clearcoat: 0.9, side: THREE.FrontSide }), this.root, true).position.copy(teaPos);
    const tea = addMesh(new THREE.CircleGeometry(0.168, 20), new THREE.MeshStandardMaterial({ color: 0x586b34, roughness: 0.48, transparent: true, opacity: 0.92 }), this.root);
    tea.rotation.x = -Math.PI / 2; tea.position.set(teaPos.x, teaPos.y + 0.22, teaPos.z);

    const steamN = 22, sPos = new Float32Array(steamN * 3), sPh = new Float32Array(steamN), sSd = new Float32Array(steamN), sOf = new Float32Array(steamN * 2);
    for (let i = 0; i < steamN; i++) {
      sPos[i * 3] = teaPos.x; sPos[i * 3 + 1] = teaPos.y + 0.25; sPos[i * 3 + 2] = teaPos.z;
      sPh[i] = i / steamN; sSd[i] = (i * 0.6180339) % 1; sOf[i * 2] = (((i * 7) % 11) / 11 - 0.5) * 0.1; sOf[i * 2 + 1] = (((i * 5) % 13) / 13 - 0.5) * 0.1;
    }
    const steamGeo = tGeo(new THREE.BufferGeometry());
    steamGeo.setAttribute('position', new THREE.BufferAttribute(sPos, 3)); steamGeo.setAttribute('aPhase', new THREE.BufferAttribute(sPh, 1));
    steamGeo.setAttribute('aSeed', new THREE.BufferAttribute(sSd, 1)); steamGeo.setAttribute('aOffset', new THREE.BufferAttribute(sOf, 2));
    this.steamMat = tMat(makeParticleShader(true)); this.root.add(new THREE.Points(steamGeo, this.steamMat));

    const brassParts: MergePart[] = [{ geo: new THREE.TorusGeometry(0.285, 0.012, 8, 28), x: teaPos.x, y: teaPos.y + 0.036, z: teaPos.z, rx: Math.PI / 2 }];
    const nacreParts: MergePart[] = [];
    for (const [cx, cz, dz] of [[3.18, 0.68, 2.85], [-3.18, -0.25, 4.15]] as const) {
      for (const sx of [-1, 1]) for (const sz of [-1, 1]) brassParts.push({ geo: new THREE.BoxGeometry(0.11, 0.095, 0.11), x: cx + sx * 0.695, y: standTopY - 0.045, z: cz + sz * (dz * 0.5 - 0.045) });
      nacreParts.push({ geo: new THREE.PlaneGeometry(1.18, dz - 0.48), x: cx, y: standTopY + 0.0012, z: cz, rx: -Math.PI / 2 });
    }
    for (const [x, z] of legOffsets) brassParts.push({ geo: new THREE.TorusGeometry(0.17, 0.014, 8, 20), x, y: floorY + 0.08, z, rx: Math.PI / 2 });
    addMesh(mergeStatic(brassParts), new THREE.MeshStandardMaterial({ color: 0xd9ad5b, metalness: 0.86, roughness: 0.24 }), this.ornateGroup);
    addMesh(mergeStatic(nacreParts), new THREE.MeshPhysicalMaterial({ map: tex.motherOfPearlMap, roughness: 0.26, metalness: 0.08, clearcoat: 0.42, clearcoatRoughness: 0.22, iridescence: 0.72, iridescenceIOR: 1.38 }), this.ornateGroup, false, true);

    const lx0 = -3.65, ly0 = floorY + 0.03, lz0 = -3.25;
    const lParts: MergePart[] = [{ geo: new THREE.BoxGeometry(0.56, 0.08, 0.56), x: lx0, y: ly0 + 0.04, z: lz0 }, { geo: new THREE.BoxGeometry(0.62, 0.07, 0.62), x: lx0, y: ly0 + 1.08, z: lz0 }];
    for (const px of [-0.23, 0.23]) for (const pz of [-0.23, 0.23]) lParts.push({ geo: new THREE.BoxGeometry(0.045, 1.06, 0.045), x: lx0 + px, y: ly0 + 0.56, z: lz0 + pz });
    const lWood = new THREE.Mesh(tGeo(mergeStatic(lParts)), frameWoodMat); lWood.castShadow = true; this.ornateGroup.add(lWood);
    this.lanternCoreMat = tMat(new THREE.MeshStandardMaterial({ color: 0xfef0d4, emissive: 0xffb662, emissiveIntensity: 0.92, roughness: 0.9 }));
    const coreMesh = new THREE.Mesh(tGeo(new THREE.BoxGeometry(0.42, 0.92, 0.42)), this.lanternCoreMat);
    coreMesh.position.set(lx0, ly0 + 0.54, lz0); this.ornateGroup.add(coreMesh);

    const moteN = 85, mPos = new Float32Array(moteN * 3), mPh = new Float32Array(moteN), mSd = new Float32Array(moteN);
    for (let i = 0; i < moteN; i++) {
      mPos[i * 3] = (((i * 37) % 97) / 97 - 0.5) * 7.8; mPos[i * 3 + 1] = -0.8 + (((i * 53) % 89) / 89) * 4.2; mPos[i * 3 + 2] = (((i * 71) % 83) / 83 - 0.5) * 7.2;
      mPh[i] = (i * 0.6180339) % 1; mSd[i] = (i * 0.381966) % 1;
    }
    const moteGeo = tGeo(new THREE.BufferGeometry());
    moteGeo.setAttribute('position', new THREE.BufferAttribute(mPos, 3)); moteGeo.setAttribute('aPhase', new THREE.BufferAttribute(mPh, 1)); moteGeo.setAttribute('aSeed', new THREE.BufferAttribute(mSd, 1));
    this.dustMat = tMat(makeParticleShader(false)); this.ornateGroup.add(new THREE.Points(moteGeo, this.dustMat));
    this.setOrnateFinish(ornateEnabled);
  }

  public setOrnateFinish(ornate: boolean): void { this.ornateEnabled = ornate; this.ornateGroup.visible = ornate; }
  public isOrnateEnabled(): boolean { return this.ornateEnabled; }
  public setLightingBrightness(brightness: number): void {
    const b = Math.max(0.5, Math.min(1.5, brightness));
    this.paperMat.emissiveIntensity = 0.14 * b;
    this.lanternCoreMat.emissiveIntensity = 0.92 * b;
  }
  public updateBoardTop(metrics: BoardGridMetrics, showCoords: boolean, visualOpts: GobanVisualOptions = {}): void {
    this.textures.updateBoardTop(metrics, showCoords, visualOpts);
    this.topMat.clearcoat = visualOpts.grainIntensity === 'soft' || visualOpts.grainIntensity === 'plain' ? 0.06 : 0.14;
    this.topMat.needsUpdate = true;
  }
  /** Zero CPU buffer uploads: updates only GPU shader uTime uniform. */
  public updateAtmosphere(elapsedSec: number): void {
    this.steamMat.uniforms.uTime.value = elapsedSec;
    if (this.ornateEnabled) this.dustMat.uniforms.uTime.value = elapsedSec;
  }
  public dispose(): void {
    for (const g of this.geometries) g.dispose();
    for (const m of this.materials) m.dispose();
    this.root.clear();
  }
}
