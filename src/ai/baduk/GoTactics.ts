import { EMPTY, PlayerColor, opponentColor } from '../../rules/types';
import { ChainAnalysis, FastBoard } from './FastBoard';

interface LadderScratch {
  defStones: Int16Array;
  seenOpp: Uint32Array;
  seenStamp: number;
  depthCaps: Int16Array;
  depthLibs: Int16Array;
  tmpAnalysis: ChainAnalysis;
  nodes: number;
}

const MAX_LADDER_DEPTH = 40;
const MAX_LADDER_NODES = 256;
const LADDER_SCRATCH_BY_SIZE = new Map<number, LadderScratch>();

function getLadderScratch(size: number): LadderScratch {
  const existing = LADDER_SCRATCH_BY_SIZE.get(size);
  if (existing) return existing;
  const area = size * size;
  const scratch: LadderScratch = {
    defStones: new Int16Array(area * (MAX_LADDER_DEPTH + 1)),
    seenOpp: new Uint32Array(area),
    seenStamp: 1,
    depthCaps: new Int16Array((MAX_LADDER_DEPTH + 1) * 16),
    depthLibs: new Int16Array((MAX_LADDER_DEPTH + 1) * 2),
    tmpAnalysis: { stoneCount: 0, libertyCount: 0, lib0: -1, lib1: -1 },
    nodes: 0,
  };
  LADDER_SCRATCH_BY_SIZE.set(size, scratch);
  return scratch;
}

function nextSeenStamp(s: LadderScratch): number {
  if (++s.seenStamp >= 0xfffffff0) {
    s.seenOpp.fill(0);
    s.seenStamp = 1;
  }
  return s.seenStamp;
}

function ladderSearch(
  board: FastBoard,
  targetIdx: number,
  turnToMove: PlayerColor,
  defender: PlayerColor,
  attacker: PlayerColor,
  depth: number,
  maxDepth: number,
  s: LadderScratch
): boolean {
  if (board.grid[targetIdx] !== defender) return true;
  if (depth >= maxDepth || s.nodes >= MAX_LADDER_NODES) return false;

  const info = board.analyzeChainInto(targetIdx, 3, s.tmpAnalysis);
  if (info.libertyCount >= 3) return false;
  if (info.libertyCount === 0) return true;

  const libOff = depth * 2;
  const lib0 = info.lib0;
  const lib1 = info.lib1;
  const libCount = info.libertyCount;
  s.depthLibs[libOff] = lib0;
  s.depthLibs[libOff + 1] = lib1;

  if (turnToMove === attacker) {
    if (libCount === 1) {
      if (board.pushMove(lib0, attacker) >= 0) {
        board.popMove();
        return true;
      }
      return false;
    }

    for (let t = 0; t < 2; t++) {
      const move = s.depthLibs[libOff + t];
      if (move < 0) continue;
      if (board.pushMove(move, attacker) < 0) continue;
      s.nodes++;
      const atkInfo = board.analyzeChainInto(move, 2, s.tmpAnalysis);
      let caught = false;
      if (atkInfo.libertyCount >= 2) {
        caught = ladderSearch(board, targetIdx, defender, defender, attacker, depth + 1, maxDepth, s);
      }
      board.popMove();
      if (caught) return true;
    }
    return false;
  }

  // Defender's turn: inspect ONLY stones in the target chain (no full-board scan!)
  const area = board.total;
  const defOff = depth * area;
  const defLen = board.collectChainInto(targetIdx);
  const { chainBuf } = board.kernel;
  for (let i = 0; i < defLen; i++) {
    s.defStones[defOff + i] = chainBuf[i];
  }

  const stamp = nextSeenStamp(s);
  const capOff = depth * 16;
  let capCount = 0;
  const { neighbors, neighborOffsets: offsets } = board.topology;

  for (let i = 0; i < defLen && capCount < 16; i++) {
    const stoneIdx = s.defStones[defOff + i];
    for (let k = offsets[stoneIdx], end = offsets[stoneIdx + 1]; k < end; k++) {
      const n = neighbors[k];
      if (board.grid[n] !== attacker || s.seenOpp[n] === stamp) continue;
      s.seenOpp[n] = stamp;
      const oppInfo = board.analyzeChainInto(n, 2, s.tmpAnalysis);
      if (oppInfo.libertyCount !== 1 || oppInfo.lib0 < 0) continue;
      const capPt = oppInfo.lib0;
      let dup = false;
      for (let j = 0; j < capCount; j++) {
        if (s.depthCaps[capOff + j] === capPt) {
          dup = true;
          break;
        }
      }
      if (!dup && capCount < 16) s.depthCaps[capOff + capCount++] = capPt;
    }
  }

  // 1) Try capturing any adjacent 1-liberty attacker chain to escape
  for (let i = 0; i < capCount; i++) {
    const capPt = s.depthCaps[capOff + i];
    const caps = board.pushMove(capPt, defender);
    if (caps <= 0) {
      if (caps === 0) board.popMove();
      continue;
    }
    s.nodes++;
    const stillCaught = ladderSearch(board, targetIdx, attacker, defender, attacker, depth + 1, maxDepth, s);
    board.popMove();
    if (!stillCaught) return false;
  }

  // 2) Try extending onto own liberties
  const extCount = libCount === 1 ? 1 : 2;
  for (let t = 0; t < extCount; t++) {
    const move = s.depthLibs[libOff + t];
    if (move < 0) continue;
    if (board.pushMove(move, defender) < 0) continue;
    s.nodes++;
    const stillCaught = ladderSearch(board, targetIdx, attacker, defender, attacker, depth + 1, maxDepth, s);
    board.popMove();
    if (!stillCaught) return false;
  }

  return true;
}

/**
 * Chain-only undoable Ladder (축) reader with zero board clones and zero full-board scans.
 * Returns true if the chain at `targetIdx` is forcibly captured under `turnToMove`.
 */
export function isCapturedInLadder(
  board: FastBoard,
  targetIdx: number,
  turnToMove: PlayerColor,
  maxDepth = 28
): boolean {
  const defender = board.grid[targetIdx] as PlayerColor | 0;
  if (defender === EMPTY) return true;
  const clampedDepth = Math.min(MAX_LADDER_DEPTH, Math.max(1, maxDepth));
  const scratch = getLadderScratch(board.size);
  scratch.nodes = 0;
  return ladderSearch(board, targetIdx, turnToMove, defender, opponentColor(defender), 0, clampedDepth, scratch);
}

/**
 * Checks whether the single-stone throw-in just pushed at `idx` sets up a Snapback (환격).
 * Must be called immediately after pushing the candidate move onto `board`.
 */
export function isSnapbackThrowIn(
  board: FastBoard,
  idx: number,
  opp: PlayerColor,
  tmp: ChainAnalysis
): boolean {
  const { neighbors, neighborOffsets: offsets } = board.topology;
  for (let k = offsets[idx], end = offsets[idx + 1]; k < end; k++) {
    const n = neighbors[k];
    if (board.grid[n] !== opp) continue;
    const oppAtari = board.analyzeChainInto(n, 2, tmp);
    if (oppAtari.libertyCount !== 1 || oppAtari.stoneCount < 2 || oppAtari.lib0 < 0) continue;
    const capPt = oppAtari.lib0;
    const oppCap = board.pushMove(capPt, opp);
    if (oppCap < 0) continue;
    const afterCap = oppCap === 1 ? board.analyzeChainInto(capPt, 2, tmp).libertyCount : 0;
    board.popMove();
    if (oppCap === 1 && afterCap === 1) return true;
  }
  return false;
}

/** Detects classic empty-triangle (빈삼각) shape for `color` at `(x, y)` on pre-move grid. */
export function isEmptyTriangle(
  grid: Uint8Array,
  size: number,
  x: number,
  y: number,
  idx: number,
  color: PlayerColor
): boolean {
  const top = y > 0 && grid[idx - size] === color;
  const bot = y < size - 1 && grid[idx + size] === color;
  const lft = x > 0 && grid[idx - 1] === color;
  const rgt = x < size - 1 && grid[idx + 1] === color;
  return (
    (top && lft && grid[(y - 1) * size + (x - 1)] === EMPTY) ||
    (top && rgt && grid[(y - 1) * size + (x + 1)] === EMPTY) ||
    (bot && lft && grid[(y + 1) * size + (x - 1)] === EMPTY) ||
    (bot && rgt && grid[(y + 1) * size + (x + 1)] === EMPTY)
  );
}

export interface ShapeEvaluationInput {
  grid: Uint8Array;
  size: number;
  x: number;
  y: number;
  idx: number;
  color: PlayerColor;
  captured: number;
  ownNbrs: number;
  oppNbrs: number;
  ownDiags: number;
  oppDiags: number;
  afterOwnLibs: number;
  twoLibOppChains: number;
  connectsChains: boolean;
  isCasual: boolean;
  isFull: boolean;
  isMaster: boolean;
}

/** Evaluates Nakade, Ponnuki stability, Connection, Net/Geta, Empty Triangle, Tiger's Mouth, Hane & Peep. */
export function applyShapeAdjustments(baseScore: number, inp: ShapeEvaluationInput): number {
  const { isCasual, isFull, isMaster } = inp;
  let score = baseScore;

  if (isFull || isMaster) {
    // Nakade vital point (치중) inside opponent eye space
    if (inp.oppNbrs >= 3 && inp.ownNbrs === 0 && inp.captured === 0 && inp.afterOwnLibs >= 1) {
      score += isMaster ? 4.4 : 3.4;
    }
    // Capture stabilizing/connecting friendly stones (incl. Ponnuki)
    if (inp.captured > 0 && inp.ownDiags >= 1) {
      score += inp.ownDiags >= 2 ? (isMaster ? 5.2 : 4.2) : (isMaster ? 2.2 : 1.7);
    }
    // Merging >= 2 distinct friendly chains
    if (inp.connectsChains) {
      if (inp.oppNbrs >= 1 || inp.oppDiags >= 1) {
        score += isMaster ? 3.2 : 1.6;
        if (isMaster && inp.afterOwnLibs >= 3) score += 0.9;
      } else {
        score += isMaster ? 1.3 : 0.7;
      }
    }
    // Net / Geta tactical surround
    if (inp.twoLibOppChains >= 1 && inp.ownDiags >= 1 && inp.afterOwnLibs >= 2) {
      score += isMaster ? 1.9 : 1.4;
    }
    // Empty triangle penalty (softened if connecting distinct chains against opponent diagonal)
    if (
      inp.ownNbrs === 2 &&
      inp.oppNbrs === 0 &&
      inp.captured === 0 &&
      isEmptyTriangle(inp.grid, inp.size, inp.x, inp.y, inp.idx, inp.color)
    ) {
      score *= inp.connectsChains && inp.oppDiags >= 1 ? 0.82 : isMaster ? 0.35 : 0.42;
    }
    // Tiger's mouth (호구), Hane (젖힘), and Peep tension
    if (inp.ownDiags >= 1 && inp.ownNbrs === 1 && inp.oppNbrs >= 1) {
      score += isMaster ? 2.2 : 1.75;
    }
    if (inp.ownDiags >= 2 && inp.ownNbrs === 0 && inp.oppNbrs <= 1) {
      score += isMaster ? 1.65 : 1.35;
    }
    if (inp.oppDiags >= 2 && inp.ownNbrs === 0 && inp.captured === 0) {
      score += isMaster ? 1.1 : 0.85;
    }
  } else if (isCasual) {
    if (inp.ownDiags >= 1 && inp.ownNbrs === 1 && inp.oppNbrs >= 1) score += 0.8;
    if (inp.ownDiags >= 2 && inp.ownNbrs === 0 && inp.oppNbrs <= 1) score += 0.6;
  }

  return score;
}
