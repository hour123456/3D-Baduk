import { AIDifficulty, BLACK, BoardSize, Coord, EMPTY, PlayerColor, RulesetType, opponentColor } from '../../rules/types';
import { calculateScore, estimateDeadStones } from '../../rules/scoring';
import { LruCache, buildBadukCacheKey } from '../core/LruCache';
import { PuctRaveNode, advanceRoot, computeLcbScore, sampleMoveByTemperature, selectPuctChild } from '../core/PuctCore';
import { CancelToken, TimeBudget } from '../core/TimeBudget';
import { getKataGoModelSync } from '../katago/KataGoModelStore';
import type { KataGoInputPosition } from '../katago/KataGoEncoder';
import { evaluateKataGoPosition, type KataGoNetOutput } from '../katago/KataGoNet';
import type { AISearchMoveEntry, AISearchRequest, AISearchResult, AISearchStoneEntry, AISuggestion } from '../types';
import { FastBoard } from './FastBoard';
import { buildBlendedPriors, computeCandidateMovesAndPriors, isRedundantOwnTerritoryFill, isRootPassEligible } from './GoPriors';
import { BadukDifficultyProfile, computeKataGoUtility, getMaxRootWidth, isCompetitiveProfile, resolveBadukProfile } from './BadukProfiles';
import { PlayoutScratch, createPlayoutScratch, estimateLeafFromRootOwnership, resetPlayoutLgr, runTacticalPlayout } from './BadukPlayout';

const NN_CACHE_CAPACITY = 4096;
const MAX_PATH_BOARD_DEPTH = 48;

class MctsNode implements PuctRaveNode {
  public readonly moveIdx: number; public readonly playerJustMoved: PlayerColor;
  public prior: number; public readonly urgentScore: number;
  public visits = 0; public valueSum = 0; public valueSqSum = 0;
  public winrateSum = 0; public scoreLeadSum = 0; public amafVisits = 0; public amafValueSum = 0;
  public children: MctsNode[] | null = null;
  constructor(moveIdx: number, playerJustMoved: PlayerColor, prior: number, urgentScore = 0) {
    this.moveIdx = moveIdx; this.playerJustMoved = playerJustMoved; this.prior = prior; this.urgentScore = urgentScore;
  }
}

interface TreeReuseState {
  root: MctsNode; size: BoardSize; ruleset: RulesetType; komiHalf: number;
  difficulty: AIDifficulty; includeHints: boolean; history: AISearchMoveEntry[];
}

function historyPrefixMatches(prev: readonly AISearchMoveEntry[], cur: readonly AISearchMoveEntry[]): boolean {
  if (cur.length <= prev.length || cur.length - prev.length > 2) return false;
  for (let i = 0; i < prev.length; i++) {
    const a = prev[i], b = cur[i];
    if (a.color !== b.color || (a.coord === null) !== (b.coord === null)) return false;
    if (a.coord && b.coord && (a.coord.x !== b.coord.x || a.coord.y !== b.coord.y)) return false;
  }
  return true;
}

function computeRootPrevBoards(
  size: BoardSize, fallbackBoard: Uint8Array, moveHistory?: readonly AISearchMoveEntry[], initialStones?: readonly AISearchStoneEntry[]
): { prev1: Uint8Array; prev2: Uint8Array } {
  const total = size * size, prev1 = new Uint8Array(total), prev2 = new Uint8Array(total);
  if (!moveHistory || moveHistory.length === 0) { prev1.set(fallbackBoard); prev2.set(fallbackBoard); return { prev1, prev2 }; }
  const replay = new FastBoard(size);
  if (initialStones) {
    for (const s of initialStones) {
      if (s.coord.x >= 0 && s.coord.x < size && s.coord.y >= 0 && s.coord.y < size) replay.grid[s.coord.y * size + s.coord.x] = s.color;
    }
  }
  const n = moveHistory.length;
  for (let i = 0; i < n; i++) {
    if (i === n - 2) prev2.set(replay.grid);
    if (i === n - 1) prev1.set(replay.grid);
    const mv = moveHistory[i];
    if (mv.coord) replay.play(mv.coord.y * size + mv.coord.x, mv.color); else replay.applyPass();
  }
  if (n < 2) prev2.set(prev1);
  return { prev1, prev2 };
}

function scoreCompetitive(ch: MctsNode, maxV: number, maxWr: number, useLcb: boolean, isComp: boolean): number {
  if (ch.visits <= 0) return -1e9;
  const tie = isComp && ch.urgentScore >= 0.7 && ch.winrateSum / ch.visits >= maxWr - 0.14 ? 0.28 * Math.min(1.5, ch.urgentScore) : 0;
  if (useLcb && maxV >= 6) return computeLcbScore(ch, maxV, 2.6, 0.16, 3, 0.015) + tie;
  return ch.visits + (ch.valueSum / ch.visits) * 4 + tie * 50;
}

/** KataGo-backed PUCT Baduk engine with LruCache isolation, subtree reuse, and cooperative cancellation. */
export class BadukMctsEngine {
  private readonly nnCache = new LruCache<KataGoNetOutput>(NN_CACHE_CAPACITY);
  private readonly scratchBySize = new Map<BoardSize, PlayoutScratch>();
  private readonly pathBoardsBySize = new Map<BoardSize, Uint8Array[]>();
  private lastTree: TreeReuseState | null = null;

  public clearState(): void { this.nnCache.clear(); this.lastTree = null; }
  private getPlayoutScratch(size: BoardSize): PlayoutScratch {
    let s = this.scratchBySize.get(size);
    if (!s) { s = createPlayoutScratch(size); this.scratchBySize.set(size, s); }
    return s;
  }
  private getPathBoard(size: BoardSize, depth: number): Uint8Array {
    let pool = this.pathBoardsBySize.get(size);
    if (!pool) { pool = []; this.pathBoardsBySize.set(size, pool); }
    while (pool.length <= depth) pool.push(new Uint8Array(size * size));
    return pool[depth];
  }
  private evaluateWithCache(params: {
    board: FastBoard; pla: PlayerColor; ruleset: RulesetType; komi: number;
    lastIdx: number | null; opponentPassed: boolean; prevBoard1?: Uint8Array; prevBoard2?: Uint8Array;
    moveHistory?: AISearchMoveEntry[]; initialStones?: AISearchStoneEntry[]; legalMask?: Uint8Array; allowFreshEval: boolean;
  }): { output: KataGoNetOutput | null; usedFreshEval: boolean } {
    const { board, pla, ruleset, komi, lastIdx, opponentPassed, prevBoard1, prevBoard2, moveHistory, initialStones, legalMask, allowFreshEval } = params;
    const key = buildBadukCacheKey(board.hash, board.size, ruleset, komi, pla, board.koIdx, opponentPassed);
    const cached = this.nnCache.get(key);
    if (cached !== undefined) return { output: cached, usedFreshEval: false };
    if (!allowFreshEval || getKataGoModelSync() === null) return { output: null, usedFreshEval: false };
    const size = board.size, pos: KataGoInputPosition = {
      board: board.grid, size, pla, ruleset, komi,
      koPoint: board.koIdx >= 0 ? { x: board.koIdx % size, y: (board.koIdx - (board.koIdx % size)) / size } : null,
      captures: { black: board.capturesBlack, white: board.capturesWhite }, moveHistory, initialStones,
      lastMove: lastIdx !== null && lastIdx >= 0 ? { x: lastIdx % size, y: (lastIdx - (lastIdx % size)) / size } : null,
      opponentPassed, prevBoard1, prevBoard2,
    };
    const evaluated = evaluateKataGoPosition(pos, legalMask, 0);
    if (!evaluated) return { output: null, usedFreshEval: false };
    this.nnCache.set(key, evaluated);
    return { output: evaluated, usedFreshEval: true };
  }

  private tryReuseRoot(
    req: AISearchRequest, rootBoard: FastBoard, forbidden: Set<bigint>,
    territoryMap: Int8Array, deadMask: Uint8Array, passEligible: boolean, passRawProb: number
  ): MctsNode | null {
    const prev = this.lastTree;
    if (!prev || !req.moveHistory || prev.size !== req.size || prev.ruleset !== req.ruleset ||
      prev.komiHalf !== Math.round(req.komi * 2) || prev.difficulty !== req.difficulty ||
      prev.includeHints !== Boolean(req.includeHints) || !historyPrefixMatches(prev.history, req.moveHistory)) return null;
    const delta = req.moveHistory.slice(prev.history.length).map((m) => (m.coord ? m.coord.y * req.size + m.coord.x : -1));
    const reused = advanceRoot(prev.root, delta);
    if (!reused || reused.playerJustMoved !== opponentColor(req.color) || !reused.children?.length) return null;

    const total = req.size * req.size, kept: MctsNode[] = [];
    let hasPass = false, changed = false;
    for (const ch of reused.children) {
      if (ch.moveIdx === -1) { if (passEligible) { kept.push(ch); hasPass = true; } else changed = true; continue; }
      if (!rootBoard.isLegal(ch.moveIdx, req.color, forbidden) ||
        (req.moveCount > total * 0.35 && isRedundantOwnTerritoryFill(req.board, req.size, ch.moveIdx, req.color, territoryMap, deadMask))) {
        changed = true; continue;
      }
      kept.push(ch);
    }
    if (passEligible && !hasPass) { kept.push(new MctsNode(-1, req.color, Math.max(0.05, passRawProb), 0)); changed = true; }
    if (kept.length === 0) return null;
    if (changed) {
      let sum = 0;
      for (const ch of kept) sum += ch.prior;
      if (sum > 0) for (const ch of kept) ch.prior /= sum;
      else for (const ch of kept) ch.prior = 1 / kept.length;
    }
    reused.children = kept;
    return reused;
  }

  private expandNode(
    node: MctsNode, board: FastBoard, turn: PlayerColor, lastIdx: number | null, moveCount: number,
    profile: BadukDifficultyProfile, netOut: KataGoNetOutput | null, isComp: boolean
  ): void {
    const { moves, priors, urgentScores, count } = computeCandidateMovesAndPriors({
      board, color: turn, lastMoveIdx: lastIdx, moveCount, heuristicLevel: profile.heuristicLevel, skipLadder: true,
    });
    if (count === 0) { node.children = [new MctsNode(-1, turn, 1)]; return; }
    const cap = board.size === 19 ? Math.min(30, profile.maxChildren19) : board.size === 13 ? 26 : 24;
    node.children = buildBlendedPriors({
      moves, heurPriors: priors, urgentScores, count, area: board.total, netOut,
      policyTemp: 1, nnWeight: profile.nnWeight, wideRootNoise: 0, applyUrgentOverride: isComp,
      isRoot: false, maxWidth: cap, includePass: false,
    }).map((s) => new MctsNode(s.idx, turn, s.prior, s.urgent));
  }

  public findBestMove(req: AISearchRequest, cancelToken?: CancelToken): AISearchResult { return this.chooseMove(req, cancelToken); }

  public chooseMove(req: AISearchRequest, cancelToken?: CancelToken): AISearchResult {
    const profile = resolveBadukProfile(req.difficulty, req.includeHints);
    const budget = new TimeBudget(profile.timeBudgetMs, 8, cancelToken);
    const size = req.size, total = size * size, aiColor = req.color, oppColor = opponentColor(aiColor);
    const forbidden = new Set<bigint>(req.positionHashes.map((s) => BigInt(s)));
    const koIdx = req.koPoint ? req.koPoint.y * size + req.koPoint.x : -1;
    const lastMoveIdx = req.lastMove ? req.lastMove.y * size + req.lastMove.x : null;

    const rootBoard = new FastBoard(size); rootBoard.copyFromState(req.board, koIdx, req.captures.black, req.captures.white);
    const deadMask = estimateDeadStones(req.board, size);
    const score = calculateScore({ board: req.board, size, ruleset: req.ruleset, komi: req.komi, captures: req.captures, deadStoneMask: deadMask });
    const heurLead = aiColor === BLACK ? score.blackTotal - score.whiteTotal : score.whiteTotal - score.blackTotal;
    const raw = computeCandidateMovesAndPriors({ board: rootBoard, color: aiColor, lastMoveIdx, moveCount: req.moveCount, forbiddenHashes: forbidden, heuristicLevel: profile.heuristicLevel });
    const fIdx = new Int16Array(raw.count), fHeur = new Float32Array(raw.count), fUrg = new Float32Array(raw.count);
    let fCount = 0;
    for (let i = 0; i < raw.count; i++) {
      const mIdx = raw.moves[i];
      if (req.moveCount > total * 0.35 && isRedundantOwnTerritoryFill(req.board, size, mIdx, aiColor, score.territoryMap, deadMask)) { raw.legalMask[mIdx] = 0; continue; }
      fIdx[fCount] = mIdx; fHeur[fCount] = raw.priors[i]; fUrg[fCount] = raw.urgentScores[i]; fCount++;
    }
    if (fCount === 0) return { coord: null, winrate: 0.5, simulations: 0, elapsedMs: budget.elapsedMs(), engineBackend: 'katago-neural', scoreLead: heurLead };
    if (req.opponentPassed && score.dameCount === 0 && req.moveCount >= total * 0.3) {
      let hasUrgent = false; for (let i = 0; i < fCount; i++) if (fHeur[i] > 0.18 && fCount > 3) { hasUrgent = true; break; }
      if (!hasUrgent) return { coord: null, winrate: heurLead > 0 ? 0.92 : 0.15, simulations: 1, elapsedMs: budget.elapsedMs(), engineBackend: 'katago-neural', scoreLead: heurLead };
    }
    const { prev1: rootPrev1, prev2: rootPrev2 } = computeRootPrevBoards(size, req.board, req.moveHistory, req.initialStones);
    const rootEval = this.evaluateWithCache({
      board: rootBoard, pla: aiColor, ruleset: req.ruleset, komi: req.komi, lastIdx: lastMoveIdx, opponentPassed: req.opponentPassed,
      prevBoard1: rootPrev1, prevBoard2: rootPrev2, moveHistory: req.moveHistory, initialStones: req.initialStones, legalMask: raw.legalMask, allowFreshEval: true,
    });
    const rootNetOut = rootEval.output; let nnEvalsUsed = rootEval.usedFreshEval ? 1 : 0, hSum = 0;
    for (let i = 0; i < fCount; i++) hSum += fHeur[i]; if (hSum > 0) for (let i = 0; i < fCount; i++) fHeur[i] /= hSum;

    const passInfo = isRootPassEligible(rootNetOut, total, req.moveCount, req.opponentPassed, score.dameCount);
    const isComp = isCompetitiveProfile(profile, req.includeHints);
    let root = this.tryReuseRoot(req, rootBoard, forbidden, score.territoryMap, deadMask, passInfo.eligible, passInfo.rawProb);
    if (!root) {
      const priors = buildBlendedPriors({
        moves: fIdx, heurPriors: fHeur, urgentScores: fUrg, count: fCount, area: total, netOut: rootNetOut,
        policyTemp: profile.rootPolicyTemperature, nnWeight: profile.nnWeight,
        wideRootNoise: req.includeHints ? 0 : profile.wideRootNoise, applyUrgentOverride: isComp,
        isRoot: true, maxWidth: getMaxRootWidth(profile, size), includePass: passInfo.eligible,
      });
      root = new MctsNode(-1, oppColor, 1);
      root.children = priors.map((p) => new MctsNode(p.idx, aiColor, p.prior, p.urgent));
      if (rootNetOut) {
        const u = -computeKataGoUtility(rootNetOut.winrate, rootNetOut.scoreLead, size);
        root.visits = 1; root.valueSum = u; root.valueSqSum = u * u;
        root.winrateSum = 1 - rootNetOut.winrate; root.scoreLeadSum = -rootNetOut.scoreLead;
      }
    }

    const effKomi = Math.abs(req.komi) >= 12 ? req.komi * (1 - 0.35 * Math.max(0, 1 - req.moveCount / (total * 0.45))) : req.komi;
    const simBoard = new FastBoard(size), scratch = this.getPlayoutScratch(size);
    resetPlayoutLgr(scratch);
    const pathNodes: MctsNode[] = [], pathMoves: AISearchMoveEntry[] = [], interiorMask = new Uint8Array(total);
    const baseHist = req.moveHistory?.length ? req.moveHistory.slice(-5) : [];
    const nnDeadline = profile.timeBudgetMs * 0.62, hasModel = getKataGoModelSync() !== null;
    this.getPathBoard(size, 0).set(rootBoard.grid);
    let sims = 0;

    while (sims < profile.maxSimulations && !budget.shouldStop()) {
      simBoard.copyFrom(rootBoard);
      scratch.playedBlackMask.fill(0); scratch.playedWhiteMask.fill(0);
      pathNodes.length = 0; pathMoves.length = 0; pathNodes.push(root);
      let node = root, turn: PlayerColor = aiColor, lastIdx = lastMoveIdx, passes = req.opponentPassed ? 1 : 0;
      let leafNN: KataGoNetOutput | null = null, illegal = false;

      while (node.children?.length && passes < 2) {
        const ch = selectPuctChild(node.visits, node.visits > 0 ? -(node.valueSum / node.visits) : 0, node.children, {
          cPuct: profile.cPuct, cPuctLog: profile.cPuctLog, fpuReductionMax: profile.fpuReductionMax,
          isRoot: node === root, raveEquiv: hasModel ? 0 : profile.raveEquiv,
        });
        if (!ch) break;
        if (ch.moveIdx === -1) { passes++; simBoard.applyPass(); lastIdx = null; pathMoves.push({ color: turn, coord: null }); }
        else {
          if (simBoard.play(ch.moveIdx, turn) < 0) { ch.visits++; ch.valueSum -= 0.5; ch.valueSqSum += 0.25; illegal = true; break; }
          if (turn === BLACK) scratch.playedBlackMask[ch.moveIdx] = 1; else scratch.playedWhiteMask[ch.moveIdx] = 1;
          passes = 0; lastIdx = ch.moveIdx;
          pathMoves.push({ color: turn, coord: { x: ch.moveIdx % size, y: (ch.moveIdx - (ch.moveIdx % size)) / size } });
        }
        const depth = pathNodes.length;
        if (depth < MAX_PATH_BOARD_DEPTH) this.getPathBoard(size, depth).set(simBoard.grid);
        node = ch; pathNodes.push(node); turn = opponentColor(turn);
        if (node.children === null) {
          if (passes >= 2) break;
          const allowFresh = hasModel && nnEvalsUsed < profile.nnEvalBudget && budget.elapsedMs() < nnDeadline && !budget.isCancelled();
          const hasSnap = depth <= MAX_PATH_BOARD_DEPTH;
          interiorMask.fill(0);
          for (let i = 0; i < total; i++) if (simBoard.grid[i] === EMPTY && i !== simBoard.koIdx && !simBoard.isTrueEye(i, turn)) interiorMask[i] = 1;
          const nodeEval = this.evaluateWithCache({
            board: simBoard, pla: turn, ruleset: req.ruleset, komi: req.komi, lastIdx, opponentPassed: passes > 0,
            prevBoard1: hasSnap ? this.getPathBoard(size, depth - 1) : undefined,
            prevBoard2: hasSnap ? (depth >= 2 ? this.getPathBoard(size, depth - 2) : rootPrev1) : undefined,
            moveHistory: baseHist.length || pathMoves.length ? baseHist.concat(pathMoves).slice(-5) : undefined,
            initialStones: req.initialStones, legalMask: interiorMask, allowFreshEval: allowFresh,
          });
          if (nodeEval.usedFreshEval) nnEvalsUsed++;
          if (nodeEval.output) { leafNN = nodeEval.output; this.expandNode(node, simBoard, turn, lastIdx, req.moveCount + depth, profile, leafNN, isComp); }
          else if (node.visits >= 2) this.expandNode(node, simBoard, turn, lastIdx, req.moveCount + depth, profile, null, isComp);
          break;
        }
      }
      if (illegal) { sims++; continue; }

      let blackWr: number, blackSl: number;
      if (leafNN) {
        blackWr = turn === BLACK ? leafNN.winrate : 1 - leafNN.winrate;
        blackSl = turn === BLACK ? leafNN.scoreLead : -leafNN.scoreLead;
      } else {
        const po = runTacticalPlayout(simBoard, scratch, turn, lastIdx, passes, req.ruleset, effKomi, profile);
        if (rootNetOut && profile.ownershipBlend > 0) {
          const ow = estimateLeafFromRootOwnership(simBoard, rootBoard, aiColor, oppColor, rootNetOut);
          const w = Math.max(0.1, profile.ownershipBlend - (pathNodes.length - 1) * 0.025);
          blackWr = w * ow.blackWinrate + (1 - w) * po.blackWinrate; blackSl = w * ow.blackScoreLead + (1 - w) * po.blackScoreDiff;
        } else { blackWr = po.blackWinrate; blackSl = po.blackScoreDiff; }
      }
      const blackUtil = computeKataGoUtility(blackWr, blackSl, size);
      for (let i = 0; i < pathNodes.length; i++) {
        const p = pathNodes[i], isB = p.playerJustMoved === BLACK, u = isB ? blackUtil : -blackUtil;
        p.visits++; p.valueSum += u; p.valueSqSum += u * u;
        p.winrateSum += isB ? blackWr : 1 - blackWr; p.scoreLeadSum += isB ? blackSl : -blackSl;
        if (!hasModel && profile.raveEquiv > 0 && p.children) {
          const nt = opponentColor(p.playerJustMoved), mask = nt === BLACK ? scratch.playedBlackMask : scratch.playedWhiteMask;
          const nu = nt === BLACK ? blackUtil : -blackUtil;
          for (const ch of p.children) if (ch.moveIdx >= 0 && mask[ch.moveIdx]) { ch.amafVisits++; ch.amafValueSum += nu; }
        }
      }
      sims++;
    }

    if (!budget.isCancelled() && req.moveHistory) {
      this.lastTree = { root, size, ruleset: req.ruleset, komiHalf: Math.round(req.komi * 2), difficulty: req.difficulty, includeHints: Boolean(req.includeHints), history: req.moveHistory.slice() };
    }
    return this.buildResult(root.children!, size, req, profile, isComp, rootNetOut, heurLead, sims, budget.elapsedMs());
  }

  private buildResult(
    children: MctsNode[], size: BoardSize, req: AISearchRequest, profile: BadukDifficultyProfile,
    isComp: boolean, rootNetOut: KataGoNetOutput | null, heurLead: number, sims: number, elapsedMs: number
  ): AISearchResult {
    let maxV = 1, maxWr = 0, chosen = children[0], mostVisited = children[0];
    for (const ch of children) {
      if (ch.visits > maxV) { maxV = ch.visits; mostVisited = ch; }
      if (ch.visits > 0) maxWr = Math.max(maxWr, ch.winrateSum / ch.visits);
    }
    const clearPass = mostVisited.moveIdx === -1 && (req.opponentPassed || (rootNetOut !== null && rootNetOut.policyProbs[size * size] >= 0.45));
    const casualPool = children.filter((c) => c.moveIdx >= 0);
    if (clearPass) chosen = mostVisited;
    else if (!req.includeHints && profile.casualErrorProb > 0 && casualPool.length >= 3 && Math.random() < profile.casualErrorProb) {
      const sorted = casualPool.slice().sort((a, b) => (b.visits + (b.visits > 0 ? (b.valueSum / b.visits) * 3 : b.prior * 2)) - (a.visits + (a.visits > 0 ? (a.valueSum / a.visits) * 3 : a.prior * 2)));
      chosen = sorted[1 + Math.floor(Math.random() * Math.min(sorted.length - 1, Math.max(1, profile.casualErrorBand)))];
    } else if (profile.useLcb || profile.temperature <= 0.02) {
      let bestScore = -1e9;
      for (const ch of children) {
        if (ch.visits === 0) continue;
        const s = scoreCompetitive(ch, maxV, maxWr, profile.useLcb, isComp);
        if (s > bestScore || (s === bestScore && ch.visits > chosen.visits)) { bestScore = s; chosen = ch; }
      }
    } else chosen = sampleMoveByTemperature(children, profile.temperature, profile.minRatio) ?? chosen;
    const winrate = chosen.visits > 0 ? Math.max(0, Math.min(1, chosen.winrateSum / chosen.visits)) : rootNetOut ? rootNetOut.winrate : 0.5;
    const scoreLead = chosen.visits > 0 ? chosen.scoreLeadSum / chosen.visits : rootNetOut ? rootNetOut.scoreLead : heurLead;
    const topSuggestions: AISuggestion[] = children.filter((c) => c.moveIdx >= 0 && c.visits > 0)
      .sort((a, b) => profile.useLcb || profile.temperature <= 0.02
        ? scoreCompetitive(b, maxV, maxWr, profile.useLcb, isComp) - scoreCompetitive(a, maxV, maxWr, profile.useLcb, isComp) || b.visits - a.visits
        : b.visits + (b.winrateSum / b.visits) * 4 - (a.visits + (a.winrateSum / a.visits) * 4))
      .slice(0, 3).map((c) => ({ coord: { x: c.moveIdx % size, y: (c.moveIdx - (c.moveIdx % size)) / size }, winrate: Math.max(0, Math.min(1, c.winrateSum / c.visits)), visits: c.visits }));
    const coord: Coord | null = chosen.moveIdx < 0 || (req.opponentPassed && req.moveCount > size * size * 0.45 && winrate < 0.04)
      ? null : { x: chosen.moveIdx % size, y: (chosen.moveIdx - (chosen.moveIdx % size)) / size };
    return { coord, winrate, simulations: sims, elapsedMs, topSuggestions, engineBackend: 'katago-neural', scoreLead };
  }
}
const defaultEngine = new BadukMctsEngine();
export function selectAIMove(req: AISearchRequest, cancelToken?: CancelToken): AISearchResult { return defaultEngine.chooseMove(req, cancelToken); }
