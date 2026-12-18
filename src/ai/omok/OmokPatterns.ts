import { BLACK, EMPTY, OmokRulesetType, PlayerColor, WHITE } from '../../rules/types';
import { OMOK_AXES, checkRenjuForbidden, hasWinAt } from '../../rules/renjuRules';

export const WIN_SCORE = 1_000_000;

export interface AxisPatternInfo { win: boolean; overline: boolean; open4: boolean; fourThreats: number; open3: boolean; split3: boolean; }
export interface CellThreatInfo { win: boolean; overline: boolean; open4: boolean; closedOrSplit4: boolean; open3: boolean; split3: boolean; fork: boolean; mightBeBlackForbidden: boolean; linePotential: number; }
export interface AxisRunScore { count: number; openEnds: number; gapCount: number; }
export interface EvalTuning { open3DefenseMult: number; forkWeightMult: number; useSplitPatterns: boolean; }
const RUN_A: AxisRunScore = { count: 0, openEnds: 0, gapCount: 0 };
const RUN_B: AxisRunScore = { count: 0, openEnds: 0, gapCount: 0 };
const REPLIES_1: number[] = [];
const REPLIES_2: number[] = [];

export function inBounds(size: number, x: number, y: number): boolean {
  return x >= 0 && x < size && y >= 0 && y < size;
}

export function hasEnoughNearbyBlackForForbidden(board: Uint8Array, size: number, x: number, y: number): boolean {
  let nearBlack = 0;
  for (let a = 0; a < 4; a++) {
    const dx = OMOK_AXES[a][0], dy = OMOK_AXES[a][1];
    for (let s = -1; s <= 1; s += 2) {
      for (let step = 1; step <= 4; step++) {
        const nx = x + dx * s * step, ny = y + dy * s * step;
        if (!inBounds(size, nx, ny)) break;
        if (board[ny * size + nx] === BLACK && ++nearBlack >= 2) return true;
      }
    }
  }
  return false;
}

/** Checks emptiness and Renju forbidden status using the fixed `renjuRules` verifier. */
export function isLegalOmokCell(board: Uint8Array, size: number, x: number, y: number, color: PlayerColor, ruleset: OmokRulesetType): boolean {
  if (board[y * size + x] !== EMPTY) return false;
  if (color === BLACK && ruleset === 'renju' && hasEnoughNearbyBlackForForbidden(board, size, x, y)) return !checkRenjuForbidden(board, size, x, y).forbidden;
  return true;
}

export function hasAdjacentSameColor(board: Uint8Array, size: number, x: number, y: number, color: PlayerColor): boolean {
  for (let a = 0; a < 4; a++) {
    const dx = OMOK_AXES[a][0], dy = OMOK_AXES[a][1];
    if (inBounds(size, x + dx, y + dy) && board[(y + dy) * size + (x + dx)] === color) return true;
    if (inBounds(size, x - dx, y - dy) && board[(y - dy) * size + (x - dx)] === color) return true;
  }
  return false;
}

export function canPossiblyFormFour(board: Uint8Array, size: number, x: number, y: number, color: PlayerColor): boolean {
  for (let a = 0; a < 4; a++) {
    const dx = OMOK_AXES[a][0], dy = OMOK_AXES[a][1];
    let count = 0;
    for (let k = -4; k <= 4; k++) {
      if (k === 0) continue;
      const nx = x + dx * k, ny = y + dy * k;
      if (inBounds(size, nx, ny) && board[ny * size + nx] === color && ++count >= 3) return true;
    }
  }
  return false;
}

/** Zero-allocation single-axis threat scanner (stack locals only, zero closures). */
export function inspectAxisAtEmptyCell(board: Uint8Array, size: number, x: number, y: number, dx: number, dy: number, color: PlayerColor, ruleset: OmokRulesetType, out: AxisPatternInfo): void {
  out.win = false; out.overline = false; out.open4 = false; out.fourThreats = 0; out.open3 = false; out.split3 = false;
  const isBlk = color === BLACK && ruleset === 'renju';
  let pC = 0, cx = x + dx, cy = y + dy;
  while (cx >= 0 && cx < size && cy >= 0 && cy < size && board[cy * size + cx] === color) { pC++; cx += dx; cy += dy; }
  const pE1 = cx >= 0 && cx < size && cy >= 0 && cy < size && board[cy * size + cx] === EMPTY;
  let pG = 0, pE2 = false, pNB = true;
  if (pE1) {
    let gx = cx + dx, gy = cy + dy;
    while (gx >= 0 && gx < size && gy >= 0 && gy < size && board[gy * size + gx] === color) { pG++; gx += dx; gy += dy; }
    if (gx >= 0 && gx < size && gy >= 0 && gy < size) { const c = board[gy * size + gx]; pE2 = c === EMPTY; pNB = c !== BLACK; }
  }
  let nC = 0; cx = x - dx; cy = y - dy;
  while (cx >= 0 && cx < size && cy >= 0 && cy < size && board[cy * size + cx] === color) { nC++; cx -= dx; cy -= dy; }
  const nE1 = cx >= 0 && cx < size && cy >= 0 && cy < size && board[cy * size + cx] === EMPTY;
  let nG = 0, nE2 = false, nNB = true;
  if (nE1) {
    let gx = cx - dx, gy = cy - dy;
    while (gx >= 0 && gx < size && gy >= 0 && gy < size && board[gy * size + gx] === color) { nG++; gx -= dx; gy -= dy; }
    if (gx >= 0 && gx < size && gy >= 0 && gy < size) { const c = board[gy * size + gx]; nE2 = c === EMPTY; nNB = c !== BLACK; }
  }
  const tot = 1 + pC + nC;
  if (tot === 5 || (tot >= 6 && !isBlk)) { out.win = true; return; }
  if (tot >= 6 && isBlk) { out.overline = true; return; }
  if (tot === 4) {
    const pv = pE1 && (!isBlk || pG === 0), nv = nE1 && (!isBlk || nG === 0);
    if (pv && nv) { out.open4 = true; out.fourThreats = 1; } else if (pv || nv) out.fourThreats = 1;
    return;
  }
  if (pE1 && pG > 0 && (tot + pG === 4 || (tot + pG >= 4 && !isBlk))) out.fourThreats++;
  if (nE1 && nG > 0 && (tot + nG === 4 || (tot + nG >= 4 && !isBlk))) out.fourThreats++;
  if (tot === 3 && pE1 && nE1 && pG === 0 && nG === 0) {
    if ((pE2 && (!isBlk || nNB)) || (nE2 && (!isBlk || pNB))) out.open3 = true;
    return;
  }
  if (pE1 && nE1 && pG > 0 && nG === 0 && tot + pG === 3 && pE2) {
    const ax = x + dx * (pC + 3 + pG), ay = y + dy * (pC + 3 + pG);
    if (!isBlk || ((!inBounds(size, ax, ay) || board[ay * size + ax] !== BLACK) && nNB)) out.split3 = true;
  } else if (nE1 && pE1 && nG > 0 && pG === 0 && tot + nG === 3 && nE2) {
    const ax = x - dx * (nC + 3 + nG), ay = y - dy * (nC + 3 + nG);
    if (!isBlk || ((!inBounds(size, ax, ay) || board[ay * size + ax] !== BLACK) && pNB)) out.split3 = true;
  }
}

/** Zero-allocation 4-axis threat summary written into `out`. */
export function inspectCellThreatsInto(board: Uint8Array, size: number, x: number, y: number, color: PlayerColor, ruleset: OmokRulesetType, axisScratch: AxisPatternInfo, out: CellThreatInfo): void {
  let win = false, overline = false, open4 = false, totalFours = 0, open3Count = 0, split3Count = 0;
  for (let a = 0; a < 4; a++) {
    inspectAxisAtEmptyCell(board, size, x, y, OMOK_AXES[a][0], OMOK_AXES[a][1], color, ruleset, axisScratch);
    if (axisScratch.win) win = true; if (axisScratch.overline) overline = true; if (axisScratch.open4) open4 = true;
    totalFours += axisScratch.fourThreats; if (axisScratch.open3) open3Count++; if (axisScratch.split3) split3Count++;
  }
  const totalThrees = open3Count + split3Count, isBlackRenju = color === BLACK && ruleset === 'renju';
  out.win = win; out.overline = overline; out.open4 = open4; out.closedOrSplit4 = !open4 && totalFours > 0;
  out.open3 = open3Count > 0; out.split3 = split3Count > 0;
  out.fork = (totalFours >= 1 && totalThrees >= 1) || (!isBlackRenju && (totalFours >= 2 || totalThrees >= 2));
  out.mightBeBlackForbidden = isBlackRenju && !win && (overline || totalFours >= 2 || totalThrees >= 2);
  out.linePotential = totalFours * 0.28 + open3Count * 0.22 + split3Count * 0.16;
}

/** Zero-allocation single-axis run scorer (allows at most one interior gap). */
export function scorePointOnAxisInto(board: Uint8Array, size: number, x: number, y: number, dx: number, dy: number, color: PlayerColor, out: AxisRunScore): void {
  let openEnds = 0, gapCount = 0, total = 1;
  for (let s = 1; s >= -1; s -= 2) {
    const sdx = dx * s, sdy = dy * s;
    let cx = x + sdx, cy = y + sdy, usedGap = false;
    while (inBounds(size, cx, cy)) {
      const c = board[cy * size + cx];
      if (c === color) { total++; cx += sdx; cy += sdy; }
      else if (c === EMPTY) {
        const nx = cx + sdx, ny = cy + sdy;
        if (!usedGap && gapCount === 0 && inBounds(size, nx, ny) && board[ny * size + nx] === color) { usedGap = true; gapCount++; cx = nx; cy = ny; }
        else { openEnds++; break; }
      } else break;
    }
  }
  out.count = total; out.openEnds = openEnds; out.gapCount = gapCount;
}

export function classifyPatternWeight(count: number, openEnds: number, hasGap: boolean): number {
  if (count >= 5 && !hasGap) return 240_000;
  if (count >= 4) return !hasGap && openEnds === 2 ? 45_000 : (openEnds >= 1 || hasGap ? 8_500 : 10);
  if (count === 3) return openEnds === 2 ? (hasGap ? 5_200 : 6_800) : (openEnds === 1 ? 680 : 10);
  if (count === 2) return openEnds === 2 ? (hasGap ? 220 : 340) : (openEnds === 1 ? 48 : 10);
  return 10;
}

export function scoreLocalPlacement(
  board: Uint8Array, size: number, x: number, y: number,
  color: PlayerColor, opp: PlayerColor, ruleset: OmokRulesetType, tuning: EvalTuning
): number {
  let attack = 0, defense = 0, ownThrees = 0, ownFours = 0, oppThrees = 0, oppFours = 0;
  const center = (size - 1) * 0.5;
  const centerBonus = 24 - (Math.abs(x - center) + Math.abs(y - center)) * 1.4;

  for (let a = 0; a < 4; a++) {
    const dx = OMOK_AXES[a][0], dy = OMOK_AXES[a][1];
    scorePointOnAxisInto(board, size, x, y, dx, dy, color, RUN_A);
    if (RUN_A.count === 3 && RUN_A.openEnds === 2) ownThrees++;
    if (RUN_A.count === 4 && (RUN_A.openEnds >= 1 || RUN_A.gapCount > 0)) ownFours++;
    attack += classifyPatternWeight(RUN_A.count, RUN_A.openEnds, RUN_A.gapCount > 0);

    scorePointOnAxisInto(board, size, x, y, dx, dy, opp, RUN_B);
    if (RUN_B.count === 3 && RUN_B.openEnds === 2) oppThrees++;
    if (RUN_B.count === 4 && (RUN_B.openEnds >= 1 || RUN_B.gapCount > 0)) oppFours++;
    let defPts = classifyPatternWeight(RUN_B.count, RUN_B.openEnds, RUN_B.gapCount > 0) * 0.92;
    if (RUN_B.count === 3 && RUN_B.openEnds === 2) defPts *= tuning.open3DefenseMult;
    defense += defPts;
  }

  let forkBonus = 0;
  if (ownFours >= 1 && ownThrees >= 1) forkBonus += 22_000;
  if (ownFours >= 2 && !(color === BLACK && ruleset === 'renju')) forkBonus += 24_000;
  if (ownThrees >= 2 && !(color === BLACK && ruleset === 'renju')) forkBonus += 14_000;
  attack += forkBonus * tuning.forkWeightMult;

  if (tuning.forkWeightMult >= 0.9) {
    if (oppFours >= 1 && oppThrees >= 1) defense += 14_000;
    else if (oppThrees >= 2 && !(opp === BLACK && ruleset === 'renju')) defense += 7_500;
  }
  return attack + defense + centerBonus;
}

function scoreRun(
  color: PlayerColor, runLen: number, openBefore: boolean, openAfter: boolean,
  perspective: PlayerColor, turnToMove: PlayerColor, ruleset: OmokRulesetType, open3DefenseMult: number
): number {
  if (runLen <= 0) return 0;
  if (runLen === 5) return WIN_SCORE * 0.5;
  if (runLen >= 6) return color === BLACK && ruleset === 'renju' ? 0 : WIN_SCORE * 0.5;
  const openEnds = (openBefore ? 1 : 0) + (openAfter ? 1 : 0);
  if (openEnds === 0) return 0;
  const turnBoost = color === turnToMove ? 1.45 : 1.0;
  if (runLen === 4) return color === turnToMove ? WIN_SCORE * 0.45 : (openEnds === 2 ? 90_000 : 1_100);
  if (runLen === 3) {
    let pts = (openEnds === 2 ? 7_200 : 850) * turnBoost;
    if (openEnds === 2 && color !== perspective) pts *= open3DefenseMult;
    return pts;
  }
  return runLen === 2 ? (openEnds === 2 ? 320 : 52) * turnBoost : (openEnds === 2 ? 18 : 4);
}

/** Full-board line evaluator used at alpha-beta tactical leaves. */
export function evaluateBoard(
  board: Uint8Array, size: number, perspective: PlayerColor, turnToMove: PlayerColor,
  ruleset: OmokRulesetType, tuning: EvalTuning
): number {
  let myScore = 0, oppScore = 0;
  const scanLine = (dx: number, dy: number, sx: number, sy: number): void => {
    let x = sx, y = sy, prevColor = 0, prevRunLen = 0, prevOpenBefore = false, emptySincePrev = 0;
    while (inBounds(size, x, y)) {
      const cell = board[y * size + x];
      if (cell === EMPTY) { emptySincePrev++; x += dx; y += dy; continue; }
      const color = cell as PlayerColor;
      const openBefore = inBounds(size, x - dx, y - dy) && board[(y - dy) * size + (x - dx)] === EMPTY;
      let runLen = 0;
      while (inBounds(size, x, y) && board[y * size + x] === color) { runLen++; x += dx; y += dy; }
      const openAfter = inBounds(size, x, y) && board[y * size + x] === EMPTY;
      let pts = scoreRun(color, runLen, openBefore, openAfter, perspective, turnToMove, ruleset, tuning.open3DefenseMult);
      if (tuning.useSplitPatterns && prevColor === color && emptySincePrev === 1) {
        const comb = prevRunLen + runLen;
        const boost = color === turnToMove ? 1.25 : 1.0;
        if (comb === 4 || (comb >= 5 && (color === WHITE || ruleset === 'freestyle'))) pts += color === turnToMove ? WIN_SCORE * 0.45 : 1_100;
        else if (comb === 3 && prevOpenBefore && openAfter) pts += 1_100 * boost * (color !== perspective ? tuning.open3DefenseMult : 1);
        else if (comb === 3 && (prevOpenBefore || openAfter)) pts += 220 * boost;
        else if (comb === 2 && prevOpenBefore && openAfter) pts += 90 * boost;
      }
      if (color === perspective) myScore += pts; else oppScore += pts;
      prevColor = color; prevRunLen = runLen; prevOpenBefore = openBefore; emptySincePrev = 0;
    }
  };
  for (let y = 0; y < size; y++) scanLine(1, 0, 0, y);
  for (let x = 0; x < size; x++) scanLine(0, 1, x, 0);
  for (let x = 0; x < size; x++) scanLine(1, 1, x, 0);
  for (let y = 1; y < size; y++) scanLine(1, 1, 0, y);
  for (let x = 0; x < size; x++) scanLine(1, -1, x, size - 1);
  for (let y = size - 2; y >= 0; y--) scanLine(1, -1, 0, y);
  return myScore - oppScore * 1.06;
}

export function findImmediateWins(board: Uint8Array, size: number, color: PlayerColor, ruleset: OmokRulesetType, out: number[]): number {
  out.length = 0;
  const total = size * size;
  for (let idx = 0; idx < total; idx++) {
    if (board[idx] !== EMPTY) continue;
    const x = idx % size, y = (idx - x) / size;
    if (hasAdjacentSameColor(board, size, x, y, color) && hasWinAt(board, size, x, y, color, ruleset)) out.push(idx);
  }
  return out.length;
}

export function findImmediateWinsNear(board: Uint8Array, size: number, cx: number, cy: number, color: PlayerColor, ruleset: OmokRulesetType, out: number[]): number {
  out.length = 0;
  for (let a = 0; a < 4; a++) {
    const dx = OMOK_AXES[a][0], dy = OMOK_AXES[a][1];
    for (let k = -4; k <= 4; k++) {
      if (k === 0) continue;
      const tx = cx + dx * k, ty = cy + dy * k;
      if (inBounds(size, tx, ty) && board[ty * size + tx] === EMPTY && hasWinAt(board, size, tx, ty, color, ruleset)) out.push(ty * size + tx);
    }
  }
  return out.length;
}

export function createsStraightOpenFour(
  board: Uint8Array, size: number, x: number, y: number, color: PlayerColor, ruleset: OmokRulesetType
): boolean {
  const idx = y * size + x;
  board[idx] = color;
  try {
    for (let a = 0; a < 4; a++) {
      const dx = OMOK_AXES[a][0], dy = OMOK_AXES[a][1];
      scorePointOnAxisInto(board, size, x, y, dx, dy, color, RUN_A);
      if (RUN_A.count !== 4 || RUN_A.gapCount !== 0 || RUN_A.openEnds !== 2) continue;
      if (color !== BLACK || ruleset !== 'renju') return true;
      let f = 1, b = 1;
      while (inBounds(size, x + dx * f, y + dy * f) && board[(y + dy * f) * size + (x + dx * f)] === color) f++;
      while (inBounds(size, x - dx * b, y - dy * b) && board[(y - dy * b) * size + (x - dx * b)] === color) b++;
      if (hasWinAt(board, size, x + dx * f, y + dy * f, BLACK, ruleset) && hasWinAt(board, size, x - dx * b, y - dy * b, BLACK, ruleset)) return true;
    }
    return false;
  } finally { board[idx] = EMPTY; }
}

export function createsForcedFourThreeFork(
  board: Uint8Array, size: number, x: number, y: number, aiColor: PlayerColor, oppColor: PlayerColor, ruleset: OmokRulesetType
): boolean {
  const idx = y * size + x;
  board[idx] = aiColor;
  try {
    if (findImmediateWinsNear(board, size, x, y, aiColor, ruleset, REPLIES_1) !== 1) return false;
    const blockIdx = REPLIES_1[0], bx = blockIdx % size, by = (blockIdx - bx) / size;
    if (oppColor === BLACK && ruleset === 'renju' && checkRenjuForbidden(board, size, bx, by).forbidden) return true;
    board[blockIdx] = oppColor;
    try {
      if (hasWinAt(board, size, bx, by, oppColor, ruleset) || findImmediateWinsNear(board, size, bx, by, oppColor, ruleset, REPLIES_2) > 0) return false;
      for (let a = 0; a < 4; a++) {
        const dx = OMOK_AXES[a][0], dy = OMOK_AXES[a][1];
        for (let k = -3; k <= 3; k++) {
          if (k === 0) continue;
          const tx = x + dx * k, ty = y + dy * k;
          if (!inBounds(size, tx, ty) || board[ty * size + tx] !== EMPTY) continue;
          if (aiColor === BLACK && ruleset === 'renju' && checkRenjuForbidden(board, size, tx, ty).forbidden) continue;
          if (createsStraightOpenFour(board, size, tx, ty, aiColor, ruleset)) return true;
        }
      }
      return false;
    } finally { board[blockIdx] = EMPTY; }
  } finally { board[idx] = EMPTY; }
}
