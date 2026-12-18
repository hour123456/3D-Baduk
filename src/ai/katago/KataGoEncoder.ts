import { getBoardTopology, normalizeSymmetry, type CachedBoardTopology } from '../core/BoardTopology';
import { computeChains, computeChineseArea, createBensonScratch, nextStamp, type BensonScratch, type StampRef } from './KataGoBensonArea';

export interface KataGoInputPosition {
  board: Uint8Array;
  size: number;
  pla: 1 | 2;
  ruleset: 'korean' | 'chinese';
  komi: number;
  koPoint: { x: number; y: number } | null;
  captures?: { black: number; white: number };
  moveHistory?: Array<{ color: 1 | 2; coord: { x: number; y: number } | null }>;
  initialStones?: Array<{ color: 1 | 2; coord: { x: number; y: number } }>;
  lastMove: { x: number; y: number } | null;
  opponentPassed: boolean;
  prevBoard1?: Uint8Array | null;
  prevBoard2?: Uint8Array | null;
}

export const NUM_KATAGO_SPATIAL_FEATURES = 22;
export const NUM_KATAGO_GLOBAL_FEATURES = 19;

interface EncoderScratch {
  topo: CachedBoardTopology; benson: BensonScratch; stamp: StampRef; areaOwner: Uint8Array;
  prevBoard1: Uint8Array; prevBoard2: Uint8Array; solvedStamp: Int32Array; solvedCounter: number;
  simBoard: Uint8Array; simVisited: Int32Array; simLibStamp: Int32Array; simStack: Int16Array; simStamp: StampRef;
  chainStones: Int16Array; depthDefStones: Int16Array; undoCaps: Int16Array; depthLibs: Int16Array; depthCaps: Int16Array;
}

const SCRATCH_BY_SIZE = new Map<number, EncoderScratch>();

function getEncoderScratch(size: number): EncoderScratch {
  const existing = SCRATCH_BY_SIZE.get(size);
  if (existing) return existing;
  const topo = getBoardTopology(size), area = topo.area;
  const s: EncoderScratch = {
    topo, benson: createBensonScratch(area), stamp: { value: 1 }, areaOwner: new Uint8Array(area),
    prevBoard1: new Uint8Array(area), prevBoard2: new Uint8Array(area), solvedStamp: new Int32Array(area), solvedCounter: 1,
    simBoard: new Uint8Array(area), simVisited: new Int32Array(area), simLibStamp: new Int32Array(area), simStack: new Int16Array(area), simStamp: { value: 1 },
    chainStones: new Int16Array(area), depthDefStones: new Int16Array(area), undoCaps: new Int16Array(4096),
    depthLibs: new Int16Array(400), depthCaps: new Int16Array(1600),
  };
  SCRATCH_BY_SIZE.set(size, s);
  return s;
}

function boardsEqual(a: Uint8Array, b: Uint8Array, area: number): boolean {
  if (a === b) return true;
  for (let i = 0; i < area; i++) if (a[i] !== b[i]) return false;
  return true;
}

function simChainInfo(s: EncoderScratch, startIdx: number, outLibs?: Int16Array, off = 0, maxL = 0): { libs: number; stoneCount: number } {
  const color = s.simBoard[startIdx];
  if (color === 0) return { libs: 0, stoneCount: 0 };
  const vs = nextStamp(s.simVisited, s.simLibStamp, s.simStamp), ls = nextStamp(s.simVisited, s.simLibStamp, s.simStamp);
  const { neighbors } = s.topo;
  let libs = 0, stoneCount = 0, sp = 0;
  s.simStack[sp++] = startIdx; s.simVisited[startIdx] = vs;
  while (sp > 0) {
    const idx = s.simStack[--sp];
    s.chainStones[stoneCount++] = idx;
    const nb = idx * 4;
    for (let k = 0; k < 4; k++) {
      const n = neighbors[nb + k];
      if (n < 0) break;
      const nc = s.simBoard[n];
      if (nc === 0) {
        if (s.simLibStamp[n] !== ls) { s.simLibStamp[n] = ls; if (outLibs && libs < maxL) outLibs[off + libs] = n; libs++; }
      } else if (nc === color && s.simVisited[n] !== vs) { s.simVisited[n] = vs; s.simStack[sp++] = n; }
    }
  }
  return { libs, stoneCount };
}

function simIsLegal(s: EncoderScratch, idx: number, color: 1 | 2, koIdx: number): boolean {
  if (idx < 0 || idx >= s.topo.area || s.simBoard[idx] !== 0 || idx === koIdx) return false;
  const opp = color === 1 ? 2 : 1, { neighbors } = s.topo, nb = idx * 4;
  for (let k = 0; k < 4; k++) { const n = neighbors[nb + k]; if (n < 0) break; if (s.simBoard[n] === 0) return true; }
  s.simBoard[idx] = color;
  let hasCap = false;
  for (let k = 0; k < 4; k++) {
    const n = neighbors[nb + k]; if (n < 0) break;
    if (s.simBoard[n] === opp && simChainInfo(s, n).libs === 0) { hasCap = true; break; }
  }
  const ok = hasCap || simChainInfo(s, idx).libs > 0;
  s.simBoard[idx] = 0;
  return ok;
}

function simPlay(s: EncoderScratch, idx: number, color: 1 | 2, capBase: number): { nextKo: number; capCount: number } {
  const opp = color === 1 ? 2 : 1, { neighbors } = s.topo, nb = idx * 4;
  s.simBoard[idx] = color; let capCount = 0;
  for (let k = 0; k < 4; k++) {
    const n = neighbors[nb + k]; if (n < 0) break;
    if (s.simBoard[n] !== opp) continue;
    const info = simChainInfo(s, n);
    if (info.libs !== 0) continue;
    for (let c = 0; c < info.stoneCount; c++) {
      const st = s.chainStones[c]; s.simBoard[st] = 0;
      if (capBase + capCount < s.undoCaps.length) s.undoCaps[capBase + capCount] = st;
      capCount++;
    }
  }
  const nextKo = capCount === 1 && simChainInfo(s, idx).stoneCount === 1 && simChainInfo(s, idx).libs === 1 ? s.undoCaps[capBase] : -1;
  return { nextKo, capCount };
}

function simUndo(s: EncoderScratch, idx: number, oppColor: 1 | 2, capBase: number, capCount: number): void {
  s.simBoard[idx] = 0;
  for (let c = 0; c < capCount; c++) s.simBoard[s.undoCaps[capBase + c]] = oppColor;
}

function countImmLibs(s: EncoderScratch, idx: number): number {
  const { neighbors } = s.topo, nb = idx * 4;
  let c = 0;
  for (let k = 0; k < 4; k++) { const n = neighbors[nb + k]; if (n < 0) break; if (s.simBoard[n] === 0) c++; }
  return c;
}

function searchLadder(s: EncoderScratch, targetIdx: number, defenderFirst: boolean, initialKo: number): boolean {
  const defColor = s.simBoard[targetIdx] as 1 | 2;
  if (defColor !== 1 && defColor !== 2) return false;
  const attColor: 1 | 2 = defColor === 1 ? 2 : 1, size = s.topo.size, { neighbors } = s.topo;
  const maxDepth = Math.min(Math.floor((s.topo.area * 3) / 2) + 1, 96);
  let nodes = 0, undoCursor = 0;

  const recurse = (isDef: boolean, depth: number, koIdx: number): boolean => {
    if (depth >= maxDepth) return true;
    if (nodes >= 4000) return false;
    if (s.simBoard[targetIdx] !== defColor) return true;
    const libOff = depth * 4, info = simChainInfo(s, targetIdx, s.depthLibs, libOff, 4), libs = info.libs;
    if (!isDef && libs <= 1) return true;
    if (!isDef && libs >= 3) return false;
    if (isDef && (libs >= 2 || koIdx !== -1)) return false;

    if (isDef) {
      const capOff = depth * 16, defCount = info.stoneCount;
      let capCnt = 0;
      s.depthDefStones.set(s.chainStones.subarray(0, defCount));
      for (let i = 0; i < defCount; i++) {
        const nb = s.depthDefStones[i] * 4;
        for (let k = 0; k < 4; k++) {
          const n = neighbors[nb + k]; if (n < 0) break;
          if (s.simBoard[n] !== attColor || capCnt >= 15) continue;
          const tmp = s.depthLibs[libOff + 3], adj = simChainInfo(s, n, s.depthLibs, libOff + 3, 1);
          const capPt = s.depthLibs[libOff + 3]; s.depthLibs[libOff + 3] = tmp;
          if (adj.libs !== 1) continue;
          let dup = false;
          for (let j = 0; j < capCnt; j++) if (s.depthCaps[capOff + j] === capPt) { dup = true; break; }
          if (!dup) s.depthCaps[capOff + capCnt++] = capPt;
        }
      }
      if (libs > 0 && capCnt < 16) s.depthCaps[capOff + capCnt++] = s.depthLibs[libOff];
      for (let i = 0; i < capCnt; i++) {
        const m = s.depthCaps[capOff + i];
        if (!simIsLegal(s, m, defColor, koIdx)) continue;
        const cb = undoCursor, rec = simPlay(s, m, defColor, cb);
        undoCursor += rec.capCount; nodes++;
        const cap = recurse(false, depth + 1, rec.nextKo);
        undoCursor = cb; simUndo(s, m, attColor, cb, rec.capCount);
        if (!cap) return false;
      }
      return true;
    }

    if (libs < 2) return true;
    let m0 = s.depthLibs[libOff], m1 = s.depthLibs[libOff + 1];
    const imm0 = countImmLibs(s, m0), imm1 = countImmLibs(s, m1);
    const adj = Math.abs((m0 % size) - (m1 % size)) + Math.abs(Math.floor(m0 / size) - Math.floor(m1 / size)) === 1;
    if (!adj && imm0 >= 3 && imm1 >= 3) return false;
    if (imm1 < imm0) { const t = m0; m0 = m1; m1 = t; }
    const trySecond = !(!adj && imm1 >= 3 && imm0 < 3) && !(!adj && imm0 >= 3 && imm1 < 3);
    const first = !adj && imm0 >= 3 ? m1 : m0, second = first === m0 ? m1 : m0;
    for (let t = 0; t < (trySecond ? 2 : 1); t++) {
      const m = t === 0 ? first : second;
      if (!simIsLegal(s, m, attColor, koIdx)) continue;
      const cb = undoCursor, rec = simPlay(s, m, attColor, cb);
      undoCursor += rec.capCount; nodes++;
      const cap = recurse(true, depth + 1, rec.nextKo);
      undoCursor = cb; simUndo(s, m, defColor, cb, rec.capCount);
      if (cap) return true;
    }
    return false;
  };
  return recurse(defenderFirst, 0, defenderFirst ? -1 : initialKo);
}

function markLadderFeatures(
  board: Uint8Array, pla: 1 | 2, s: EncoderScratch, binInputs: Float32Array, symBase: number, planeOffset: number, markP17: boolean
): void {
  const { area, symTable } = s.topo, b = s.benson;
  computeChains(board, s.topo, b, s.stamp);
  s.simBoard.set(board);
  if (++s.solvedCounter >= 0x7fffffff) { s.solvedStamp.fill(0); s.solvedCounter = 1; }
  const mark = s.solvedCounter, opp: 1 | 2 = pla === 1 ? 2 : 1, pb = planeOffset * area, p17 = 17 * area;

  for (let i = 0; i < area; i++) {
    const color = board[i]; if (color === 0) continue;
    const libs = b.chainLibs[i]; if (libs !== 1 && libs !== 2) continue;
    const head = b.chainHead[i]; if (s.solvedStamp[head] === mark) continue;
    s.solvedStamp[head] = mark;
    let laddered = false, wm0 = -1, wm1 = -1;
    if (libs === 1) laddered = searchLadder(s, i, true, -1);
    else if (simChainInfo(s, i, s.depthLibs, 0, 2).libs === 2) {
      const att: 1 | 2 = color === 1 ? 2 : 1, m0 = s.depthLibs[0], m1 = s.depthLibs[1];
      if (simIsLegal(s, m0, att, -1)) { const r = simPlay(s, m0, att, 0); if (searchLadder(s, i, true, r.nextKo)) wm0 = m0; simUndo(s, m0, color as 1 | 2, 0, r.capCount); }
      if (simIsLegal(s, m1, att, -1)) { const r = simPlay(s, m1, att, 0); if (searchLadder(s, i, true, r.nextKo)) wm1 = m1; simUndo(s, m1, color as 1 | 2, 0, r.capCount); }
      laddered = wm0 >= 0 || wm1 >= 0;
    }
    if (!laddered) continue;
    for (let cur = head; cur !== -1; cur = b.chainNext[cur]) binInputs[pb + symTable[symBase + cur]] = 1.0;
    if (markP17 && color === opp) {
      if (wm0 >= 0) binInputs[p17 + symTable[symBase + wm0]] = 1.0;
      if (wm1 >= 0) binInputs[p17 + symTable[symBase + wm1]] = 1.0;
    }
  }
}

function resolveRecentBoards(pos: KataGoInputPosition, s: EncoderScratch, numHist: number): { prev1: Uint8Array; prev2: Uint8Array } {
  const { area, size } = s.topo;
  if (pos.prevBoard1 && numHist >= 1) return { prev1: pos.prevBoard1, prev2: numHist >= 2 && pos.prevBoard2 ? pos.prevBoard2 : pos.prevBoard1 };
  const history = pos.moveHistory;
  if (!history || history.length === 0 || numHist === 0) return { prev1: pos.board, prev2: pos.board };

  s.simBoard.fill(0);
  const initStones = pos.initialStones;
  if (initStones) {
    for (let i = 0; i < initStones.length; i++) {
      const stone = initStones[i], idx = stone.coord.y * size + stone.coord.x;
      if (idx >= 0 && idx < area) s.simBoard[idx] = stone.color;
    }
  }
  const n = history.length;
  for (let i = 0; i < n; i++) {
    if (i === n - 1) s.prevBoard1.set(s.simBoard);
    if (i === n - 2) s.prevBoard2.set(s.simBoard);
    const mv = history[i];
    if (mv.coord !== null) {
      const idx = mv.coord.y * size + mv.coord.x;
      if (idx >= 0 && idx < area && s.simBoard[idx] === 0) simPlay(s, idx, mv.color, 0);
      else return { prev1: pos.board, prev2: pos.board };
    }
  }
  if (!boardsEqual(s.simBoard, pos.board, area)) return { prev1: pos.board, prev2: pos.board };
  const prev1 = n >= 1 ? s.prevBoard1 : pos.board;
  return { prev1, prev2: numHist >= 2 && n >= 2 ? s.prevBoard2 : prev1 };
}

function computeTerritoryWhiteKomiOffset(pos: KataGoInputPosition, blackOnBoard: number, whiteOnBoard: number): number {
  if (pos.captures) return (blackOnBoard + pos.captures.white) - (whiteOnBoard + pos.captures.black);
  if (pos.moveHistory) {
    let bPlaced = 0, wPlaced = 0;
    if (pos.initialStones) for (const st of pos.initialStones) { if (st.color === 1) bPlaced++; else wPlaced++; }
    for (const mv of pos.moveHistory) if (mv.coord !== null) { if (mv.color === 1) bPlaced++; else wPlaced++; }
    return bPlaced - wPlaced;
  }
  return blackOnBoard - whiteOnBoard;
}

export function encodeKataGoV7InputsInto(pos: KataGoInputPosition, symmetry: number, binInputs: Float32Array, globalInputs: Float32Array): void {
  const s = getEncoderScratch(pos.size), { size, area, symTable } = s.topo;
  const sym = normalizeSymmetry(symmetry), symBase = sym * area, pla = pos.pla, opp: 1 | 2 = pla === 1 ? 2 : 1;
  binInputs.fill(0); globalInputs.fill(0);
  computeChains(pos.board, s.topo, s.benson, s.stamp);

  let blackCount = 0, whiteCount = 0;
  for (let i = 0; i < area; i++) {
    const dst = symTable[symBase + i], stone = pos.board[i];
    binInputs[dst] = 1.0;
    if (stone === 1) blackCount++; else if (stone === 2) whiteCount++;
    if (stone === pla) binInputs[area + dst] = 1.0;
    else if (stone === opp) binInputs[2 * area + dst] = 1.0;
    if (stone !== 0) {
      const libs = s.benson.chainLibs[i];
      if (libs === 1) binInputs[3 * area + dst] = 1.0;
      else if (libs === 2) binInputs[4 * area + dst] = 1.0;
      else if (libs === 3) binInputs[5 * area + dst] = 1.0;
    }
  }
  if (pos.koPoint !== null) {
    const kIdx = pos.koPoint.y * size + pos.koPoint.x;
    if (kIdx >= 0 && kIdx < area) binInputs[6 * area + symTable[symBase + kIdx]] = 1.0;
  }

  let numHist = 0;
  if (pos.moveHistory && pos.moveHistory.length > 0) {
    const h = pos.moveHistory;
    for (let k = 0; k < 5 && k < h.length; k++) {
      const mv = h[h.length - 1 - k];
      if (mv.color !== (k % 2 === 0 ? opp : pla)) break;
      numHist++;
      if (mv.coord === null) globalInputs[k] = 1.0;
      else { const idx = mv.coord.y * size + mv.coord.x; if (idx >= 0 && idx < area) binInputs[(9 + k) * area + symTable[symBase + idx]] = 1.0; }
    }
  } else if (pos.opponentPassed) { globalInputs[0] = 1.0; numHist = 1; }
  else if (pos.lastMove !== null) {
    const idx = pos.lastMove.y * size + pos.lastMove.x;
    if (idx >= 0 && idx < area) { binInputs[9 * area + symTable[symBase + idx]] = 1.0; numHist = 1; }
  }

  // Planes 14..17: deduped ladder search across current / prev1 / prev2
  markLadderFeatures(pos.board, pla, s, binInputs, symBase, 14, true);
  const { prev1, prev2 } = resolveRecentBoards(pos, s, numHist);
  if (boardsEqual(prev1, pos.board, area)) binInputs.copyWithin(15 * area, 14 * area, 15 * area);
  else markLadderFeatures(prev1, pla, s, binInputs, symBase, 15, false);
  if (boardsEqual(prev2, prev1, area)) binInputs.copyWithin(16 * area, 15 * area, 16 * area);
  else if (boardsEqual(prev2, pos.board, area)) binInputs.copyWithin(16 * area, 14 * area, 15 * area);
  else markLadderFeatures(prev2, pla, s, binInputs, symBase, 16, false);

  if (pos.ruleset === 'chinese') {
    computeChineseArea(pos.board, s.topo, s.areaOwner, s.benson, s.stamp);
    const p18 = 18 * area, p19 = 19 * area;
    for (let i = 0; i < area; i++) {
      const owner = s.areaOwner[i];
      if (owner === pla) binInputs[p18 + symTable[symBase + i]] = 1.0;
      else if (owner === opp) binInputs[p19 + symTable[symBase + i]] = 1.0;
    }
  }

  // Global 5: KataGo territory scoring adjusts effective white komi by stone-placement imbalance
  const whiteKomi = pos.ruleset === 'korean' ? pos.komi + computeTerritoryWhiteKomiOffset(pos, blackCount, whiteCount) : pos.komi;
  let selfKomi = pla === 2 ? whiteKomi : -whiteKomi;
  const maxKomi = area + 20.0;
  selfKomi = selfKomi > maxKomi ? maxKomi : selfKomi < -maxKomi ? -maxKomi : selfKomi;
  globalInputs[5] = selfKomi / 20.0;
  if (pos.ruleset === 'korean') { globalInputs[9] = 1.0; globalInputs[10] = 1.0; }
  const prevWasPass = pos.moveHistory && pos.moveHistory.length > 0
    ? pos.moveHistory[pos.moveHistory.length - 1].color === opp && pos.moveHistory[pos.moveHistory.length - 1].coord === null
    : pos.opponentPassed;
  globalInputs[14] = prevWasPass ? 1.0 : 0.0;
  if (pos.ruleset === 'chinese') {
    const floor = area % 2 === 0 ? Math.floor(selfKomi / 2.0) * 2.0 : Math.floor((selfKomi - 1.0) / 2.0) * 2.0 + 1.0;
    const d = Math.max(0.0, Math.min(2.0, selfKomi - floor));
    globalInputs[18] = d < 0.5 ? d : d < 1.5 ? 1.0 - d : d - 2.0;
  }
}

export function encodeKataGoV7Inputs(pos: KataGoInputPosition, symmetry = 0): { binInputs: Float32Array; globalInputs: Float32Array } {
  const binInputs = new Float32Array(NUM_KATAGO_SPATIAL_FEATURES * pos.size * pos.size);
  const globalInputs = new Float32Array(NUM_KATAGO_GLOBAL_FEATURES);
  encodeKataGoV7InputsInto(pos, symmetry, binInputs, globalInputs);
  return { binInputs, globalInputs };
}
