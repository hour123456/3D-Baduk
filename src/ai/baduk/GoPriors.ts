import { BoardSize, EMPTY, PlayerColor, opponentColor } from '../../rules/types';
import { combineHash } from '../../rules/zobrist';
import type { KataGoNetOutput } from '../katago/KataGoNet';
import { ChainAnalysis, FastBoard, SuperkoChecker } from './FastBoard';
import { applyShapeAdjustments, isCapturedInLadder, isSnapbackThrowIn } from './GoTactics';

export type HeuristicLevel = 'novice' | 'elementary' | 'casual' | 'full' | 'master';
export interface CandidateSet {
  moves: Int16Array; priors: Float32Array; urgentScores: Float32Array; legalMask: Uint8Array; count: number;
}
export interface BlendedPriorEntry { idx: number; prior: number; urgent: number; } // idx = -1 => PASS

const LEVEL_INDEX: Record<HeuristicLevel, number> = { novice: 0, elementary: 1, casual: 2, full: 3, master: 4 };
const CAP_BASE = [1.2, 2.6, 4.0, 9.5, 11.5];
const CAP_PER = [0.8, 1.6, 2.4, 4.8, 5.5];
const SELF_ATARI_MULTI = [0.45, 0.25, 0.1, 0.03, 0.025];
const SELF_ATARI_SINGLE = [0.65, 0.4, 0.22, 0.12, 0.1];
const SAVE_BASE = [0.7, 2.4, 4.0, 5.8, 7.0];
const SAVE_PER = [0, 1.0, 1.8, 2.8, 3.4];
const OPP_ATARI_BASE = [0.6, 1.1, 1.7, 2.1, 2.6];
const OPP_ATARI_PER = [0, 0.4, 0.6, 0.75, 0.9];
const PROX_1 = [0.8, 1.5, 2.1, 2.75, 3.1];
const PROX_DIAG = [0.6, 1.1, 1.6, 2.15, 2.4];
const PROX_3 = [0.35, 0.6, 0.85, 1.15, 1.3];
const WEIGHT_EXP = [0.42, 0.65, 0.85, 1.0, 1.12];
const WEIGHT_BIAS = [0.35, 0.12, 0, 0, 0];
const WEIGHT_FLOOR = [0.05, 0.02, 0.01, 0.01, 0.01];

const ownAtariStonesBuf = new Int16Array(4);
const ownAtariFlagBuf = new Uint8Array(4);
const afterOwnTmp: ChainAnalysis = { stoneCount: 0, libertyCount: 0, lib0: -1, lib1: -1 };
const nbrTmp: ChainAnalysis = { stoneCount: 0, libertyCount: 0, lib0: -1, lib1: -1 };

/** True if `idx` lies inside settled own territory with no live opponent stones within Manhattan distance 2. */
export function isRedundantOwnTerritoryFill(
  board: Uint8Array, size: BoardSize, idx: number, color: PlayerColor,
  territoryMap: Int8Array, deadMask: Uint8Array
): boolean {
  if (territoryMap[idx] !== color) return false;
  const opp = opponentColor(color), x = idx % size, y = (idx - x) / size;
  for (let dy = -2; dy <= 2; dy++) {
    const ny = y + dy;
    if (ny < 0 || ny >= size) continue;
    const rem = 2 - Math.abs(dy);
    for (let dx = -rem; dx <= rem; dx++) {
      const nx = x + dx;
      if (nx < 0 || nx >= size) continue;
      const nIdx = ny * size + nx;
      if (board[nIdx] === opp && !deadMask[nIdx]) return false;
    }
  }
  return true;
}

function applyProximityAndFuseki(
  score: number, size: BoardSize, x: number, y: number, lastMoveIdx: number | null,
  captured: number, oppNbrs: number, isOpening: boolean, isEarlyMid: boolean, tier: number
): number {
  let out = score;
  if (lastMoveIdx !== null && lastMoveIdx >= 0) {
    const lx = lastMoveIdx % size, ly = (lastMoveIdx - lx) / size;
    const dx = Math.abs(x - lx), dy = Math.abs(y - ly), man = dx + dy;
    if (man === 1) out += PROX_1[tier];
    else if (dx === 1 && dy === 1) out += PROX_DIAG[tier];
    else if (man <= 3) out += PROX_3[tier];
  }
  const distX = Math.min(x, size - 1 - x), distY = Math.min(y, size - 1 - y);
  const minEdge = Math.min(distX, distY), maxEdge = Math.max(distX, distY);
  const uncontested = captured === 0 && oppNbrs === 0;
  if (tier === 0) {
    if (minEdge === 0 && uncontested) out *= 0.65;
  } else if (tier === 1) {
    if (minEdge === 0 && uncontested) out *= isEarlyMid ? 0.45 : 0.75;
  } else if (tier === 2) {
    if (minEdge === 0 && uncontested) out *= isEarlyMid ? 0.22 : 0.55;
    else if (minEdge === 1 && isOpening && uncontested) out *= 0.55;
    else if (isOpening) {
      if (size >= 13) {
        if ((distX === 2 || distX === 3) && (distY === 2 || distY === 3)) out += 1.25;
        else if ((minEdge === 2 || minEdge === 3) && maxEdge >= 4) out += 0.7;
      } else if (minEdge >= 2) out += 0.9;
    }
  } else {
    const isMaster = tier === 4;
    if (minEdge === 0 && uncontested) out *= isEarlyMid ? (isMaster ? 0.05 : 0.06) : isMaster ? 0.32 : 0.36;
    else if (minEdge === 1 && isOpening && uncontested) out *= isMaster ? 0.25 : 0.28;
    else if (isOpening) {
      if (size >= 13) {
        if ((distX === 2 || distX === 3) && (distY === 2 || distY === 3)) out += isMaster ? 4.2 : 3.8;
        else if ((minEdge === 2 || minEdge === 3) && maxEdge >= 4) out += isMaster ? 2.1 : 1.95;
      } else if (minEdge >= 2) out += isMaster ? 2.5 : 2.3;
    }
  }
  return out;
}

/** Computes 5-tier heuristic priors for legal non-eye moves via zero-clone `pushMove`/`popMove`. */
export function computeCandidateMovesAndPriors(params: {
  board: FastBoard; color: PlayerColor; lastMoveIdx: number | null; moveCount: number;
  forbiddenHashes?: Set<bigint> | null; heuristicLevel?: HeuristicLevel; skipLadder?: boolean;
}): CandidateSet {
  const { board, color, lastMoveIdx, moveCount, forbiddenHashes, skipLadder = false } = params;
  const tier = LEVEL_INDEX[params.heuristicLevel ?? 'casual'];
  const isNovice = tier === 0, isElem = tier === 1, isCasual = tier === 2, isFull = tier === 3, isMaster = tier === 4;
  const allowAdvanced = tier >= 3, allowLadder = allowAdvanced && !skipLadder;
  const opp = opponentColor(color), size = board.size, total = board.total;
  const { neighbors, neighborOffsets: nOff, diagonals, diagonalOffsets: dOff } = board.topology;

  const moves = new Int16Array(total), weights = new Float32Array(total);
  const urgentBuf = new Float32Array(total), legalMask = new Uint8Array(total);
  const isOpening = moveCount < Math.floor(total * 0.16), isEarlyMid = moveCount < Math.floor(total * 0.35);
  const superko: SuperkoChecker | null = forbiddenHashes && forbiddenHashes.size > 0
    ? (hi: number, lo: number) => forbiddenHashes.has(combineHash(hi, lo)) : null;
  let count = 0;

  for (let idx = 0; idx < total; idx++) {
    if (board.grid[idx] !== EMPTY || idx === board.koIdx || board.isTrueEye(idx, color)) continue;
    const nStart = nOff[idx], nEnd = nOff[idx + 1];
    let ownNbrs = 0, oppNbrs = 0;
    for (let k = nStart, slot = 0; k < nEnd; k++, slot++) {
      const n = neighbors[k], nc = board.grid[n];
      ownAtariFlagBuf[slot] = 0;
      if (nc === color) {
        ownNbrs++;
        const info = board.analyzeChainInto(n, 2, nbrTmp);
        if (info.libertyCount === 1) { ownAtariFlagBuf[slot] = 1; ownAtariStonesBuf[slot] = info.stoneCount; }
      } else if (nc === opp) oppNbrs++;
    }
    const connectsChains = allowAdvanced && ownNbrs >= 2 && board.connectsDistinctChains(idx, color);
    const captured = board.pushMove(idx, color, superko);
    if (captured < 0) continue;

    legalMask[idx] = 1;
    let score = 1.0, urgent = 0.0;
    if (captured > 0) {
      score += CAP_BASE[tier] + captured * CAP_PER[tier];
      if (isFull) urgent += 0.38 + Math.min(0.62, captured * 0.16);
      else if (isMaster) urgent += 0.42 + Math.min(0.68, captured * 0.18);
    }

    const afterOwn = board.analyzeChainInto(idx, 4, afterOwnTmp);
    const snapback = allowAdvanced && afterOwn.libertyCount === 1 && afterOwn.stoneCount === 1 &&
      captured === 0 && isSnapbackThrowIn(board, idx, opp, nbrTmp);
    if (snapback) {
      score += isMaster ? 10.5 : 8.5; urgent += isMaster ? 0.95 : 0.85;
    } else if (afterOwn.libertyCount === 1 && captured === 0) {
      score *= afterOwn.stoneCount >= 2 ? SELF_ATARI_MULTI[tier] : SELF_ATARI_SINGLE[tier];
    } else if (afterOwn.libertyCount === 2 && allowLadder && afterOwn.stoneCount >= 2) {
      if (isCapturedInLadder(board, idx, opp, isMaster ? 24 : 20)) score *= isMaster ? 0.05 : 0.07;
    }

    let atariOppChains = 0, twoLibOppChains = 0, firstAtariLib = -1, secondAtariLib = -1;
    for (let k = nStart, slot = 0; k < nEnd; k++, slot++) {
      const n = neighbors[k];
      if (ownAtariFlagBuf[slot] === 1 && afterOwn.libertyCount >= 2) {
        const beforeStones = ownAtariStonesBuf[slot];
        if (!allowAdvanced) score += SAVE_BASE[tier] + beforeStones * SAVE_PER[tier];
        else if (allowLadder && isCapturedInLadder(board, idx, opp, isMaster ? 26 : 22)) score += isMaster ? -0.8 : -0.5;
        else {
          score += SAVE_BASE[tier] + beforeStones * SAVE_PER[tier];
          urgent += (isMaster ? 0.36 : 0.32) + Math.min(isMaster ? 0.64 : 0.58, beforeStones * (isMaster ? 0.16 : 0.14));
        }
      } else if (board.grid[n] === opp) {
        const oppAfter = board.analyzeChainInto(n, 3, nbrTmp);
        if (oppAfter.libertyCount === 1) {
          const lib0 = oppAfter.lib0;
          if (lib0 !== firstAtariLib && lib0 !== secondAtariLib) {
            if (firstAtariLib < 0) firstAtariLib = lib0; else if (secondAtariLib < 0) secondAtariLib = lib0;
            atariOppChains++;
          }
          if (allowLadder && isCapturedInLadder(board, n, opp, isMaster ? 26 : 22)) {
            score += (isMaster ? 9.0 : 7.6) + oppAfter.stoneCount * (isMaster ? 3.5 : 3.0);
            urgent += 0.35 + Math.min(0.45, oppAfter.stoneCount * 0.12);
          } else score += OPP_ATARI_BASE[tier] + oppAfter.stoneCount * OPP_ATARI_PER[tier];
        } else if (oppAfter.libertyCount === 2) twoLibOppChains++;
      }
    }

    const afterLibs = afterOwn.libertyCount;
    board.popMove();

    if (isElem && ownNbrs >= 1) score += 0.65;
    else if (isNovice && ownNbrs >= 1) score += 0.25;
    if (allowAdvanced && atariOppChains >= 2) { score += isMaster ? 14.0 : 11.5; urgent += isMaster ? 1.0 : 0.9; }

    let ownDiags = 0, oppDiags = 0;
    for (let k = dOff[idx], dEnd = dOff[idx + 1]; k < dEnd; k++) {
      const dc = board.grid[diagonals[k]];
      if (dc === color) ownDiags++; else if (dc === opp) oppDiags++;
    }
    const x = idx % size, y = (idx - x) / size;
    score = applyShapeAdjustments(score, {
      grid: board.grid, size, x, y, idx, color, captured, ownNbrs, oppNbrs, ownDiags, oppDiags,
      afterOwnLibs: afterLibs, twoLibOppChains, connectsChains, isCasual, isFull, isMaster,
    });
    score = applyProximityAndFuseki(score, size, x, y, lastMoveIdx, captured, oppNbrs, isOpening, isEarlyMid, tier);

    const clamped = Math.max(WEIGHT_FLOOR[tier], score);
    moves[count] = idx;
    weights[count] = WEIGHT_EXP[tier] === 1 ? clamped : Math.pow(clamped, WEIGHT_EXP[tier]) + WEIGHT_BIAS[tier];
    urgentBuf[count] = urgent;
    count++;
  }

  let sum = 0;
  for (let i = 0; i < count; i++) sum += weights[i];
  const priors = new Float32Array(count);
  if (sum > 0) { const inv = 1 / sum; for (let i = 0; i < count; i++) priors[i] = weights[i] * inv; }
  return { moves: moves.subarray(0, count), priors, urgentScores: urgentBuf.subarray(0, count), legalMask, count };
}

/** Checks whether the NN supports PASS (`moveIdx = -1`) as an eligible root child. */
export function isRootPassEligible(
  netOut: KataGoNetOutput | null, area: number, moveCount: number, opponentPassed: boolean, dameCount: number
): { eligible: boolean; rawProb: number } {
  if (!netOut || netOut.policyProbs.length <= area) return { eligible: false, rawProb: 0 };
  const rawProb = netOut.policyProbs[area];
  const eligible = rawProb >= 0.45 || (opponentPassed && dameCount === 0 && rawProb >= 0.02) ||
    (opponentPassed && moveCount >= area * 0.25 && rawProb >= 0.05) || (moveCount >= area * 0.35 && rawProb >= 0.12);
  return { eligible, rawProb };
}

/** Blends heuristic priors with KataGo NN policy and optional root PASS (`idx = -1`) eligibility. */
export function buildBlendedPriors(params: {
  moves: Int16Array; heurPriors: Float32Array; urgentScores: Float32Array; count: number; area: number;
  netOut: KataGoNetOutput | null; policyTemp: number; nnWeight: number; wideRootNoise: number;
  applyUrgentOverride: boolean; isRoot: boolean; maxWidth: number; includePass?: boolean; rng?: () => number;
}): BlendedPriorEntry[] {
  const {
    moves, heurPriors, urgentScores, count, area, netOut, policyTemp, nnWeight,
    wideRootNoise, applyUrgentOverride, isRoot, maxWidth, includePass = false, rng = Math.random,
  } = params;
  const blended: BlendedPriorEntry[] = new Array(count);
  let passEntry: BlendedPriorEntry | null = null;

  if (!netOut) {
    for (let i = 0; i < count; i++) blended[i] = { idx: moves[i], prior: heurPriors[i], urgent: urgentScores[i] };
  } else {
    const invTemp = policyTemp > 0.05 ? 1 / policyTemp : 1;
    const nnPriors = new Float32Array(count);
    let nnSum = 0;
    for (let i = 0; i < count; i++) {
      const rawP = Math.max(1e-7, netOut.policyProbs[moves[i]]);
      const p = invTemp === 1 ? rawP : Math.pow(rawP, invTemp);
      nnPriors[i] = p; nnSum += p;
    }
    const rawPass = includePass && netOut.policyProbs.length > area ? netOut.policyProbs[area] : 0;
    const tempPass = includePass && rawPass > 0 ? (invTemp === 1 ? rawPass : Math.pow(rawPass, invTemp)) : 0;
    nnSum += tempPass;
    if (nnSum > 0) { const inv = 1 / nnSum; for (let i = 0; i < count; i++) nnPriors[i] *= inv; }
    else if (count > 0) { const u = 1 / count; for (let i = 0; i < count; i++) nnPriors[i] = u; }

    if (isRoot && wideRootNoise > 0 && count > 1) {
      const noise = new Float32Array(count);
      let nSum = 0;
      for (let i = 0; i < count; i++) { const g = -Math.log(Math.max(1e-6, rng())); noise[i] = g; nSum += g; }
      const invN = nSum > 0 ? 1 / nSum : 1 / count, keep = 1 - wideRootNoise;
      for (let i = 0; i < count; i++) nnPriors[i] = keep * nnPriors[i] + wideRootNoise * noise[i] * invN;
    }
    const heurWeight = 1 - nnWeight, urgentScale = isRoot ? 0.55 : 0.3;
    for (let i = 0; i < count; i++) {
      let p = nnWeight * nnPriors[i] + heurWeight * heurPriors[i];
      if (applyUrgentOverride && urgentScores[i] > 0) p += urgentScores[i] * urgentScale;
      blended[i] = { idx: moves[i], prior: p, urgent: urgentScores[i] };
    }
    if (includePass && rawPass > 0 && nnSum > 0) {
      const normPass = tempPass / nnSum;
      passEntry = { idx: -1, prior: Math.max(1e-4, rawPass >= 0.45 ? normPass : Math.max(nnWeight * normPass, normPass * 0.75)), urgent: 0 };
    }
  }

  blended.sort((a, b) => b.prior - a.prior);
  const sliced = blended.slice(0, maxWidth);
  if (passEntry) sliced.push(passEntry);
  let sum = 0;
  for (let i = 0; i < sliced.length; i++) sum += sliced[i].prior;
  if (sum > 0) { const inv = 1 / sum; for (let i = 0; i < sliced.length; i++) sliced[i].prior *= inv; }
  else if (sliced.length > 0) { const u = 1 / sliced.length; for (let i = 0; i < sliced.length; i++) sliced[i].prior = u; }
  return sliced;
}
