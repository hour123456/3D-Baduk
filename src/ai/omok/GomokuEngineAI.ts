import { AIDifficulty, BLACK, BoardSize, Coord, EMPTY, OmokRulesetType, opponentColor, PlayerColor } from '../../rules/types';
import { OMOK_AXES, hasWinAt } from '../../rules/renjuRules';
import { computeBoardHash, stoneZobristKey } from '../../rules/zobrist';
import { LruCache, buildOmokCacheKey } from '../core/LruCache';
import { PuctNodeBase, advanceRoot, applyDirichletNoise, computeLcbScore, selectPuctChild } from '../core/PuctCore';
import { CancelToken, TimeBudget } from '../core/TimeBudget';
import type { AISearchRequest, AISearchResult, AISuggestion } from '../types';
import { KataOmokEval, evaluateKataOmokPosition } from './KataOmokNet';
import { AxisRunScore, EvalTuning, createsForcedFourThreeFork, createsStraightOpenFour, findImmediateWins, isLegalOmokCell, scorePointOnAxisInto } from './OmokPatterns';
import { OmokProfile, resolveOmokProfile } from './OmokProfiles';
import { CandidateMove, OmokTacticalVerifier, createCandidatePool, generateTopCandidates } from './OmokTacticalVerify';
import { OmokVcfSolver } from './OmokVcfSolver';

const CPUCT = 1.15, CPUCT_LOG = 0.45, ROOT_FPU = 0.12, INNER_FPU = 0.22;
const EVAL_CACHE_CAPACITY = 4096, MAX_ROOT_CANDIDATES = 44;

interface OmokPuctNode extends PuctNodeBase {
  turnColor: PlayerColor; moveX: number; moveY: number; netUtility: number;
  terminalValue: number | null; children: OmokPuctNode[] | null;
}

function makeNode(turnColor: PlayerColor, moveIdx: number, moveX: number, moveY: number, prior: number, visits = 0, netUtility = 0): OmokPuctNode {
  return { turnColor, moveIdx, moveX, moveY, prior, visits, valueSum: netUtility * visits, valueSqSum: netUtility * netUtility * visits, netUtility, terminalValue: null, children: null };
}

function makeRes(coord: Coord | null, winrate: number, simulations: number, elapsedMs: number, topSuggestions?: AISuggestion[]): AISearchResult {
  return { coord, winrate, simulations, elapsedMs, topSuggestions, engineBackend: 'katago-omok-puct' };
}
function makeSingleRes(c: Coord, winrate: number, sims: number, elapsedMs: number): AISearchResult {
  return makeRes(c, winrate, sims, elapsedMs, [{ coord: c, winrate, visits: sims }]);
}
function sampleByVisits(pool: readonly OmokPuctNode[], temp: number): OmokPuctNode {
  const invT = 1.0 / Math.max(0.1, temp), weights = new Float64Array(pool.length);
  let total = 0;
  for (let i = 0; i < pool.length; i++) { const w = Math.pow(pool[i].visits + 0.5, invT); weights[i] = w; total += w; }
  if (total <= 0) return pool[0];
  let r = Math.random() * total;
  for (let i = 0; i < pool.length; i++) { r -= weights[i]; if (r <= 0) return pool[i]; }
  return pool[0];
}
/**
 * v6.0 Hybrid KataOmok Policy-Value-Ownership + PUCT + Cross-Move Subtree Reuse +
 * ID-VCF + Odd-Depth Alpha-Beta Omok/Renju Engine.
 */
export class GomokuEngineAI {
  private readonly evalCache = new LruCache<KataOmokEval>(EVAL_CACHE_CAPACITY);
  private readonly vcfSolver = new OmokVcfSolver();
  private readonly tacticalVerifier = new OmokTacticalVerifier();
  private readonly rootCandPool = createCandidatePool(MAX_ROOT_CANDIDATES);
  private readonly nearMask = new Uint8Array(361);
  private readonly urgentBuf: number[] = [];
  private readonly pathBuf: OmokPuctNode[] = [];
  private readonly topIdxBuf = new Int16Array(24);
  private readonly topProbBuf = new Float32Array(24);
  private readonly axisScratch: AxisRunScore = { count: 0, openEnds: 0, gapCount: 0 };
  private lastRoot: OmokPuctNode | null = null;
  private lastRootBoard: Uint8Array | null = null;
  private lastRootSize = 0; private lastRootRuleset: OmokRulesetType | null = null;
  private lastRootDifficulty: AIDifficulty | null = null; private lastRootHints = false;
  public resetCache(): void { this.evalCache.clear(); this.lastRoot = null; this.lastRootBoard = null; }

  public chooseMove(req: AISearchRequest, cancelToken?: CancelToken | null): AISearchResult {
    const size: BoardSize = req.size === 19 || req.size === 15 ? req.size : 15;
    const ruleset: OmokRulesetType = req.omokRuleset ?? 'renju';
    const aiColor = req.color, oppColor = opponentColor(aiColor), profile = resolveOmokProfile(req);
    const totalBudget = new TimeBudget(profile.timeBudgetMs, 16, cancelToken ?? null);
    const tuning: EvalTuning = { open3DefenseMult: profile.open3DefenseMult, forkWeightMult: profile.forkWeightMult, useSplitPatterns: profile.useSplitPatterns };
    const board = new Uint8Array(req.board);

    let stoneCount = 0;
    for (let i = 0; i < size * size; i++) if (board[i] !== EMPTY) stoneCount++;
    if (stoneCount === 0) {
      this.lastRoot = null; this.lastRootBoard = null;
      const center = Math.floor(size / 2);
      return makeSingleRes({ x: center, y: center }, 0.54, 1, totalBudget.elapsedMs());
    }

    const candCount = generateTopCandidates(board, size, aiColor, ruleset, MAX_ROOT_CANDIDATES, tuning, this.rootCandPool, this.nearMask);
    const candidates: CandidateMove[] = this.rootCandPool.slice(0, candCount).map((c) => ({ idx: c.idx, x: c.x, y: c.y, heuristic: c.heuristic }));
    if (candidates.length === 0) {
      const fb = this.findAnyLegal(board, size, aiColor, ruleset);
      if (!fb) return makeRes(null, 0.5, 0, totalBudget.elapsedMs());
      candidates.push(fb);
    }

    // 1. Immediate winning 5-in-a-row & 2. Urgent opponent win blocks
    const immediateWins = candidates.filter((c) => hasWinAt(board, size, c.x, c.y, aiColor, ruleset));
    let suppressedWins: Set<number> | null = null;
    if (immediateWins.length > 0) {
      if (profile.immediateWinProb >= 1 || Math.random() < profile.immediateWinProb) return makeSingleRes({ x: immediateWins[0].x, y: immediateWins[0].y }, 0.995, 1, totalBudget.elapsedMs());
      suppressedWins = new Set(immediateWins.map((w) => w.idx));
    }

    const urgentCount = findImmediateWins(board, size, oppColor, ruleset, this.urgentBuf);
    const urgentBlocks = urgentCount > 0 ? this.urgentBuf.slice(0, urgentCount) : [];
    let overlookUrgent = false;
    if (urgentBlocks.length === 1) {
      const bIdx = urgentBlocks[0], bx = bIdx % size, by = (bIdx - bx) / size;
      if (isLegalOmokCell(board, size, bx, by, aiColor, ruleset)) {
        if (profile.urgentBlockProb >= 1 || Math.random() < profile.urgentBlockProb) return makeSingleRes({ x: bx, y: by }, 0.42, 2, totalBudget.elapsedMs());
        overlookUrgent = true;
      }
    } else if (urgentBlocks.length > 1 && profile.urgentBlockProb < 1 && Math.random() >= profile.urgentBlockProb) overlookUrgent = true;

    // 3. Straight Open-4 & Forced 4-3 Fork shortcuts + 4. ID-VCF Solver (Lv.4, Lv.5, hints)
    if (profile.useOpenFourShortcut && urgentBlocks.length === 0) {
      for (const c of candidates) if (createsStraightOpenFour(board, size, c.x, c.y, aiColor, ruleset)) return makeSingleRes({ x: c.x, y: c.y }, 0.97, 4, totalBudget.elapsedMs());
      for (const c of candidates) if (createsForcedFourThreeFork(board, size, c.x, c.y, aiColor, oppColor, ruleset)) return makeSingleRes({ x: c.x, y: c.y }, 0.965, 8, totalBudget.elapsedMs());
    }
    const rootHash = computeBoardHash(board, size);
    if (profile.enableVcf && urgentBlocks.length === 0 && !totalBudget.isCancelled()) {
      const vcfMs = Math.min(totalBudget.remainingMs(), Math.min(160, profile.timeBudgetMs * 0.25));
      const vcfMove = this.vcfSolver.findShortestVcfMove(board, size, aiColor, ruleset, profile.vcfDepth, vcfMs, rootHash, cancelToken);
      if (vcfMove >= 0) return makeSingleRes({ x: vcfMove % size, y: Math.floor(vcfMove / size) }, 0.96, 40, totalBudget.elapsedMs());
    }

    // Root candidate pool & Lv.5 opponent-VCF counter-defense
    let activeCandidates = this.selectRootPool(candidates, urgentBlocks, suppressedWins, overlookUrgent, profile.maxRootChildren);
    let oppVcfNarrowed = false;
    if (profile.useOpponentVcfDefense && urgentBlocks.length === 0 && activeCandidates.length > 1 && !totalBudget.isCancelled()) {
      const defs = this.vcfSolver.findOpponentVcfDefenses(board, size, aiColor, oppColor, ruleset, candidates, activeCandidates, profile.vcfDepth, totalBudget, cancelToken);
      if (defs && defs.length > 0) {
        if (defs.length === 1) return makeSingleRes({ x: defs[0].x, y: defs[0].y }, 0.45, 32, totalBudget.elapsedMs());
        activeCandidates = defs; oppVcfNarrowed = true;
      }
    }

    // 5. PUCT MCTS search with cross-move subtree reuse on deterministic tiers
    const allowedRootSet = new Set(activeCandidates.map((c) => c.idx));
    const rootEval = this.evalCached(board, size, aiColor, ruleset, req.lastMove, rootHash);
    const canReuse = profile.useLcb && !suppressedWins && !overlookUrgent && urgentBlocks.length === 0 && !oppVcfNarrowed;
    let rootNode = canReuse ? this.tryReuseSubtree(board, size, aiColor, ruleset, req.difficulty, Boolean(req.includeHints), allowedRootSet) : null;
    if (!rootNode) {
      rootNode = makeNode(aiColor, -1, -1, -1, 1.0, 1, rootEval.utility);
      rootNode.children = this.buildRootChildren(board, size, aiColor, oppColor, ruleset, rootEval, activeCandidates, allowedRootSet, profile, tuning);
    }
    if (!rootNode.children || rootNode.children.length === 0) {
      const safe = this.ensureLegal(board, size, activeCandidates[0], candidates, aiColor, ruleset);
      return makeSingleRes({ x: safe.x, y: safe.y }, rootEval.winrate, 1, totalBudget.elapsedMs());
    }

    const puctBudgetMs = profile.tacticalVerifyDepth > 0 ? Math.max(0, totalBudget.remainingMs() - profile.tacticalVerifyBudgetMs) : totalBudget.remainingMs();
    const puctSims = this.runPuctLoop(rootNode, board, size, ruleset, rootHash, req.lastMove, profile, new TimeBudget(puctBudgetMs, 1, cancelToken ?? null));

    // 6. Rank (LCB on Lv.4/5/hints; visits on Lv.1..3) + 7. Odd-depth alpha-beta tactical verification
    const ranked = this.rankRootChildren(rootNode.children, profile.useLcb, profile.lcbStdevs);
    let chosen = ranked[0], tacticalNodes = 0;
    if (profile.tacticalVerifyDepth > 0 && ranked.length > 1 && !totalBudget.isCancelled()) {
      const tacRes = this.tacticalVerifier.verifyTopCandidates(board, size, rootHash, aiColor, oppColor, ruleset, ranked, profile, tuning, Math.min(totalBudget.remainingMs(), profile.tacticalVerifyBudgetMs), cancelToken);
      tacticalNodes = tacRes.nodes; chosen = tacRes.chosen;
    }

    // 8. Casual softening on Lv.1..3 (!includeHints) & 9. Belt-and-suspenders Renju safety verification
    if (!req.includeHints) {
      if (profile.casualLapseProb > 0 && urgentBlocks.length === 0 && immediateWins.length === 0 && ranked.length > 1 && Math.random() < profile.casualLapseProb) {
        chosen = sampleByVisits(ranked.slice(0, Math.min(5, ranked.length)), 2.6);
      } else if (profile.chosenMoveTemperature > 0 && ranked.length > 1) {
        chosen = sampleByVisits(ranked.slice(0, Math.min(6, ranked.length)), profile.chosenMoveTemperature);
      }
    }
    let finalCoord: Coord = { x: chosen.moveX, y: chosen.moveY };
    if (!isLegalOmokCell(board, size, finalCoord.x, finalCoord.y, aiColor, ruleset)) {
      const fb = this.ensureLegal(board, size, activeCandidates[0], candidates, aiColor, ruleset);
      finalCoord = { x: fb.x, y: fb.y };
    }

    if (profile.useLcb && !totalBudget.isCancelled()) {
      this.lastRoot = rootNode; this.lastRootBoard = board; this.lastRootSize = size;
      this.lastRootRuleset = ruleset; this.lastRootDifficulty = req.difficulty; this.lastRootHints = Boolean(req.includeHints);
    } else { this.lastRoot = null; this.lastRootBoard = null; }

    const totalSims = Math.max(1, puctSims + tacticalNodes);
    const childWr = (c: OmokPuctNode) => Math.max(0.01, Math.min(0.99, ((c.visits > 0 ? c.valueSum / c.visits : -c.netUtility) + 1.0) * 0.5));
    const ordered = [chosen, ...ranked.filter((c) => c.moveIdx !== chosen.moveIdx)];
    const topSuggestions: AISuggestion[] = [];
    for (let i = 0; i < ordered.length && topSuggestions.length < 3; i++) {
      if (!isLegalOmokCell(board, size, ordered[i].moveX, ordered[i].moveY, aiColor, ruleset)) continue;
      topSuggestions.push({ coord: { x: ordered[i].moveX, y: ordered[i].moveY }, winrate: childWr(ordered[i]), visits: Math.max(1, ordered[i].visits) });
    }
    if (topSuggestions.length === 0) topSuggestions.push({ coord: finalCoord, winrate: rootEval.winrate, visits: totalSims });
    else topSuggestions[0].coord = finalCoord;
    return makeRes(finalCoord, topSuggestions[0].winrate, totalSims, totalBudget.elapsedMs(), topSuggestions);
  }

  private selectRootPool(candidates: CandidateMove[], urgentBlocks: number[], suppressedWins: Set<number> | null, overlookUrgent: boolean, maxRoot: number): CandidateMove[] {
    if (urgentBlocks.length > 1 && !overlookUrgent) {
      const uSet = new Set(urgentBlocks), f = candidates.filter((c) => uSet.has(c.idx));
      return f.length > 0 ? f : candidates.slice(0, maxRoot);
    }
    const uSet = overlookUrgent ? new Set(urgentBlocks) : null;
    const filtered = (suppressedWins || uSet) ? candidates.filter((c) => (!suppressedWins || !suppressedWins.has(c.idx)) && (!uSet || !uSet.has(c.idx))) : candidates;
    return (filtered.length > 0 ? filtered : candidates).slice(0, maxRoot);
  }

  private runPuctLoop(rootNode: OmokPuctNode, board: Uint8Array, size: BoardSize, ruleset: OmokRulesetType, rootHash: bigint, rootLastMove: Coord | null, profile: OmokProfile, budget: TimeBudget): number {
    let sims = 0;
    for (let v = 0; v < profile.maxVisits; v++) {
      if (budget.isCancelled() || (v >= 8 && budget.isExpired())) break;
      this.pathBuf.length = 0; this.pathBuf.push(rootNode);
      let node = rootNode, curHash = rootHash, depth = 0;
      while (node.children !== null && node.children.length > 0 && node.terminalValue === null) {
        const selected = selectPuctChild(node.visits, node.visits > 0 ? node.valueSum / node.visits : node.netUtility, node.children, {
          cPuct: CPUCT, cPuctLog: CPUCT_LOG, fpuReductionMax: INNER_FPU, fpuAtRoot: ROOT_FPU, isRoot: depth === 0,
        });
        if (!selected) break;
        board[selected.moveIdx] = node.turnColor; curHash ^= stoneZobristKey(selected.moveIdx, node.turnColor);
        this.pathBuf.push(selected); node = selected; depth++;
      }
      let leafValForParent: number;
      if (node.terminalValue !== null) leafValForParent = node.terminalValue;
      else if (node.moveIdx >= 0 && hasWinAt(board, size, node.moveX, node.moveY, opponentColor(node.turnColor), ruleset)) {
        leafValForParent = node.terminalValue = 1.0 - depth * 0.001;
      } else {
        const ev = this.evalCached(board, size, node.turnColor, ruleset, node.moveIdx >= 0 ? { x: node.moveX, y: node.moveY } : rootLastMove, curHash);
        node.netUtility = ev.utility;
        if (node.visits >= 1 && depth < 12) {
          const inner = this.buildInnerChildren(board, size, node.turnColor, ruleset, ev, profile.maxInnerChildren);
          if (inner.length > 0) node.children = inner; else node.terminalValue = 0.0;
        }
        leafValForParent = -ev.utility;
      }
      let value = leafValForParent;
      for (let k = this.pathBuf.length - 1; k >= 1; k--) {
        const ch = this.pathBuf[k]; board[ch.moveIdx] = EMPTY;
        ch.visits++; ch.valueSum += value; ch.valueSqSum = (ch.valueSqSum ?? 0) + value * value; value = -value;
      }
      rootNode.visits++; rootNode.valueSum += value; rootNode.valueSqSum = (rootNode.valueSqSum ?? 0) + value * value;
      sims++;
    }
    return sims;
  }

  private tryReuseSubtree(board: Uint8Array, size: BoardSize, aiColor: PlayerColor, ruleset: OmokRulesetType, difficulty: AIDifficulty, includeHints: boolean, allowedRootSet: Set<number>): OmokPuctNode | null {
    const prev = this.lastRoot, prevBoard = this.lastRootBoard;
    if (!prev || !prevBoard || this.lastRootSize !== size || this.lastRootRuleset !== ruleset || this.lastRootDifficulty !== difficulty || this.lastRootHints !== includeHints) return null;
    let added = 0, a0 = -1, c0 = 0, a1 = -1, c1 = 0;
    for (let i = 0; i < size * size; i++) {
      if (prevBoard[i] === board[i]) continue;
      if (prevBoard[i] !== EMPTY || board[i] === EMPTY) return null;
      if (added === 0) { a0 = i; c0 = board[i]; } else if (added === 1) { a1 = i; c1 = board[i]; } else return null;
      added++;
    }
    let reused: OmokPuctNode | null = null;
    if (added === 1 && c0 === prev.turnColor) reused = advanceRoot(prev, [a0]);
    else if (added === 2) {
      if (c0 === prev.turnColor && c1 !== prev.turnColor) reused = advanceRoot(prev, [a0, a1]);
      else if (c1 === prev.turnColor && c0 !== prev.turnColor) reused = advanceRoot(prev, [a1, a0]);
    }
    if (!reused || reused.turnColor !== aiColor || reused.terminalValue !== null || !reused.children || reused.visits < 2) return null;
    const filtered = reused.children.filter((c) => allowedRootSet.has(c.moveIdx) && isLegalOmokCell(board, size, c.moveX, c.moveY, aiColor, ruleset));
    if (filtered.length === 0) return null;
    reused.moveIdx = -1; reused.valueSum = -reused.valueSum; reused.children = filtered;
    return reused;
  }

  private evalCached(board: Uint8Array, size: BoardSize, pla: PlayerColor, ruleset: OmokRulesetType, lastMove: Coord | null, hash: bigint): KataOmokEval {
    const key = buildOmokCacheKey(hash, size, ruleset, pla);
    const hit = this.evalCache.get(key);
    if (hit) return hit;
    const ev = evaluateKataOmokPosition(board, size, pla, ruleset, lastMove);
    this.evalCache.set(key, ev);
    return ev;
  }

  private buildRootChildren(board: Uint8Array, size: BoardSize, aiColor: PlayerColor, oppColor: PlayerColor, ruleset: OmokRulesetType, rootEval: KataOmokEval, activeCandidates: readonly CandidateMove[], allowedRootSet: Set<number>, profile: OmokProfile, tuning: EvalTuning): OmokPuctNode[] {
    const items: Array<{ cand: CandidateMove; logit: number }> = [];
    const soften = profile.open3DefenseMult < 0.99 || profile.forkWeightMult < 0.99;
    for (const c of activeCandidates) {
      if (!allowedRootSet.has(c.idx) || board[c.idx] !== EMPTY || (aiColor === BLACK && ruleset === 'renju' && rootEval.forbiddenMask[c.idx] !== 0)) continue;
      let logit = rootEval.policyLogits[c.idx];
      if (!Number.isFinite(logit)) continue;
      if (soften) {
        let open3Block = false, own3 = 0, own4 = 0;
        for (let a = 0; a < 4; a++) {
          const dx = OMOK_AXES[a][0], dy = OMOK_AXES[a][1];
          scorePointOnAxisInto(board, size, c.x, c.y, dx, dy, oppColor, this.axisScratch);
          if (this.axisScratch.count === 3 && this.axisScratch.openEnds === 2) open3Block = true;
          scorePointOnAxisInto(board, size, c.x, c.y, dx, dy, aiColor, this.axisScratch);
          if (this.axisScratch.count === 3 && this.axisScratch.openEnds === 2) own3++;
          if (this.axisScratch.count >= 4) own4++;
        }
        if (open3Block) logit *= tuning.open3DefenseMult;
        if ((own4 >= 1 && own3 >= 1) || own3 >= 2 || own4 >= 2) logit *= Math.max(0.25, tuning.forkWeightMult);
      }
      items.push({ cand: c, logit });
    }
    if (items.length === 0) return [];
    const invTemp = 1.0 / Math.max(0.2, profile.rootPolicyTemperature);
    let maxL = -Infinity, sumP = 0;
    for (const it of items) { it.logit *= invTemp; if (it.logit > maxL) maxL = it.logit; }
    const probs = new Float64Array(items.length);
    for (let i = 0; i < items.length; i++) { const p = Math.exp(items[i].logit - maxL); probs[i] = p; sumP += p; }
    const invSum = sumP > 0 ? 1.0 / sumP : 1.0 / items.length, oppTurn = opponentColor(aiColor);
    const children = items.map((it, i) => makeNode(oppTurn, it.cand.idx, it.cand.x, it.cand.y, probs[i] * invSum));
    if (profile.wideRootNoise > 0) applyDirichletNoise(children, 1.0, profile.wideRootNoise);
    return children.sort((a, b) => b.prior - a.prior);
  }

  private buildInnerChildren(board: Uint8Array, size: BoardSize, turnColor: PlayerColor, ruleset: OmokRulesetType, ev: KataOmokEval, maxChildren: number): OmokPuctNode[] {
    const area = size * size, cap = Math.min(maxChildren, this.topIdxBuf.length), maskBlack = turnColor === BLACK && ruleset === 'renju';
    let count = 0;
    for (let idx = 0; idx < area; idx++) {
      if (board[idx] !== EMPTY || (maskBlack && ev.forbiddenMask[idx] !== 0)) continue;
      const p = ev.policyProbs[idx];
      if (p <= 1e-6 || (count === cap && p <= this.topProbBuf[count - 1])) continue;
      let pos = count < cap ? count++ : cap - 1;
      while (pos > 0 && this.topProbBuf[pos - 1] < p) { this.topProbBuf[pos] = this.topProbBuf[pos - 1]; this.topIdxBuf[pos] = this.topIdxBuf[pos - 1]; pos--; }
      this.topProbBuf[pos] = p; this.topIdxBuf[pos] = idx;
    }
    if (count === 0) return [];
    let sumP = 0;
    for (let i = 0; i < count; i++) sumP += this.topProbBuf[i];
    const invSum = sumP > 0 ? 1.0 / sumP : 1.0 / count, nextTurn = opponentColor(turnColor);
    const children: OmokPuctNode[] = new Array(count);
    for (let i = 0; i < count; i++) {
      const idx = this.topIdxBuf[i], x = idx % size;
      children[i] = makeNode(nextTurn, idx, x, (idx - x) / size, this.topProbBuf[i] * invSum);
    }
    return children;
  }

  private rankRootChildren(children: readonly OmokPuctNode[], useLcb: boolean, lcbStdevs: number): OmokPuctNode[] {
    let maxV = 0;
    for (const c of children) if (c.visits > maxV) maxV = c.visits;
    const lcb = useLcb ? children.map((c) => (c.terminalValue !== null && c.terminalValue > 0.9 ? 10 + c.terminalValue : computeLcbScore(c, maxV, lcbStdevs, 0.2, 2, 0.02))) : null;
    return children.map((c, i) => ({ c, i })).sort((a, b) => {
      if (lcb) { const d = lcb[b.i] - lcb[a.i]; if (Math.abs(d) > 1e-4) return d; }
      if (b.c.visits !== a.c.visits) return b.c.visits - a.c.visits;
      return (b.c.visits > 0 ? b.c.valueSum / b.c.visits : b.c.prior) - (a.c.visits > 0 ? a.c.valueSum / a.c.visits : a.c.prior);
    }).map((e) => e.c);
  }

  private ensureLegal(board: Uint8Array, size: BoardSize, preferred: CandidateMove, pool: readonly CandidateMove[], color: PlayerColor, ruleset: OmokRulesetType): CandidateMove {
    if (isLegalOmokCell(board, size, preferred.x, preferred.y, color, ruleset)) return preferred;
    for (const c of pool) if (isLegalOmokCell(board, size, c.x, c.y, color, ruleset)) return c;
    return this.findAnyLegal(board, size, color, ruleset) ?? preferred;
  }

  private findAnyLegal(board: Uint8Array, size: BoardSize, color: PlayerColor, ruleset: OmokRulesetType): CandidateMove | null {
    for (let idx = 0; idx < size * size; idx++) {
      if (board[idx] !== EMPTY) continue;
      const x = idx % size, y = (idx - x) / size;
      if (isLegalOmokCell(board, size, x, y, color, ruleset)) return { idx, x, y, heuristic: 0 };
    }
    return null;
  }
}
