import {
  BLACK, BoardSize, EMPTY, PlayerColor, RulesetType, WHITE, opponentColor,
} from '../../rules/types';
import { BoardTopology, getBoardTopology } from '../../rules/topology';
import { GoBoardKernel } from '../../rules/goBoardKernel';
import { combineHash, stoneZobristHi, stoneZobristLo, writeBoardHashDual } from '../../rules/zobrist';

export interface ChainAnalysis {
  stoneCount: number;
  libertyCount: number;
  lib0: number;
  lib1: number;
}

export type SuperkoChecker = (hashHi: number, hashLo: number) => boolean;

const INITIAL_UNDO_DEPTH = 96;
const INITIAL_UNDO_CAPS = 512;
const STAMP_WRAP = 0xfffffff0;

/**
 * High-speed flat-array Go simulator built on `GoBoardKernel` with dual 32-bit
 * Zobrist hashes, early-exit `analyzeChainInto`, and zero-clone `pushMove`/`popMove`.
 */
export class FastBoard {
  public readonly size: BoardSize;
  public readonly total: number;
  public readonly grid: Uint8Array;
  public readonly topology: BoardTopology;
  public readonly kernel: GoBoardKernel;

  public koIdx = -1;
  public capturesBlack = 0;
  public capturesWhite = 0;
  public hashHi = 0;
  public hashLo = 0;

  private readonly hashDualScratch = new Uint32Array(2);
  private readonly visited: Uint32Array;
  private readonly libVisited: Uint32Array;
  private readonly stack: Int16Array;
  private visitStamp = 1;
  private libStamp = 1;

  public readonly analysisScratch: ChainAnalysis = { stoneCount: 0, libertyCount: 0, lib0: -1, lib1: -1 };

  private undoIdx = new Int16Array(INITIAL_UNDO_DEPTH);
  private undoColor = new Uint8Array(INITIAL_UNDO_DEPTH);
  private undoHashHi = new Uint32Array(INITIAL_UNDO_DEPTH);
  private undoHashLo = new Uint32Array(INITIAL_UNDO_DEPTH);
  private undoKo = new Int16Array(INITIAL_UNDO_DEPTH);
  private undoCapStart = new Int32Array(INITIAL_UNDO_DEPTH);
  private undoCapLen = new Int16Array(INITIAL_UNDO_DEPTH);
  private undoCapStones = new Int16Array(INITIAL_UNDO_CAPS);
  private undoTop = 0;
  private undoCapTop = 0;

  constructor(size: BoardSize) {
    this.size = size;
    this.total = size * size;
    this.grid = new Uint8Array(this.total);
    this.topology = getBoardTopology(size);
    this.kernel = new GoBoardKernel(size);
    this.visited = new Uint32Array(this.total);
    this.libVisited = new Uint32Array(this.total);
    this.stack = new Int16Array(this.total);
  }

  public get hash(): bigint { return combineHash(this.hashHi, this.hashLo); }
  public get undoDepth(): number { return this.undoTop; }
  public clearUndoStack(): void { this.undoTop = 0; this.undoCapTop = 0; }
  public applyPass(): void { this.koIdx = -1; }

  public copyFromState(
    board: Uint8Array, koIdx: number, capturesBlack: number, capturesWhite: number,
    hashHi?: number, hashLo?: number
  ): void {
    this.grid.set(board);
    this.koIdx = koIdx;
    this.capturesBlack = capturesBlack;
    this.capturesWhite = capturesWhite;
    this.undoTop = 0;
    this.undoCapTop = 0;
    if (hashHi !== undefined && hashLo !== undefined) {
      this.hashHi = hashHi >>> 0;
      this.hashLo = hashLo >>> 0;
    } else {
      writeBoardHashDual(board, this.size, this.hashDualScratch);
      this.hashHi = this.hashDualScratch[0];
      this.hashLo = this.hashDualScratch[1];
    }
  }

  public copyFrom(other: FastBoard): void {
    this.grid.set(other.grid);
    this.koIdx = other.koIdx;
    this.capturesBlack = other.capturesBlack;
    this.capturesWhite = other.capturesWhite;
    this.hashHi = other.hashHi;
    this.hashLo = other.hashLo;
    this.undoTop = 0;
    this.undoCapTop = 0;
  }

  public clone(): FastBoard {
    const c = new FastBoard(this.size);
    c.copyFrom(this);
    return c;
  }

  private bumpVisitStamp(): number {
    if (++this.visitStamp >= STAMP_WRAP) { this.visited.fill(0); this.visitStamp = 1; }
    return this.visitStamp;
  }

  private bumpLibStamp(): number {
    if (++this.libStamp >= STAMP_WRAP) { this.libVisited.fill(0); this.libStamp = 1; }
    return this.libStamp;
  }

  /** Zero-alloc chain analyzer with true early exit once `libertyCount >= maxLimit`. */
  public analyzeChainInto(
    startIdx: number, maxLimit = 4, out: ChainAnalysis = this.analysisScratch
  ): ChainAnalysis {
    const color = this.grid[startIdx];
    if (color === EMPTY) {
      out.stoneCount = 0; out.libertyCount = 0; out.lib0 = -1; out.lib1 = -1;
      return out;
    }
    const vStamp = this.bumpVisitStamp();
    const lStamp = this.bumpLibStamp();
    const { neighbors, neighborOffsets: offsets } = this.topology;
    let sp = 0, stoneCount = 0, libertyCount = 0, lib0 = -1, lib1 = -1;

    this.visited[startIdx] = vStamp;
    this.stack[sp++] = startIdx;
    while (sp > 0) {
      const curr = this.stack[--sp];
      stoneCount++;
      for (let k = offsets[curr], end = offsets[curr + 1]; k < end; k++) {
        const n = neighbors[k];
        const nc = this.grid[n];
        if (nc === EMPTY) {
          if (this.libVisited[n] !== lStamp) {
            this.libVisited[n] = lStamp;
            if (libertyCount === 0) lib0 = n;
            else if (libertyCount === 1) lib1 = n;
            if (++libertyCount >= maxLimit) {
              out.stoneCount = stoneCount; out.libertyCount = libertyCount;
              out.lib0 = lib0; out.lib1 = lib1;
              return out;
            }
          }
        } else if (nc === color && this.visited[n] !== vStamp) {
          this.visited[n] = vStamp;
          this.stack[sp++] = n;
        }
      }
    }
    out.stoneCount = stoneCount; out.libertyCount = libertyCount; out.lib0 = lib0; out.lib1 = lib1;
    return out;
  }

  /** Checks on the pre-move board whether playing `color` at `idx` merges >= 2 distinct friendly chains. */
  public connectsDistinctChains(idx: number, color: PlayerColor): boolean {
    const { neighbors, neighborOffsets: offsets } = this.topology;
    const start = offsets[idx], end = offsets[idx + 1];
    let firstOwn = -1, ownCount = 0;
    for (let k = start; k < end; k++) {
      const n = neighbors[k];
      if (this.grid[n] === color) { if (firstOwn < 0) firstOwn = n; ownCount++; }
    }
    if (ownCount < 2) return false;
    const vStamp = this.bumpVisitStamp();
    let sp = 0;
    this.visited[firstOwn] = vStamp;
    this.stack[sp++] = firstOwn;
    while (sp > 0) {
      const curr = this.stack[--sp];
      for (let k = offsets[curr], cEnd = offsets[curr + 1]; k < cEnd; k++) {
        const n = neighbors[k];
        if (this.grid[n] === color && this.visited[n] !== vStamp) {
          this.visited[n] = vStamp;
          this.stack[sp++] = n;
        }
      }
    }
    for (let k = start; k < end; k++) {
      const n = neighbors[k];
      if (this.grid[n] === color && this.visited[n] !== vStamp) return true;
    }
    return false;
  }

  public collectChainInto(startIdx: number): number {
    return this.kernel.collectChain(this.grid, startIdx);
  }

  private ensureUndoCapacity(extraCaps: number): void {
    if (this.undoTop >= this.undoIdx.length) {
      const n = this.undoIdx.length * 2;
      const g16 = (a: ArrayLike<number>) => { const b = new Int16Array(n); b.set(a); return b; };
      const g8 = (a: ArrayLike<number>) => { const b = new Uint8Array(n); b.set(a); return b; };
      const gU32 = (a: ArrayLike<number>) => { const b = new Uint32Array(n); b.set(a); return b; };
      const gI32 = (a: ArrayLike<number>) => { const b = new Int32Array(n); b.set(a); return b; };
      this.undoIdx = g16(this.undoIdx); this.undoColor = g8(this.undoColor);
      this.undoHashHi = gU32(this.undoHashHi); this.undoHashLo = gU32(this.undoHashLo);
      this.undoKo = g16(this.undoKo); this.undoCapStart = gI32(this.undoCapStart);
      this.undoCapLen = g16(this.undoCapLen);
    }
    if (this.undoCapTop + extraCaps > this.undoCapStones.length) {
      let nextCap = this.undoCapStones.length * 2;
      while (nextCap < this.undoCapTop + extraCaps) nextCap *= 2;
      const b = new Int16Array(nextCap);
      b.set(this.undoCapStones);
      this.undoCapStones = b;
    }
  }

  /** Plays permanently (no undo record). Fully rolls back board & hash on suicide/ko/superko. */
  public play(idx: number, color: PlayerColor, forbiddenHashes?: Set<bigint> | null): number {
    const superko: SuperkoChecker | null =
      forbiddenHashes && forbiddenHashes.size > 0
        ? (hi: number, lo: number) => forbiddenHashes.has(combineHash(hi, lo))
        : null;
    return this.playWithSuperko(idx, color, superko);
  }

  public playWithSuperko(idx: number, color: PlayerColor, isSuperko: SuperkoChecker | null): number {
    const ok = this.kernel.probeMove(
      this.grid, idx, color, this.hashHi, this.hashLo, this.koIdx, 0, 0, false, isSuperko, true
    );
    if (!ok) return -1;
    this.hashHi = this.kernel.nextHashHi;
    this.hashLo = this.kernel.nextHashLo;
    this.koIdx = this.kernel.nextKoIdx;
    const caps = this.kernel.captureLen;
    if (caps > 0) { if (color === BLACK) this.capturesBlack += caps; else this.capturesWhite += caps; }
    return caps;
  }

  /** Plays and pushes an undo frame; returns captured count (`>= 0`) or `-1` with full rollback. */
  public pushMove(idx: number, color: PlayerColor, isSuperko: SuperkoChecker | null = null): number {
    const prevHashHi = this.hashHi, prevHashLo = this.hashLo, prevKo = this.koIdx;
    const caps = this.playWithSuperko(idx, color, isSuperko);
    if (caps < 0) return -1;
    this.ensureUndoCapacity(caps);
    const slot = this.undoTop++;
    this.undoIdx[slot] = idx; this.undoColor[slot] = color;
    this.undoHashHi[slot] = prevHashHi; this.undoHashLo[slot] = prevHashLo;
    this.undoKo[slot] = prevKo; this.undoCapStart[slot] = this.undoCapTop;
    this.undoCapLen[slot] = caps;
    for (let i = 0; i < caps; i++) this.undoCapStones[this.undoCapTop++] = this.kernel.captureBuf[i];
    return caps;
  }

  /** Reverts the most recent `pushMove`, restoring stones, captures, ko, and dual hash. */
  public popMove(): void {
    if (this.undoTop <= 0) return;
    const slot = --this.undoTop;
    const idx = this.undoIdx[slot], color = this.undoColor[slot] as PlayerColor;
    const opp = opponentColor(color), capStart = this.undoCapStart[slot], capLen = this.undoCapLen[slot];
    this.grid[idx] = EMPTY;
    for (let i = 0; i < capLen; i++) this.grid[this.undoCapStones[capStart + i]] = opp;
    if (capLen > 0) { if (color === BLACK) this.capturesBlack -= capLen; else this.capturesWhite -= capLen; }
    this.undoCapTop = capStart;
    this.hashHi = this.undoHashHi[slot]; this.hashLo = this.undoHashLo[slot]; this.koIdx = this.undoKo[slot];
  }

  public toggleHashStone(idx: number, color: PlayerColor): void {
    this.hashHi = (this.hashHi ^ stoneZobristHi(idx, color)) >>> 0;
    this.hashLo = (this.hashLo ^ stoneZobristLo(idx, color)) >>> 0;
  }

  public isLegal(idx: number, color: PlayerColor, forbiddenHashes?: Set<bigint> | null): boolean {
    if (idx < 0 || idx >= this.total || this.grid[idx] !== EMPTY || idx === this.koIdx) return false;
    const hasSuperko = forbiddenHashes !== undefined && forbiddenHashes !== null && forbiddenHashes.size > 0;
    if (!hasSuperko) {
      const { neighbors, neighborOffsets: offsets } = this.topology;
      for (let k = offsets[idx], end = offsets[idx + 1]; k < end; k++) {
        if (this.grid[neighbors[k]] === EMPTY) return true;
      }
    }
    const superko: SuperkoChecker | null = hasSuperko
      ? (hi: number, lo: number) => forbiddenHashes.has(combineHash(hi, lo))
      : null;
    return this.kernel.probeMove(
      this.grid, idx, color, this.hashHi, this.hashLo, this.koIdx, 0, 0, false, superko, false
    );
  }

  public isTrueEye(idx: number, color: PlayerColor): boolean {
    if (this.grid[idx] !== EMPTY) return false;
    const { neighbors, neighborOffsets: nOff, diagonals, diagonalOffsets: dOff } = this.topology;
    for (let k = nOff[idx], end = nOff[idx + 1]; k < end; k++) if (this.grid[neighbors[k]] !== color) return false;
    const opp = opponentColor(color), dStart = dOff[idx], dEnd = dOff[idx + 1];
    let oppDiag = 0;
    for (let k = dStart; k < dEnd; k++) if (this.grid[diagonals[k]] === opp) oppDiag++;
    return dEnd - dStart === 4 ? oppDiag <= 1 : oppDiag === 0;
  }

  /** Fast end-of-rollout score evaluation returning `Black - White` points. */
  public evaluateRolloutScore(ruleset: RulesetType, komi: number): number {
    const { neighbors, neighborOffsets: offsets } = this.topology;
    const isChinese = ruleset === 'chinese';
    let blackPts = isChinese ? 0 : this.capturesBlack;
    let whitePts = isChinese ? 0 : this.capturesWhite;
    for (let i = 0; i < this.total; i++) {
      const c = this.grid[i];
      if (c === BLACK) { if (isChinese) blackPts++; }
      else if (c === WHITE) { if (isChinese) whitePts++; }
      else {
        let seenB = false, seenW = false;
        for (let k = offsets[i], end = offsets[i + 1]; k < end; k++) {
          const nc = this.grid[neighbors[k]];
          if (nc === BLACK) seenB = true; else if (nc === WHITE) seenW = true;
        }
        if (seenB && !seenW) blackPts++; else if (seenW && !seenB) whitePts++;
      }
    }
    return blackPts - (whitePts + komi);
  }
}
