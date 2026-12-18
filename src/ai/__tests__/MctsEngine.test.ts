import { describe, it, expect } from 'vitest';
import { FastBoard } from '../baduk/FastBoard';
import { isCapturedInLadder } from '../baduk/GoTactics';
import { BadukMctsEngine } from '../baduk/BadukMctsEngine';
import { LruCache, buildBadukCacheKey } from '../core/LruCache';
import { createCancelToken } from '../core/TimeBudget';
import {
  AIDifficulty,
  BLACK,
  Coord,
  EMPTY,
  PlayerColor,
  WHITE,
  opponentColor,
} from '../../rules/types';
import { GoEngine } from '../../rules/GoEngine';
import { calculateScore, estimateDeadStones } from '../../rules/scoring';

function makeBoard9(blackPts: Array<[number, number]>, whitePts: Array<[number, number]>): Uint8Array {
  const board = new Uint8Array(81);
  for (const [x, y] of blackPts) board[y * 9 + x] = BLACK;
  for (const [x, y] of whitePts) board[y * 9 + x] = WHITE;
  return board;
}

describe('BadukMctsEngine, FastBoard & GoTactics (v6)', () => {
  it('immediately captures an opponent group in Atari with katago-neural backend and finite scoreLead', () => {
    const go = new GoEngine({
      boardSize: 9,
      ruleset: 'korean',
      handicap: 0,
      komi: 6.5,
      superko: true,
      mode: 'ai',
      humanColor: WHITE,
      aiDifficulty: 4,
      mainTimeSeconds: 0,
      byoyomiSeconds: 0,
      byoyomiPeriods: 0,
    });

    go.playMove(3, 4); // B
    go.playMove(4, 4); // W
    go.playMove(5, 4); // B
    go.playMove(0, 8); // W tenuki
    go.playMove(4, 3); // B puts W(4,4) in Atari
    go.playMove(0, 7); // W blunders tenuki

    const ai = new BadukMctsEngine();
    const res = ai.chooseMove({
      board: go.board,
      size: 9,
      color: BLACK,
      ruleset: 'korean',
      komi: 6.5,
      koPoint: null,
      captures: go.captures,
      lastMove: { x: 0, y: 7 },
      opponentPassed: false,
      moveCount: go.history.length,
      positionHashes: Array.from(go.positionHashes).map((h) => h.toString()),
      difficulty: 4,
    });

    expect(res.coord).toEqual({ x: 4, y: 5 });
    expect(res.simulations).toBeGreaterThan(50);
    expect(res.engineBackend).toBe('katago-neural');
    expect(Number.isFinite(res.scoreLead)).toBe(true);
  });

  it('preserves FastBoard state & dual hash on superko-rejected capture and supports push/pop roundtrip', () => {
    const fb = new FastBoard(9);
    // White stone at (1,0) surrounded by Black at (0,0) and (2,0); capturing move is B(1,1)
    fb.play(0 * 9 + 0, BLACK);
    fb.play(0 * 9 + 2, BLACK);
    fb.play(0 * 9 + 1, WHITE);

    const gridBefore = new Uint8Array(fb.grid);
    const hashBefore = fb.hash;
    const hashHiBefore = fb.hashHi;
    const hashLoBefore = fb.hashLo;
    const koBefore = fb.koIdx;
    const capBBefore = fb.capturesBlack;
    const capWBefore = fb.capturesWhite;

    // Predict the resulting post-capture hash using pushMove -> popMove
    const capsPreview = fb.pushMove(1 * 9 + 1, BLACK);
    expect(capsPreview).toBe(1);
    const postCaptureHash = fb.hash;
    expect(fb.grid[0 * 9 + 1]).toBe(EMPTY);
    fb.popMove();

    expect(fb.grid).toEqual(gridBefore);
    expect(fb.hash).toBe(hashBefore);
    expect(fb.hashHi).toBe(hashHiBefore);
    expect(fb.hashLo).toBe(hashLoBefore);
    expect(fb.capturesBlack).toBe(capBBefore);
    expect(fb.capturesWhite).toBe(capWBefore);
    expect(fb.koIdx).toBe(koBefore);
    expect(fb.undoDepth).toBe(0);

    // Reject capturing move via forbiddenHashes (superko) in both play() and pushMove()
    const forbidden = new Set<bigint>([postCaptureHash]);
    expect(fb.play(1 * 9 + 1, BLACK, forbidden)).toBe(-1);
    expect(fb.grid).toEqual(gridBefore);
    expect(fb.hash).toBe(hashBefore);
    expect(fb.hashHi).toBe(hashHiBefore);
    expect(fb.hashLo).toBe(hashLoBefore);
    expect(fb.capturesBlack).toBe(capBBefore);
    expect(fb.capturesWhite).toBe(capWBefore);
    expect(fb.koIdx).toBe(koBefore);

    const rejectRes = fb.pushMove(1 * 9 + 1, BLACK, (hi, lo) => forbidden.has((BigInt(hi >>> 0) << 32n) | BigInt(lo >>> 0)));
    expect(rejectRes).toBe(-1);
    expect(fb.grid).toEqual(gridBefore);
    expect(fb.hash).toBe(hashBefore);
    expect(fb.undoDepth).toBe(0);
  });

  it('exits early in FastBoard.analyzeChainInto once libertyCount reaches maxLimit', () => {
    const fb = new FastBoard(9);
    // Horizontal chain of 7 connected Black stones across row 4 with many liberties
    for (let x = 1; x <= 7; x++) {
      fb.play(4 * 9 + x, BLACK);
    }
    const out = { stoneCount: 0, libertyCount: 0, lib0: -1, lib1: -1 };
    const ret = fb.analyzeChainInto(4 * 9 + 1, 2, out);
    expect(ret).toBe(out);
    expect(out.libertyCount).toBe(2);
    expect(out.lib0).toBeGreaterThanOrEqual(0);
    expect(out.lib1).toBeGreaterThanOrEqual(0);
    // True early exit finds 2 liberties on the very first stone without traversing all 7 stones
    expect(out.stoneCount).toBeLessThan(7);
  });

  it('isolates opponentPassed in LruCache/buildBadukCacheKey and respects cooperative cancelToken', () => {
    const cache = new LruCache<string>(2);
    const kFalse = buildBadukCacheKey(0x1234n, 9, 'korean', 6.5, BLACK, -1, false);
    const kTrue = buildBadukCacheKey(0x1234n, 9, 'korean', 6.5, BLACK, -1, true);
    const kThird = buildBadukCacheKey(0x5678n, 9, 'korean', 6.5, BLACK, -1, false);

    expect(kFalse).not.toBe(kTrue);
    cache.set(kFalse, 'active');
    cache.set(kTrue, 'after-pass');
    expect(cache.get(kFalse)).toBe('active');
    expect(cache.get(kTrue)).toBe('after-pass');
    // kTrue was most recently accessed, so inserting kThird evicts kFalse
    cache.set(kThird, 'other');
    expect(cache.get(kFalse)).toBeUndefined();
    expect(cache.get(kTrue)).toBe('after-pass');

    // Verify engine does not reuse opponentPassed:false cached eval when opponentPassed:true
    const engine = new BadukMctsEngine();
    const goBoard = makeBoard9(
      [
        [4, 4],
        [3, 3],
        [5, 5],
      ],
      [
        [2, 2],
        [6, 6],
      ]
    );
    const rActive = engine.chooseMove({
      board: goBoard,
      size: 9,
      color: BLACK,
      ruleset: 'korean',
      komi: 6.5,
      koPoint: null,
      captures: { black: 0, white: 0 },
      lastMove: { x: 6, y: 6 },
      opponentPassed: false,
      moveCount: 5,
      positionHashes: [],
      difficulty: 2,
    });
    const rPassed = engine.chooseMove({
      board: goBoard,
      size: 9,
      color: BLACK,
      ruleset: 'korean',
      komi: 6.5,
      koPoint: null,
      captures: { black: 0, white: 0 },
      lastMove: null,
      opponentPassed: true,
      moveCount: 6,
      positionHashes: [],
      difficulty: 2,
    });
    expect(rActive.engineBackend).toBe('katago-neural');
    expect(rPassed.engineBackend).toBe('katago-neural');
    expect(Number.isFinite(rPassed.scoreLead)).toBe(true);

    // Pre-cancelled token exits immediately with 0 MCTS simulations
    const token = createCancelToken();
    token.cancel();
    const rCancelled = engine.chooseMove(
      {
        board: goBoard,
        size: 9,
        color: WHITE,
        ruleset: 'korean',
        komi: 6.5,
        koPoint: null,
        captures: { black: 0, white: 0 },
        lastMove: null,
        opponentPassed: false,
        moveCount: 6,
        positionHashes: [],
        difficulty: 5,
      },
      token
    );
    expect(rCancelled.simulations).toBe(0);
    expect(rCancelled.elapsedMs).toBeLessThan(150);
  });

  it('detects classic Ladder (축) capture and Ladder Breaker (축머리) accurately', () => {
    const fb = new FastBoard(9);
    fb.play(1 * 9 + 2, BLACK); // (2,1)
    fb.play(2 * 9 + 2, WHITE); // (2,2)
    fb.play(2 * 9 + 1, BLACK); // (1,2)
    fb.play(3 * 9 + 1, BLACK); // (1,3)

    expect(isCapturedInLadder(fb, 2 * 9 + 2, BLACK, 28)).toBe(true);

    fb.play(5 * 9 + 5, WHITE);
    expect(isCapturedInLadder(fb, 2 * 9 + 2, BLACK, 28)).toBe(false);
  });

  it('operates cleanly across Lv.1 to Lv.5 on 19x19 opening', () => {
    const go = new GoEngine({
      boardSize: 19,
      ruleset: 'korean',
      handicap: 0,
      komi: 6.5,
      superko: true,
      mode: 'ai',
      humanColor: BLACK,
      aiDifficulty: 1,
      mainTimeSeconds: 0,
      byoyomiSeconds: 0,
      byoyomiPeriods: 0,
    });
    go.playMove(15, 3);

    const ai = new BadukMctsEngine();
    const resLv1 = ai.chooseMove({
      board: go.board,
      size: 19,
      color: WHITE,
      ruleset: 'korean',
      komi: 6.5,
      koPoint: null,
      captures: go.captures,
      lastMove: { x: 15, y: 3 },
      opponentPassed: false,
      moveCount: 1,
      positionHashes: Array.from(go.positionHashes).map((h) => h.toString()),
      difficulty: 1,
    });

    expect(resLv1.coord).not.toBeNull();
    expect(go.validateMove(resLv1.coord!.x, resLv1.coord!.y, WHITE).valid).toBe(true);
    expect(resLv1.engineBackend).toBe('katago-neural');
  });
});

function createDeterministicRng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function withSeededRandom<T>(seed: number, fn: () => T): T {
  const origRandom = Math.random;
  Math.random = createDeterministicRng(seed);
  try {
    return fn();
  } finally {
    Math.random = origRandom;
  }
}

function createGo9Engine(aiDifficulty: AIDifficulty = 3): GoEngine {
  return new GoEngine({
    boardSize: 9,
    ruleset: 'korean',
    handicap: 0,
    komi: 6.5,
    superko: true,
    mode: 'ai',
    humanColor: BLACK,
    aiDifficulty,
    mainTimeSeconds: 0,
    byoyomiSeconds: 0,
    byoyomiPeriods: 0,
  });
}

function selectCasualBadukMove(go: GoEngine, rng: () => number): Coord | null {
  const size = go.size;
  const total = size * size;
  const color = go.currentTurn;
  const opp = opponentColor(color);
  const moveCount = go.history.length;
  const lastMove = moveCount > 0 ? go.history[moveCount - 1].coord : null;
  const oppPassed = moveCount > 0 && lastMove === null;

  const deadMask = moveCount > total * 0.35 ? estimateDeadStones(go.board, size) : new Uint8Array(total);
  const scoreInfo =
    moveCount > total * 0.35
      ? calculateScore({
          board: go.board,
          size,
          ruleset: 'korean',
          komi: go.config.komi,
          captures: go.captures,
          deadStoneMask: deadMask,
        })
      : null;

  if (oppPassed && scoreInfo && scoreInfo.dameCount === 0 && moveCount >= total * 0.35) {
    return null;
  }

  const fb = new FastBoard(size);
  fb.copyFromState(
    go.board,
    go.koPoint ? go.koPoint.y * size + go.koPoint.x : -1,
    go.captures.black,
    go.captures.white
  );
  const sim = new FastBoard(size);
  const { neighbors, neighborOffsets: nOff, diagonals, diagonalOffsets: dOff } = fb.topology;
  const ownChScratch = { stoneCount: 0, libertyCount: 0, lib0: -1, lib1: -1 };
  const nbrChScratch = { stoneCount: 0, libertyCount: 0, lib0: -1, lib1: -1 };

  let bestCoord: Coord | null = null;
  let bestScore = -1e9;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = y * size + x;
      if (go.board[idx] !== EMPTY) continue;
      if (fb.isTrueEye(idx, color)) continue;

      if (scoreInfo && scoreInfo.territoryMap[idx] === color) {
        let nearOpp = false;
        for (let dy = -2; dy <= 2 && !nearOpp; dy++) {
          for (let dx = -2; dx <= 2; dx++) {
            if (Math.abs(dx) + Math.abs(dy) > 2) continue;
            const nx = x + dx;
            const ny = y + dy;
            if (
              nx >= 0 &&
              nx < size &&
              ny >= 0 &&
              ny < size &&
              go.board[ny * size + nx] === opp &&
              !deadMask[ny * size + nx]
            ) {
              nearOpp = true;
              break;
            }
          }
        }
        if (!nearOpp) continue;
      }

      if (!go.validateMove(x, y, color).valid) continue;

      sim.copyFrom(fb);
      const captured = sim.play(idx, color);
      if (captured < 0) continue;

      const afterOwn = sim.analyzeChainInto(idx, 4, ownChScratch);
      let score = 1.0 + rng() * 0.35;

      if (captured > 0) score += 12.0 + captured * 6.0;
      if (afterOwn.libertyCount === 1 && captured === 0) {
        score -= afterOwn.stoneCount >= 2 ? 45.0 : 25.0;
      }

      let ownNbrs = 0;
      let oppNbrs = 0;
      let ownDiags = 0;

      for (let k = nOff[idx], end = nOff[idx + 1]; k < end; k++) {
        const n = neighbors[k];
        if (fb.grid[n] === color) {
          ownNbrs++;
          const beforeCh = fb.analyzeChainInto(n, 3, nbrChScratch);
          if (beforeCh.libertyCount === 1 && afterOwn.libertyCount >= 2) {
            score += 9.5 + beforeCh.stoneCount * 4.5;
          } else if (beforeCh.libertyCount === 2 && afterOwn.libertyCount >= 3) {
            score += 2.4;
          }
        } else if (fb.grid[n] === opp) {
          oppNbrs++;
          if (sim.grid[n] === opp) {
            const oppAfter = sim.analyzeChainInto(n, 3, nbrChScratch);
            if (oppAfter.libertyCount === 1) score += 4.0 + oppAfter.stoneCount * 2.2;
            else if (oppAfter.libertyCount === 2) score += 1.4;
          }
        }
      }

      for (let k = dOff[idx], end = dOff[idx + 1]; k < end; k++) {
        if (fb.grid[diagonals[k]] === color) ownDiags++;
      }

      if (ownDiags >= 1 && ownNbrs === 1 && oppNbrs >= 1) score += 2.2;
      if (ownDiags >= 2 && ownNbrs === 0) score += 1.6;
      if (ownNbrs >= 2 && afterOwn.libertyCount >= 3) score += 1.8;

      if (lastMove) {
        const dist = Math.abs(x - lastMove.x) + Math.abs(y - lastMove.y);
        if (dist === 1) score += 2.6;
        else if (dist === 2) score += 2.0;
        else if (dist <= 3) score += 1.0;
      }

      const minEdge = Math.min(Math.min(x, size - 1 - x), Math.min(y, size - 1 - y));
      if (moveCount < 12) {
        if (minEdge >= 2) score += 3.2;
        else if (minEdge === 1) score += 0.4;
        else score -= 4.0;
      } else if (minEdge === 0 && captured === 0 && oppNbrs === 0) {
        score -= 2.5;
      }

      if (score > bestScore) {
        bestScore = score;
        bestCoord = { x, y };
      }
    }
  }

  if (scoreInfo && scoreInfo.dameCount === 0 && bestScore < 4.0) return null;
  return bestCoord;
}

function playFullBaduk9Match(
  blackMove: (go: GoEngine) => Coord | null,
  whiteMove: (go: GoEngine) => Coord | null,
  maxPlies = 85
): PlayerColor | 'draw' {
  const go = createGo9Engine(3);
  for (let m = 0; m < maxPlies && go.phase === 'playing'; m++) {
    const coord = go.currentTurn === BLACK ? blackMove(go) : whiteMove(go);
    if (!coord) go.pass();
    else if (!go.playMove(coord.x, coord.y).valid) go.pass();
  }
  const dead = estimateDeadStones(go.board, 9);
  const sc = calculateScore({
    board: go.board,
    size: 9,
    ruleset: 'korean',
    komi: 6.5,
    captures: go.captures,
    deadStoneMask: dead,
  });
  return sc.winner;
}

function makeMctsPolicy(ai: BadukMctsEngine, difficulty: AIDifficulty): (go: GoEngine) => Coord | null {
  return (go: GoEngine) => {
    const last = go.history.length > 0 ? go.history[go.history.length - 1] : null;
    return ai.chooseMove({
      board: go.board,
      size: 9,
      color: go.currentTurn,
      ruleset: 'korean',
      komi: 6.5,
      koPoint: go.koPoint,
      captures: go.captures,
      lastMove: last?.coord ?? null,
      opponentPassed: last !== null && last.coord === null,
      moveCount: go.history.length,
      positionHashes: Array.from(go.positionHashes).map((h) => h.toString()),
      difficulty,
    }).coord;
  };
}

function buildBalancedLateMidgame9(seed: number, plies = 58): GoEngine {
  const go = createGo9Engine(3);
  const rng = createDeterministicRng(seed);
  for (let i = 0; i < plies && go.phase === 'playing'; i++) {
    const mv = selectCasualBadukMove(go, rng);
    if (!mv) go.pass();
    else go.playMove(mv.x, mv.y);
  }
  return go;
}

describe('BadukMctsEngine Difficulty Calibration & Benchmarks (v6)', () => {
  it('enforces sharp tactical Hint Contract at Lv.1..3 (Snapback & Double Atari, aligned legal topSuggestions)', () => {
    const ai = new BadukMctsEngine();

    const snapbackBoard = makeBoard9(
      [
        [1, 0],
        [4, 0],
        [4, 1],
        [3, 2],
        [2, 3],
        [1, 3],
        [0, 2],
        [0, 1],
      ],
      [
        [2, 0],
        [3, 0],
        [3, 1],
        [2, 2],
        [1, 2],
      ]
    );
    const doubleAtariBoard = makeBoard9(
      [
        [2, 4],
        [3, 5],
        [5, 3],
        [4, 2],
        [3, 3],
      ],
      [
        [3, 4],
        [4, 3],
        [2, 3],
      ]
    );

    for (const difficulty of [1, 2, 3] as AIDifficulty[]) {
      const snapHint = ai.chooseMove({
        board: snapbackBoard,
        size: 9,
        color: BLACK,
        ruleset: 'korean',
        komi: 6.5,
        koPoint: null,
        captures: { black: 0, white: 0 },
        lastMove: { x: 1, y: 2 },
        opponentPassed: false,
        moveCount: 13,
        positionHashes: [],
        difficulty,
        gameType: 'baduk',
        includeHints: true,
      });
      expect(snapHint.engineBackend).toBe('katago-neural');
      expect(Number.isFinite(snapHint.scoreLead)).toBe(true);
      expect(snapHint.coord).toEqual({ x: 2, y: 1 });
      expect(snapHint.topSuggestions).toBeDefined();
      expect(snapHint.topSuggestions!.length).toBeGreaterThanOrEqual(1);
      expect(snapHint.topSuggestions!.length).toBeLessThanOrEqual(3);
      expect(snapHint.topSuggestions![0].coord).toEqual(snapHint.coord);
      for (const s of snapHint.topSuggestions!) {
        expect(s.winrate).toBeGreaterThanOrEqual(0);
        expect(s.winrate).toBeLessThanOrEqual(1);
        expect(snapbackBoard[s.coord.y * 9 + s.coord.x]).toBe(EMPTY);
      }

      const doubleHint = ai.chooseMove({
        board: doubleAtariBoard,
        size: 9,
        color: BLACK,
        ruleset: 'korean',
        komi: 6.5,
        koPoint: null,
        captures: { black: 0, white: 0 },
        lastMove: { x: 2, y: 3 },
        opponentPassed: false,
        moveCount: 8,
        positionHashes: [],
        difficulty,
        gameType: 'baduk',
        includeHints: true,
      });
      expect(doubleHint.engineBackend).toBe('katago-neural');
      expect(doubleHint.coord).toEqual({ x: 4, y: 4 });
      expect(doubleHint.topSuggestions!.length).toBeGreaterThanOrEqual(1);
      expect(doubleHint.topSuggestions!.length).toBeLessThanOrEqual(3);
      expect(doubleHint.topSuggestions![0].coord).toEqual(doubleHint.coord);
      for (const s of doubleHint.topSuggestions!) {
        expect(s.winrate).toBeGreaterThanOrEqual(0);
        expect(s.winrate).toBeLessThanOrEqual(1);
        expect(doubleAtariBoard[s.coord.y * 9 + s.coord.x]).toBe(EMPTY);
      }
    }
  });

  it(
    'maintains monotonic strength progression (Lv.1 < Lv.2 < Lv.3 < Lv.4 <= Lv.5)',
    () => {
      withSeededRandom(20261114, () => {
        const ai = new BadukMctsEngine();

        const runHeadToHead9 = (high: AIDifficulty, low: AIDifficulty, games: number): number => {
          let highWins = 0;
          for (let g = 0; g < games; g++) {
            const highIsBlack = g % 2 === 0;
            const highPolicy = makeMctsPolicy(ai, high);
            const lowPolicy = makeMctsPolicy(ai, low);
            const winner = highIsBlack
              ? playFullBaduk9Match(highPolicy, lowPolicy)
              : playFullBaduk9Match(lowPolicy, highPolicy);
            if (winner === (highIsBlack ? BLACK : WHITE)) highWins++;
          }
          return highWins / games;
        };

        const lv2VsLv1 = runHeadToHead9(2, 1, 4);
        const lv3VsLv2 = runHeadToHead9(3, 2, 4);
        expect(lv2VsLv1).toBeGreaterThan(0.5);
        expect(lv3VsLv2).toBeGreaterThan(0.5);

        const snapbackBoard = makeBoard9(
          [
            [1, 0],
            [4, 0],
            [4, 1],
            [3, 2],
            [2, 3],
            [1, 3],
            [0, 2],
            [0, 1],
          ],
          [
            [2, 0],
            [3, 0],
            [3, 1],
            [2, 2],
            [1, 2],
          ]
        );
        const doubleAtariBoard = makeBoard9(
          [
            [2, 4],
            [3, 5],
            [5, 3],
            [4, 2],
            [3, 3],
          ],
          [
            [3, 4],
            [4, 3],
            [2, 3],
          ]
        );

        const tacticalHits: Record<AIDifficulty, number> = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
        for (const diff of [1, 2, 3, 4, 5] as AIDifficulty[]) {
          const r1 = ai.chooseMove({
            board: snapbackBoard,
            size: 9,
            color: BLACK,
            ruleset: 'korean',
            komi: 6.5,
            koPoint: null,
            captures: { black: 0, white: 0 },
            lastMove: { x: 1, y: 2 },
            opponentPassed: false,
            moveCount: 13,
            positionHashes: [],
            difficulty: diff,
          });
          if (r1.coord?.x === 2 && r1.coord?.y === 1) tacticalHits[diff]++;

          const r2 = ai.chooseMove({
            board: doubleAtariBoard,
            size: 9,
            color: BLACK,
            ruleset: 'korean',
            komi: 6.5,
            koPoint: null,
            captures: { black: 0, white: 0 },
            lastMove: { x: 2, y: 3 },
            opponentPassed: false,
            moveCount: 8,
            positionHashes: [],
            difficulty: diff,
          });
          if (r2.coord?.x === 4 && r2.coord?.y === 4) tacticalHits[diff]++;
        }

        expect(tacticalHits[4]).toBe(2);
        expect(tacticalHits[5]).toBe(2);
        expect(tacticalHits[3]).toBeLessThan(tacticalHits[4]);
        expect(tacticalHits[5]).toBeGreaterThanOrEqual(tacticalHits[4]);
        console.info(
          `[Baduk Monotonic] Lv2vs1=${(lv2VsLv1 * 100).toFixed(1)}%, Lv3vs2=${(lv3VsLv2 * 100).toFixed(1)}%, tacticalHits=${JSON.stringify(tacticalHits)}`
        );
      });
    },
    90_000
  );

  it(
    'allows casual-human baseline >= 50% winrate vs Lv.1..3 while Lv.4 and Lv.5 beat casual baseline',
    () => {
      withSeededRandom(3030, () => {
        const ai = new BadukMctsEngine();

        const runCasualVsAiFull = (diff: AIDifficulty, games: number): number => {
          let casualWins = 0;
          const rng = createDeterministicRng(500 + diff);
          for (let g = 0; g < games; g++) {
            const casualAsBlack = g % 2 === 0;
            const casualPolicy = (go: GoEngine) => selectCasualBadukMove(go, rng);
            const aiPolicy = makeMctsPolicy(ai, diff);
            const winner = casualAsBlack
              ? playFullBaduk9Match(casualPolicy, aiPolicy)
              : playFullBaduk9Match(aiPolicy, casualPolicy);
            if (winner === (casualAsBlack ? BLACK : WHITE)) casualWins++;
          }
          return casualWins / games;
        };

        const casualVsLv1 = runCasualVsAiFull(1, 4);
        const casualVsLv2 = runCasualVsAiFull(2, 4);
        const casualVsLv3 = runCasualVsAiFull(3, 6);

        expect(casualVsLv1).toBeGreaterThanOrEqual(0.5);
        expect(casualVsLv2).toBeGreaterThanOrEqual(0.5);
        expect(casualVsLv3).toBeGreaterThanOrEqual(0.5);

        const balancedSeeds58 = [1038, 2249];
        const runCasualVsCompetitive = (diff: AIDifficulty): number => {
          let casualWins = 0;
          const rng = createDeterministicRng(900 + diff);
          const aiPolicy = makeMctsPolicy(ai, diff);
          for (let g = 0; g < balancedSeeds58.length; g++) {
            const go = buildBalancedLateMidgame9(balancedSeeds58[g], 58);
            const aiAsBlack = g % 2 === 1;
            for (let m = 0; m < 16 && go.phase === 'playing'; m++) {
              const isAiTurn = (go.currentTurn === BLACK) === aiAsBlack;
              const mv = isAiTurn ? aiPolicy(go) : selectCasualBadukMove(go, rng);
              if (!mv) go.pass();
              else if (!go.playMove(mv.x, mv.y).valid) go.pass();
            }
            const sc = calculateScore({
              board: go.board,
              size: 9,
              ruleset: 'korean',
              komi: 6.5,
              captures: go.captures,
              deadStoneMask: estimateDeadStones(go.board, 9),
            });
            const casualColor = aiAsBlack ? WHITE : BLACK;
            if (sc.winner === casualColor) casualWins++;
          }
          return casualWins / balancedSeeds58.length;
        };

        const casualVsLv4 = runCasualVsCompetitive(4);
        const casualVsLv5 = runCasualVsCompetitive(5);

        expect(casualVsLv4).toBeLessThan(0.5);
        expect(casualVsLv5).toBeLessThan(0.5);
        console.info(
          `[Baduk Casual Winrates] vsLv1=${(casualVsLv1 * 100).toFixed(1)}%, vsLv2=${(casualVsLv2 * 100).toFixed(1)}%, vsLv3=${(casualVsLv3 * 100).toFixed(1)}%, vsLv4=${(casualVsLv4 * 100).toFixed(1)}%, vsLv5=${(casualVsLv5 * 100).toFixed(1)}%`
        );
      });
    },
    120_000
  );
});
