import {
  BLACK,
  BoardSize,
  EMPTY,
  PlayerColor,
  RulesetType,
  opponentColor,
} from '../../rules/types';
import type { KataGoNetOutput } from '../katago/KataGoNet';
import { ChainAnalysis, FastBoard } from './FastBoard';
import type { BadukDifficultyProfile } from './BadukProfiles';

export interface PlayoutScratch {
  readonly size: BoardSize;
  readonly total: number;
  readonly emptyCells: Int16Array;
  readonly playedBlackMask: Uint8Array;
  readonly playedWhiteMask: Uint8Array;
  readonly lgrBlack: Int16Array;
  readonly lgrWhite: Int16Array;
  readonly rolloutMoveLog: Int16Array;
  readonly rolloutColorLog: Uint8Array;
  readonly analysisTmp: ChainAnalysis;
  rngState: number;
}

export interface PlayoutResult {
  blackWinrate: number;
  blackScoreDiff: number;
}

export function createPlayoutScratch(size: BoardSize): PlayoutScratch {
  const total = size * size;
  const maxLog = Math.max(16, total + 16);
  return {
    size,
    total,
    emptyCells: new Int16Array(total),
    playedBlackMask: new Uint8Array(total),
    playedWhiteMask: new Uint8Array(total),
    lgrBlack: new Int16Array(total).fill(-1),
    lgrWhite: new Int16Array(total).fill(-1),
    rolloutMoveLog: new Int16Array(maxLog),
    rolloutColorLog: new Uint8Array(maxLog),
    analysisTmp: { stoneCount: 0, libertyCount: 0, lib0: -1, lib1: -1 },
    rngState: 0x9e3779b9,
  };
}

export function resetPlayoutLgr(scratch: PlayoutScratch): void {
  scratch.lgrBlack.fill(-1);
  scratch.lgrWhite.fill(-1);
}

function fillEmptyCells(board: FastBoard, emptyCells: Int16Array): number {
  let count = 0;
  const total = board.total;
  for (let i = 0; i < total; i++) {
    if (board.grid[i] === EMPTY) emptyCells[count++] = i;
  }
  return count;
}

function canPlaySafelyWithoutSelfAtari(
  board: FastBoard,
  move: number,
  color: PlayerColor,
  requireTwoLibs: boolean,
  tmp: ChainAnalysis
): boolean {
  const cap = board.pushMove(move, color);
  if (cap < 0) return false;
  let ok = true;
  if (requireTwoLibs && cap === 0) {
    ok = board.analyzeChainInto(move, 2, tmp).libertyCount >= 2;
  }
  board.popMove();
  return ok;
}

function scanGlobalAtari(
  board: FastBoard,
  turn: PlayerColor,
  opp: PlayerColor,
  tmp: ChainAnalysis
): number {
  const total = board.total;
  const { neighbors, neighborOffsets: offsets } = board.topology;
  let bestOppCapMove = -1;
  let bestOppCapStones = 0;
  let bestOwnSaveMove = -1;
  let bestOwnSaveStones = 0;

  for (let i = 0; i < total; i++) {
    const stone = board.grid[i];
    if (stone === EMPTY) continue;
    let emptyNbrs = 0;
    for (let k = offsets[i], end = offsets[i + 1]; k < end; k++) {
      if (board.grid[neighbors[k]] === EMPTY) emptyNbrs++;
    }
    if (emptyNbrs >= 2) continue;

    const ch = board.analyzeChainInto(i, 2, tmp);
    if (ch.libertyCount !== 1 || ch.lib0 < 0) continue;
    const lib0 = ch.lib0;

    if (stone === opp) {
      if (ch.stoneCount > bestOppCapStones && lib0 !== board.koIdx && board.isLegal(lib0, turn)) {
        bestOppCapStones = ch.stoneCount;
        bestOppCapMove = lib0;
      }
    } else if (stone === turn) {
      if (
        ch.stoneCount > bestOwnSaveStones &&
        !board.isTrueEye(lib0, turn) &&
        canPlaySafelyWithoutSelfAtari(board, lib0, turn, true, tmp)
      ) {
        bestOwnSaveStones = ch.stoneCount;
        bestOwnSaveMove = lib0;
      }
    }
  }

  if (bestOppCapMove >= 0 && bestOppCapStones >= bestOwnSaveStones) return bestOppCapMove;
  if (bestOwnSaveMove >= 0) return bestOwnSaveMove;
  return bestOppCapMove;
}

/**
 * Zero-allocation Monte Carlo tactical rollout with reusable `emptyCells` and LGRF-1.
 * Returns Black winrate in `[0, 1]` and Black score difference.
 */
export function runTacticalPlayout(
  board: FastBoard,
  scratch: PlayoutScratch,
  startTurn: PlayerColor,
  initialLastIdx: number | null,
  initialPasses: number,
  ruleset: RulesetType,
  komi: number,
  profile: BadukDifficultyProfile
): PlayoutResult {
  const total = board.total;
  const maxSteps = Math.max(8, Math.floor(total * profile.rolloutDepthFactor));
  const { neighbors, neighborOffsets: offsets } = board.topology;
  const {
    emptyCells, playedBlackMask, playedWhiteMask,
    lgrBlack, lgrWhite, rolloutMoveLog, rolloutColorLog, analysisTmp,
  } = scratch;

  let turn = startTurn;
  let lastIdx = initialLastIdx;
  let passes = initialPasses;
  let logLen = 0;
  let emptyCount = fillEmptyCells(board, emptyCells);

  scratch.rngState = (scratch.rngState * 1664525 + 1013904223) >>> 0;
  let rng = (scratch.rngState ^ (emptyCount * 2654435761)) >>> 0 || 1234567;
  const nextRand = (bound: number): number => {
    rng = (rng * 1664525 + 1013904223) >>> 0;
    return rng % bound;
  };

  const tacticsThreshold = Math.round(profile.rolloutTacticsProb * 1000);
  const scanGlobalAtariOnEntry = profile.rolloutTacticsProb >= 0.9;

  for (let step = 0; step < maxSteps && passes < 2; step++) {
    let chosenMove = -1;
    const opp = opponentColor(turn);
    const doTactic = tacticsThreshold >= 1000 || nextRand(1000) < tacticsThreshold;

    // A) Local tactical response around opponent's last move
    if (doTactic && lastIdx !== null && lastIdx >= 0 && board.grid[lastIdx] === opp) {
      for (let k = offsets[lastIdx], end = offsets[lastIdx + 1]; k < end; k++) {
        const n = neighbors[k];
        if (board.grid[n] !== turn) continue;
        const ownCh = board.analyzeChainInto(n, 2, analysisTmp);
        if (
          ownCh.libertyCount === 1 &&
          ownCh.lib0 >= 0 &&
          !board.isTrueEye(ownCh.lib0, turn) &&
          canPlaySafelyWithoutSelfAtari(board, ownCh.lib0, turn, true, analysisTmp)
        ) {
          chosenMove = ownCh.lib0;
          break;
        }
      }

      if (chosenMove < 0) {
        const lastCh = board.analyzeChainInto(lastIdx, 2, analysisTmp);
        if (lastCh.libertyCount === 1 && lastCh.lib0 >= 0 && board.isLegal(lastCh.lib0, turn)) {
          chosenMove = lastCh.lib0;
        }
      }

      // B) LGRF-1 Last Good Reply lookup
      if (chosenMove < 0 && profile.useLgrf) {
        const lgrMove = turn === BLACK ? lgrBlack[lastIdx] : lgrWhite[lastIdx];
        if (
          lgrMove >= 0 &&
          lgrMove < total &&
          board.grid[lgrMove] === EMPTY &&
          lgrMove !== board.koIdx &&
          !board.isTrueEye(lgrMove, turn) &&
          canPlaySafelyWithoutSelfAtari(board, lgrMove, turn, true, analysisTmp)
        ) {
          chosenMove = lgrMove;
        }
      }
    }

    // A2) Entry global atari sweep for competitive rollouts
    if (chosenMove < 0 && step === 0 && scanGlobalAtariOnEntry) {
      chosenMove = scanGlobalAtari(board, turn, opp, analysisTmp);
    }

    // C) Randomized scan of empty cells avoiding true eyes (and self-atari when tactical)
    if (chosenMove < 0 && emptyCount > 0) {
      const startOffset = nextRand(emptyCount);
      for (let k = 0; k < emptyCount; k++) {
        const pos = (startOffset + k) % emptyCount;
        const cell = emptyCells[pos];
        if (board.grid[cell] !== EMPTY) {
          emptyCells[pos] = emptyCells[--emptyCount];
          if (emptyCount === 0) break;
          continue;
        }
        if (cell === board.koIdx || board.isTrueEye(cell, turn)) continue;

        let emptyNbrs = 0;
        for (let j = offsets[cell], end = offsets[cell + 1]; j < end; j++) {
          if (board.grid[neighbors[j]] === EMPTY) emptyNbrs++;
        }
        if (emptyNbrs >= 2 || canPlaySafelyWithoutSelfAtari(board, cell, turn, doTactic, analysisTmp)) {
          chosenMove = cell;
          break;
        }
      }
    }

    if (chosenMove >= 0) {
      const cap = board.play(chosenMove, turn);
      if (cap >= 0) {
        if (turn === BLACK) playedBlackMask[chosenMove] = 1;
        else playedWhiteMask[chosenMove] = 1;
        if (logLen < rolloutMoveLog.length) {
          rolloutMoveLog[logLen] = chosenMove;
          rolloutColorLog[logLen] = turn;
          logLen++;
        }
        if (cap > 0) emptyCount = fillEmptyCells(board, emptyCells);
        passes = 0;
        lastIdx = chosenMove;
        turn = opp;
        continue;
      }
    }

    passes++;
    board.applyPass();
    lastIdx = null;
    turn = opp;
  }

  const diff = board.evaluateRolloutScore(ruleset, komi);
  const blackWon = diff > 0;
  const winFlag = blackWon ? 1.0 : diff < 0 ? 0.0 : 0.5;
  const marginBonus = 0.5 + 0.5 * Math.tanh(diff / 14.0);

  if (profile.useLgrf) {
    for (let i = 1; i < logLen; i++) {
      const prevMove = rolloutMoveLog[i - 1];
      const replyMove = rolloutMoveLog[i];
      if (prevMove < 0 || replyMove < 0) continue;
      if (rolloutColorLog[i] === BLACK) {
        if (blackWon) lgrBlack[prevMove] = replyMove;
        else if (lgrBlack[prevMove] === replyMove) lgrBlack[prevMove] = -1;
      } else {
        if (diff < 0) lgrWhite[prevMove] = replyMove;
        else if (lgrWhite[prevMove] === replyMove) lgrWhite[prevMove] = -1;
      }
    }
  }

  return {
    blackWinrate: 0.86 * winFlag + 0.14 * marginBonus,
    blackScoreDiff: diff,
  };
}

/** Estimates leaf value delta relative to the root NN ownership map. */
export function estimateLeafFromRootOwnership(
  simBoard: FastBoard,
  rootBoard: FastBoard,
  aiColor: PlayerColor,
  oppColor: PlayerColor,
  rootNetOut: KataGoNetOutput
): { blackWinrate: number; blackScoreLead: number } {
  const total = simBoard.total;
  const size = simBoard.size;
  let deltaOwnership = 0;

  for (let i = 0; i < total; i++) {
    const cur = simBoard.grid[i];
    const orig = rootBoard.grid[i];
    if (cur === orig) continue;
    const expected = rootNetOut.ownership[i];
    if (cur === aiColor) deltaOwnership += 0.65 * (1.0 - expected);
    else if (cur === oppColor) deltaOwnership += 0.65 * (-1.0 - expected);
    else deltaOwnership += orig === oppColor ? 0.85 : -0.85;
  }

  const aiCapDelta =
    aiColor === BLACK
      ? simBoard.capturesBlack - rootBoard.capturesBlack - (simBoard.capturesWhite - rootBoard.capturesWhite)
      : simBoard.capturesWhite - rootBoard.capturesWhite - (simBoard.capturesBlack - rootBoard.capturesBlack);

  const estScoreForAi = rootNetOut.scoreLead + deltaOwnership + aiCapDelta * 0.5;
  const estWinrateForAi = 1.0 / (1.0 + Math.exp(-estScoreForAi / Math.max(3.5, size * 0.65)));
  return {
    blackWinrate: aiColor === BLACK ? estWinrateForAi : 1.0 - estWinrateForAi,
    blackScoreLead: aiColor === BLACK ? estScoreForAi : -estScoreForAi,
  };
}
