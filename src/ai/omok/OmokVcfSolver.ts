import { BLACK, BoardSize, EMPTY, OmokRulesetType, opponentColor, PlayerColor } from '../../rules/types';
import { OMOK_AXES, checkRenjuForbidden, hasWinAt } from '../../rules/renjuRules';
import { computeBoardHash, stoneZobristKey } from '../../rules/zobrist';
import { CancelToken, TimeBudget } from '../core/TimeBudget';
import {
  canPossiblyFormFour,
  findImmediateWins,
  findImmediateWinsNear,
  hasEnoughNearbyBlackForForbidden,
  isLegalOmokCell,
} from './OmokPatterns';
import type { CandidateMove } from './OmokTacticalVerify';

const MAX_VCF_DEPTH = 22;
const MAX_FOURS_PER_NODE = 64;
const MAX_VISITED = 25_000;

/**
 * Iterative-deepening Victory by Continuous Fours (VCF) solver & Lv.5 opponent-VCF defense.
 * Uses local incremental threat pools and amortized `TimeBudget` clock (no per-node `performance.now`).
 */
export class OmokVcfSolver {
  private readonly vcfVisited = new Map<bigint, number>();
  private readonly candPool = new Int16Array(361);
  private readonly inPool = new Uint8Array(361);
  private readonly fourIdxByDepth: Int16Array[];
  private readonly fourBlockByDepth: Int16Array[];
  private readonly winScratch: number[] = [];
  private readonly defCounterScratch: number[] = [];
  private readonly pathScratch: number[] = [];
  private readonly seenSet = new Set<number>();
  private readonly candByIdx = new Map<number, CandidateMove>();
  private readonly localBudget = new TimeBudget(0, 16, null);

  constructor() {
    this.fourIdxByDepth = new Array(MAX_VCF_DEPTH);
    this.fourBlockByDepth = new Array(MAX_VCF_DEPTH);
    for (let i = 0; i < MAX_VCF_DEPTH; i++) {
      this.fourIdxByDepth[i] = new Int16Array(MAX_FOURS_PER_NODE);
      this.fourBlockByDepth[i] = new Int16Array(MAX_FOURS_PER_NODE);
    }
  }

  /** Finds the shortest forced winning VCF move within `maxMoves`, or `-1` if none found in budget. */
  public findShortestVcfMove(
    board: Uint8Array,
    size: BoardSize,
    attacker: PlayerColor,
    ruleset: OmokRulesetType,
    maxMoves: number,
    budgetMs: number,
    rootHash: bigint,
    cancelToken?: CancelToken | null
  ): number {
    if (budgetMs <= 0) return -1;
    const maxD = Math.min(MAX_VCF_DEPTH - 1, Math.max(2, maxMoves));
    this.localBudget.reset(budgetMs, cancelToken ?? null);
    this.vcfVisited.clear();

    if (findImmediateWins(board, size, attacker, ruleset, this.winScratch) > 0) {
      return this.winScratch[0];
    }
    const poolLen = this.initCandidatePool(board, size, attacker);
    if (poolLen === 0) return -1;

    for (let d = 2; d <= maxD; d++) {
      if (this.localBudget.isExpired() || this.localBudget.isCancelled()) break;
      const mv = this.searchInner(board, size, attacker, ruleset, d, 0, poolLen, rootHash, this.localBudget, null);
      if (mv >= 0) return mv;
    }
    return -1;
  }

  /**
   * Lv.5 opponent-VCF counter-defense: detects if opponent holds a winning VCF and filters
   * legal AI candidates (including counter-Four interruptions) that break it.
   */
  public findOpponentVcfDefenses(
    board: Uint8Array,
    size: BoardSize,
    aiColor: PlayerColor,
    oppColor: PlayerColor,
    ruleset: OmokRulesetType,
    allCandidates: readonly CandidateMove[],
    activeCandidates: readonly CandidateMove[],
    vcfDepth: number,
    outerBudget: TimeBudget,
    cancelToken?: CancelToken | null
  ): CandidateMove[] | null {
    const remaining = outerBudget.remainingMs();
    const detectMs = Math.min(remaining - 350, 95);
    if (detectMs <= 0 || outerBudget.isCancelled()) return null;

    const oppDepth = Math.min(12, Math.min(MAX_VCF_DEPTH - 1, vcfDepth));
    this.pathScratch.length = 0;
    const rootHash = computeBoardHash(board, size);
    const oppVcfMove = this.searchSingle(
      board, size, oppColor, ruleset, oppDepth, detectMs, rootHash, this.pathScratch, cancelToken
    );
    if (oppVcfMove < 0) return null;

    this.seenSet.clear();
    this.candByIdx.clear();
    for (let i = 0; i < allCandidates.length; i++) {
      this.candByIdx.set(allCandidates[i].idx, allCandidates[i]);
    }

    const suspects: CandidateMove[] = [];
    for (let i = this.pathScratch.length - 1; i >= 0; i--) {
      const idx = this.pathScratch[i];
      if (this.seenSet.has(idx) || board[idx] !== EMPTY) continue;
      const x = idx % size;
      const y = (idx - x) / size;
      if (!isLegalOmokCell(board, size, x, y, aiColor, ruleset)) continue;
      this.seenSet.add(idx);
      suspects.push(this.candByIdx.get(idx) ?? { idx, x, y, heuristic: 18_000 });
    }
    for (let i = 0; i < activeCandidates.length; i++) {
      const c = activeCandidates[i];
      if (this.seenSet.has(c.idx)) continue;
      this.seenSet.add(c.idx);
      suspects.push(c);
    }

    const defMs = Math.min(outerBudget.remainingMs() - 280, 260);
    if (defMs <= 0) return suspects.slice(0, activeCandidates.length);
    const defBudget = new TimeBudget(defMs, 16, cancelToken ?? null);
    const surviving: CandidateMove[] = [];
    const maxCheck = Math.min(16, suspects.length);
    const checkDepth = Math.min(10, oppDepth);

    for (let i = 0; i < maxCheck; i++) {
      if (defBudget.isExpired() || defBudget.isCancelled()) break;
      const c = suspects[i];
      board[c.idx] = aiColor;
      const aiReplies = findImmediateWinsNear(board, size, c.x, c.y, aiColor, ruleset, this.winScratch);
      let stopsVcf = false;

      if (aiReplies >= 2) {
        stopsVcf = true;
      } else if (aiReplies === 1) {
        const oppForcedIdx = this.winScratch[0];
        const fx = oppForcedIdx % size;
        const fy = (oppForcedIdx - fx) / size;
        const oppForbidden =
          oppColor === BLACK && ruleset === 'renju' && checkRenjuForbidden(board, size, fx, fy).forbidden;
        if (oppForbidden) {
          stopsVcf = true;
        } else {
          board[oppForcedIdx] = oppColor;
          if (!hasWinAt(board, size, fx, fy, oppColor, ruleset)) {
            const h = rootHash ^ stoneZobristKey(c.idx, aiColor) ^ stoneZobristKey(oppForcedIdx, oppColor);
            stopsVcf = this.searchSingleWithBudget(board, size, oppColor, ruleset, checkDepth, h, defBudget) < 0;
          }
          board[oppForcedIdx] = EMPTY;
        }
      } else {
        const h = rootHash ^ stoneZobristKey(c.idx, aiColor);
        stopsVcf = this.searchSingleWithBudget(board, size, oppColor, ruleset, checkDepth, h, defBudget) < 0;
      }

      board[c.idx] = EMPTY;
      if (stopsVcf) surviving.push(c);
    }

    return surviving.length > 0 ? surviving : suspects.slice(0, activeCandidates.length);
  }

  private searchSingle(
    board: Uint8Array,
    size: BoardSize,
    attacker: PlayerColor,
    ruleset: OmokRulesetType,
    depth: number,
    budgetMs: number,
    rootHash: bigint,
    pathOut: number[] | null,
    cancelToken?: CancelToken | null
  ): number {
    this.localBudget.reset(budgetMs, cancelToken ?? null);
    return this.searchSingleWithBudget(board, size, attacker, ruleset, depth, rootHash, this.localBudget, pathOut);
  }

  private searchSingleWithBudget(
    board: Uint8Array,
    size: BoardSize,
    attacker: PlayerColor,
    ruleset: OmokRulesetType,
    depth: number,
    rootHash: bigint,
    budget: TimeBudget,
    pathOut: number[] | null = null
  ): number {
    if (depth <= 0 || budget.isExpired() || budget.isCancelled()) return -1;
    this.vcfVisited.clear();
    if (findImmediateWins(board, size, attacker, ruleset, this.winScratch) > 0) {
      if (pathOut) pathOut.push(this.winScratch[0]);
      return this.winScratch[0];
    }
    const poolLen = this.initCandidatePool(board, size, attacker);
    if (poolLen === 0) return -1;
    return this.searchInner(board, size, attacker, ruleset, depth, 0, poolLen, rootHash, budget, pathOut);
  }

  private initCandidatePool(board: Uint8Array, size: number, attacker: PlayerColor): number {
    const total = size * size;
    this.inPool.fill(0, 0, total);
    let len = 0;
    for (let idx = 0; idx < total; idx++) {
      if (board[idx] !== EMPTY) continue;
      const x = idx % size;
      const y = (idx - x) / size;
      if (canPossiblyFormFour(board, size, x, y, attacker)) {
        this.candPool[len++] = idx;
        this.inPool[idx] = 1;
      }
    }
    return len;
  }

  private expandLocalPool(board: Uint8Array, size: number, cx: number, cy: number, attacker: PlayerColor, poolLen: number): number {
    let nextLen = poolLen;
    for (let a = 0; a < 4; a++) {
      const dx = OMOK_AXES[a][0];
      const dy = OMOK_AXES[a][1];
      for (let k = -4; k <= 4; k++) {
        if (k === 0) continue;
        const tx = cx + dx * k;
        const ty = cy + dy * k;
        if (tx < 0 || tx >= size || ty < 0 || ty >= size) continue;
        const tIdx = ty * size + tx;
        if (this.inPool[tIdx] !== 0 || board[tIdx] !== EMPTY) continue;
        if (canPossiblyFormFour(board, size, tx, ty, attacker)) {
          this.inPool[tIdx] = 1;
          this.candPool[nextLen++] = tIdx;
        }
      }
    }
    return nextLen;
  }

  private searchInner(
    board: Uint8Array,
    size: BoardSize,
    attacker: PlayerColor,
    ruleset: OmokRulesetType,
    depth: number,
    ply: number,
    poolLen: number,
    hash: bigint,
    budget: TimeBudget,
    pathOut: number[] | null
  ): number {
    if (depth <= 0 || ply >= MAX_VCF_DEPTH || budget.shouldStop()) return -1;
    const failedDepth = this.vcfVisited.get(hash);
    if (failedDepth !== undefined && failedDepth >= depth) return -1;

    const defender = opponentColor(attacker);
    const isBlackRenju = attacker === BLACK && ruleset === 'renju';
    const defBlackRenju = defender === BLACK && ruleset === 'renju';
    const fourMoves = this.fourIdxByDepth[ply];
    const fourBlocks = this.fourBlockByDepth[ply];
    let fourCount = 0;

    for (let i = 0; i < poolLen; i++) {
      const idx = this.candPool[i];
      if (board[idx] !== EMPTY) continue;
      const x = idx % size;
      const y = (idx - x) / size;
      if (isBlackRenju && hasEnoughNearbyBlackForForbidden(board, size, x, y) && checkRenjuForbidden(board, size, x, y).forbidden) {
        continue;
      }
      board[idx] = attacker;
      const replyCount = findImmediateWinsNear(board, size, x, y, attacker, ruleset, this.winScratch);
      board[idx] = EMPTY;

      if (replyCount >= 2) {
        if (pathOut) pathOut.push(idx);
        return idx;
      }
      if (replyCount === 1 && fourCount < MAX_FOURS_PER_NODE) {
        fourMoves[fourCount] = idx;
        fourBlocks[fourCount] = this.winScratch[0];
        fourCount++;
      }
    }

    for (let i = 0; i < fourCount; i++) {
      if (budget.shouldStop()) break;
      const fmIdx = fourMoves[i];
      const blockIdx = fourBlocks[i];
      const fx = fmIdx % size;
      const fy = (fmIdx - fx) / size;
      const bx = blockIdx % size;
      const by = (blockIdx - bx) / size;

      board[fmIdx] = attacker;
      if (defBlackRenju && checkRenjuForbidden(board, size, bx, by).forbidden) {
        board[fmIdx] = EMPTY;
        if (pathOut) pathOut.push(fmIdx);
        return fmIdx;
      }

      board[blockIdx] = defender;
      const defWon = hasWinAt(board, size, bx, by, defender, ruleset);
      const defCounter = !defWon && findImmediateWinsNear(board, size, bx, by, defender, ruleset, this.defCounterScratch) > 0;
      if (!defWon && !defCounter) {
        const nextPoolLen = this.expandLocalPool(board, size, fx, fy, attacker, poolLen);
        const nextHash = hash ^ stoneZobristKey(fmIdx, attacker) ^ stoneZobristKey(blockIdx, defender);
        const res = this.searchInner(board, size, attacker, ruleset, depth - 1, ply + 1, nextPoolLen, nextHash, budget, pathOut);
        for (let j = poolLen; j < nextPoolLen; j++) this.inPool[this.candPool[j]] = 0;
        if (res >= 0) {
          board[blockIdx] = EMPTY;
          board[fmIdx] = EMPTY;
          if (pathOut) {
            pathOut.push(blockIdx);
            pathOut.push(fmIdx);
          }
          return fmIdx;
        }
      }
      board[blockIdx] = EMPTY;
      board[fmIdx] = EMPTY;
    }

    if (this.vcfVisited.size > MAX_VISITED) this.vcfVisited.clear();
    this.vcfVisited.set(hash, depth);
    return -1;
  }
}
