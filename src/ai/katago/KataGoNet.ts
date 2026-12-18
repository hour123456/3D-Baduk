import { getBoardTopology, normalizeSymmetry } from '../core/BoardTopology';
import { encodeKataGoV7InputsInto, NUM_KATAGO_GLOBAL_FEATURES, NUM_KATAGO_SPATIAL_FEATURES, type KataGoInputPosition } from './KataGoEncoder';
import {
  getKataGoModelSync, releaseKataGoJsWeights, type KataGoActivationKind,
  type KataGoConvLayer, type KataGoFoldedBNLayer, type KataGoLoadedModel, type KataGoMatMulLayer,
} from './KataGoModelStore';
import {
  ensureModelUploadedToWasm, getArenaF32, getArenaWeightView, getBnOffsets, getConvEntry,
  getWasmExports, isWasmSimdAvailable, transformWinograd3x3WeightsInto, WASM_TILE_SCRATCH_BYTES, WASM_WS_BYTES,
} from './KataGoWasmKernel';

export interface KataGoNetOutput { policyProbs: Float32Array; winrate: number; scoreLead: number; ownership: Float32Array; }

interface NetWorkspace {
  size: number; area: number; numTilesX: number; numTilesY: number; numTilesPadded: number; heapBuffer: ArrayBufferLike | null;
  binInputs: Float32Array; globalInputs: Float32Array; trunkA: Float32Array; trunkB: Float32Array;
  midA: Float32Array; midB: Float32Array; gpoolOut: Float32Array; gpoolAct: Float32Array;
  gpoolConcat: Float32Array; gpoolBias: Float32Array; initGlobalBias: Float32Array;
  p1Out: Float32Array; p1Act: Float32Array; g1Out: Float32Array; g1Act: Float32Array;
  g1Concat: Float32Array; g1Bias: Float32Array; policyRaw: Float32Array; policyPass: Float32Array;
  v1Out: Float32Array; v1Act: Float32Array; v1Pool: Float32Array; v2Out: Float32Array;
  v3Out: Float32Array; sv3Out: Float32Array; ownershipRaw: Float32Array;
  colBuf: Float32Array; winogradIn: Float32Array; winogradOut: Float32Array; winogradTile: Float32Array;
}

const WS_CACHE = new Map<string, NetWorkspace>();
const JS_WIN_CACHE = new WeakMap<KataGoConvLayer, Float32Array>();

function getWorkspace(model: KataGoLoadedModel, size: number, useWasm: boolean): NetWorkspace {
  const arena = useWasm ? getArenaF32() : null;
  const key = `${model.modelName}:${size}:${useWasm ? 'w' : 'j'}`;
  const existing = WS_CACHE.get(key);
  if (existing && (!useWasm || existing.heapBuffer === arena?.buffer)) return existing;

  const area = size * size, trunkC = model.trunkChannels;
  const midC = Math.max(model.midChannels, model.regularChannels, trunkC);
  const gpoolC = Math.max(model.gpoolChannels, model.policyChannels, model.valueChannels);
  const numTilesX = Math.ceil(size / 4), numTilesY = Math.ceil(size / 4);
  const numTilesPadded = (numTilesX * numTilesY + 7) & ~7;
  const maxWinC = Math.max(trunkC, midC, gpoolC);
  let maxConvK = model.initialConv.inChannels * model.initialConv.ky * model.initialConv.kx;
  for (const blk of model.blocks) {
    maxConvK = Math.max(maxConvK, blk.regularConv.inChannels * blk.regularConv.ky * blk.regularConv.kx, blk.finalConv.inChannels * blk.finalConv.ky * blk.finalConv.kx);
    if (blk.kind === 2) maxConvK = Math.max(maxConvK, blk.gpoolConv.inChannels * blk.gpoolConv.ky * blk.gpoolConv.kx);
  }
  let cursor = WASM_TILE_SCRATCH_BYTES >>> 2;
  const limit = WASM_WS_BYTES >>> 2;
  const alloc = (len: number): Float32Array => {
    const start = (cursor + 3) & ~3, end = start + len;
    if (arena && end <= limit) { cursor = end; return arena.subarray(start, end); }
    return new Float32Array(len);
  };
  const ws: NetWorkspace = {
    size, area, numTilesX, numTilesY, numTilesPadded, heapBuffer: arena ? arena.buffer : null,
    binInputs: alloc(NUM_KATAGO_SPATIAL_FEATURES * area), globalInputs: new Float32Array(NUM_KATAGO_GLOBAL_FEATURES),
    trunkA: alloc(trunkC * area), trunkB: alloc(trunkC * area), midA: alloc(midC * area), midB: alloc(midC * area),
    gpoolOut: alloc(gpoolC * area), gpoolAct: alloc(gpoolC * area), gpoolConcat: new Float32Array(gpoolC * 3), gpoolBias: alloc(midC),
    initGlobalBias: new Float32Array(trunkC),
    p1Out: alloc(model.policyChannels * area), p1Act: alloc(model.policyChannels * area),
    g1Out: alloc(model.g1Conv.outChannels * area), g1Act: alloc(model.g1Conv.outChannels * area),
    g1Concat: new Float32Array(model.g1Conv.outChannels * 3), g1Bias: alloc(model.policyChannels),
    policyRaw: alloc(area), policyPass: new Float32Array(1),
    v1Out: alloc(model.valueChannels * area), v1Act: alloc(model.valueChannels * area), v1Pool: new Float32Array(model.valueChannels * 3),
    v2Out: new Float32Array(model.valueHiddenChannels), v3Out: new Float32Array(3), sv3Out: new Float32Array(model.sv3Mul.outChannels),
    ownershipRaw: alloc(area), colBuf: alloc(maxConvK * area),
    winogradIn: alloc(36 * maxWinC * numTilesPadded), winogradOut: alloc(36 * maxWinC * numTilesPadded), winogradTile: new Float32Array(36),
  };
  WS_CACHE.set(key, ws);
  return ws;
}

function actScalar(v: number, act: KataGoActivationKind): number {
  if (act === 1) return v > 0 ? v : 0;
  if (act === 0) return v;
  if (act === 2) return v * Math.tanh(v < 20.0 ? Math.log1p(Math.exp(v)) : v);
  return v / (1.0 + Math.exp(-v));
}

function matMul(layer: KataGoMatMulLayer, inp: Float32Array, out: Float32Array): void {
  const IC = layer.inChannels, OC = layer.outChannels, W = layer.weights;
  for (let oc = 0; oc < OC; oc++) {
    const wb = oc * IC; let sum = 0, ic = 0;
    for (; ic + 3 < IC; ic += 4) sum += W[wb + ic] * inp[ic] + W[wb + ic + 1] * inp[ic + 1] + W[wb + ic + 2] * inp[ic + 2] + W[wb + ic + 3] * inp[ic + 3];
    for (; ic < IC; ic++) sum += W[wb + ic] * inp[ic];
    out[oc] = sum;
  }
}

function addBiasInplace(buf: Float32Array, bias: Float32Array, ch: number, area: number): void {
  for (let c = 0; c < ch; c++) { const b = bias[c], base = c * area; for (let i = 0; i < area; i++) buf[base + i] += b; }
}

function im2col(inp: Float32Array, sz: number, icC: number, ky: number, kx: number, dy: number, dx: number, col: Float32Array): void {
  const area = sz * sz, kArea = ky * kx, py = ((ky - 1) >> 1) * dy, px = ((kx - 1) >> 1) * dx;
  for (let ic = 0; ic < icC; ic++) {
    const ib = ic * area, cb = ic * kArea * area;
    for (let kyI = 0; kyI < ky; kyI++) {
      const yo = kyI * dy - py;
      for (let kxI = 0; kxI < kx; kxI++) {
        const xo = kxI * dx - px, rb = cb + (kyI * kx + kxI) * area;
        col.fill(0, rb, rb + area);
        for (let y = 0; y < sz; y++) {
          const sy = y + yo; if (sy < 0 || sy >= sz) continue;
          const sr = ib + sy * sz, dr = rb + y * sz;
          for (let x = 0; x < sz; x++) { const sx = x + xo; if (sx >= 0 && sx < sz) col[dr + x] = inp[sr + sx]; }
        }
      }
    }
  }
}

function getJsWeights(conv: KataGoConvLayer, winograd: boolean): Float32Array {
  const entry = getConvEntry(conv);
  if ((conv.weights.length === 0 || winograd) && entry) {
    const view = getArenaWeightView(entry);
    if (view) return view;
  }
  if (!winograd) return conv.weights;
  let cached = JS_WIN_CACHE.get(conv);
  if (!cached) { cached = new Float32Array(36 * conv.outChannels * conv.inChannels); transformWinograd3x3WeightsInto(conv, cached); JS_WIN_CACHE.set(conv, cached); }
  return cached;
}

function gemmJs(W: Float32Array, wOff: number, B: Float32Array, bOff: number, out: Float32Array, oOff: number, OC: number, K: number, N: number, accum: boolean): void {
  for (let oc = 0; oc < OC; oc++) {
    const wb = wOff + oc * K, ob = oOff + oc * N;
    for (let p = 0; p < N; p++) { let c = accum ? out[ob + p] : 0; for (let k = 0; k < K; k++) c += W[wb + k] * B[bOff + k * N + p]; out[ob + p] = c; }
  }
}

function conv3x3WinogradJs(conv: KataGoConvLayer, inp: Float32Array, out: Float32Array, ws: NetWorkspace, accum: boolean, reuseWinIn: boolean): void {
  const { size: sz, area, numTilesX: tx, numTilesY: ty, numTilesPadded: nPad, winogradIn: wIn, winogradOut: wOut, winogradTile: tile } = ws;
  const IC = conv.inChannels, OC = conv.outChannels, winW = getJsWeights(conv, true), inS = IC * nPad, outS = OC * nPad;
  if (!reuseWinIn) {
    wIn.fill(0, 0, 36 * inS);
    for (let ic = 0; ic < IC; ic++) {
      const ib = ic * area, itb = ic * nPad;
      for (let yt = 0; yt < ty; yt++) {
        const y0 = yt * 4 - 1;
        for (let xt = 0; xt < tx; xt++) {
          const x0 = xt * 4 - 1, ti = yt * tx + xt;
          for (let dy = 0; dy < 6; dy++) {
            const y = y0 + dy, rb = dy * 6;
            if (y < 0 || y >= sz) { tile.fill(0, rb, rb + 6); continue; }
            const ir = ib + y * sz;
            const z0 = x0 >= 0 && x0 < sz ? inp[ir + x0] : 0, z1 = x0 + 1 >= 0 && x0 + 1 < sz ? inp[ir + x0 + 1] : 0;
            const z2 = x0 + 2 >= 0 && x0 + 2 < sz ? inp[ir + x0 + 2] : 0, z3 = x0 + 3 >= 0 && x0 + 3 < sz ? inp[ir + x0 + 3] : 0;
            const z4 = x0 + 4 >= 0 && x0 + 4 < sz ? inp[ir + x0 + 4] : 0, z5 = x0 + 5 >= 0 && x0 + 5 < sz ? inp[ir + x0 + 5] : 0;
            tile[rb] = 4 * z0 - 5 * z2 + z4; tile[rb + 1] = -4 * z1 - 4 * z2 + z3 + z4; tile[rb + 2] = 4 * z1 - 4 * z2 - z3 + z4;
            tile[rb + 3] = -2 * z1 - z2 + 2 * z3 + z4; tile[rb + 4] = 2 * z1 - z2 - 2 * z3 + z4; tile[rb + 5] = 4 * z1 - 5 * z3 + z5;
          }
          const db = itb + ti;
          for (let dx = 0; dx < 6; dx++) {
            const z0 = tile[dx], z1 = tile[6 + dx], z2 = tile[12 + dx], z3 = tile[18 + dx], z4 = tile[24 + dx], z5 = tile[30 + dx];
            wIn[dx * inS + db] = 4 * z0 - 5 * z2 + z4; wIn[(6 + dx) * inS + db] = -4 * z1 - 4 * z2 + z3 + z4;
            wIn[(12 + dx) * inS + db] = 4 * z1 - 4 * z2 - z3 + z4; wIn[(18 + dx) * inS + db] = -2 * z1 - z2 + 2 * z3 + z4;
            wIn[(24 + dx) * inS + db] = 2 * z1 - z2 - 2 * z3 + z4; wIn[(30 + dx) * inS + db] = 4 * z1 - 5 * z3 + z5;
          }
        }
      }
    }
  }
  const wS = OC * IC;
  for (let s = 0; s < 36; s++) gemmJs(winW, s * wS, wIn, s * inS, wOut, s * outS, OC, IC, nPad, false);
  for (let oc = 0; oc < OC; oc++) {
    const ob = oc * area, otb = oc * nPad;
    for (let yt = 0; yt < ty; yt++) {
      const yo = yt * 4, dyl = Math.min(4, sz - yo);
      for (let xt = 0; xt < tx; xt++) {
        const xo = xt * 4, dxl = Math.min(4, sz - xo), sb = otb + yt * tx + xt;
        for (let dy = 0; dy < 6; dy++) {
          const s0 = dy * 6, ro = dy * 4;
          const z0 = wOut[s0 * outS + sb], z1 = wOut[(s0 + 1) * outS + sb], z2 = wOut[(s0 + 2) * outS + sb];
          const z3 = wOut[(s0 + 3) * outS + sb], z4 = wOut[(s0 + 4) * outS + sb], z5 = wOut[(s0 + 5) * outS + sb];
          tile[ro] = z0 + z1 + z2 + z3 + z4; tile[ro + 1] = z1 - z2 + 2 * (z3 - z4);
          tile[ro + 2] = z1 + z2 + 4 * (z3 + z4); tile[ro + 3] = z1 - z2 + 8 * (z3 - z4) + z5;
        }
        for (let dx = 0; dx < dxl; dx++) {
          const z0 = tile[dx], z1 = tile[4 + dx], z2 = tile[8 + dx], z3 = tile[12 + dx], z4 = tile[16 + dx], z5 = tile[20 + dx];
          const vals = [z0 + z1 + z2 + z3 + z4, z1 - z2 + 2 * (z3 - z4), z1 + z2 + 4 * (z3 + z4), z1 - z2 + 8 * (z3 - z4) + z5];
          const cx = xo + dx;
          for (let dy = 0; dy < dyl; dy++) { const idx = ob + (yo + dy) * sz + cx; if (accum) out[idx] += vals[dy]; else out[idx] = vals[dy]; }
        }
      }
    }
  }
}

function poolGPool(inp: Float32Array, out: Float32Array, ch: number, area: number): void {
  const s1 = (Math.sqrt(area) - 14.0) * 0.1, inv = 1.0 / area;
  for (let c = 0; c < ch; c++) {
    const b = c * area; let sum = 0, mx = -1.0;
    for (let i = 0; i < area; i++) { const v = inp[b + i]; sum += v; if (v > mx) mx = v; }
    const m = sum * inv; out[c] = m; out[c + ch] = m * s1; out[c + ch * 2] = mx;
  }
}

function poolValue(inp: Float32Array, out: Float32Array, ch: number, area: number): void {
  const d = Math.sqrt(area) - 14.0, s1 = d * 0.1, s2 = d * d * 0.01 - 0.1, inv = 1.0 / area;
  for (let c = 0; c < ch; c++) {
    const b = c * area; let sum = 0;
    for (let i = 0; i < area; i++) sum += inp[b + i];
    const m = sum * inv; out[c] = m; out[c + ch] = m * s1; out[c + ch * 2] = m * s2;
  }
}

function runBN(bn: KataGoFoldedBNLayer, inp: Float32Array, out: Float32Array, area: number, useWasm: boolean, addBias: Float32Array | null): void {
  const w = useWasm ? getWasmExports() : null, bo = w && bn.activation === 1 ? getBnOffsets(bn) : undefined;
  if (w && bo) { w.fusedBnRelu(inp.byteOffset, out.byteOffset, bo.scaleOff, bo.biasOff, addBias ? addBias.byteOffset : -1, bn.numChannels, area); return; }
  const sc = bn.mergedScale, bi = bn.mergedBias, act = bn.activation;
  for (let c = 0; c < bn.numChannels; c++) {
    const s = sc[c], b = bi[c] + (addBias ? addBias[c] * s : 0), base = c * area;
    for (let i = 0; i < area; i++) out[base + i] = actScalar(inp[base + i] * s + b, act);
  }
}

function runConv(conv: KataGoConvLayer, inp: Float32Array, out: Float32Array, ws: NetWorkspace, accum: boolean, useWasm: boolean, reuseWinIn = false): void {
  const w = useWasm ? getWasmExports() : null, e = w ? getConvEntry(conv) : undefined;
  if (conv.ky === 3 && conv.kx === 3 && conv.dilY === 1 && conv.dilX === 1) {
    if (w && e && conv.outChannels % 4 === 0 && ws.numTilesPadded % 8 === 0) {
      w.winograd3x3(e.offset, inp.byteOffset, ws.winogradIn.byteOffset, ws.winogradOut.byteOffset, out.byteOffset, conv.inChannels, conv.outChannels, ws.size, ws.numTilesX, ws.numTilesY, ws.numTilesPadded, accum ? 1 : 0, reuseWinIn ? 1 : 0);
    } else conv3x3WinogradJs(conv, inp, out, ws, accum, reuseWinIn);
    return;
  }
  if (conv.ky === 1 && conv.kx === 1) {
    if (w && e) w.gemm(e.offset, inp.byteOffset, out.byteOffset, conv.outChannels, conv.inChannels, ws.area, accum ? 1 : 0);
    else gemmJs(getJsWeights(conv, false), 0, inp, 0, out, 0, conv.outChannels, conv.inChannels, ws.area, accum);
    return;
  }
  const K = conv.inChannels * conv.ky * conv.kx;
  im2col(inp, ws.size, conv.inChannels, conv.ky, conv.kx, conv.dilY, conv.dilX, ws.colBuf);
  if (w && e) w.gemm(e.offset, ws.colBuf.byteOffset, out.byteOffset, conv.outChannels, K, ws.area, accum ? 1 : 0);
  else gemmJs(getJsWeights(conv, false), 0, ws.colBuf, 0, out, 0, conv.outChannels, K, ws.area, accum);
}

function evaluateInternal(pos: KataGoInputPosition, legalMask: Uint8Array | undefined, symmetry: number, allowWasm: boolean): KataGoNetOutput | null {
  const model = getKataGoModelSync();
  if (!model) return null;
  const useWasm = allowWasm && ensureModelUploadedToWasm(model);
  const { size, area, symTable } = getBoardTopology(pos.size), sym = normalizeSymmetry(symmetry), symBase = sym * area;
  const ws = getWorkspace(model, size, useWasm);

  encodeKataGoV7InputsInto(pos, sym, ws.binInputs, ws.globalInputs);
  runConv(model.initialConv, ws.binInputs, ws.trunkA, ws, false, useWasm);
  matMul(model.initialMatMul, ws.globalInputs, ws.initGlobalBias);
  addBiasInplace(ws.trunkA, ws.initGlobalBias, model.trunkChannels, area);

  for (let b = 0; b < model.blocks.length; b++) {
    const blk = model.blocks[b];
    runBN(blk.preBN, ws.trunkA, ws.trunkB, area, useWasm, null);
    runConv(blk.regularConv, ws.trunkB, ws.midA, ws, false, useWasm, false);
    if (blk.kind === 2) {
      runConv(blk.gpoolConv, ws.trunkB, ws.gpoolOut, ws, false, useWasm, true);
      runBN(blk.gpoolBN, ws.gpoolOut, ws.gpoolAct, area, useWasm, null);
      poolGPool(ws.gpoolAct, ws.gpoolConcat, blk.gpoolConv.outChannels, area);
      matMul(blk.gpoolToBiasMul, ws.gpoolConcat, ws.gpoolBias);
      runBN(blk.midBN, ws.midA, ws.midB, area, useWasm, ws.gpoolBias);
    } else runBN(blk.midBN, ws.midA, ws.midB, area, useWasm, null);
    runConv(blk.finalConv, ws.midB, ws.trunkA, ws, true, useWasm, false);
  }

  runBN(model.trunkTipBN, ws.trunkA, ws.trunkB, area, useWasm, null);
  runConv(model.p1Conv, ws.trunkB, ws.p1Out, ws, false, useWasm);
  runConv(model.g1Conv, ws.trunkB, ws.g1Out, ws, false, useWasm);
  runBN(model.g1BN, ws.g1Out, ws.g1Act, area, useWasm, null);
  poolGPool(ws.g1Act, ws.g1Concat, model.g1Conv.outChannels, area);
  matMul(model.gpoolToBiasMul, ws.g1Concat, ws.g1Bias);
  runBN(model.p1BN, ws.p1Out, ws.p1Act, area, useWasm, ws.g1Bias);
  runConv(model.p2Conv, ws.p1Act, ws.policyRaw, ws, false, useWasm);
  matMul(model.gpoolToPassMul, ws.g1Concat, ws.policyPass);

  const policyProbs = new Float32Array(area + 1);
  let maxLogit = -Infinity;
  for (let i = 0; i < area; i++) {
    if (pos.board[i] !== 0 || (legalMask && legalMask[i] === 0)) policyProbs[i] = -Infinity;
    else { const lg = ws.policyRaw[symTable[symBase + i]]; policyProbs[i] = lg; if (lg > maxLogit) maxLogit = lg; }
  }
  policyProbs[area] = ws.policyPass[0];
  if (ws.policyPass[0] > maxLogit) maxLogit = ws.policyPass[0];
  let probSum = 0;
  for (let i = 0; i <= area; i++) {
    const v = policyProbs[i];
    if (v === -Infinity) policyProbs[i] = 0;
    else { const e = Math.exp(v - maxLogit); policyProbs[i] = e; probSum += e; }
  }
  if (probSum > 0) { const inv = 1.0 / probSum; for (let i = 0; i <= area; i++) policyProbs[i] *= inv; }
  else policyProbs[area] = 1.0;

  runConv(model.v1Conv, ws.trunkB, ws.v1Out, ws, false, useWasm);
  runBN(model.v1BN, ws.v1Out, ws.v1Act, area, useWasm, null);
  poolValue(ws.v1Act, ws.v1Pool, model.v1Conv.outChannels, area);
  matMul(model.v2Mul, ws.v1Pool, ws.v2Out);
  for (let i = 0; i < ws.v2Out.length; i++) ws.v2Out[i] = actScalar(ws.v2Out[i] + model.v2Bias[i], model.v2Activation);
  matMul(model.v3Mul, ws.v2Out, ws.v3Out);
  const wl = ws.v3Out[0] + model.v3Bias[0], ll = ws.v3Out[1] + model.v3Bias[1], nl = ws.v3Out[2] + model.v3Bias[2];
  const mxv = Math.max(wl, ll, nl), we = Math.exp(wl - mxv), le = Math.exp(ll - mxv), ne = Math.exp(nl - mxv), vs = we + le + ne;
  const noResultProb = ne / vs, winrate = we / vs + 0.5 * noResultProb;
  matMul(model.sv3Mul, ws.v2Out, ws.sv3Out);
  const scoreLead = (ws.sv3Out[2] + model.sv3Bias[2]) * 20.0 * (1.0 - noResultProb);

  runConv(model.vOwnershipConv, ws.v1Act, ws.ownershipRaw, ws, false, useWasm);
  const ownership = new Float32Array(area);
  for (let i = 0; i < area; i++) ownership[i] = Math.tanh(ws.ownershipRaw[symTable[symBase + i]]);
  return { policyProbs, winrate, scoreLead, ownership };
}

export function isWasmSimdActive(): boolean { return isWasmSimdAvailable(); }
export function evaluateKataGoPosition(pos: KataGoInputPosition, legalMask?: Uint8Array, symmetry = 0): KataGoNetOutput | null {
  return evaluateInternal(pos, legalMask, symmetry, true);
}
export function evaluateKataGoPositionJsFallback(pos: KataGoInputPosition, legalMask?: Uint8Array, symmetry = 0): KataGoNetOutput | null {
  return evaluateInternal(pos, legalMask, symmetry, false);
}
export function releaseKataGoRuntimeWeights(): boolean {
  const model = getKataGoModelSync();
  return model ? releaseKataGoJsWeights(model) : false;
}
