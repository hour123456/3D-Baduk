import {
  BLACK,
  BoardSize,
  EMPTY,
  GameResult,
  PlayerColor,
  RulesetType,
  ScoreBreakdown,
  WHITE,
  opponentColor,
} from './types';
import { getSharedGoKernel } from './goBoardKernel';
import { formatScoreResultText } from './messages';
import { getBoardTopology } from './topology';

/**
 * Computes radiological influence field across the board (+ for Black, - for White)
 * using double-buffered Bouzy 5-step dilation and linear Int16Array BFS to flag dead stones.
 */
export function estimateDeadStones(board: Uint8Array, size: BoardSize): Uint8Array {
  const topology = getBoardTopology(size);
  const total = topology.total;
  const neighbors = topology.neighbors;
  const offsets = topology.neighborOffsets;
  const deadMask = new Uint8Array(total);

  let field = new Float32Array(total);
  let next = new Float32Array(total);
  for (let i = 0; i < total; i++) {
    const c = board[i];
    if (c === BLACK) {
      field[i] = 16;
      next[i] = 16;
    } else if (c === WHITE) {
      field[i] = -16;
      next[i] = -16;
    }
  }

  for (let step = 0; step < 5; step++) {
    for (let idx = 0; idx < total; idx++) {
      if (board[idx] !== EMPTY) continue;
      let sum = field[idx] * 2;
      const start = offsets[idx];
      const end = offsets[idx + 1];
      const weight = 2 + (end - start);
      for (let k = start; k < end; k++) {
        sum += field[neighbors[k]];
      }
      next[idx] = sum / weight;
    }
    const tmp = field;
    field = next;
    next = tmp;
  }

  const kernel = getSharedGoKernel(size);
  const visited = new Uint8Array(total);
  const seenSpace = new Uint32Array(total);
  const qCell = new Int16Array(total);
  const qDist = new Uint8Array(total);
  let spaceStamp = 1;

  for (let idx = 0; idx < total; idx++) {
    const color = board[idx] as PlayerColor | 0;
    if (color === EMPTY || visited[idx]) continue;

    const stoneCount = kernel.collectChain(board, idx);
    const libertyCount = kernel.libertyLen;
    const chainBuf = kernel.chainBuf;
    for (let i = 0; i < stoneCount; i++) {
      visited[chainBuf[i]] = 1;
    }

    if (stoneCount >= 8 || libertyCount >= 5) continue;

    const sign = color === BLACK ? 1 : -1;
    const opp = opponentColor(color);
    let friendlyInfluenceSum = 0;
    let oppNeighborStones = 0;
    let friendlyExtendedSpace = 0;

    spaceStamp++;
    let head = 0;
    let tail = 0;
    const libBuf = kernel.libertyBuf;
    for (let i = 0; i < libertyCount; i++) {
      const lib = libBuf[i];
      seenSpace[lib] = spaceStamp;
      qCell[tail] = lib;
      qDist[tail] = 1;
      tail++;
      friendlyInfluenceSum += field[lib] * sign;
    }

    while (head < tail) {
      const cell = qCell[head];
      const dist = qDist[head];
      head++;
      friendlyExtendedSpace++;
      if (dist >= 3) continue;

      const start = offsets[cell];
      const end = offsets[cell + 1];
      for (let k = start; k < end; k++) {
        const n = neighbors[k];
        const nc = board[n];
        if (nc === EMPTY) {
          if (seenSpace[n] !== spaceStamp) {
            seenSpace[n] = spaceStamp;
            qCell[tail] = n;
            qDist[tail] = dist + 1;
            tail++;
          }
        } else if (nc === opp) {
          oppNeighborStones++;
        }
      }
    }

    const avgLibInfluence = libertyCount > 0 ? friendlyInfluenceSum / libertyCount : -10;
    const clearlyDead =
      (libertyCount === 1 && stoneCount <= 4 && avgLibInfluence < 1.5) ||
      (stoneCount <= 3 && friendlyExtendedSpace <= 4 && avgLibInfluence < -2.2 && oppNeighborStones >= 3) ||
      (stoneCount <= 5 && libertyCount <= 2 && friendlyExtendedSpace <= 3 && avgLibInfluence < -1.5);

    if (clearlyDead) {
      for (let i = 0; i < stoneCount; i++) {
        deadMask[chainBuf[i]] = 1;
      }
    }
  }

  return deadMask;
}

/**
 * Toggles the dead/alive state of the connected stone chain at (x, y).
 */
export function toggleDeadChainAt(
  board: Uint8Array,
  size: BoardSize,
  deadMask: Uint8Array,
  x: number,
  y: number
): Uint8Array {
  const nextMask = new Uint8Array(deadMask);
  if (x < 0 || x >= size || y < 0 || y >= size) return nextMask;
  const idx = y * size + x;
  if (board[idx] === EMPTY) return nextMask;

  const kernel = getSharedGoKernel(size);
  const stoneCount = kernel.collectChain(board, idx);
  const nextVal = nextMask[idx] ? 0 : 1;
  for (let i = 0; i < stoneCount; i++) {
    nextMask[kernel.chainBuf[i]] = nextVal;
  }
  return nextMask;
}

export function calculateScore(params: {
  board: Uint8Array;
  size: BoardSize;
  ruleset: RulesetType;
  komi: number;
  captures: { black: number; white: number };
  deadStoneMask?: Uint8Array;
}): ScoreBreakdown {
  const { board, size, ruleset, komi, captures } = params;
  const topology = getBoardTopology(size);
  const total = topology.total;
  const neighbors = topology.neighbors;
  const offsets = topology.neighborOffsets;
  const deadStoneMask = params.deadStoneMask ? new Uint8Array(params.deadStoneMask) : new Uint8Array(total);

  const effective = new Uint8Array(board);
  let deadBlackStones = 0;
  let deadWhiteStones = 0;
  let blackAliveStones = 0;
  let whiteAliveStones = 0;

  for (let i = 0; i < total; i++) {
    const stone = board[i];
    if (stone === BLACK) {
      if (deadStoneMask[i]) {
        effective[i] = EMPTY;
        deadBlackStones++;
      } else {
        blackAliveStones++;
      }
    } else if (stone === WHITE) {
      if (deadStoneMask[i]) {
        effective[i] = EMPTY;
        deadWhiteStones++;
      } else {
        whiteAliveStones++;
      }
    }
  }

  const visited = new Uint8Array(total);
  const territoryMap = new Int8Array(total);
  const region = new Int16Array(total);
  const stack = new Int16Array(total);
  let blackTerritory = 0;
  let whiteTerritory = 0;
  let dameCount = 0;

  for (let i = 0; i < total; i++) {
    if (effective[i] !== EMPTY || visited[i]) continue;

    let rLen = 0;
    let sp = 0;
    visited[i] = 1;
    stack[sp++] = i;
    let touchesBlack = false;
    let touchesWhite = false;

    while (sp > 0) {
      const curr = stack[--sp];
      region[rLen++] = curr;
      const start = offsets[curr];
      const end = offsets[curr + 1];
      for (let k = start; k < end; k++) {
        const nIdx = neighbors[k];
        const c = effective[nIdx];
        if (c === EMPTY) {
          if (!visited[nIdx]) {
            visited[nIdx] = 1;
            stack[sp++] = nIdx;
          }
        } else if (c === BLACK) {
          touchesBlack = true;
        } else if (c === WHITE) {
          touchesWhite = true;
        }
      }
    }

    if (touchesBlack && !touchesWhite) {
      blackTerritory += rLen;
      for (let j = 0; j < rLen; j++) territoryMap[region[j]] = BLACK;
    } else if (touchesWhite && !touchesBlack) {
      whiteTerritory += rLen;
      for (let j = 0; j < rLen; j++) territoryMap[region[j]] = WHITE;
    } else {
      dameCount += rLen;
    }
  }

  let blackTotal: number;
  let whiteTotal: number;
  if (ruleset === 'korean') {
    blackTotal = blackTerritory + captures.black + deadWhiteStones;
    whiteTotal = whiteTerritory + captures.white + deadBlackStones + komi;
  } else {
    blackTotal = blackAliveStones + blackTerritory;
    whiteTotal = whiteAliveStones + whiteTerritory + komi;
  }

  const diff = blackTotal - whiteTotal;
  let winner: PlayerColor | 'draw' = 'draw';
  if (Math.abs(diff) > 1e-6) {
    winner = diff > 0 ? BLACK : WHITE;
  }
  const margin = Math.round(Math.abs(diff) * 10) / 10;

  return {
    ruleset,
    komi,
    blackTerritory,
    whiteTerritory,
    blackAliveStones,
    whiteAliveStones,
    blackCapturesDuringPlay: captures.black,
    whiteCapturesDuringPlay: captures.white,
    deadBlackStones,
    deadWhiteStones,
    dameCount,
    blackTotal,
    whiteTotal,
    winner,
    margin,
    territoryMap,
    deadStoneMask,
  };
}

export function buildScoreGameResult(breakdown: ScoreBreakdown): GameResult {
  return {
    winner: breakdown.winner,
    reason: 'score',
    margin: breakdown.margin,
    scoreBreakdown: breakdown,
    summaryText: formatScoreResultText(breakdown.winner, breakdown.margin),
  };
}
