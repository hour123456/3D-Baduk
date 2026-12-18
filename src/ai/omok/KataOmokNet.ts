import { BLACK, BoardSize, Coord, EMPTY, OmokRulesetType, opponentColor, PlayerColor } from '../../rules/types';
import { OMOK_AXES, checkRenjuForbidden } from '../../rules/renjuRules';
import { AxisPatternInfo, CellThreatInfo, inspectCellThreatsInto } from './OmokPatterns';
import {
  KATA_OMOK_GLOBAL_FEATURES,
  KATA_OMOK_GPOOL_DIM,
  KATA_OMOK_INPUT_PLANES,
  KATA_OMOK_TRUNK_CHANNELS,
  KATA_OMOK_WEIGHTS,
  SparsePairTable,
} from './KataOmokWeights';

export { KATA_OMOK_INPUT_PLANES, KATA_OMOK_GLOBAL_FEATURES };

const MAX_AREA = 19 * 19;

export interface KataOmokEncodedInputs {
  binInputs: Float32Array;
  globalInputs: Float32Array;
  forbiddenMask: Uint8Array;
}

export interface KataOmokEval {
  policyProbs: Float32Array;
  policyLogits: Float32Array;
  winrate: number;
  utility: number;
  ownership: Float32Array;
  forbiddenMask: Uint8Array;
}

const WS = {
  binInputs: new Float32Array(KATA_OMOK_INPUT_PLANES * MAX_AREA),
  globalInputs: new Float32Array(KATA_OMOK_GLOBAL_FEATURES),
  forbiddenMask: new Uint8Array(MAX_AREA),
  nearMask: new Uint8Array(MAX_AREA),
  trunkA: new Float32Array(KATA_OMOK_TRUNK_CHANNELS * MAX_AREA),
  trunkB: new Float32Array(KATA_OMOK_TRUNK_CHANNELS * MAX_AREA),
  spatialScratch: new Float32Array(KATA_OMOK_TRUNK_CHANNELS * MAX_AREA),
  gpoolFeatures: new Float32Array(KATA_OMOK_GPOOL_DIM),
  gpoolBias: new Float32Array(KATA_OMOK_TRUNK_CHANNELS),
};

const AXIS_SCRATCH: AxisPatternInfo = { win: false, overline: false, open4: false, fourThreats: 0, open3: false, split3: false };
const BLACK_INFO: CellThreatInfo = { win: false, overline: false, open4: false, closedOrSplit4: false, open3: false, split3: false, fork: false, mightBeBlackForbidden: false, linePotential: 0 };
const OTHER_INFO: CellThreatInfo = { win: false, overline: false, open4: false, closedOrSplit4: false, open3: false, split3: false, fork: false, mightBeBlackForbidden: false, linePotential: 0 };

function writeThreatPlanes(
  binInputs: Float32Array, area: number, idx: number, info: CellThreatInfo,
  basePlane: number, forbidden: boolean, potentialScale: number
): number {
  let forkDelta = 0;
  if (info.win) binInputs[basePlane * area + idx] = 1.0;
  if (forbidden) return 0;
  if (info.open4) binInputs[(basePlane + 2) * area + idx] = 1.0;
  if (info.closedOrSplit4) binInputs[(basePlane + 4) * area + idx] = 1.0;
  if (info.open3) { binInputs[(basePlane + 6) * area + idx] = 1.0; forkDelta += 0.35; }
  if (info.split3) { binInputs[(basePlane + 8) * area + idx] = 1.0; forkDelta += 0.22; }
  if (info.fork) { binInputs[(basePlane + 10) * area + idx] = 1.0; forkDelta += 1.0; }
  binInputs[17 * area + idx] = Math.min(1.5, binInputs[17 * area + idx] + info.linePotential * potentialScale);
  return forkDelta;
}

function encodeInputsInto(
  board: Uint8Array, size: number, pla: PlayerColor, ruleset: OmokRulesetType, lastMove: Coord | null,
  binInputs: Float32Array, globalInputs: Float32Array, forbiddenMask: Uint8Array, nearMask: Uint8Array
): void {
  const area = size * size;
  const opp = opponentColor(pla);
  const center = (size - 1) * 0.5, midStar = Math.floor(size / 2), farStar = size - 4;
  const maxManh = Math.max(1, size - 1);

  binInputs.fill(0, 0, KATA_OMOK_INPUT_PLANES * area);
  forbiddenMask.fill(0, 0, area);
  nearMask.fill(0, 0, area);

  let stoneCount = 0;
  for (let y = 0; y < size; y++) {
    const rowOff = y * size;
    const isStarY = y === 3 || y === farStar || y === midStar;
    for (let x = 0; x < size; x++) {
      const idx = rowOff + x;
      binInputs[idx] = 1.0;
      const cell = board[idx];
      if (cell !== EMPTY) {
        binInputs[(cell === pla ? 1 : 2) * area + idx] = 1.0;
        stoneCount++;
        for (let a = 0; a < 4; a++) {
          const dx = OMOK_AXES[a][0], dy = OMOK_AXES[a][1];
          for (let k = -4; k <= 4; k++) {
            if (k === 0) continue;
            const nx = x + dx * k, ny = y + dy * k;
            if (nx >= 0 && nx < size && ny >= 0 && ny < size && board[ny * size + nx] === EMPTY) {
              nearMask[ny * size + nx] = 1;
            }
          }
        }
      } else {
        const dist = (Math.abs(x - center) + Math.abs(y - center)) / maxManh;
        const star = isStarY && (x === 3 || x === farStar || x === midStar) ? 0.14 : 0.0;
        binInputs[17 * area + idx] = Math.max(0.02, 0.72 * (1.0 - dist) + star);
      }
    }
  }
  if (lastMove && lastMove.x >= 0 && lastMove.x < size && lastMove.y >= 0 && lastMove.y < size) {
    binInputs[3 * area + lastMove.y * size + lastMove.x] = 1.0;
  }

  let sWin = 0, oWin = 0, sOpen4 = 0, oOpen4 = 0, sFork = 0, oFork = 0;
  for (let idx = 0; idx < area; idx++) {
    if (nearMask[idx] === 0 || board[idx] !== EMPTY) continue;
    const x = idx % size, y = (idx - x) / size;

    inspectCellThreatsInto(board, size, x, y, BLACK, ruleset, AXIS_SCRATCH, BLACK_INFO);
    let blkForb = false;
    if (ruleset === 'renju' && BLACK_INFO.mightBeBlackForbidden) {
      blkForb = checkRenjuForbidden(board, size, x, y).forbidden;
      if (blkForb) { forbiddenMask[idx] = 1; binInputs[4 * area + idx] = 1.0; }
    }

    const sInfo = pla === BLACK ? BLACK_INFO : (inspectCellThreatsInto(board, size, x, y, pla, ruleset, AXIS_SCRATCH, OTHER_INFO), OTHER_INFO);
    const sBlkForb = pla === BLACK && blkForb;
    if (sInfo.win) sWin++;
    if (!sBlkForb && sInfo.open4) sOpen4++;
    sFork += writeThreatPlanes(binInputs, area, idx, sInfo, 5, sBlkForb, 1.0);

    const oInfo = opp === BLACK ? BLACK_INFO : (inspectCellThreatsInto(board, size, x, y, opp, ruleset, AXIS_SCRATCH, OTHER_INFO), OTHER_INFO);
    const oBlkForb = opp === BLACK && blkForb;
    if (oInfo.win) oWin++;
    if (!oBlkForb && oInfo.open4) oOpen4++;
    oFork += writeThreatPlanes(binInputs, area, idx, oInfo, 6, oBlkForb, 0.85);
  }

  globalInputs[0] = ruleset === 'renju' ? 1.0 : 0.0;
  globalInputs[1] = pla === BLACK ? 1.0 : 0.0;
  globalInputs[2] = stoneCount / area;
  globalInputs[3] = sWin > 0 ? 1.0 : 0.0;
  globalInputs[4] = oWin > 0 ? 1.0 : 0.0;
  globalInputs[5] = sOpen4 > 0 ? 1.0 : 0.0;
  globalInputs[6] = oOpen4 > 0 ? 1.0 : 0.0;
  globalInputs[7] = Math.tanh((sFork - oFork) * 0.45);
}

/** Encodes Omok/Renju board into 18 spatial planes, 8 global features, and Black Renju forbidden mask. */
export function encodeKataOmokInputs(
  board: Uint8Array, size: BoardSize | number, pla: PlayerColor, ruleset: OmokRulesetType, lastMove: Coord | null
): KataOmokEncodedInputs {
  const area = size * size;
  const binInputs = new Float32Array(KATA_OMOK_INPUT_PLANES * area);
  const globalInputs = new Float32Array(KATA_OMOK_GLOBAL_FEATURES);
  const forbiddenMask = new Uint8Array(area);
  encodeInputsInto(board, size, pla, ruleset, lastMove, binInputs, globalInputs, forbiddenMask, WS.nearMask);
  return { binInputs, globalInputs, forbiddenMask };
}

function runResBlock(
  x: Float32Array, size: number, area: number, globalInputs: Float32Array,
  gpGlobal: SparsePairTable, gpSpatial: SparsePairTable, needsSpatial: boolean,
  spatialW: Float32Array, spChans: Uint8Array, idChans: Uint8Array, idMixed: Uint8Array,
  mix: SparsePairTable, bias: Float32Array, gpBias: Float32Array, scratch: Float32Array, out: Float32Array
): void {
  const C = KATA_OMOK_TRUNK_CHANNELS;
  gpBias.set(bias);
  for (let k = 0; k < gpGlobal.count; k++) gpBias[gpGlobal.dst[k]] += gpGlobal.w[k] * globalInputs[gpGlobal.src[k]];
  if (needsSpatial) {
    const invA = 1.0 / area, aScale = (Math.sqrt(area) - 14.0) * 0.1;
    for (let k = 0; k < gpSpatial.count; k++) {
      const f = gpSpatial.src[k], off = (f < C ? f : f < C * 2 ? f - C : f - C * 2) * area;
      let val = 0;
      if (f >= C * 2) {
        let m = -Infinity;
        for (let i = 0; i < area; i++) if (x[off + i] > m) m = x[off + i];
        val = m;
      } else {
        let s = 0;
        for (let i = 0; i < area; i++) s += x[off + i];
        val = f < C ? s * invA : s * invA * aScale;
      }
      gpBias[gpSpatial.dst[k]] += gpSpatial.w[k] * val;
    }
  }

  for (let ci = 0; ci < idChans.length; ci++) {
    const c = idChans[ci], cOff = c * area, k4 = spatialW[c * 9 + 4], gb = gpBias[c];
    if (idMixed[ci] !== 0) {
      for (let i = 0; i < area; i++) {
        const xi = x[cOff + i], v = xi + gb, s = v > 0 ? v * k4 : 0;
        scratch[cOff + i] = s; out[cOff + i] = xi + s;
      }
    } else {
      for (let i = 0; i < area; i++) { const xi = x[cOff + i], v = xi + gb; out[cOff + i] = v > 0 ? xi + v * k4 : xi; }
    }
  }

  for (let ci = 0; ci < spChans.length; ci++) {
    const c = spChans[ci], cOff = c * area, kOff = c * 9, gb = gpBias[c];
    const k0 = spatialW[kOff], k1 = spatialW[kOff + 1], k2 = spatialW[kOff + 2];
    const k3 = spatialW[kOff + 3], k4 = spatialW[kOff + 4], k5 = spatialW[kOff + 5];
    const k6 = spatialW[kOff + 6], k7 = spatialW[kOff + 7], k8 = spatialW[kOff + 8];
    for (let y = 0; y < size; y++) {
      const yOff = y * size, hasUp = y > 0, hasDn = y + 1 < size;
      for (let xp = 0; xp < size; xp++) {
        const idx = yOff + xp, hasL = xp > 0, hasR = xp + 1 < size, xi = x[cOff + idx];
        let sum = 0, v = xi + gb;
        if (v > 0) sum += v * k4;
        if (hasUp) {
          const up = cOff + idx - size;
          if ((v = x[up] + gb) > 0) sum += v * k1;
          if (hasL && (v = x[up - 1] + gb) > 0) sum += v * k0;
          if (hasR && (v = x[up + 1] + gb) > 0) sum += v * k2;
        }
        if (hasL && (v = x[cOff + idx - 1] + gb) > 0) sum += v * k3;
        if (hasR && (v = x[cOff + idx + 1] + gb) > 0) sum += v * k5;
        if (hasDn) {
          const dn = cOff + idx + size;
          if ((v = x[dn] + gb) > 0) sum += v * k7;
          if (hasL && (v = x[dn - 1] + gb) > 0) sum += v * k6;
          if (hasR && (v = x[dn + 1] + gb) > 0) sum += v * k8;
        }
        scratch[cOff + idx] = sum; out[cOff + idx] = xi + sum;
      }
    }
  }

  for (let k = 0; k < mix.count; k++) {
    const outOff = mix.dst[k] * area, inOff = mix.src[k] * area, w = mix.w[k];
    for (let i = 0; i < area; i++) out[outOff + i] += w * scratch[inOff + i];
  }
}

/**
 * Evaluates a position using the workspace-backed KataOmok Policy-Value-Ownership net.
 * Skips dead Res1/Res2 spatial global pooling (14,400 dead ops removed) and pools only the
 * 7 active Value head channels ([6, 22, 23, 30, 31] mean + [15, 16] max).
 */
export function evaluateKataOmokPosition(
  board: Uint8Array, size: BoardSize | number, pla: PlayerColor, ruleset: OmokRulesetType, lastMove: Coord | null
): KataOmokEval {
  const area = size * size, W = KATA_OMOK_WEIGHTS, C = KATA_OMOK_TRUNK_CHANNELS, invArea = 1.0 / area;
  encodeInputsInto(board, size, pla, ruleset, lastMove, WS.binInputs, WS.globalInputs, WS.forbiddenMask, WS.nearMask);

  WS.gpoolBias.set(W.stemB);
  for (let k = 0; k < W.stemGlobalNonZero.count; k++) WS.gpoolBias[W.stemGlobalNonZero.dst[k]] += W.stemGlobalNonZero.w[k] * WS.globalInputs[W.stemGlobalNonZero.src[k]];
  for (let c = 0; c < C; c++) WS.trunkA.fill(WS.gpoolBias[c], c * area, (c + 1) * area);
  for (let k = 0; k < W.stemNonZero.count; k++) {
    const outOff = W.stemNonZero.dst[k] * area, pOff = W.stemNonZero.src[k] * area, w = W.stemNonZero.w[k];
    for (let i = 0; i < area; i++) WS.trunkA[outOff + i] += w * WS.binInputs[pOff + i];
  }

  runResBlock(WS.trunkA, size, area, WS.globalInputs, W.res1GpoolGlobalNonZero, W.res1GpoolSpatialNonZero, W.res1GpoolNeedsSpatial,
    W.res1SpatialW, W.res1SpatialChannels, W.res1IdentityChannels, W.res1IdentityIsMixed, W.res1MixNonZero, W.res1B, WS.gpoolBias, WS.spatialScratch, WS.trunkB);
  runResBlock(WS.trunkB, size, area, WS.globalInputs, W.res2GpoolGlobalNonZero, W.res2GpoolSpatialNonZero, W.res2GpoolNeedsSpatial,
    W.res2SpatialW, W.res2SpatialChannels, W.res2IdentityChannels, W.res2IdentityIsMixed, W.res2MixNonZero, W.res2B, WS.gpoolBias, WS.spatialScratch, WS.trunkA);

  const gf = WS.gpoolFeatures;
  for (let m = 0; m < W.valueMeanChannels.length; m++) {
    const ch = W.valueMeanChannels[m], off = ch * area;
    let sum = 0;
    for (let i = 0; i < area; i++) sum += WS.trunkA[off + i];
    gf[ch] = sum * invArea;
  }
  for (let m = 0; m < W.valueMaxChannels.length; m++) {
    const ch = W.valueMaxChannels[m], off = ch * area;
    let maxV = -Infinity;
    for (let i = 0; i < area; i++) if (WS.trunkA[off + i] > maxV) maxV = WS.trunkA[off + i];
    gf[C * 2 + ch] = maxV;
  }
  for (let g = 0; g < KATA_OMOK_GLOBAL_FEATURES; g++) gf[C * 3 + g] = WS.globalInputs[g];

  let winL = W.valueB[0], lossL = W.valueB[1], drawL = W.valueB[2];
  for (let k = 0; k < W.valueNonZero.count; k++) {
    const feat = gf[W.valueNonZero.feat[k]];
    if (feat === 0) continue;
    winL += W.valueNonZero.w0[k] * feat; lossL += W.valueNonZero.w1[k] * feat; drawL += W.valueNonZero.w2[k] * feat;
  }
  const maxVL = Math.max(winL, lossL, drawL);
  const eW = Math.exp(winL - maxVL), eL = Math.exp(lossL - maxVL), eD = Math.exp(drawL - maxVL);
  const vInv = 1.0 / (eW + eL + eD), pW = eW * vInv, pL = eL * vInv, pD = eD * vInv;
  const winrate = Math.max(0.005, Math.min(0.995, pW + 0.5 * pD));
  const utility = Math.max(-1.0, Math.min(1.0, pW - pL));

  const policyLogits = new Float32Array(area), policyProbs = new Float32Array(area);
  const maskBlack = pla === BLACK && ruleset === 'renju', pChans = W.policyActiveChannels;
  for (let ci = 0; ci < pChans.length; ci++) {
    const c = pChans[ci], cOff = c * area, w = W.policyW[c];
    if (c >= 18) {
      for (let i = 0; i < area; i++) policyLogits[i] += w * WS.trunkA[cOff + i];
    } else {
      for (let i = 0; i < area; i++) { const act = WS.trunkA[cOff + i]; if (act > 0) policyLogits[i] += w * act; }
    }
  }
  let maxPL = -Infinity, legalCount = 0;
  for (let i = 0; i < area; i++) {
    if (board[i] !== EMPTY || (maskBlack && WS.forbiddenMask[i] !== 0)) { policyLogits[i] = -Infinity; continue; }
    if (policyLogits[i] > maxPL) maxPL = policyLogits[i];
    legalCount++;
  }
  if (legalCount > 0 && maxPL > -Infinity) {
    let sumExp = 0;
    for (let i = 0; i < area; i++) if (policyLogits[i] !== -Infinity) { const e = Math.exp(policyLogits[i] - maxPL); policyProbs[i] = e; sumExp += e; }
    if (sumExp > 0) { const invS = 1.0 / sumExp; for (let i = 0; i < area; i++) policyProbs[i] *= invS; }
  }

  const ownership = new Float32Array(area), oChans = W.ownershipActiveChannels;
  if (W.ownershipB !== 0) ownership.fill(W.ownershipB);
  for (let ci = 0; ci < oChans.length; ci++) {
    const c = oChans[ci], cOff = c * area, w = W.ownershipW[c];
    for (let i = 0; i < area; i++) ownership[i] += w * WS.trunkA[cOff + i];
  }
  for (let i = 0; i < area; i++) ownership[i] = Math.tanh(ownership[i]);
  return { policyProbs, policyLogits, winrate, utility, ownership, forbiddenMask: new Uint8Array(WS.forbiddenMask.subarray(0, area)) };
}
