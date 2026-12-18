import * as THREE from 'three';
import { getStarPoints } from '../rules/topology';
import type {
  BoardGrainIntensity, BoardGridMetrics, GobanVisualOptions, GridLineContrast,
  TextureTierConfig, TextureWorkerKind, VisualQuality,
} from './types';

type WorkerGenKind = TextureWorkerKind | 'slate_stone' | 'clamshell_stone';
interface WorkerResponseMsg { id: number; kind: WorkerGenKind; width: number; height: number; pixels: Uint8ClampedArray; }

export interface GobanTopTextures {
  map: THREE.CanvasTexture;
  normalMap: THREE.CanvasTexture;
  roughnessMap: THREE.CanvasTexture;
  aoMap: THREE.CanvasTexture;
}
export interface RoomTextureBundle {
  top: GobanTopTextures;
  sideMap: THREE.CanvasTexture;
  endMap: THREE.CanvasTexture;
  jujubeMap: THREE.CanvasTexture;
  tatamiMap: THREE.CanvasTexture;
  maruMap: THREE.CanvasTexture;
  blackSilkMap: THREE.CanvasTexture;
  whiteSilkMap: THREE.CanvasTexture;
  motherOfPearlMap: THREE.CanvasTexture;
}
export interface StoneTextureBundle {
  slateMap: THREE.CanvasTexture;
  slateNormalMap: THREE.CanvasTexture;
  shellMap: THREE.CanvasTexture;
  shellNormalMap: THREE.CanvasTexture;
}

const GO_COL_LABELS = 'ABCDEFGHJKLMNOPQRST';

export function getTextureTierConfig(quality: VisualQuality, maxDprOverride?: number): TextureTierConfig {
  const dpr = (t: number): number => (maxDprOverride !== undefined ? Math.min(t, Math.max(1.0, maxDprOverride)) : t);
  if (quality === 'ultra') return { quality, boardMapSize: 2048, sideMapSize: 1024, propMapSize: 512, shadowMapSize: 2048, maxDpr: dpr(2.0), anisotropy: 16, enablePostProcessing: true };
  if (quality === 'high') return { quality, boardMapSize: 1024, sideMapSize: 512, propMapSize: 512, shadowMapSize: 1024, maxDpr: dpr(1.6), anisotropy: 8, enablePostProcessing: false };
  return { quality, boardMapSize: 1024, sideMapSize: 512, propMapSize: 256, shadowMapSize: 512, maxDpr: dpr(1.15), anisotropy: 2, enablePostProcessing: false };
}

function makeCanvas(w: number, h: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  return [c, c.getContext('2d')!];
}

function toImageData(pixels: Uint8ClampedArray, w: number, h: number): ImageData {
  // Zero-copy view typed over ArrayBuffer for TS 5.7 strict DOM compatibility
  return new ImageData(new Uint8ClampedArray(pixels.buffer as ArrayBuffer, pixels.byteOffset, pixels.byteLength), w, h);
}

function makeTex(canvas: HTMLCanvasElement, linear = false, rx = 1, ry = 1): THREE.CanvasTexture {
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = linear ? THREE.NoColorSpace : THREE.SRGBColorSpace;
  if (linear) tex.channel = 0;
  if (rx !== 1 || ry !== 1) { tex.wrapS = tex.wrapT = THREE.RepeatWrapping; tex.repeat.set(rx, ry); }
  return tex;
}

function flatCanvas(w: number, h: number, top: string, bottom: string): HTMLCanvasElement {
  const [c, ctx] = makeCanvas(w, h);
  const g = ctx.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, top); g.addColorStop(1, bottom);
  ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);
  return c;
}

function buildNormalAndOrm(src: Uint8ClampedArray, w: number, h: number, strength: number, withOrm: boolean): { normal: ImageData; orm: ImageData | null } {
  const normal = new ImageData(w, h), nd = normal.data;
  const orm = withOrm ? new ImageData(w, h) : null, od = orm ? orm.data : null;
  const lum = (i: number): number => (src[i] * 0.3 + src[i + 1] * 0.59 + src[i + 2] * 0.11) / 255;
  for (let y = 0; y < h; y++) {
    const ym = y > 0 ? y - 1 : 0, yp = y < h - 1 ? y + 1 : h - 1;
    for (let x = 0; x < w; x++) {
      const xm = x > 0 ? x - 1 : 0, xp = x < w - 1 ? x + 1 : w - 1, iC = (y * w + x) * 4;
      const nx = (lum((y * w + xm) * 4) - lum((y * w + xp) * 4)) * strength;
      const ny = (lum((yp * w + x) * 4) - lum((ym * w + x) * 4)) * strength;
      const inv = 1 / Math.hypot(nx, ny, 1);
      nd[iC] = (nx * inv * 0.5 + 0.5) * 255; nd[iC + 1] = (ny * inv * 0.5 + 0.5) * 255; nd[iC + 2] = (inv * 0.5 + 0.5) * 255; nd[iC + 3] = 255;
      if (od) {
        const l = lum(iC);
        od[iC] = Math.min(255, Math.max(195, Math.round(218 + (l - 0.55) * 62)));
        od[iC + 1] = Math.min(255, Math.max(96, Math.round(126 - (l - 0.55) * 44)));
        od[iC + 2] = 0; od[iC + 3] = 255;
      }
    }
  }
  return { normal, orm };
}

function strokeGrid(
  ctx: CanvasRenderingContext2D, size: number, mx: number, mz: number,
  spanX: number, spanZ: number, stepX: number, stepZ: number, lw: number, bw: number, ox = 0, oy = 0
): void {
  ctx.lineWidth = lw; ctx.beginPath();
  for (let i = 1; i < size - 1; i++) {
    const x = mx + i * stepX + ox, y = mz + i * stepZ + oy;
    ctx.moveTo(x, mz + oy); ctx.lineTo(x, mz + spanZ + oy);
    ctx.moveTo(mx + ox, y); ctx.lineTo(mx + spanX + ox, y);
  }
  ctx.stroke(); ctx.lineWidth = bw; ctx.strokeRect(mx + ox, mz + oy, spanX, spanZ);
}

export class ProceduralTextureFactory {
  private tier: TextureTierConfig;
  private worker: Worker | null = null;
  private reqCounter = 0;
  private disposed = false;
  private onUpdateCb: (() => void) | null = null;
  private lastMetrics: BoardGridMetrics;
  private lastShowCoords: boolean;
  private lastOpts: GobanVisualOptions;

  private kayaBase: HTMLCanvasElement;
  private kayaNormal: HTMLCanvasElement;
  private kayaOrm: HTMLCanvasElement;
  private readonly topColorC: HTMLCanvasElement;
  private readonly topNormalC: HTMLCanvasElement;
  private readonly topOrmC: HTMLCanvasElement;

  private readonly topColorTex: THREE.CanvasTexture;
  private readonly topNormalTex: THREE.CanvasTexture;
  private readonly topOrmTex: THREE.CanvasTexture;
  private readonly sideTex: THREE.CanvasTexture;
  private readonly endTex: THREE.CanvasTexture;
  private readonly jujubeTex: THREE.CanvasTexture;
  private readonly tatamiTex: THREE.CanvasTexture;
  private readonly maruTex: THREE.CanvasTexture;
  private readonly blackSilkTex: THREE.CanvasTexture;
  private readonly whiteSilkTex: THREE.CanvasTexture;
  private readonly nacreTex: THREE.CanvasTexture;
  private readonly slateTex: THREE.CanvasTexture;
  private readonly slateNormTex: THREE.CanvasTexture;
  private readonly shellTex: THREE.CanvasTexture;
  private readonly shellNormTex: THREE.CanvasTexture;
  private readonly allTex: THREE.CanvasTexture[];

  constructor(
    initialMetrics: BoardGridMetrics, quality: VisualQuality = 'high',
    showCoords = true, visualOpts: GobanVisualOptions = {}, maxAnisotropy = 8
  ) {
    this.tier = getTextureTierConfig(quality);
    this.lastMetrics = initialMetrics;
    this.lastShowCoords = showCoords;
    this.lastOpts = { grainIntensity: visualOpts.grainIntensity ?? 'classic', lineContrast: visualOpts.lineContrast ?? 'normal' };

    const [seedC, seedCtx] = makeCanvas(128, 128);
    seedCtx.fillStyle = '#d29c52'; seedCtx.fillRect(0, 0, 128, 128);
    seedCtx.fillStyle = 'rgba(130,82,28,0.08)';
    for (let x = 0; x < 128; x += 6) seedCtx.fillRect(x, 0, 2, 128);
    this.kayaBase = seedC;
    this.kayaNormal = flatCanvas(16, 16, '#8080ff', '#8080ff');
    this.kayaOrm = flatCanvas(16, 16, '#ec7a00', '#ec7a00');

    const res = this.tier.boardMapSize;
    this.topColorC = makeCanvas(res, res)[0];
    this.topNormalC = makeCanvas(res, res)[0];
    this.topOrmC = makeCanvas(res, res)[0];
    this.topColorTex = makeTex(this.topColorC);
    this.topNormalTex = makeTex(this.topNormalC, true);
    this.topOrmTex = makeTex(this.topOrmC, true);

    this.sideTex = makeTex(flatCanvas(64, 32, '#c89248', '#b07834'));
    this.endTex = makeTex(flatCanvas(64, 32, '#b9823c', '#98662a'));
    this.jujubeTex = makeTex(flatCanvas(64, 32, '#622714', '#40180c'));
    this.jujubeTex.wrapS = THREE.RepeatWrapping; this.jujubeTex.wrapT = THREE.ClampToEdgeWrapping;
    this.tatamiTex = makeTex(flatCanvas(64, 64, '#8b8362', '#787152'));
    this.maruTex = makeTex(flatCanvas(64, 64, '#3d281b', '#2c1c12'), false, 3, 3);
    this.blackSilkTex = makeTex(flatCanvas(32, 32, '#2b2024', '#22181c'), false, 3, 3);
    this.whiteSilkTex = makeTex(flatCanvas(32, 32, '#263230', '#1d2725'), false, 3, 3);
    this.nacreTex = makeTex(flatCanvas(64, 64, '#18100d', '#090605'));
    this.slateTex = makeTex(flatCanvas(32, 32, '#17191d', '#111317'));
    this.slateNormTex = makeTex(flatCanvas(16, 16, '#8080ff', '#8080ff'), true);
    this.shellTex = makeTex(flatCanvas(32, 32, '#f6f2e9', '#ebe5d8'));
    this.shellNormTex = makeTex(flatCanvas(16, 16, '#8080ff', '#8080ff'), true);

    this.allTex = [
      this.topColorTex, this.topNormalTex, this.topOrmTex, this.sideTex, this.endTex, this.jujubeTex,
      this.tatamiTex, this.maruTex, this.blackSilkTex, this.whiteSilkTex, this.nacreTex,
      this.slateTex, this.slateNormTex, this.shellTex, this.shellNormTex,
    ];
    this.setAnisotropy(Math.min(this.tier.anisotropy, maxAnisotropy));
    this.updateBoardTop(initialMetrics, showCoords, this.lastOpts);
    this.startWorker();
  }

  private startWorker(): void {
    try {
      this.worker = new Worker(new URL('./texture.worker.ts', import.meta.url), { type: 'module' });
      this.worker.onmessage = (e: MessageEvent<WorkerResponseMsg>): void => { if (!this.disposed) this.applyWorkerBuffer(e.data); };
      this.worker.onerror = (): void => { this.worker?.terminate(); this.worker = null; };
      this.dispatchAll();
    } catch { this.worker = null; }
  }

  private dispatchAll(): void {
    if (!this.worker) return;
    const { boardMapSize: b, sideMapSize: s, propMapSize: p } = this.tier;
    const sh = Math.max(128, s >> 1), sp = Math.min(256, p);
    const jobs: ReadonlyArray<[WorkerGenKind, number, number, number, number?]> = [
      ['goban_top_wood', b, b, 17], ['goban_side_wood', s, sh, 23], ['goban_end_wood', s, sh, 29],
      ['jujube_wood', s, sh, 37], ['tatami', p, p, 41], ['maru_floor', p, p, 43],
      ['silk_brocade', sp, sp, 53, 0], ['silk_brocade', sp, sp, 59, 1],
      ['mother_of_pearl', p, p, 67], ['slate_stone', p, p, 71], ['clamshell_stone', p, p, 79],
    ];
    for (const [kind, width, height, seed, variant = 0] of jobs) {
      this.worker.postMessage({ id: ++this.reqCounter, kind, width, height, seed, variant });
    }
  }

  private putTex(tex: THREE.CanvasTexture, data: ImageData, w: number, h: number): void {
    const [c, ctx] = makeCanvas(w, h); ctx.putImageData(data, 0, 0);
    tex.image = c; tex.needsUpdate = true;
  }

  private applyWorkerBuffer(msg: WorkerResponseMsg): void {
    const { kind, width: w, height: h, pixels } = msg;
    const img = toImageData(pixels, w, h);
    if (kind === 'goban_top_wood') {
      const [bc, bctx] = makeCanvas(w, h); bctx.putImageData(img, 0, 0); this.kayaBase = bc;
      const { normal, orm } = buildNormalAndOrm(pixels, w, h, 2.2, true);
      const [nc, nctx] = makeCanvas(w, h); nctx.putImageData(normal, 0, 0); this.kayaNormal = nc;
      if (orm) { const [oc, octx] = makeCanvas(w, h); octx.putImageData(orm, 0, 0); this.kayaOrm = oc; }
      this.updateBoardTop(this.lastMetrics, this.lastShowCoords, this.lastOpts);
    } else if (kind === 'goban_side_wood') this.putTex(this.sideTex, img, w, h);
    else if (kind === 'goban_end_wood') this.putTex(this.endTex, img, w, h);
    else if (kind === 'jujube_wood') this.putTex(this.jujubeTex, img, w, h);
    else if (kind === 'tatami') this.putTex(this.tatamiTex, img, w, h);
    else if (kind === 'maru_floor') this.putTex(this.maruTex, img, w, h);
    else if (kind === 'silk_brocade') this.putTex(pixels[1] > pixels[0] ? this.whiteSilkTex : this.blackSilkTex, img, w, h);
    else if (kind === 'mother_of_pearl') this.putTex(this.nacreTex, img, w, h);
    else if (kind === 'slate_stone') {
      this.putTex(this.slateTex, img, w, h);
      this.putTex(this.slateNormTex, buildNormalAndOrm(pixels, w, h, 1.8, false).normal, w, h);
    } else if (kind === 'clamshell_stone') {
      this.putTex(this.shellTex, img, w, h);
      this.putTex(this.shellNormTex, buildNormalAndOrm(pixels, w, h, 0.9, false).normal, w, h);
    }
    this.onUpdateCb?.();
  }

  /** Fast <5ms 2D compositor: overlays grid, bevel normals, halo, stars & coords onto cached Kaya wood. */
  public updateBoardTop(metrics: BoardGridMetrics, showCoords: boolean, visualOpts: GobanVisualOptions = {}): void {
    this.lastMetrics = metrics; this.lastShowCoords = showCoords;
    const grain: BoardGrainIntensity = visualOpts.grainIntensity ?? this.lastOpts.grainIntensity ?? 'classic';
    const contrast: GridLineContrast = visualOpts.lineContrast ?? this.lastOpts.lineContrast ?? 'normal';
    this.lastOpts = { grainIntensity: grain, lineContrast: contrast };

    const res = this.tier.boardMapSize;
    if (this.topColorC.width !== res) {
      this.topColorC.width = this.topColorC.height = this.topNormalC.width = this.topNormalC.height = this.topOrmC.width = this.topOrmC.height = res;
    }
    const gScale = grain === 'plain' ? 0.05 : grain === 'soft' ? 0.3 : 0.82;
    const cCtx = this.topColorC.getContext('2d')!, nCtx = this.topNormalC.getContext('2d')!, oCtx = this.topOrmC.getContext('2d')!;
    cCtx.fillStyle = '#d29c52'; cCtx.fillRect(0, 0, res, res);
    cCtx.globalAlpha = gScale; cCtx.drawImage(this.kayaBase, 0, 0, res, res); cCtx.globalAlpha = 1;
    const vig = cCtx.createRadialGradient(res / 2, res / 2, res * 0.34, res / 2, res / 2, res * 0.74);
    vig.addColorStop(0, 'rgba(0,0,0,0)'); vig.addColorStop(1, 'rgba(52,26,6,0.11)');
    cCtx.fillStyle = vig; cCtx.fillRect(0, 0, res, res);
    nCtx.fillStyle = '#8080ff'; nCtx.fillRect(0, 0, res, res);
    nCtx.globalAlpha = gScale; nCtx.drawImage(this.kayaNormal, 0, 0, res, res); nCtx.globalAlpha = 1;
    oCtx.fillStyle = '#ea7600'; oCtx.fillRect(0, 0, res, res);
    oCtx.globalAlpha = Math.max(0.25, gScale); oCtx.drawImage(this.kayaOrm, 0, 0, res, res); oCtx.globalAlpha = 1;

    const px = res / 2048;
    const mx = ((metrics.boardWidth - metrics.gridSpanX) / 2 / metrics.boardWidth) * res;
    const mz = ((metrics.boardDepth - metrics.gridSpanZ) / 2 / metrics.boardDepth) * res;
    const spanX = (metrics.gridSpanX / metrics.boardWidth) * res, spanZ = (metrics.gridSpanZ / metrics.boardDepth) * res;
    const stepX = spanX / (metrics.size - 1), stepZ = spanZ / (metrics.size - 1);
    const iw = (contrast === 'high' ? 6.4 : contrast === 'bold' ? 5.0 : 3.6) * px;
    const ow = (contrast === 'high' ? 10.0 : contrast === 'bold' ? 8.2 : 6.2) * px;
    const lineHex = contrast === 'high' ? '#050403' : contrast === 'bold' ? '#0b0806' : '#15110d';

    cCtx.lineCap = nCtx.lineCap = oCtx.lineCap = 'square';
    if (contrast === 'high') {
      cCtx.strokeStyle = 'rgba(246,224,178,0.44)';
      strokeGrid(cCtx, metrics.size, mx, mz, spanX, spanZ, stepX, stepZ, iw + 2.8 * px, ow + 2.8 * px);
    }
    cCtx.strokeStyle = lineHex;
    strokeGrid(cCtx, metrics.size, mx, mz, spanX, spanZ, stepX, stepZ, iw, ow);
    const bo = Math.max(0.75, 1.05 * px);
    for (const [col, ox, oy, dw] of [['#5280ff', -bo, 0, 0], ['#ae80ff', bo, 0, 0], ['#80aeff', 0, -bo, 0], ['#8052ff', 0, bo, 0], ['#8080ff', 0, 0, -bo]] as const) {
      nCtx.strokeStyle = col;
      strokeGrid(nCtx, metrics.size, mx, mz, spanX, spanZ, stepX, stepZ, Math.max(1, iw + dw), Math.max(1.5, ow + dw), ox, oy);
    }
    oCtx.strokeStyle = '#d84200';
    strokeGrid(oCtx, metrics.size, mx, mz, spanX, spanZ, stepX, stepZ, iw + 0.6 * px, ow + 0.6 * px);

    const starR = (metrics.size === 19 ? 8.4 : 9.8) * px * (contrast === 'high' ? 1.24 : contrast === 'bold' ? 1.12 : 1.0);
    for (const st of getStarPoints(metrics.size)) {
      const sx = mx + st.x * stepX, sy = mz + st.y * stepZ;
      cCtx.fillStyle = lineHex; cCtx.beginPath(); cCtx.arc(sx, sy, starR, 0, Math.PI * 2); cCtx.fill();
      const ng = nCtx.createRadialGradient(sx, sy, starR * 0.45, sx, sy, starR + bo);
      ng.addColorStop(0, '#8080ff'); ng.addColorStop(1, '#9898f2');
      nCtx.fillStyle = ng; nCtx.beginPath(); nCtx.arc(sx, sy, starR + bo, 0, Math.PI * 2); nCtx.fill();
      oCtx.fillStyle = '#cf3800'; oCtx.beginPath(); oCtx.arc(sx, sy, starR + 0.6 * px, 0, Math.PI * 2); oCtx.fill();
    }
    if (showCoords) {
      cCtx.fillStyle = contrast === 'high' ? 'rgba(16,10,4,0.84)' : 'rgba(38,22,10,0.64)';
      cCtx.font = `700 ${Math.max(11, Math.round((contrast === 'high' ? 27 : 24) * px))}px "Pretendard","Malgun Gothic",sans-serif`;
      cCtx.textAlign = 'center'; cCtx.textBaseline = 'middle';
      for (let i = 0; i < metrics.size; i++) {
        const col = GO_COL_LABELS[i] ?? '', x = mx + i * stepX, row = String(metrics.size - i), y = mz + i * stepZ;
        cCtx.fillText(col, x, mz * 0.46); cCtx.fillText(col, x, res - mz * 0.46);
        cCtx.fillText(row, mx * 0.46, y); cCtx.fillText(row, res - mx * 0.46, y);
      }
    }
    this.topColorTex.needsUpdate = this.topNormalTex.needsUpdate = this.topOrmTex.needsUpdate = true;
  }

  public getRoomTextures(): RoomTextureBundle {
    return {
      top: { map: this.topColorTex, normalMap: this.topNormalTex, roughnessMap: this.topOrmTex, aoMap: this.topOrmTex },
      sideMap: this.sideTex, endMap: this.endTex, jujubeMap: this.jujubeTex, tatamiMap: this.tatamiTex,
      maruMap: this.maruTex, blackSilkMap: this.blackSilkTex, whiteSilkMap: this.whiteSilkTex, motherOfPearlMap: this.nacreTex,
    };
  }
  public getStoneTextures(): StoneTextureBundle {
    return { slateMap: this.slateTex, slateNormalMap: this.slateNormTex, shellMap: this.shellTex, shellNormalMap: this.shellNormTex };
  }
  public setQuality(quality: VisualQuality, maxAnisotropy = 16): void {
    const next = getTextureTierConfig(quality);
    const changed = next.boardMapSize !== this.tier.boardMapSize || next.sideMapSize !== this.tier.sideMapSize || next.propMapSize !== this.tier.propMapSize;
    this.tier = next; this.setAnisotropy(Math.min(next.anisotropy, maxAnisotropy));
    if (changed) { this.updateBoardTop(this.lastMetrics, this.lastShowCoords, this.lastOpts); this.dispatchAll(); }
  }
  public setAnisotropy(anisotropy: number): void {
    const safe = Math.max(1, Math.min(16, anisotropy)), half = Math.max(1, Math.floor(safe / 2));
    this.topColorTex.anisotropy = safe;
    this.topNormalTex.anisotropy = this.topOrmTex.anisotropy = this.tatamiTex.anisotropy = this.sideTex.anisotropy = this.endTex.anisotropy = this.nacreTex.anisotropy = half;
  }
  public onUpdate(cb: (() => void) | null): void { this.onUpdateCb = cb; }
  public reuploadAll(): void { for (const t of this.allTex) t.needsUpdate = true; }
  public dispose(): void {
    this.disposed = true; this.onUpdateCb = null;
    this.worker?.terminate(); this.worker = null;
    for (const t of this.allTex) t.dispose();
  }
}
