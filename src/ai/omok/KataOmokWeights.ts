export const KATA_OMOK_INPUT_PLANES = 18;
export const KATA_OMOK_GLOBAL_FEATURES = 8;
export const KATA_OMOK_TRUNK_CHANNELS = 32;
export const KATA_OMOK_GPOOL_DIM = KATA_OMOK_TRUNK_CHANNELS * 3 + KATA_OMOK_GLOBAL_FEATURES; // 104

export interface SparsePairTable {
  readonly dst: Uint8Array;
  readonly src: Uint8Array;
  readonly w: Float32Array;
  readonly count: number;
}

export interface SparseValueTable {
  readonly feat: Uint8Array;
  readonly w0: Float32Array;
  readonly w1: Float32Array;
  readonly w2: Float32Array;
  readonly count: number;
}

export interface KataOmokWeightTables {
  readonly stemB: Float32Array;
  readonly stemNonZero: SparsePairTable;
  readonly stemGlobalNonZero: SparsePairTable;
  readonly res1GpoolGlobalNonZero: SparsePairTable;
  readonly res1GpoolSpatialNonZero: SparsePairTable;
  readonly res1GpoolNeedsSpatial: boolean;
  readonly res1SpatialW: Float32Array;
  readonly res1SpatialChannels: Uint8Array;
  readonly res1IdentityChannels: Uint8Array;
  readonly res1IdentityIsMixed: Uint8Array;
  readonly res1MixNonZero: SparsePairTable;
  readonly res1B: Float32Array;
  readonly res2GpoolGlobalNonZero: SparsePairTable;
  readonly res2GpoolSpatialNonZero: SparsePairTable;
  readonly res2GpoolNeedsSpatial: boolean;
  readonly res2SpatialW: Float32Array;
  readonly res2SpatialChannels: Uint8Array;
  readonly res2IdentityChannels: Uint8Array;
  readonly res2IdentityIsMixed: Uint8Array;
  readonly res2MixNonZero: SparsePairTable;
  readonly res2B: Float32Array;
  readonly policyW: Float32Array;
  readonly policyGlobalW: Float32Array;
  readonly policyActiveChannels: Uint8Array;
  readonly valueB: Float32Array;
  readonly valueMeanChannels: Uint8Array;
  readonly valueMaxChannels: Uint8Array;
  readonly valueNonZero: SparseValueTable;
  readonly ownershipW: Float32Array;
  readonly ownershipB: number;
  readonly ownershipActiveChannels: Uint8Array;
}

function packPairs(dst: number[], src: number[], w: number[]): SparsePairTable {
  return { dst: Uint8Array.from(dst), src: Uint8Array.from(src), w: Float32Array.from(w), count: w.length };
}

function set3x3(arr: Float32Array, ch: number, c: number, o: number, d: number): void {
  const b = ch * 9;
  arr[b] = d; arr[b + 1] = o; arr[b + 2] = d;
  arr[b + 3] = o; arr[b + 4] = c; arr[b + 5] = o;
  arr[b + 6] = d; arr[b + 7] = o; arr[b + 8] = d;
}

function indexDensePairs(mat: Float32Array, rows: number, cols: number): { table: SparsePairTable; usedSrc: Uint8Array } {
  const dst: number[] = [], src: number[] = [], w: number[] = [];
  const usedSrc = new Uint8Array(cols);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const val = mat[r * cols + c];
      if (val !== 0) { dst.push(r); src.push(c); w.push(val); usedSrc[c] = 1; }
    }
  }
  return { table: packPairs(dst, src, w), usedSrc };
}

function indexSpatial(sw: Float32Array, channels: number, usedMixSrc: Uint8Array) {
  const spatial: number[] = [], identity: number[] = [], identityIsMixed: number[] = [];
  for (let c = 0; c < channels; c++) {
    const k = c * 9;
    const isId = sw[k] === 0 && sw[k + 1] === 0 && sw[k + 2] === 0 && sw[k + 3] === 0 &&
                 sw[k + 5] === 0 && sw[k + 6] === 0 && sw[k + 7] === 0 && sw[k + 8] === 0;
    if (isId) { identity.push(c); identityIsMixed.push(usedMixSrc[c]); } else spatial.push(c);
  }
  return {
    spatial: Uint8Array.from(spatial),
    identity: Uint8Array.from(identity),
    identityIsMixed: Uint8Array.from(identityIsMixed),
  };
}

function indexGpool(entries: ReadonlyArray<readonly [number, number, number]>, channels: number) {
  const globalStart = channels * 3;
  const gDst: number[] = [], gSrc: number[] = [], gW: number[] = [];
  const sDst: number[] = [], sSrc: number[] = [], sW: number[] = [];
  for (const [c, f, val] of entries) {
    if (val === 0) continue;
    if (f >= globalStart) { gDst.push(c); gSrc.push(f - globalStart); gW.push(val); }
    else { sDst.push(c); sSrc.push(f); sW.push(val); }
  }
  return { globalOnly: packPairs(gDst, gSrc, gW), spatial: packPairs(sDst, sSrc, sW), needsSpatial: sW.length > 0 };
}

const STEM_EXTRA: ReadonlyArray<readonly [number, number, number]> = [
  [18, 1, 1.0], [19, 2, 1.0], [20, 3, 2.0],
  [21, 5, 4.0], [21, 6, 3.5], [21, 7, 2.5], [21, 8, 2.0],
  [22, 5, 3.0], [22, 7, 2.4], [22, 9, 1.1], [22, 11, 1.0], [22, 13, 0.85], [22, 15, 1.9],
  [23, 6, 2.8], [23, 8, 2.1], [23, 10, 0.85], [23, 12, 1.05], [23, 14, 0.88], [23, 16, 1.75],
  [24, 11, 0.6], [24, 13, 0.5], [24, 15, 2.2], [24, 16, 1.8], [25, 17, 1.0], [26, 4, 1.2],
  [27, 9, 0.7], [27, 11, 0.8], [27, 12, 0.8], [27, 13, 0.6], [27, 14, 0.6], [27, 15, 1.1], [27, 16, 1.0],
  [30, 1, 2.0], [30, 5, 0.9], [30, 7, 0.75], [30, 11, 0.45], [30, 15, 0.65],
  [31, 2, 2.0], [31, 6, 0.9], [31, 8, 0.75], [31, 12, 0.45], [31, 16, 0.65],
];

const STEM_GLOBAL: ReadonlyArray<readonly [number, number, number]> = [
  [26, 0, 0.15], [26, 1, -0.35],
  [28, 4, 2.2], [28, 6, 0.9], [28, 3, -2.2],
  [29, 3, 2.5], [29, 5, 1.4], [29, 4, -1.2],
];

const RES_MIX_BASE: ReadonlyArray<readonly [number, number, number]> = [
  [24, 22, 0.22], [24, 23, 0.14],
  [27, 18, 0.25], [27, 19, 0.25], [27, 20, 0.28], [27, 22, 0.3], [27, 23, 0.3], [27, 25, 0.18],
  [30, 18, 0.35], [30, 22, 0.22], [31, 19, 0.35], [31, 23, 0.22],
];

const POLICY_ENTRIES: ReadonlyArray<readonly [number, number]> = [
  [5, 9.5], [6, 7.8], [7, 6.2], [8, 4.9], [15, 4.7], [16, 4.0],
  [9, 3.0], [12, 3.0], [11, 2.85], [14, 2.55], [13, 2.45], [10, 1.9],
  [17, 0.85], [18, 0.35], [19, 0.3], [20, 0.25], [24, 0.32], [25, 0.28], [26, 0.15], [27, 0.45], [28, -1.1],
];

const OWNERSHIP_ENTRIES: ReadonlyArray<readonly [number, number]> = [
  [1, 0.45], [2, -0.45], [18, 0.25], [19, -0.25], [30, 0.35], [31, -0.35],
];

function buildWeights(): KataOmokWeightTables {
  const C = KATA_OMOK_TRUNK_CHANNELS;
  const P = KATA_OMOK_INPUT_PLANES;
  const G = KATA_OMOK_GLOBAL_FEATURES;

  const sDst: number[] = [], sSrc: number[] = [], sW: number[] = [];
  for (let i = 0; i < P; i++) { sDst.push(i); sSrc.push(i); sW.push(1.0); }
  for (const [c, p, w] of STEM_EXTRA) { sDst.push(c); sSrc.push(p); sW.push(w); }

  const sgDst: number[] = [], sgSrc: number[] = [], sgW: number[] = [];
  for (const [c, g, w] of STEM_GLOBAL) { sgDst.push(c); sgSrc.push(g); sgW.push(w); }

  const makeResSpatial = (): Float32Array => {
    const w = new Float32Array(C * 9);
    for (let c = 0; c < C; c++) set3x3(w, c, 0.25, 0.0, 0.0);
    set3x3(w, 18, 0.4, 0.24, 0.2); set3x3(w, 19, 0.4, 0.24, 0.2); set3x3(w, 20, 0.5, 0.35, 0.28);
    set3x3(w, 22, 0.6, 0.14, 0.12); set3x3(w, 23, 0.6, 0.14, 0.12); set3x3(w, 24, 0.6, 0.16, 0.14);
    set3x3(w, 26, 0.45, 0.15, 0.12); set3x3(w, 27, 0.6, 0.18, 0.15);
    set3x3(w, 30, 0.45, 0.2, 0.16); set3x3(w, 31, 0.45, 0.2, 0.16);
    return w;
  };
  const makeMix = (scale: number) => {
    const m = new Float32Array(C * C);
    for (const [oc, ic, w] of RES_MIX_BASE) m[oc * C + ic] = w * scale;
    return indexDensePairs(m, C, C);
  };

  const res1SpatialW = makeResSpatial(), res2SpatialW = makeResSpatial();
  const res1Mix = makeMix(0.55), res2Mix = makeMix(0.45);
  const r1Gp = indexGpool([[27, C * 3 + 4, -0.35], [27, C * 3 + 3, -0.35], [22, C * 3 + 7, 0.18], [23, C * 3 + 7, -0.18]], C);
  const r2Gp = indexGpool([[27, C * 3 + 6, -0.2]], C);
  const r1Sp = indexSpatial(res1SpatialW, C, res1Mix.usedSrc);
  const r2Sp = indexSpatial(res2SpatialW, C, res2Mix.usedSrc);

  const policyW = new Float32Array(C), pActive: number[] = [];
  for (const [c, w] of POLICY_ENTRIES) { policyW[c] = w; pActive.push(c); }
  const ownershipW = new Float32Array(C), oActive: number[] = [];
  for (const [c, w] of OWNERSHIP_ENTRIES) { ownershipW[c] = w; oActive.push(c); }

  const valueEntries: ReadonlyArray<readonly [number, number, number, number]> = [
    [6, -140.0, 180.0, 0], [22, 1.8, -1.2, 0], [23, -1.4, 1.9, 0], [30, 0.35, -0.25, 0], [31, -0.25, 0.35, 0],
    [C * 2 + 15, 0.55, -0.45, 0], [C * 2 + 16, -0.4, 0.5, 0],
    [C * 3 + 0, -0.04, 0, 0], [C * 3 + 1, 0.08, 0, 0], [C * 3 + 2, 0, 0, -0.8],
    [C * 3 + 3, 4.8, -3.8, -1.8], [C * 3 + 4, -1.3, 1.3, -0.8],
    [C * 3 + 5, 3.2, -2.4, -1.2], [C * 3 + 6, -1.1, 1.05, 0], [C * 3 + 7, 1.35, -1.35, 0],
  ];
  const vMeanCh: number[] = [], vMaxCh: number[] = [];
  const vFeat: number[] = [], vW0: number[] = [], vW1: number[] = [], vW2: number[] = [];
  for (const [f, w0, w1, w2] of valueEntries) {
    vFeat.push(f); vW0.push(w0); vW1.push(w1); vW2.push(w2);
    if (f < C) vMeanCh.push(f);
    else if (f >= C * 2 && f < C * 3) vMaxCh.push(f - C * 2);
  }

  return {
    stemB: new Float32Array(C),
    stemNonZero: packPairs(sDst, sSrc, sW),
    stemGlobalNonZero: packPairs(sgDst, sgSrc, sgW),
    res1GpoolGlobalNonZero: r1Gp.globalOnly, res1GpoolSpatialNonZero: r1Gp.spatial, res1GpoolNeedsSpatial: r1Gp.needsSpatial,
    res1SpatialW, res1SpatialChannels: r1Sp.spatial, res1IdentityChannels: r1Sp.identity, res1IdentityIsMixed: r1Sp.identityIsMixed,
    res1MixNonZero: res1Mix.table, res1B: new Float32Array(C),
    res2GpoolGlobalNonZero: r2Gp.globalOnly, res2GpoolSpatialNonZero: r2Gp.spatial, res2GpoolNeedsSpatial: r2Gp.needsSpatial,
    res2SpatialW, res2SpatialChannels: r2Sp.spatial, res2IdentityChannels: r2Sp.identity, res2IdentityIsMixed: r2Sp.identityIsMixed,
    res2MixNonZero: res2Mix.table, res2B: new Float32Array(C),
    policyW, policyGlobalW: new Float32Array(G), policyActiveChannels: Uint8Array.from(pActive),
    valueB: new Float32Array([0.05, -0.05, -1.1]),
    valueMeanChannels: Uint8Array.from(vMeanCh), valueMaxChannels: Uint8Array.from(vMaxCh),
    valueNonZero: { feat: Uint8Array.from(vFeat), w0: Float32Array.from(vW0), w1: Float32Array.from(vW1), w2: Float32Array.from(vW2), count: vFeat.length },
    ownershipW, ownershipB: 0.0, ownershipActiveChannels: Uint8Array.from(oActive),
  };
}

export const KATA_OMOK_WEIGHTS: KataOmokWeightTables = buildWeights();
