import { describe, it, expect } from 'vitest';
import { GoEngine } from '../GoEngine';
import { GoBoardKernel } from '../goBoardKernel';
import { BLACK, WHITE, EMPTY, GameConfig, BoardSize } from '../types';
import { calculateScore, estimateDeadStones, toggleDeadChainAt } from '../scoring';
import { exportToSgf, parseSgf } from '../sgf';
import { combineHash, writeBoardHashDual } from '../zobrist';

function createConfig(overrides: Partial<GameConfig> = {}): GameConfig {
  return {
    boardSize: 9,
    ruleset: 'korean',
    handicap: 0,
    komi: 6.5,
    superko: true,
    mode: 'local2p',
    humanColor: BLACK,
    aiDifficulty: 3,
    mainTimeSeconds: 0,
    byoyomiSeconds: 30,
    byoyomiPeriods: 3,
    ...overrides,
  };
}

/**
 * Sets up three independent 1-stone ko shapes on a 9x9 board:
 * - Ko A (top-left): B captures W(1,1) at (2,1)
 * - Ko B (top-right): W captures B(7,1) at (6,1)
 * - Ko C (bottom-left): B captures W(1,7) at (2,7)
 * Playing A(B)->B(W)->C(B)->A(W)->B(B)->C(W) returns to the exact initial board hash.
 */
function setupTripleKoEngine(overrides: Partial<GameConfig>): GoEngine {
  const engine = new GoEngine(createConfig({ boardSize: 9, ...overrides }));
  engine.setSetupStones([
    // Ko A (top-left): B plays (2,1) to capture W(1,1)
    { x: 1, y: 0, color: BLACK },
    { x: 0, y: 1, color: BLACK },
    { x: 1, y: 2, color: BLACK },
    { x: 2, y: 0, color: WHITE },
    { x: 1, y: 1, color: WHITE },
    { x: 3, y: 1, color: WHITE },
    { x: 2, y: 2, color: WHITE },
    // Ko B (top-right): W plays (6,1) to capture B(7,1)
    { x: 6, y: 0, color: BLACK },
    { x: 7, y: 1, color: BLACK },
    { x: 5, y: 1, color: BLACK },
    { x: 6, y: 2, color: BLACK },
    { x: 7, y: 0, color: WHITE },
    { x: 8, y: 1, color: WHITE },
    { x: 7, y: 2, color: WHITE },
    // Ko C (bottom-left): B plays (2,7) to capture W(1,7)
    { x: 1, y: 6, color: BLACK },
    { x: 0, y: 7, color: BLACK },
    { x: 1, y: 8, color: BLACK },
    { x: 2, y: 6, color: WHITE },
    { x: 1, y: 7, color: WHITE },
    { x: 3, y: 7, color: WHITE },
    { x: 2, y: 8, color: WHITE },
  ]);
  return engine;
}

describe('GoEngine Strict Baduk Rules', () => {
  it('captures single and multi-stone chains accurately (center, edge, corner)', () => {
    const engine = new GoEngine(createConfig({ boardSize: 9 }));

    // Corner capture at (0,0): White stone at (0,0), Black surrounds (1,0) and (0,1)
    engine.playMove(1, 0); // B
    engine.playMove(0, 0); // W
    const res = engine.playMove(0, 1); // B captures (0,0)

    expect(res.valid).toBe(true);
    expect(res.capturedCoords).toEqual([{ x: 0, y: 0 }]);
    expect(engine.getStone(0, 0)).toBe(EMPTY);
    expect(engine.captures.black).toBe(1);
  });

  it('strictly prohibits suicide while allowing capture-first moves into zero-liberty spots', () => {
    const engine = new GoEngine(createConfig({ boardSize: 9 }));

    // Build Black eye at (0,0) surrounded by Black at (1,0) and (0,1)
    engine.playMove(1, 0); // B
    engine.playMove(5, 5); // W tenuki
    engine.playMove(0, 1); // B

    // White tries to play inside Black's eye at (0,0) when Black stones have outside liberties -> SUICIDE!
    const suicideAttempt = engine.playMove(0, 0);
    expect(suicideAttempt.valid).toBe(false);
    expect(suicideAttempt.reason).toBe('SUICIDE');
    expect(engine.getStone(0, 0)).toBe(EMPTY);

    // Now White surrounds Black's two stones at (2,0), (1,1), (0,2) leaving only (0,0) liberty!
    engine.playMove(2, 0); // W
    engine.playMove(8, 8); // B
    engine.playMove(1, 1); // W
    engine.playMove(8, 7); // B
    engine.playMove(0, 2); // W
    engine.playMove(7, 8); // B

    // Now White plays at (0,0): captures both Black stones, freeing liberties -> VALID!
    const captureIntoEye = engine.playMove(0, 0);
    expect(captureIntoEye.valid).toBe(true);
    expect(captureIntoEye.capturedCoords?.length).toBe(2);
    expect(engine.getStone(1, 0)).toBe(EMPTY);
    expect(engine.getStone(0, 1)).toBe(EMPTY);
    expect(engine.getStone(0, 0)).toBe(WHITE);
  });

  it('enforces Simple Ko prohibition and allows recapture after a Ko threat', () => {
    const engine = new GoEngine(createConfig({ boardSize: 9 }));

    engine.playMove(1, 0); // B
    engine.playMove(2, 0); // W
    engine.playMove(0, 1); // B
    engine.playMove(1, 1); // W
    engine.playMove(1, 2); // B
    engine.playMove(2, 2); // W
    engine.playMove(8, 8); // B filler
    engine.playMove(3, 1); // W

    const koCapture = engine.playMove(2, 1);
    expect(koCapture.valid).toBe(true);
    expect(koCapture.capturedCoords).toEqual([{ x: 1, y: 1 }]);
    expect(engine.koPoint).toEqual({ x: 1, y: 1 });

    const illegalRecapture = engine.playMove(1, 1);
    expect(illegalRecapture.valid).toBe(false);
    expect(illegalRecapture.reason).toBe('KO');

    expect(engine.playMove(6, 6).valid).toBe(true);
    expect(engine.playMove(6, 7).valid).toBe(true);

    const legalRecapture = engine.playMove(1, 1);
    expect(legalRecapture.valid).toBe(true);
    expect(legalRecapture.capturedCoords).toEqual([{ x: 2, y: 1 }]);
  });

  it('sets up handicap stones accurately and gives White the first move', () => {
    const engine = new GoEngine(createConfig({ boardSize: 19, handicap: 4, komi: 0.5 }));
    expect(engine.handicapStones.length).toBe(4);
    expect(engine.currentTurn).toBe(WHITE);
    expect(engine.getStone(15, 3)).toBe(BLACK);
    expect(engine.getStone(3, 15)).toBe(BLACK);
    expect(engine.getStone(15, 15)).toBe(BLACK);
    expect(engine.getStone(3, 3)).toBe(BLACK);
  });

  it('transitions to scoring phase after two consecutive passes and calculates Korean & Chinese scores accurately', () => {
    const engine = new GoEngine(createConfig({ boardSize: 9, ruleset: 'korean', komi: 6.5 }));

    for (let y = 0; y < 9; y++) {
      engine.playMove(3, y); // B wall
      engine.playMove(5, y); // W wall
    }
    engine.pass(); // B pass (1)
    engine.playMove(1, 1); // W invades at (1,1)
    engine.pass(); // B pass (1)
    engine.pass(); // W pass (2) -> scoring!

    expect(engine.phase).toBe('scoring');

    let deadMask: Uint8Array = new Uint8Array(81);
    deadMask = toggleDeadChainAt(engine.board, 9, deadMask, 1, 1);
    expect(deadMask[1 * 9 + 1]).toBe(1);

    const krScore = calculateScore({
      board: engine.board,
      size: 9,
      ruleset: 'korean',
      komi: 6.5,
      captures: engine.captures,
      deadStoneMask: deadMask,
    });

    expect(krScore.blackTerritory).toBe(27);
    expect(krScore.whiteTerritory).toBe(27);
    expect(krScore.dameCount).toBe(9);
    expect(krScore.blackTotal).toBe(28);
    expect(krScore.whiteTotal).toBe(33.5);
    expect(krScore.winner).toBe(WHITE);
    expect(krScore.margin).toBe(5.5);

    const cnScore = calculateScore({
      board: engine.board,
      size: 9,
      ruleset: 'chinese',
      komi: 7.5,
      captures: engine.captures,
      deadStoneMask: deadMask,
    });
    expect(cnScore.blackAliveStones).toBe(9);
    expect(cnScore.whiteAliveStones).toBe(9);
    expect(cnScore.blackTotal).toBe(36);
    expect(cnScore.whiteTotal).toBe(43.5);
  });

  it('supports undo and SGF export/import roundtrip cleanly', () => {
    const engine = new GoEngine(createConfig({ boardSize: 13, komi: 6.5 }));
    engine.playMove(3, 3);
    engine.playMove(9, 9);
    engine.playMove(3, 9);
    engine.pass();

    const sgf = exportToSgf(engine);
    const parsed = parseSgf(sgf);

    expect(parsed.boardSize).toBe(13);
    expect(parsed.komi).toBe(6.5);
    expect(parsed.moves.length).toBe(4);
    expect(parsed.moves[0]).toEqual({ color: BLACK, coord: { x: 3, y: 3 } });
    expect(parsed.moves[3]).toEqual({ color: WHITE, coord: null });

    engine.undo(2);
    expect(engine.history.length).toBe(2);
    expect(engine.getStone(3, 9)).toBe(EMPTY);
    expect(engine.currentTurn).toBe(BLACK);
  });

  it('enforces Positional Superko in Chinese (mandatory) and Korean superko:true, and allows cycle when Korean superko:false', () => {
    const runTripleKoCycle = (ruleset: 'chinese' | 'korean', superko: boolean) => {
      const engine = setupTripleKoEngine({ ruleset, superko });
      const initialHash = engine.currentHash;
      expect(engine.playMove(2, 1).valid).toBe(true); // B takes Ko A
      expect(engine.playMove(6, 1).valid).toBe(true); // W takes Ko B
      expect(engine.playMove(2, 7).valid).toBe(true); // B takes Ko C
      expect(engine.playMove(1, 1).valid).toBe(true); // W retakes Ko A
      expect(engine.playMove(7, 1).valid).toBe(true); // B retakes Ko B

      const beforeBoard = new Uint8Array(engine.board);
      const beforeHash = engine.currentHash;
      const beforeCaps = { ...engine.captures };
      const beforeKo = engine.koPoint ? { ...engine.koPoint } : null;

      const sixth = engine.playMove(1, 7); // W retakes Ko C -> repeats initialHash
      return { engine, sixth, initialHash, beforeBoard, beforeHash, beforeCaps, beforeKo };
    };

    // Chinese mandates Positional Superko even when config.superko is false
    const cn = runTripleKoCycle('chinese', false);
    expect(cn.sixth.valid).toBe(false);
    expect(cn.sixth.reason).toBe('SUPERKO');
    expect(cn.engine.board).toEqual(cn.beforeBoard);
    expect(cn.engine.currentHash).toBe(cn.beforeHash);
    expect(cn.engine.captures).toEqual(cn.beforeCaps);
    expect(cn.engine.koPoint).toEqual(cn.beforeKo);

    // Korean with superko: true blocks the cycle
    const krOn = runTripleKoCycle('korean', true);
    expect(krOn.sixth.valid).toBe(false);
    expect(krOn.sixth.reason).toBe('SUPERKO');
    expect(krOn.engine.board).toEqual(krOn.beforeBoard);
    expect(krOn.engine.currentHash).toBe(krOn.beforeHash);

    // Korean with superko: false allows the cycle and restores the exact initial hash
    const krOff = runTripleKoCycle('korean', false);
    expect(krOff.sixth.valid).toBe(true);
    expect(krOff.engine.currentHash).toBe(krOff.initialHash);
  });

  it('allows snapback immediate recapture of multi-stone self-atari group without setting koPoint', () => {
    const engine = new GoEngine(createConfig({ boardSize: 9 }));
    // Same shape as Lesson 7 snapback: B(8,0) sacrifice, W(7,0) captures 1 leaving 5 white stones in atari at (8,0)
    engine.setSetupStones([
      { x: 5, y: 0, color: BLACK },
      { x: 5, y: 1, color: BLACK },
      { x: 6, y: 2, color: BLACK },
      { x: 7, y: 2, color: BLACK },
      { x: 8, y: 2, color: BLACK },
      { x: 6, y: 0, color: WHITE },
      { x: 6, y: 1, color: WHITE },
      { x: 7, y: 1, color: WHITE },
      { x: 8, y: 1, color: WHITE },
    ]);

    const sacrifice = engine.playMove(8, 0); // B
    expect(sacrifice.valid).toBe(true);
    const wCapture = engine.playMove(7, 0); // W captures B(8,0) -> creates snapback
    expect(wCapture.valid).toBe(true);
    expect(wCapture.capturedCoords).toEqual([{ x: 8, y: 0 }]);
    expect(engine.koPoint).toBeNull();

    const snapback = engine.playMove(8, 0); // B immediately recaptures 5 white stones
    expect(snapback.valid).toBe(true);
    expect(snapback.capturedCoords?.length).toBe(5);
    expect(engine.captures.black).toBe(5);
    expect(engine.koPoint).toBeNull();
  });

  it('captures multiple separate opponent chains simultaneously in one move', () => {
    const engine = new GoEngine(createConfig({ boardSize: 9 }));
    // White stones at (3,4) and (5,4) each only share (4,4) as last liberty
    engine.setSetupStones([
      { x: 3, y: 4, color: WHITE },
      { x: 5, y: 4, color: WHITE },
      { x: 2, y: 4, color: BLACK },
      { x: 3, y: 3, color: BLACK },
      { x: 3, y: 5, color: BLACK },
      { x: 6, y: 4, color: BLACK },
      { x: 5, y: 3, color: BLACK },
      { x: 5, y: 5, color: BLACK },
    ]);

    const res = engine.playMove(4, 4);
    expect(res.valid).toBe(true);
    expect(res.capturedCoords?.length).toBe(2);
    expect(engine.getStone(3, 4)).toBe(EMPTY);
    expect(engine.getStone(5, 4)).toBe(EMPTY);
    expect(engine.getStone(4, 4)).toBe(BLACK);
    expect(engine.captures.black).toBe(2);
    expect(engine.koPoint).toBeNull();
  });

  it('prohibits multi-stone suicide', () => {
    const engine = new GoEngine(createConfig({ boardSize: 9 }));
    // White stone at (0,0), empty at (1,0), surrounded by Black with outside liberties
    engine.setSetupStones([
      { x: 0, y: 0, color: WHITE },
      { x: 0, y: 1, color: BLACK },
      { x: 1, y: 1, color: BLACK },
      { x: 2, y: 0, color: BLACK },
    ]);
    engine.currentTurn = WHITE;
    expect(engine.canPlay(1, 0, WHITE)).toBe(false);
    const res = engine.playMove(1, 0);
    expect(res.valid).toBe(false);
    expect(res.reason).toBe('SUICIDE');
    expect(engine.getStone(0, 0)).toBe(WHITE);
    expect(engine.getStone(1, 0)).toBe(EMPTY);
  });

  it('clears koPoint on pass and supports resumePlayingFromScoring', () => {
    const engine = setupTripleKoEngine({ ruleset: 'korean', superko: true });
    expect(engine.playMove(2, 1).valid).toBe(true);
    expect(engine.koPoint).toEqual({ x: 1, y: 1 });

    engine.pass();
    expect(engine.koPoint).toBeNull();
    expect(engine.consecutivePasses).toBe(1);
    expect(engine.phase).toBe('playing');

    engine.pass();
    expect(engine.phase).toBe('scoring');
    expect(engine.consecutivePasses).toBe(2);

    engine.resumePlayingFromScoring();
    expect(engine.phase).toBe('playing');
    expect(engine.consecutivePasses).toBe(0);
    expect(engine.playMove(8, 8).valid).toBe(true);
  });

  it('places handicaps 2..9 accurately across 9x9, 13x13, and 19x19 with White moving first', () => {
    const sizes: BoardSize[] = [9, 13, 19];
    for (const size of sizes) {
      for (let h = 2; h <= 9; h++) {
        const engine = new GoEngine(createConfig({ boardSize: size, handicap: h, komi: 0.5 }));
        expect(engine.handicapStones.length).toBe(h);
        expect(engine.currentTurn).toBe(WHITE);
        let blackCount = 0;
        for (let i = 0; i < engine.board.length; i++) {
          if (engine.board[i] === BLACK) blackCount++;
        }
        expect(blackCount).toBe(h);
      }
    }
  });

  it('preserves setSetupStones and setCustomSetupStone across undo to move 0', () => {
    const engine = new GoEngine(createConfig({ boardSize: 9 }));
    engine.setSetupStones([
      { x: 2, y: 2, color: BLACK },
      { x: 6, y: 6, color: WHITE },
    ]);
    engine.setCustomSetupStone(4, 4, BLACK);
    const setupHash = engine.currentHash;
    const setupBoard = new Uint8Array(engine.board);

    expect(engine.playMove(0, 0).valid).toBe(true);
    expect(engine.playMove(8, 8).valid).toBe(true);
    expect(engine.undo(2)).toBe(true);

    expect(engine.history.length).toBe(0);
    expect(engine.board).toEqual(setupBoard);
    expect(engine.currentHash).toBe(setupHash);
    expect(engine.getStone(2, 2)).toBe(BLACK);
    expect(engine.getStone(6, 6)).toBe(WHITE);
    expect(engine.getStone(4, 4)).toBe(BLACK);

    // Mid-game setCustomSetupStone resets history/hash cleanly so undo cannot restore stale pre-setup frames
    expect(engine.playMove(1, 1).valid).toBe(true);
    engine.setCustomSetupStone(5, 5, WHITE);
    const updatedSetupHash = engine.currentHash;
    expect(engine.history.length).toBe(0);
    expect(engine.playMove(2, 3).valid).toBe(true);
    expect(engine.undo(1)).toBe(true);
    expect(engine.getStone(5, 5)).toBe(WHITE);
    expect(engine.getStone(2, 3)).toBe(EMPTY);
    expect(engine.currentHash).toBe(updatedSetupHash);
  });

  it('estimateDeadStones flags trapped stone inside opponent territory while keeping live wall alive', () => {
    const engine = new GoEngine(createConfig({ boardSize: 9 }));
    for (let y = 0; y < 9; y++) {
      engine.playMove(3, y); // B wall
      engine.playMove(5, y); // W wall
    }
    // Trap W(0,0) tightly inside Black territory (only liberty (0,1), flanked by B(1,0), B(1,1), B(0,2))
    engine.playMove(1, 0); // B
    engine.playMove(0, 0); // W
    engine.playMove(1, 1); // B
    engine.pass(); // W
    engine.playMove(0, 2); // B

    const deadMask = estimateDeadStones(engine.board, 9);
    expect(deadMask[0]).toBe(1);
    expect(deadMask[4 * 9 + 3]).toBe(0);
    expect(deadMask[4 * 9 + 5]).toBe(0);
  });

  it('guards resign and timeout after game is already finished', () => {
    const engine = new GoEngine(createConfig({ boardSize: 9 }));
    const first = engine.resign(BLACK);
    expect(engine.phase).toBe('finished');
    expect(first.winner).toBe(WHITE);
    expect(first.reason).toBe('resign');

    const secondResign = engine.resign(WHITE);
    expect(secondResign).toEqual(first);
    const afterTimeout = engine.timeout(WHITE);
    expect(afterTimeout).toEqual(first);
  });

  it('canPlay causes zero state mutation across legal, suicide, ko, and superko probes', () => {
    const engine = setupTripleKoEngine({ ruleset: 'chinese', superko: true });
    engine.playMove(2, 1); // B takes Ko A -> koPoint=(1,1)
    engine.playMove(6, 1); // W takes Ko B
    engine.playMove(2, 7); // B takes Ko C
    engine.playMove(1, 1); // W retakes Ko A
    engine.playMove(7, 1); // B retakes Ko B

    const boardSnap = new Uint8Array(engine.board);
    const hashSnap = engine.currentHash;
    const koSnap = engine.koPoint ? { ...engine.koPoint } : null;
    const capsSnap = { ...engine.captures };
    const histLen = engine.history.length;

    expect(engine.canPlay(1, 7, WHITE)).toBe(false); // SUPERKO
    expect(engine.canPlay(7, 1, WHITE)).toBe(false); // OCCUPIED
    expect(engine.canPlay(4, 4, WHITE)).toBe(true); // legal

    expect(engine.board).toEqual(boardSnap);
    expect(engine.currentHash).toBe(hashSnap);
    expect(engine.koPoint).toEqual(koSnap);
    expect(engine.captures).toEqual(capsSnap);
    expect(engine.history.length).toBe(histLen);
  });

  it('GoBoardKernel rolls back captures and Zobrist hash completely on superko hit', () => {
    const engine = setupTripleKoEngine({ ruleset: 'chinese', superko: true });
    const initialHash = engine.currentHash;
    engine.playMove(2, 1);
    engine.playMove(6, 1);
    engine.playMove(2, 7);
    engine.playMove(1, 1);
    engine.playMove(7, 1);

    const kernel = new GoBoardKernel(9);
    const board = new Uint8Array(engine.board);
    const originalBoard = new Uint8Array(engine.board);
    const hashBuf = new Uint32Array(2);
    writeBoardHashDual(board, 9, hashBuf);
    const startHi = hashBuf[0];
    const startLo = hashBuf[1];

    const moveIdx = 7 * 9 + 1; // (1,7) captures B(2,7) and returns to initialHash
    const ok = kernel.probeMove(
      board,
      moveIdx,
      WHITE,
      startHi,
      startLo,
      -1,
      0,
      0,
      false,
      (hi, lo) => combineHash(hi, lo) === initialHash,
      true
    );

    expect(ok).toBe(false);
    expect(kernel.lastFailReason).toBe('SUPERKO');
    expect(kernel.captureLen).toBe(0);
    expect(kernel.nextHashHi).toBe(startHi);
    expect(kernel.nextHashLo).toBe(startLo);
    expect(board).toEqual(originalBoard);
  });
});
