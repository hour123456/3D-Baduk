import { BLACK, BoardSize, PlayerColor, StoneColor, WHITE } from './types';

const MAX_CELLS = 19 * 19;
const TABLE_LEN = MAX_CELLS * 2;
const MASK_64 = 0xffffffffffffffffn;
const MASK_32 = 0xffffffffn;

// Deterministic SplitMix64 generator so hashes are reproducible across threads & sessions
class SplitMix64 {
  private state: bigint;

  constructor(seed: bigint) {
    this.state = seed & MASK_64;
  }

  next(): bigint {
    this.state = (this.state + 0x9e3779b97f4a7c15n) & MASK_64;
    let z = this.state;
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK_64;
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK_64;
    return (z ^ (z >> 31n)) & MASK_64;
  }
}

const rng = new SplitMix64(0x2026bad0c3d9a7f1n);

// [cellIndex * 2 + (color - 1)] -> 64-bit random key + zero-alloc dual 32-bit tables
const ZOBRIST_TABLE = new BigUint64Array(TABLE_LEN);
export const ZOBRIST_HI = new Uint32Array(TABLE_LEN);
export const ZOBRIST_LO = new Uint32Array(TABLE_LEN);

for (let i = 0; i < TABLE_LEN; i++) {
  const key = rng.next();
  ZOBRIST_TABLE[i] = key;
  ZOBRIST_HI[i] = Number((key >> 32n) & MASK_32) >>> 0;
  ZOBRIST_LO[i] = Number(key & MASK_32) >>> 0;
}

export function stoneZobristIndex(cellIndex: number, color: PlayerColor): number {
  return cellIndex * 2 + (color === BLACK ? 0 : 1);
}

export function stoneZobristHi(cellIndex: number, color: PlayerColor): number {
  return ZOBRIST_HI[cellIndex * 2 + (color === BLACK ? 0 : 1)];
}

export function stoneZobristLo(cellIndex: number, color: PlayerColor): number {
  return ZOBRIST_LO[cellIndex * 2 + (color === BLACK ? 0 : 1)];
}

export function combineHash(hi: number, lo: number): bigint {
  return (BigInt(hi >>> 0) << 32n) | BigInt(lo >>> 0);
}

export function stoneZobristKey(cellIndex: number, color: PlayerColor): bigint {
  const offset = color === BLACK ? 0 : 1;
  return ZOBRIST_TABLE[cellIndex * 2 + offset];
}

export function writeBoardHashDual(board: Uint8Array, size: BoardSize, out: Uint32Array): void {
  let hi = 0;
  let lo = 0;
  const total = size * size;
  for (let i = 0; i < total; i++) {
    const stone = board[i] as StoneColor;
    if (stone === BLACK || stone === WHITE) {
      const k = i * 2 + (stone === BLACK ? 0 : 1);
      hi = (hi ^ ZOBRIST_HI[k]) >>> 0;
      lo = (lo ^ ZOBRIST_LO[k]) >>> 0;
    }
  }
  out[0] = hi;
  out[1] = lo;
}

export function computeBoardHash(board: Uint8Array, size: BoardSize): bigint {
  let hi = 0;
  let lo = 0;
  const total = size * size;
  for (let i = 0; i < total; i++) {
    const stone = board[i] as StoneColor;
    if (stone === BLACK || stone === WHITE) {
      const k = i * 2 + (stone === BLACK ? 0 : 1);
      hi = (hi ^ ZOBRIST_HI[k]) >>> 0;
      lo = (lo ^ ZOBRIST_LO[k]) >>> 0;
    }
  }
  return combineHash(hi, lo);
}
