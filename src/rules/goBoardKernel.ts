import { BoardSize, EMPTY, IllegalMoveReason, PlayerColor, opponentColor } from './types';
import { BoardTopology, getBoardTopology } from './topology';
import { stoneZobristHi, stoneZobristLo } from './zobrist';

export interface ChainInfo {
  stones: number[];
  liberties: Set<number>;
}

const STAMP_WRAP = 0xfffffff0;

/**
 * Reusable-scratch, zero-allocation Go rules kernel shared by GoEngine and AI FastBoard.
 * Uses monotonic stamp arrays instead of clearing visited buffers per query.
 */
export class GoBoardKernel {
  public readonly size: BoardSize;
  public readonly total: number;
  public readonly topology: BoardTopology;
  private readonly visited: Uint32Array;
  private readonly libVisited: Uint32Array;
  private readonly stack: Int16Array;
  private stamp = 1;
  private libStamp = 1;

  public readonly chainBuf: Int16Array;
  public readonly libertyBuf: Int16Array;
  public readonly captureBuf: Int16Array;
  public chainLen = 0;
  public libertyLen = 0;
  public captureLen = 0;

  public nextHashHi = 0;
  public nextHashLo = 0;
  public nextKoIdx = -1;
  public adjacentOpponentCount = 0;
  public adjacentTotalCount = 0;
  public lastFailReason: IllegalMoveReason | undefined = undefined;

  constructor(size: BoardSize) {
    this.size = size;
    this.total = size * size;
    this.topology = getBoardTopology(size);
    this.visited = new Uint32Array(this.total);
    this.libVisited = new Uint32Array(this.total);
    this.stack = new Int16Array(this.total);
    this.chainBuf = new Int16Array(this.total);
    this.libertyBuf = new Int16Array(this.total);
    this.captureBuf = new Int16Array(this.total);
  }

  private nextVisitStamp(): number {
    if (++this.stamp >= STAMP_WRAP) {
      this.visited.fill(0);
      this.stamp = 1;
    }
    return this.stamp;
  }

  private nextLibertyStamp(): number {
    if (++this.libStamp >= STAMP_WRAP) {
      this.libVisited.fill(0);
      this.libStamp = 1;
    }
    return this.libStamp;
  }

  /** Counts unique liberties of chain at `startIdx`, exiting immediately at `maxLimit`. */
  public countLiberties(board: Uint8Array, startIdx: number, maxLimit = this.total): number {
    if (maxLimit <= 0) return 0;
    const target = board[startIdx];
    if (target === EMPTY) return 0;
    const vStamp = this.nextVisitStamp();
    const lStamp = this.nextLibertyStamp();
    const { neighbors, neighborOffsets: offsets } = this.topology;
    let sp = 0;
    let libs = 0;
    this.visited[startIdx] = vStamp;
    this.stack[sp++] = startIdx;

    while (sp > 0) {
      const idx = this.stack[--sp];
      for (let k = offsets[idx], end = offsets[idx + 1]; k < end; k++) {
        const n = neighbors[k];
        const c = board[n];
        if (c === EMPTY) {
          if (this.libVisited[n] !== lStamp) {
            this.libVisited[n] = lStamp;
            if (++libs >= maxLimit) return libs;
          }
        } else if (c === target && this.visited[n] !== vStamp) {
          this.visited[n] = vStamp;
          this.stack[sp++] = n;
        }
      }
    }
    return libs;
  }

  /** Collects every stone and unique liberty into `chainBuf`/`libertyBuf`. */
  public collectChain(board: Uint8Array, startIdx: number): number {
    this.chainLen = 0;
    this.libertyLen = 0;
    const target = board[startIdx];
    if (target === EMPTY) return 0;
    const vStamp = this.nextVisitStamp();
    const lStamp = this.nextLibertyStamp();
    const { neighbors, neighborOffsets: offsets } = this.topology;
    let sp = 0;
    let sLen = 0;
    let lLen = 0;
    this.visited[startIdx] = vStamp;
    this.stack[sp++] = startIdx;

    while (sp > 0) {
      const idx = this.stack[--sp];
      this.chainBuf[sLen++] = idx;
      for (let k = offsets[idx], end = offsets[idx + 1]; k < end; k++) {
        const n = neighbors[k];
        const c = board[n];
        if (c === EMPTY) {
          if (this.libVisited[n] !== lStamp) {
            this.libVisited[n] = lStamp;
            this.libertyBuf[lLen++] = n;
          }
        } else if (c === target && this.visited[n] !== vStamp) {
          this.visited[n] = vStamp;
          this.stack[sp++] = n;
        }
      }
    }
    this.chainLen = sLen;
    this.libertyLen = lLen;
    return sLen;
  }

  private removeChain(board: Uint8Array, startIdx: number, color: PlayerColor): void {
    const { neighbors, neighborOffsets: offsets } = this.topology;
    let sp = 0;
    let capLen = this.captureLen;
    let hHi = this.nextHashHi;
    let hLo = this.nextHashLo;

    board[startIdx] = EMPTY;
    this.captureBuf[capLen++] = startIdx;
    hHi = (hHi ^ stoneZobristHi(startIdx, color)) >>> 0;
    hLo = (hLo ^ stoneZobristLo(startIdx, color)) >>> 0;
    this.stack[sp++] = startIdx;

    while (sp > 0) {
      const idx = this.stack[--sp];
      for (let k = offsets[idx], end = offsets[idx + 1]; k < end; k++) {
        const n = neighbors[k];
        if (board[n] === color) {
          board[n] = EMPTY;
          this.captureBuf[capLen++] = n;
          hHi = (hHi ^ stoneZobristHi(n, color)) >>> 0;
          hLo = (hLo ^ stoneZobristLo(n, color)) >>> 0;
          this.stack[sp++] = n;
        }
      }
    }
    this.captureLen = capLen;
    this.nextHashHi = hHi;
    this.nextHashLo = hLo;
  }

  public rollback(board: Uint8Array, idx: number, opp: PlayerColor, hashHi: number, hashLo: number): void {
    for (let i = 0; i < this.captureLen; i++) board[this.captureBuf[i]] = opp;
    board[idx] = EMPTY;
    this.captureLen = 0;
    this.nextHashHi = hashHi;
    this.nextHashLo = hashLo;
    this.nextKoIdx = -1;
  }

  /**
   * Validates (and optionally commits) a move directly on `board` with zero heap allocation.
   * On any illegal move or when `commit === false`, board and hash are fully rolled back.
   */
  public probeMove(
    board: Uint8Array,
    idx: number,
    color: PlayerColor,
    hashHi: number,
    hashLo: number,
    koIdx: number,
    prevHashHi: number,
    prevHashLo: number,
    hasPrevHash: boolean,
    isSuperko: ((hi: number, lo: number) => boolean) | null,
    commit: boolean
  ): boolean {
    this.lastFailReason = undefined;
    this.captureLen = 0;
    this.nextKoIdx = -1;
    this.adjacentOpponentCount = 0;
    this.adjacentTotalCount = 0;

    if (idx < 0 || idx >= this.total) {
      this.lastFailReason = 'OUT_OF_BOUNDS';
      return false;
    }
    if (board[idx] !== EMPTY) {
      this.lastFailReason = 'OCCUPIED';
      return false;
    }
    if (koIdx === idx) {
      this.lastFailReason = 'KO';
      return false;
    }

    const opp = opponentColor(color);
    const { neighbors, neighborOffsets: offsets } = this.topology;
    const start = offsets[idx];
    const end = offsets[idx + 1];

    let adjOpp = 0;
    let adjTot = 0;
    for (let k = start; k < end; k++) {
      const c = board[neighbors[k]];
      if (c !== EMPTY) {
        adjTot++;
        if (c === opp) adjOpp++;
      }
    }
    this.adjacentOpponentCount = adjOpp;
    this.adjacentTotalCount = adjTot;

    board[idx] = color;
    this.nextHashHi = (hashHi ^ stoneZobristHi(idx, color)) >>> 0;
    this.nextHashLo = (hashLo ^ stoneZobristLo(idx, color)) >>> 0;

    if (adjOpp > 0) {
      for (let k = start; k < end; k++) {
        const n = neighbors[k];
        if (board[n] === opp && this.countLiberties(board, n, 1) === 0) {
          this.removeChain(board, n, opp);
        }
      }
    }

    if (this.captureLen === 0 && this.countLiberties(board, idx, 1) === 0) {
      this.rollback(board, idx, opp, hashHi, hashLo);
      this.lastFailReason = 'SUICIDE';
      return false;
    }
    if (hasPrevHash && this.nextHashHi === prevHashHi && this.nextHashLo === prevHashLo) {
      this.rollback(board, idx, opp, hashHi, hashLo);
      this.lastFailReason = 'KO';
      return false;
    }
    if (isSuperko !== null && isSuperko(this.nextHashHi, this.nextHashLo)) {
      this.rollback(board, idx, opp, hashHi, hashLo);
      this.lastFailReason = 'SUPERKO';
      return false;
    }

    if (this.captureLen === 1) {
      const capIdx = this.captureBuf[0];
      let singleKo = true;
      for (let k = start; k < end; k++) {
        const n = neighbors[k];
        if (n !== capIdx && board[n] !== opp) {
          singleKo = false;
          break;
        }
      }
      if (singleKo) this.nextKoIdx = capIdx;
    }

    if (!commit) this.rollback(board, idx, opp, hashHi, hashLo);
    return true;
  }
}

const SHARED_KERNELS = new Map<BoardSize, GoBoardKernel>();

export function getSharedGoKernel(size: BoardSize): GoBoardKernel {
  let kernel = SHARED_KERNELS.get(size);
  if (!kernel) {
    kernel = new GoBoardKernel(size);
    SHARED_KERNELS.set(size, kernel);
  }
  return kernel;
}

export function inspectChain(board: Uint8Array, size: BoardSize, startIdx: number): ChainInfo {
  const kernel = getSharedGoKernel(size);
  const count = kernel.collectChain(board, startIdx);
  const stones: number[] = new Array(count);
  for (let i = 0; i < count; i++) stones[i] = kernel.chainBuf[i];
  const liberties = new Set<number>();
  for (let i = 0; i < kernel.libertyLen; i++) liberties.add(kernel.libertyBuf[i]);
  return { stones, liberties };
}
