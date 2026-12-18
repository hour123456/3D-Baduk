import { BLACK, BoardSize, EMPTY, OmokRulesetType, opponentColor, PlayerColor } from '../../rules/types';
import { checkRenjuForbidden, hasWinAt } from '../../rules/renjuRules';
import { stoneZobristKey } from '../../rules/zobrist';
import { CancelToken, TimeBudget } from '../core/TimeBudget';
import { EvalTuning, WIN_SCORE, evaluateBoard, hasEnoughNearbyBlackForForbidden, scoreLocalPlacement } from './OmokPatterns';
import type { OmokProfile } from './OmokProfiles';

export interface CandidateMove { idx: number; x: number; y: number; heuristic: number; }
export interface TacticalRootChild { moveIdx: number; moveX: number; moveY: number; }
interface TTEntry { depth: number; flag: number; score: number; bestMove: number; }

const TT_EXACT = 0, TT_LOWER = 1, TT_UPPER = 2;
const MAX_TT_ENTRIES = 120_000, MAX_PLY = 16, PLY_POOL_CAPACITY = 20;
const TURN_MAX_TAG = 0x9e3779b97f4a7c15n;
const TURN_MIN_TAG = 0xbf58476d1ce4e5b9n;

export function createCandidatePool(capacity: number): CandidateMove[] {
  const pool: CandidateMove[] = new Array(capacity);
  for (let i = 0; i < capacity; i++) pool[i] = { idx: -1, x: 0, y: 0, heuristic: 0 };
  return pool;
}

function copyCand(dst: CandidateMove, src: CandidateMove): void {
  dst.idx = src.idx; dst.x = src.x; dst.y = src.y; dst.heuristic = src.heuristic;
}

/**
 * Zero-allocation O(N * K) top-K candidate generator using sorted insertion instead of sorting every cell.
 * Writes descending-scored candidates into `out[0..count-1]` and returns `count`.
 */
export function generateTopCandidates(
  board: Uint8Array, size: BoardSize, color: PlayerColor, ruleset: OmokRulesetType,
  limit: number, tuning: EvalTuning, out: CandidateMove[], nearMask: Uint8Array
): number {
  const opp = opponentColor(color), total = size * size, cap = Math.min(limit, out.length);
  if (cap <= 0) return 0;

  nearMask.fill(0, 0, total);
  for (let y = 0; y < size; y++) {
    const row = y * size, y0 = y > 1 ? y - 2 : 0, y1 = y + 2 < size ? y + 2 : size - 1;
    for (let x = 0; x < size; x++) {
      if (board[row + x] === EMPTY) continue;
      const x0 = x > 1 ? x - 2 : 0, x1 = x + 2 < size ? x + 2 : size - 1;
      for (let ny = y0; ny <= y1; ny++) {
        const nRow = ny * size;
        for (let nx = x0; nx <= x1; nx++) if (board[nRow + nx] === EMPTY) nearMask[nRow + nx] = 1;
      }
    }
  }

  const checkBlackRenju = color === BLACK && ruleset === 'renju';
  let count = 0;
  for (let idx = 0; idx < total; idx++) {
    if (nearMask[idx] === 0) continue;
    const x = idx % size, y = (idx - x) / size;
    if (checkBlackRenju && hasEnoughNearbyBlackForForbidden(board, size, x, y) && checkRenjuForbidden(board, size, x, y).forbidden) continue;
    const h = scoreLocalPlacement(board, size, x, y, color, opp, ruleset, tuning);
    if (count === cap && h <= out[count - 1].heuristic) continue;
    let pos = count < cap ? count++ : cap - 1;
    while (pos > 0 && out[pos - 1].heuristic < h) { copyCand(out[pos], out[pos - 1]); pos--; }
    out[pos].idx = idx; out[pos].x = x; out[pos].y = y; out[pos].heuristic = h;
  }
  return count;
}

/**
 * Odd-depth iterative-deepening alpha-beta tactical verifier with ruleset/size-scoped Zobrist TT,
 * Late Move Reductions (LMR), zero-alloc candidate pools, and amortized `TimeBudget` checks.
 */
export class OmokTacticalVerifier {
  private readonly tt = new Map<bigint, TTEntry>();
  private readonly plyPools: CandidateMove[][];
  private readonly nearMask = new Uint8Array(361);
  private readonly moveScores = new Map<number, number>();
  private readonly completedScores = new Map<number, number>();
  private readonly budget = new TimeBudget(0, 32, null);
  private nodes = 0;

  constructor() {
    this.plyPools = new Array(MAX_PLY);
    for (let i = 0; i < MAX_PLY; i++) this.plyPools[i] = createCandidatePool(PLY_POOL_CAPACITY);
  }

  public verifyTopCandidates<T extends TacticalRootChild>(
    board: Uint8Array, size: BoardSize, rootHash: bigint, aiColor: PlayerColor, oppColor: PlayerColor,
    ruleset: OmokRulesetType, rankedChildren: readonly T[], profile: OmokProfile, tuning: EvalTuning,
    budgetMs: number, cancelToken?: CancelToken | null
  ): { chosen: T; nodes: number } {
    this.tt.clear();
    this.moveScores.clear();
    this.completedScores.clear();
    this.nodes = 0;
    this.budget.reset(budgetMs, cancelToken ?? null);

    const pool = rankedChildren.slice(0, Math.min(profile.tacticalVerifyTopK, rankedChildren.length));
    const innerLimit = profile.maxRootChildren >= 18 ? 10 : 8;
    for (let i = 0; i < pool.length; i++) {
      const bonus = (pool.length - i) * 15;
      this.moveScores.set(pool[i].moveIdx, bonus);
      this.completedScores.set(pool[i].moveIdx, bonus);
    }

    let bestChild = pool[0], bestRootScore = -Infinity, hasCompletedIter = false;
    for (let depth = 1; depth <= profile.tacticalVerifyDepth; depth += 2) {
      if (depth > 1 && (this.budget.isExpired() || this.budget.isCancelled())) break;
      pool.sort((a, b) => (this.moveScores.get(b.moveIdx) ?? 0) - (this.moveScores.get(a.moveIdx) ?? 0));

      let iterBest = pool[0], iterBestScore = -Infinity, alpha = -Infinity, aborted = false;
      for (let i = 0; i < pool.length; i++) {
        if (depth > 2 && (this.budget.isExpired() || this.budget.isCancelled())) { aborted = true; break; }
        const child = pool[i];
        board[child.moveIdx] = aiColor;
        let score: number;
        if (hasWinAt(board, size, child.moveX, child.moveY, aiColor, ruleset)) {
          score = WIN_SCORE - 1;
        } else {
          const nextHash = rootHash ^ stoneZobristKey(child.moveIdx, aiColor);
          const res = this.alphaBeta(board, size, nextHash, depth - 1, 1, alpha, Infinity, false, aiColor, oppColor, ruleset, innerLimit, tuning);
          if (res.aborted) { board[child.moveIdx] = EMPTY; aborted = true; break; }
          score = res.score;
        }
        board[child.moveIdx] = EMPTY;
        this.moveScores.set(child.moveIdx, score);
        if (score > iterBestScore) { iterBestScore = score; iterBest = child; }
        if (score > alpha) alpha = score;
        if (score >= WIN_SCORE - 50) {
          bestRootScore = iterBestScore; bestChild = iterBest;
          this.completedScores.set(child.moveIdx, score);
          hasCompletedIter = true; aborted = true; break;
        }
      }
      if (!aborted) {
        hasCompletedIter = true;
        for (let i = 0; i < pool.length; i++) this.completedScores.set(pool[i].moveIdx, this.moveScores.get(pool[i].moveIdx) ?? 0);
        bestRootScore = iterBestScore; bestChild = iterBest;
      }
      if (bestRootScore >= WIN_SCORE - 50) break;
    }

    if (!hasCompletedIter) return { chosen: rankedChildren[0], nodes: this.nodes };
    const puctPrimary = rankedChildren[0];
    const puctPrimaryScore = this.completedScores.get(puctPrimary.moveIdx) ?? -Infinity;
    if (bestChild.moveIdx !== puctPrimary.moveIdx && bestRootScore < WIN_SCORE * 0.4 && puctPrimaryScore > -WIN_SCORE * 0.4 && bestRootScore - puctPrimaryScore < 10) {
      return { chosen: puctPrimary, nodes: this.nodes };
    }
    return { chosen: bestChild, nodes: this.nodes };
  }

  private alphaBeta(
    board: Uint8Array, size: BoardSize, hash: bigint, depth: number, ply: number, alpha: number, beta: number,
    maximizing: boolean, aiColor: PlayerColor, oppColor: PlayerColor, ruleset: OmokRulesetType, maxCandidates: number, tuning: EvalTuning
  ): { score: number; aborted: boolean } {
    this.nodes++;
    if (this.budget.shouldStop()) return { score: 0, aborted: true };

    const alphaOrig = alpha;
    const ttKey = hash ^ (maximizing ? TURN_MAX_TAG : TURN_MIN_TAG);
    const cached = this.tt.get(ttKey);
    if (cached && cached.depth >= depth) {
      if (cached.flag === TT_EXACT) return { score: cached.score, aborted: false };
      if (cached.flag === TT_LOWER && cached.score > alpha) alpha = cached.score;
      else if (cached.flag === TT_UPPER && cached.score < beta) beta = cached.score;
      if (alpha >= beta) return { score: cached.score, aborted: false };
    }

    const turnColor = maximizing ? aiColor : oppColor;
    if (depth <= 0 || ply >= MAX_PLY) return { score: evaluateBoard(board, size, aiColor, turnColor, ruleset, tuning), aborted: false };

    const plyLimit = ply >= 2 ? (maxCandidates >= 10 ? 7 : 6) : maxCandidates;
    const cands = this.plyPools[ply];
    const count = generateTopCandidates(board, size, turnColor, ruleset, plyLimit, tuning, cands, this.nearMask);
    if (count === 0) return { score: 0, aborted: false };

    if (cached && cached.bestMove >= 0) {
      for (let i = 1; i < count; i++) {
        if (cands[i].idx === cached.bestMove) {
          const hitIdx = cands[i].idx, hitX = cands[i].x, hitY = cands[i].y, hitH = cands[i].heuristic;
          for (let j = i; j > 0; j--) copyCand(cands[j], cands[j - 1]);
          cands[0].idx = hitIdx; cands[0].x = hitX; cands[0].y = hitY; cands[0].heuristic = hitH;
          break;
        }
      }
    }

    let bestScore = maximizing ? -Infinity : Infinity, bestMove = cands[0].idx;
    for (let i = 0; i < count; i++) {
      const cIdx = cands[i].idx, cx = cands[i].x, cy = cands[i].y, ch = cands[i].heuristic;
      if (hasWinAt(board, size, cx, cy, turnColor, ruleset)) {
        const winVal = maximizing ? WIN_SCORE - (10 - depth) : -(WIN_SCORE - (10 - depth));
        this.storeTT(ttKey, depth, TT_EXACT, winVal, cIdx);
        return { score: winVal, aborted: false };
      }
      board[cIdx] = turnColor;
      const nextHash = hash ^ stoneZobristKey(cIdx, turnColor);
      const canReduce = depth >= 4 && i >= 6 && ch < 3_500;
      let res = this.alphaBeta(board, size, nextHash, canReduce ? depth - 2 : depth - 1, ply + 1, alpha, beta, !maximizing, aiColor, oppColor, ruleset, maxCandidates, tuning);
      if (!res.aborted && canReduce && (maximizing ? res.score > alpha : res.score < beta)) {
        res = this.alphaBeta(board, size, nextHash, depth - 1, ply + 1, alpha, beta, !maximizing, aiColor, oppColor, ruleset, maxCandidates, tuning);
      }
      board[cIdx] = EMPTY;
      if (res.aborted) return { score: 0, aborted: true };
      if (maximizing) {
        if (res.score > bestScore) { bestScore = res.score; bestMove = cIdx; }
        if (bestScore > alpha) alpha = bestScore;
      } else {
        if (res.score < bestScore) { bestScore = res.score; bestMove = cIdx; }
        if (bestScore < beta) beta = bestScore;
      }
      if (alpha >= beta) break;
    }

    this.storeTT(ttKey, depth, bestScore <= alphaOrig ? TT_UPPER : bestScore >= beta ? TT_LOWER : TT_EXACT, bestScore, bestMove);
    return { score: bestScore, aborted: false };
  }

  private storeTT(key: bigint, depth: number, flag: number, score: number, bestMove: number): void {
    if (this.tt.size > MAX_TT_ENTRIES) this.tt.clear();
    this.tt.set(key, { depth, flag, score, bestMove });
  }
}
