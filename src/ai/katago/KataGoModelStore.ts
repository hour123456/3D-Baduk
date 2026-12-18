export type KataGoActivationKind = 0 | 1 | 2 | 3; // 0=IDENTITY, 1=RELU, 2=MISH, 3=SILU
export interface KataGoConvLayer { ky: number; kx: number; dilY: number; dilX: number; inChannels: number; outChannels: number; weights: Float32Array; }
export interface KataGoMatMulLayer { inChannels: number; outChannels: number; weights: Float32Array; }
export interface KataGoFoldedBNLayer { numChannels: number; activation: KataGoActivationKind; mergedScale: Float32Array; mergedBias: Float32Array; }

export type KataGoTrunkBlock =
  | { kind: 0; preBN: KataGoFoldedBNLayer; regularConv: KataGoConvLayer; midBN: KataGoFoldedBNLayer; finalConv: KataGoConvLayer }
  | {
      kind: 2;
      preBN: KataGoFoldedBNLayer;
      regularConv: KataGoConvLayer;
      gpoolConv: KataGoConvLayer;
      gpoolBN: KataGoFoldedBNLayer;
      gpoolToBiasMul: KataGoMatMulLayer;
      midBN: KataGoFoldedBNLayer;
      finalConv: KataGoConvLayer;
    };

export interface KataGoLoadedModel {
  modelName: string;
  version: number;
  numInputChannels: number;
  numInputGlobalChannels: number;
  numBlocks: number;
  trunkChannels: number;
  midChannels: number;
  regularChannels: number;
  gpoolChannels: number;
  policyChannels: number;
  valueChannels: number;
  valueHiddenChannels: number;
  initialConv: KataGoConvLayer;
  initialMatMul: KataGoMatMulLayer;
  blocks: KataGoTrunkBlock[];
  trunkTipBN: KataGoFoldedBNLayer;
  p1Conv: KataGoConvLayer;
  g1Conv: KataGoConvLayer;
  g1BN: KataGoFoldedBNLayer;
  gpoolToBiasMul: KataGoMatMulLayer;
  p1BN: KataGoFoldedBNLayer;
  p2Conv: KataGoConvLayer;
  gpoolToPassMul: KataGoMatMulLayer;
  v1Conv: KataGoConvLayer;
  v1BN: KataGoFoldedBNLayer;
  v2Mul: KataGoMatMulLayer;
  v2Bias: Float32Array;
  v2Activation: KataGoActivationKind;
  v3Mul: KataGoMatMulLayer;
  v3Bias: Float32Array;
  sv3Mul: KataGoMatMulLayer;
  sv3Bias: Float32Array;
  vOwnershipConv: KataGoConvLayer;
}

interface NodeBuiltinProcess { getBuiltinModule?: (id: string) => unknown; cwd?: () => string; }
interface NodeFsModule { existsSync(path: string): boolean; readFileSync(path: string): Uint8Array; }
interface NodeZlibModule { gunzipSync(buf: Uint8Array): Uint8Array; }
interface NodePathModule { resolve(...paths: string[]): string; }

function getNodeBuiltins(): { proc?: NodeBuiltinProcess; fs?: NodeFsModule; zlib?: NodeZlibModule; path?: NodePathModule } {
  const proc = (globalThis as { process?: NodeBuiltinProcess }).process;
  if (!proc || typeof proc.getBuiltinModule !== 'function') return {};
  return {
    proc,
    fs: proc.getBuiltinModule('node:fs') as NodeFsModule | undefined,
    zlib: proc.getBuiltinModule('node:zlib') as NodeZlibModule | undefined,
    path: proc.getBuiltinModule('node:path') as NodePathModule | undefined,
  };
}

const EMPTY_F32 = new Float32Array(0);
let f16Lut: Float32Array | null = null;
let cachedModel: KataGoLoadedModel | null = null;
let inFlightLoad: Promise<KataGoLoadedModel | null> | null = null;
const RELEASED_MODELS = new WeakSet<KataGoLoadedModel>();
let releasePrepareHook: ((model: KataGoLoadedModel) => boolean) | null = null;

function getFloat16Lut(): Float32Array {
  if (f16Lut) return f16Lut;
  const lut = new Float32Array(65536);
  const f32 = new Float32Array(1);
  const u32 = new Uint32Array(f32.buffer);
  for (let h = 0; h < 65536; h++) {
    const s = (h & 0x8000) << 16, e = (h & 0x7c00) >>> 10, m = h & 0x03ff;
    if (e === 0) {
      if (m === 0) { u32[0] = s; lut[h] = f32[0]; }
      else { const val = (m / 1024) * 2 ** -14; lut[h] = s ? -val : val; }
    } else if (e === 31) {
      u32[0] = s | 0x7f800000 | (m << 13); lut[h] = f32[0];
    } else {
      u32[0] = s | ((e - 15 + 127) << 23) | (m << 13); lut[h] = f32[0];
    }
  }
  return (f16Lut = lut);
}

export function isGzipBytes(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

export function isKtgmBytes(bytes: Uint8Array): boolean {
  return bytes.length >= 56 && bytes[0] === 0x4b && bytes[1] === 0x54 && bytes[2] === 0x47 && bytes[3] === 0x4d;
}

export async function gunzipModelBytes(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') throw new Error('DecompressionStream is unavailable');
  const stream = new Blob([new Uint8Array(bytes)]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

class BinaryReader {
  private readonly u8: Uint8Array;
  private readonly view: DataView;
  private readonly lut: Float32Array;
  private offset = 0;

  constructor(bytes: Uint8Array) {
    this.u8 = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.lut = getFloat16Lut();
  }
  readU8(): number { return this.view.getUint8(this.offset++); }
  readU32(): number { const v = this.view.getUint32(this.offset, true); this.offset += 4; return v; }
  readI32(): number { const v = this.view.getInt32(this.offset, true); this.offset += 4; return v; }
  align4(): void { const r = this.offset & 3; if (r !== 0) this.offset += 4 - r; }
  readString(byteLen: number): string {
    const slice = this.u8.subarray(this.offset, this.offset + byteLen);
    this.offset += byteLen; this.align4();
    return new TextDecoder('utf-8').decode(slice);
  }
  readF32Array(count: number): Float32Array {
    this.align4();
    const out = new Float32Array(count);
    for (let i = 0; i < count; i++) { out[i] = this.view.getFloat32(this.offset, true); this.offset += 4; }
    return out;
  }
  readF16ArrayAsF32(count: number): Float32Array {
    const out = new Float32Array(count), lut = this.lut;
    for (let i = 0; i < count; i++) { out[i] = lut[this.view.getUint16(this.offset, true)]; this.offset += 2; }
    this.align4();
    return out;
  }
  readConv(): KataGoConvLayer {
    const ky = this.readU8(), kx = this.readU8(), dilY = this.readU8(), dilX = this.readU8();
    const inChannels = this.readU32(), outChannels = this.readU32();
    return { ky, kx, dilY, dilX, inChannels, outChannels, weights: this.readF16ArrayAsF32(outChannels * inChannels * ky * kx) };
  }
  readMatMul(): KataGoMatMulLayer {
    const inChannels = this.readU32(), outChannels = this.readU32();
    return { inChannels, outChannels, weights: this.readF16ArrayAsF32(outChannels * inChannels) };
  }
  readFoldedBN(): KataGoFoldedBNLayer {
    const numChannels = this.readU32(), activation = this.readU32() as KataGoActivationKind;
    return { numChannels, activation, mergedScale: this.readF32Array(numChannels), mergedBias: this.readF32Array(numChannels) };
  }
  readBias(): Float32Array { return this.readF32Array(this.readU32()); }
}

export function hydrateKataGoModelFromBytes(rawOrGzipped: Uint8Array): KataGoLoadedModel {
  let raw = rawOrGzipped;
  if (isGzipBytes(raw)) {
    const { zlib } = getNodeBuiltins();
    if (!zlib) throw new Error('Cannot synchronously gunzip KataGo model outside Node.js');
    raw = zlib.gunzipSync(raw);
  }
  if (!isKtgmBytes(raw)) throw new Error('Invalid KataGo binary model header (expected KTGM)');

  const r = new BinaryReader(raw);
  r.readU32(); // 'KTGM'
  const formatVersion = r.readU32();
  if (formatVersion !== 1) throw new Error(`Unsupported KTGM format version: ${formatVersion}`);

  const version = r.readI32(), numInputChannels = r.readI32(), numInputGlobalChannels = r.readI32();
  const numBlocks = r.readI32(), trunkChannels = r.readI32(), midChannels = r.readI32();
  const regularChannels = r.readI32(), gpoolChannels = r.readI32(), policyChannels = r.readI32();
  const valueChannels = r.readI32(), valueHiddenChannels = r.readI32();
  const modelName = r.readString(r.readU32());
  const initialConv = r.readConv(), initialMatMul = r.readMatMul();

  const blocks: KataGoTrunkBlock[] = [];
  for (let b = 0; b < numBlocks; b++) {
    const kind = r.readU32();
    if (kind === 0) {
      blocks.push({ kind: 0, preBN: r.readFoldedBN(), regularConv: r.readConv(), midBN: r.readFoldedBN(), finalConv: r.readConv() });
    } else if (kind === 2) {
      blocks.push({
        kind: 2, preBN: r.readFoldedBN(), regularConv: r.readConv(), gpoolConv: r.readConv(),
        gpoolBN: r.readFoldedBN(), gpoolToBiasMul: r.readMatMul(), midBN: r.readFoldedBN(), finalConv: r.readConv(),
      });
    } else {
      throw new Error(`Unsupported KataGo trunk block kind: ${kind}`);
    }
  }

  const model: KataGoLoadedModel = {
    modelName, version, numInputChannels, numInputGlobalChannels, numBlocks, trunkChannels, midChannels,
    regularChannels, gpoolChannels, policyChannels, valueChannels, valueHiddenChannels,
    initialConv, initialMatMul, blocks, trunkTipBN: r.readFoldedBN(),
    p1Conv: r.readConv(), g1Conv: r.readConv(), g1BN: r.readFoldedBN(), gpoolToBiasMul: r.readMatMul(),
    p1BN: r.readFoldedBN(), p2Conv: r.readConv(), gpoolToPassMul: r.readMatMul(),
    v1Conv: r.readConv(), v1BN: r.readFoldedBN(), v2Mul: r.readMatMul(), v2Bias: r.readBias(),
    v2Activation: r.readU32() as KataGoActivationKind, v3Mul: r.readMatMul(), v3Bias: r.readBias(),
    sv3Mul: r.readMatMul(), sv3Bias: r.readBias(), vOwnershipConv: r.readConv(),
  };
  return (cachedModel = model);
}

export function getKataGoModelSync(): KataGoLoadedModel | null {
  if (cachedModel) return cachedModel;
  const { proc, fs, path } = getNodeBuiltins();
  if (!proc || !fs || !path || typeof proc.cwd !== 'function') return null;
  const cwd = proc.cwd();
  const candidates = [
    path.resolve(cwd, 'public', 'models', 'katago-b6c96.ktg'),
    path.resolve(cwd, 'dist', 'models', 'katago-b6c96.ktg'),
    path.resolve(cwd, 'models', 'katago-b6c96.ktg'),
  ];
  for (const filePath of candidates) {
    try {
      if (fs.existsSync(filePath)) {
        const bytes = fs.readFileSync(filePath);
        return hydrateKataGoModelFromBytes(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
      }
    } catch { /* try next */ }
  }
  return null;
}

export function ensureKataGoModelLoaded(): Promise<KataGoLoadedModel | null> {
  if (cachedModel) return Promise.resolve(cachedModel);
  const syncModel = getKataGoModelSync();
  if (syncModel) return Promise.resolve(syncModel);
  if (inFlightLoad) return inFlightLoad;

  inFlightLoad = (async () => {
    try {
      const urls: string[] = [];
      try { urls.push(new URL('../../../models/katago-b6c96.ktg', import.meta.url).href); } catch { /* ignore */ }
      try { urls.push(new URL('../models/katago-b6c96.ktg', import.meta.url).href); } catch { /* ignore */ }
      urls.push('./models/katago-b6c96.ktg', '/models/katago-b6c96.ktg');
      if (typeof fetch === 'function') {
        for (const url of urls) {
          try {
            const res = await fetch(url);
            if (!res.ok) continue;
            const bytes = new Uint8Array(await res.arrayBuffer());
            if (isGzipBytes(bytes)) return hydrateKataGoModelFromBytes(await gunzipModelBytes(bytes));
            if (isKtgmBytes(bytes)) return hydrateKataGoModelFromBytes(bytes);
          } catch { /* try next */ }
        }
      }
      const api = (globalThis as { electronAPI?: { readKataGoWeights?: () => Promise<Uint8Array | ArrayBuffer | null> } }).electronAPI;
      if (api?.readKataGoWeights) {
        const data = await api.readKataGoWeights();
        if (data) {
          const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
          return hydrateKataGoModelFromBytes(isGzipBytes(bytes) ? await gunzipModelBytes(bytes) : bytes);
        }
      }
      return null;
    } catch { return null; }
    finally { inFlightLoad = null; }
  })();
  return inFlightLoad;
}

export function registerKataGoReleaseHook(fn: (model: KataGoLoadedModel) => boolean): void {
  releasePrepareHook = fn;
}

export function areKataGoJsWeightsReleased(model: KataGoLoadedModel): boolean {
  return RELEASED_MODELS.has(model);
}

/** Release duplicate JS FP32 conv weight arrays once uploaded to WASM linear memory. */
export function releaseKataGoJsWeights(model: KataGoLoadedModel): boolean {
  if (RELEASED_MODELS.has(model)) return true;
  if (!releasePrepareHook || !releasePrepareHook(model)) return false;
  model.initialConv.weights = EMPTY_F32;
  for (const blk of model.blocks) {
    blk.regularConv.weights = EMPTY_F32;
    if (blk.kind === 2) blk.gpoolConv.weights = EMPTY_F32;
    blk.finalConv.weights = EMPTY_F32;
  }
  model.p1Conv.weights = EMPTY_F32;
  model.g1Conv.weights = EMPTY_F32;
  model.p2Conv.weights = EMPTY_F32;
  model.v1Conv.weights = EMPTY_F32;
  model.vOwnershipConv.weights = EMPTY_F32;
  RELEASED_MODELS.add(model);
  return true;
}
