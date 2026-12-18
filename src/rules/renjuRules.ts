import { BLACK, Coord, EMPTY, IllegalMoveReason, OmokRulesetType, PlayerColor, WHITE } from './types';

export const OMOK_AXES: ReadonlyArray<readonly [number, number]> = [[1, 0], [0, 1], [1, 1], [1, -1]];
export const FORBIDDEN_NONE = 0;
export const FORBIDDEN_OVERLINE = 1;
export const FORBIDDEN_DOUBLE_FOUR = 2;
export const FORBIDDEN_DOUBLE_THREE = 3;

export type ForbiddenReason = Extract<IllegalMoveReason, 'OVERLINE' | 'DOUBLE_FOUR' | 'DOUBLE_THREE'>;

export interface LineCheckResult {
  won: boolean;
  exactFive: boolean;
  overline: boolean;
  winLength: number;
  winningLine: Coord[];
}

export function decodeForbiddenReason(code: number): ForbiddenReason | undefined {
  if (code === FORBIDDEN_OVERLINE) return 'OVERLINE';
  if (code === FORBIDDEN_DOUBLE_FOUR) return 'DOUBLE_FOUR';
  if (code === FORBIDDEN_DOUBLE_THREE) return 'DOUBLE_THREE';
  return undefined;
}

function encodeForbiddenReason(reason: ForbiddenReason): number {
  return reason === 'OVERLINE' ? FORBIDDEN_OVERLINE : reason === 'DOUBLE_FOUR' ? FORBIDDEN_DOUBLE_FOUR : FORBIDDEN_DOUBLE_THREE;
}

function inBounds(size: number, x: number, y: number): boolean {
  return x >= 0 && x < size && y >= 0 && y < size;
}

/** Counts contiguous stones of `color` strictly adjacent to (x, y) in direction (dx, dy). */
export function countDirection(
  board: Uint8Array, size: number, x: number, y: number, dx: number, dy: number, color: PlayerColor
): number {
  let count = 0;
  let cx = x + dx;
  let cy = y + dy;
  while (inBounds(size, cx, cy) && board[cy * size + cx] === color) {
    count++;
    cx += dx;
    cy += dy;
  }
  return count;
}

/** Zero-allocation contiguous line length through (x, y) assuming (x, y) is `color`. */
export function countLineLength(
  board: Uint8Array, size: number, x: number, y: number, dx: number, dy: number, color: PlayerColor
): number {
  return countDirection(board, size, x, y, -dx, -dy, color) + 1 + countDirection(board, size, x, y, dx, dy, color);
}

/** Zero-allocation win check without mutating `board`. */
export function hasWinAt(
  board: Uint8Array, size: number, x: number, y: number, color: PlayerColor, ruleset: OmokRulesetType
): boolean {
  const allowOverline = color === WHITE || ruleset === 'freestyle';
  for (let i = 0; i < 4; i++) {
    const len = countLineLength(board, size, x, y, OMOK_AXES[i][0], OMOK_AXES[i][1], color);
    if (len === 5 || (allowOverline && len >= 6)) return true;
  }
  return false;
}

function buildLineCoords(x: number, y: number, dx: number, dy: number, back: number, fwd: number): Coord[] {
  const len = back + 1 + fwd;
  const line: Coord[] = new Array(len);
  let cx = x - dx * back;
  let cy = y - dy * back;
  for (let i = 0; i < len; i++) {
    line[i] = { x: cx, y: cy };
    cx += dx;
    cy += dy;
  }
  return line;
}

/** Full win check preserving full 6+ overline length in `winningLine`. Zero-alloc on non-wins. */
export function checkWinAt(
  board: Uint8Array, size: number, x: number, y: number, color: PlayerColor, ruleset: OmokRulesetType
): LineCheckResult {
  let exactFive = false;
  let overline = false;
  let winLength = 0;
  let winningLine: Coord[] = [];
  const allowOverline = color === WHITE || ruleset === 'freestyle';

  for (let i = 0; i < 4; i++) {
    const [dx, dy] = OMOK_AXES[i];
    const back = countDirection(board, size, x, y, -dx, -dy, color);
    const fwd = countDirection(board, size, x, y, dx, dy, color);
    const len = back + 1 + fwd;
    if (len === 5) {
      exactFive = true;
      winLength = 5;
      winningLine = buildLineCoords(x, y, dx, dy, back, fwd);
      break;
    }
    if (len >= 6) {
      overline = true;
      if (allowOverline) {
        winLength = len;
        winningLine = buildLineCoords(x, y, dx, dy, back, fwd);
        break;
      }
    }
  }
  return { won: exactFive || (overline && allowOverline), exactFive, overline, winLength, winningLine };
}

/**
 * Inspects exact-5 completions on axis (dx, dy) that STRICTLY INCLUDE (x, y) (relative offset 0).
 * Returns count of distinct Four threats (0, 1, or 2), or checks Straight Open Four containing `mustInclude`.
 */
function scanExactFiveOffsets(
  board: Uint8Array, size: number, x: number, y: number, dx: number, dy: number, mustInclude: number | null
): number {
  let off0 = 0;
  let off1 = 0;
  let offCount = 0;
  for (let k = -4; k <= 4; k++) {
    if (k === 0) continue;
    const tx = x + dx * k;
    const ty = y + dy * k;
    if (!inBounds(size, tx, ty) || board[ty * size + tx] !== EMPTY) continue;
    const back = countDirection(board, size, tx, ty, -dx, -dy, BLACK);
    const fwd = countDirection(board, size, tx, ty, dx, dy, BLACK);
    // Exact 5-in-a-row AND must span candidate (x, y) at relative offset 0
    if (back + 1 + fwd !== 5 || k - back > 0 || k + fwd < 0) continue;
    if (offCount === 0) off0 = k;
    else if (offCount === 1) off1 = k;
    if (++offCount >= 3) return mustInclude === null ? 2 : 0;
  }

  if (mustInclude !== null) {
    if (offCount !== 2 || off1 - off0 !== 5 || mustInclude <= off0 || mustInclude >= off1) return 0;
    for (let p = off0 + 1; p < off1; p++) {
      const cx = x + dx * p;
      const cy = y + dy * p;
      if (!inBounds(size, cx, cy) || board[cy * size + cx] !== BLACK) return 0;
    }
    return 1;
  }

  if (offCount <= 1) return offCount;
  if (off1 - off0 === 5) {
    for (let m = off0 + 1; m < off1; m++) {
      const cx = x + dx * m;
      const cy = y + dy * m;
      if (!inBounds(size, cx, cy) || board[cy * size + cx] !== BLACK) return 2;
    }
    return 1; // Single Straight Open Four (활사)
  }
  return 2; // Split double-four on one axis
}

/**
 * Evaluates whether empty cell (x, y) is a Renju forbidden move for BLACK.
 * Exact-5 overrides all forbidden conditions per RIF Renju rules.
 */
export function checkRenjuForbidden(
  board: Uint8Array, size: number, x: number, y: number, depth = 0
): { forbidden: boolean; reason?: ForbiddenReason } {
  if (depth > 8) return { forbidden: false };
  const idx = y * size + x;
  if (board[idx] !== EMPTY) return { forbidden: false };

  board[idx] = BLACK;
  try {
    let hasExactFive = false;
    let hasOverline = false;
    for (let i = 0; i < 4; i++) {
      const len = countLineLength(board, size, x, y, OMOK_AXES[i][0], OMOK_AXES[i][1], BLACK);
      if (len === 5) { hasExactFive = true; break; }
      if (len >= 6) hasOverline = true;
    }
    if (hasExactFive) return { forbidden: false };
    if (hasOverline) return { forbidden: true, reason: 'OVERLINE' };

    let totalFours = 0;
    for (let i = 0; i < 4; i++) {
      totalFours += scanExactFiveOffsets(board, size, x, y, OMOK_AXES[i][0], OMOK_AXES[i][1], null);
      if (totalFours >= 2) return { forbidden: true, reason: 'DOUBLE_FOUR' };
    }

    let openThrees = 0;
    for (let i = 0; i < 4; i++) {
      const [dx, dy] = OMOK_AXES[i];
      let axisHasOpenThree = false;
      for (let k = -3; k <= 3; k++) {
        if (k === 0) continue;
        const tx = x + dx * k;
        const ty = y + dy * k;
        if (!inBounds(size, tx, ty) || board[ty * size + tx] !== EMPTY) continue;
        const tIdx = ty * size + tx;
        board[tIdx] = BLACK;
        const isOpenFour = scanExactFiveOffsets(board, size, tx, ty, dx, dy, -k) === 1;
        board[tIdx] = EMPTY;
        if (isOpenFour && !checkRenjuForbidden(board, size, tx, ty, depth + 1).forbidden) {
          axisHasOpenThree = true;
          break;
        }
      }
      if (axisHasOpenThree && ++openThrees >= 2) return { forbidden: true, reason: 'DOUBLE_THREE' };
    }
    return { forbidden: false };
  } finally {
    board[idx] = EMPTY;
  }
}

/**
 * Computes forbidden bitmask (`FORBIDDEN_*`) for all empty intersections for O(1) hover checks.
 * Lossless filter: any 3-3, 4-4, or one-sided overline has >= 2 Black stones within distance 2 on rays.
 */
export function computeForbiddenMask(
  board: Uint8Array, size: number, outMask: Uint8Array, outCoords?: Coord[]
): void {
  outMask.fill(FORBIDDEN_NONE);
  if (outCoords) outCoords.length = 0;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = y * size + x;
      if (board[idx] !== EMPTY) continue;
      let nearBlack = 0;
      for (let i = 0; i < 4 && nearBlack < 2; i++) {
        const [dx, dy] = OMOK_AXES[i];
        for (let step = 1; step <= 2; step++) {
          if (inBounds(size, x + dx * step, y + dy * step) && board[(y + dy * step) * size + (x + dx * step)] === BLACK) nearBlack++;
          if (inBounds(size, x - dx * step, y - dy * step) && board[(y - dy * step) * size + (x - dx * step)] === BLACK) nearBlack++;
        }
      }
      if (nearBlack < 2) continue;
      const check = checkRenjuForbidden(board, size, x, y);
      if (check.forbidden && check.reason) {
        outMask[idx] = encodeForbiddenReason(check.reason);
        if (outCoords) outCoords.push({ x, y });
      }
    }
  }
}
