import { describe, it, expect } from 'vitest';
import { GomokuEngine, checkRenjuForbidden, checkWinAt } from '../GomokuEngine';
import { BLACK, WHITE, EMPTY, GameConfig } from '../types';
import { exportToSgf, parseSgf } from '../sgf';

function makeOmokConfig(overrides: Partial<GameConfig> = {}): GameConfig {
  return {
    boardSize: 15,
    ruleset: 'korean',
    gameType: 'omok',
    omokRuleset: 'renju',
    handicap: 0,
    komi: 0,
    superko: false,
    mode: 'local2p',
    humanColor: BLACK,
    aiDifficulty: 3,
    mainTimeSeconds: 0,
    byoyomiSeconds: 0,
    byoyomiPeriods: 0,
    blackName: '흑테스트',
    whiteName: '백테스트',
    ...overrides,
  };
}

describe('GomokuEngine & Renju Rules', () => {
  it('detects horizontal, vertical, and diagonal 5-in-a-row wins cleanly', () => {
    const hGame = new GomokuEngine(makeOmokConfig());
    for (let i = 0; i < 4; i++) {
      expect(hGame.playMove(3 + i, 7).valid).toBe(true); // B
      expect(hGame.playMove(3 + i, 9).valid).toBe(true); // W
    }
    const hWin = hGame.playMove(7, 7);
    expect(hWin.valid).toBe(true);
    expect(hGame.phase).toBe('finished');
    expect(hGame.result?.winner).toBe(BLACK);
    expect(hGame.result?.reason).toBe('five_in_row');
    expect(hGame.result?.winningLine?.length).toBe(5);

    const dGame = new GomokuEngine(makeOmokConfig({ omokRuleset: 'freestyle' }));
    for (let i = 0; i < 4; i++) {
      expect(dGame.playMove(2 + i, 2 + i).valid).toBe(true); // B
      expect(dGame.playMove(10, 2 + i).valid).toBe(true); // W
    }
    dGame.playMove(6, 6);
    expect(dGame.phase).toBe('finished');
    expect(dGame.result?.winner).toBe(BLACK);
    expect(dGame.result?.winningLine?.length).toBe(5);
  });

  it('enforces Renju OVERLINE (6+) restriction for Black while allowing White & Freestyle 6+', () => {
    const renju = new GomokuEngine(makeOmokConfig({ omokRuleset: 'renju' }));
    const blackStones = [
      [3, 7],
      [4, 7],
      [5, 7],
      [7, 7],
      [8, 7],
    ];
    blackStones.forEach(([bx, by], idx) => {
      expect(renju.playMove(bx, by).valid).toBe(true);
      expect(renju.playMove((idx * 2) % 14, 14).valid).toBe(true);
    });

    const overlineAttempt = renju.playMove(6, 7);
    expect(overlineAttempt.valid).toBe(false);
    expect(overlineAttempt.reason).toBe('OVERLINE');
    expect(renju.getStone(6, 7)).toBe(EMPTY);
    expect(renju.phase).toBe('playing');

    const whiteWin = new GomokuEngine(makeOmokConfig({ omokRuleset: 'renju' }));
    const wCoords = [
      [3, 5],
      [4, 5],
      [5, 5],
      [7, 5],
      [8, 5],
    ];
    wCoords.forEach(([wx, wy], idx) => {
      expect(whiteWin.playMove((idx * 2) % 14, 13).valid).toBe(true);
      expect(whiteWin.playMove(wx, wy).valid).toBe(true);
    });
    expect(whiteWin.playMove(14, 14).valid).toBe(true);
    const wOverlineWin = whiteWin.playMove(6, 5);
    expect(wOverlineWin.valid).toBe(true);
    expect(whiteWin.phase).toBe('finished');
    expect(whiteWin.result?.winner).toBe(WHITE);
    expect(whiteWin.result?.winningLine?.length).toBe(6);
    expect(whiteWin.result?.summaryText).toContain('6목 완성');

    const freestyle = new GomokuEngine(makeOmokConfig({ omokRuleset: 'freestyle' }));
    blackStones.forEach(([bx, by], idx) => {
      expect(freestyle.playMove(bx, by).valid).toBe(true);
      expect(freestyle.playMove((idx * 2) % 14, 14).valid).toBe(true);
    });
    expect(freestyle.playMove(6, 7).valid).toBe(true);
    expect(freestyle.phase).toBe('finished');
    expect(freestyle.result?.winner).toBe(BLACK);
    expect(freestyle.result?.winningLine?.length).toBe(6);
    expect(freestyle.result?.summaryText).toContain('6목 완성');
  });

  it('prohibits Black DOUBLE_FOUR (both cross-axis and single-axis split 4-4) under Renju', () => {
    const cross44 = new GomokuEngine(makeOmokConfig({ omokRuleset: 'renju' }));
    const setupCross = [
      [4, 7],
      [5, 7],
      [6, 7],
      [7, 4],
      [7, 5],
      [7, 6],
    ];
    setupCross.forEach(([x, y], idx) => {
      expect(cross44.playMove(x, y).valid).toBe(true);
      expect(cross44.playMove((idx * 2) % 14, 0).valid).toBe(true);
    });
    const resCross = cross44.playMove(7, 7);
    expect(resCross.valid).toBe(false);
    expect(resCross.reason).toBe('DOUBLE_FOUR');

    const split44 = new GomokuEngine(makeOmokConfig({ omokRuleset: 'renju' }));
    [3, 4, 5, 9, 10, 11].forEach((bx, idx) => {
      expect(split44.playMove(bx, 7).valid).toBe(true);
      expect(split44.playMove((idx * 2) % 14, 0).valid).toBe(true);
    });
    const resSplit = split44.playMove(7, 7);
    expect(resSplit.valid).toBe(false);
    expect(resSplit.reason).toBe('DOUBLE_FOUR');
  });

  it('prohibits Black DOUBLE_THREE (3-3) under Renju and exposes persistent forbidden coords', () => {
    const engine = new GomokuEngine(makeOmokConfig({ omokRuleset: 'renju' }));
    const moves = [
      [5, 7],
      [6, 7],
      [7, 5],
      [7, 6],
    ];
    moves.forEach(([x, y], idx) => {
      expect(engine.playMove(x, y).valid).toBe(true);
      expect(engine.playMove(idx, 0).valid).toBe(true);
    });

    const forbidden = engine.getForbiddenPoints();
    expect(forbidden.some((pt) => pt.x === 7 && pt.y === 7)).toBe(true);

    const attempt = engine.playMove(7, 7);
    expect(attempt.valid).toBe(false);
    expect(attempt.reason).toBe('DOUBLE_THREE');

    const free = new GomokuEngine(makeOmokConfig({ omokRuleset: 'freestyle' }));
    moves.forEach(([x, y], idx) => {
      free.playMove(x, y);
      free.playMove(idx, 0);
    });
    expect(free.getForbiddenPoints().length).toBe(0);
    expect(free.playMove(7, 7).valid).toBe(true);
  });

  it('prioritizes Exact-5 win over simultaneous 4-4 / 3-3 conditions under Renju', () => {
    const engine = new GomokuEngine(makeOmokConfig({ omokRuleset: 'renju' }));
    const blackCoords = [
      [4, 7],
      [5, 7],
      [6, 7],
      [8, 7],
      [7, 4],
      [7, 5],
      [7, 6],
      [8, 8],
      [9, 9],
      [10, 10],
    ];
    blackCoords.forEach(([bx, by], idx) => {
      expect(engine.playMove(bx, by).valid).toBe(true);
      const fy = idx >= 7 ? 13 : 14;
      expect(engine.playMove((idx * 2) % 14, fy).valid).toBe(true);
    });

    const exactFiveWin = engine.playMove(7, 7);
    expect(exactFiveWin.valid).toBe(true);
    expect(engine.phase).toBe('finished');
    expect(engine.result?.winner).toBe(BLACK);
    expect(engine.result?.reason).toBe('five_in_row');
  });

  it('supports undo (including undoing winning move) and SGF round-trip for Omok', () => {
    const engine = new GomokuEngine(makeOmokConfig({ boardSize: 15, omokRuleset: 'renju' }));
    for (let i = 0; i < 4; i++) {
      engine.playMove(4 + i, 7);
      engine.playMove(4 + i, 8);
    }
    engine.playMove(8, 7);
    expect(engine.phase).toBe('finished');

    expect(engine.undo(1)).toBe(true);
    expect(engine.phase).toBe('playing');
    expect(engine.result).toBeNull();
    expect(engine.getStone(8, 7)).toBe(EMPTY);
    expect(engine.currentTurn).toBe(BLACK);

    engine.playMove(8, 7);
    const sgf = exportToSgf(engine);
    expect(sgf).toContain('GM[4]');
    expect(sgf).toContain('SZ[15]');
    expect(sgf).toContain('RU[Renju]');

    const parsed = parseSgf(sgf);
    expect(parsed.gameType).toBe('omok');
    expect(parsed.boardSize).toBe(15);
    expect(parsed.omokRuleset).toBe('renju');
    expect(parsed.moves.length).toBe(9);
  });

  it('REGRESSION: unrelated distant broken-4 or open-3 on same axis outside candidate span does not cause false DOUBLE_FOUR/DOUBLE_THREE', () => {
    // 1) Distant broken-4 on row y=7: B at (0,7),(1,7),(3,7),(4,7) leaves gap (2,7) completing exact-5.
    // Candidate (8,7) sits outside that broken-4 span, separated by empty (5,7),(6,7),(7,7).
    // Candidate (8,7) only forms ONE four vertically via (8,4),(8,5),(8,6), plus unrelated horizontal stone (7,7).
    const broken4 = new GomokuEngine(makeOmokConfig({ omokRuleset: 'renju' }));
    broken4.setSetupStones([
      { x: 0, y: 7, color: BLACK },
      { x: 1, y: 7, color: BLACK },
      { x: 3, y: 7, color: BLACK },
      { x: 4, y: 7, color: BLACK },
      { x: 8, y: 4, color: BLACK },
      { x: 8, y: 5, color: BLACK },
      { x: 8, y: 6, color: BLACK },
    ]);
    expect(checkRenjuForbidden(broken4.board, 15, 8, 7)).toEqual({ forbidden: false });
    expect(broken4.canPlay(8, 7, BLACK)).toBe(true);
    expect(broken4.playMove(8, 7).valid).toBe(true);

    // 2) Distant open-3 on row y=7: B at (2,7),(3,7),(4,7) with empty (1,7),(5,7) — completely outside candidate (9,7)'s span.
    // Candidate (9,7) only forms ONE vertical open-3 via (9,5),(9,6) and a single horizontal neighbor (10,7).
    const distant3 = new GomokuEngine(makeOmokConfig({ omokRuleset: 'renju' }));
    distant3.setSetupStones([
      { x: 2, y: 7, color: BLACK },
      { x: 3, y: 7, color: BLACK },
      { x: 4, y: 7, color: BLACK },
      { x: 9, y: 5, color: BLACK },
      { x: 9, y: 6, color: BLACK },
    ]);
    expect(checkRenjuForbidden(distant3.board, 15, 9, 7)).toEqual({ forbidden: false });
    expect(distant3.canPlay(9, 7, BLACK)).toBe(true);
    expect(distant3.playMove(9, 7).valid).toBe(true);

    // 3) Closer distant broken-4 within k=-4..-1 on row y=7: B(4,7),(5,7), W(6,7)? No, B(3,7),(4,7),(6,7) where (5,7) is empty -> 3 stones
    // Even if B is at (3,7),(4,7),(6,7),(7,7) (gap at 5,7 is an exact-5 completion!), candidate (9,7) with 1 vertical four is NOT DOUBLE_FOUR.
    const nearDistant4 = new GomokuEngine(makeOmokConfig({ omokRuleset: 'renju' }));
    nearDistant4.setSetupStones([
      { x: 3, y: 7, color: BLACK },
      { x: 4, y: 7, color: BLACK },
      { x: 6, y: 7, color: BLACK },
      { x: 7, y: 7, color: BLACK },
      { x: 9, y: 4, color: BLACK },
      { x: 9, y: 5, color: BLACK },
      { x: 9, y: 6, color: BLACK },
    ]);
    expect(checkRenjuForbidden(nearDistant4.board, 15, 9, 7)).toEqual({ forbidden: false });
    expect(nearDistant4.playMove(9, 7).valid).toBe(true);
  });

  it('recognizes recursive false-three as legal when completing the straight-four hits a forbidden point', () => {
    const engine = new GomokuEngine(makeOmokConfig({ omokRuleset: 'renju' }));
    // Candidate (7,7):
    // - Vertical: (7,5),(7,6) -> valid open-3 (completes via (7,4) or (7,8))
    // - Horizontal: (5,7),(6,7) -> playing (4,7) makes straight-4, wait: make BOTH (4,7) AND (8,7) forbidden 4-4 points!
    //   At (4,7): vertical four (4,4),(4,5),(4,6) -> with horizontal (5,7),(6,7),(7,7) it becomes DOUBLE_FOUR!
    //   At (8,7): vertical four (8,4),(8,5),(8,6) -> with horizontal (5,7),(6,7),(7,7) it becomes DOUBLE_FOUR!
    engine.setSetupStones([
      { x: 7, y: 5, color: BLACK },
      { x: 7, y: 6, color: BLACK },
      { x: 5, y: 7, color: BLACK },
      { x: 6, y: 7, color: BLACK },
      { x: 4, y: 4, color: BLACK },
      { x: 4, y: 5, color: BLACK },
      { x: 4, y: 6, color: BLACK },
      { x: 8, y: 4, color: BLACK },
      { x: 8, y: 5, color: BLACK },
      { x: 8, y: 6, color: BLACK },
    ]);
    expect(checkRenjuForbidden(engine.board, 15, 7, 7)).toEqual({ forbidden: false });
    expect(engine.canPlay(7, 7, BLACK)).toBe(true);
    expect(engine.playMove(7, 7).valid).toBe(true);
  });

  it('detects broken open-3 DOUBLE_THREE under Renju', () => {
    const engine = new GomokuEngine(makeOmokConfig({ omokRuleset: 'renju' }));
    // Candidate (7,7):
    // - Horizontal broken-3: (5,7), (7,7), (8,7) -> filling (6,7) creates straight open-4 (5,6,7,8)
    // - Vertical broken-3: (7,5), (7,7), (7,8) -> filling (7,6) creates straight open-4 (5,6,7,8)
    engine.setSetupStones([
      { x: 5, y: 7, color: BLACK },
      { x: 8, y: 7, color: BLACK },
      { x: 7, y: 5, color: BLACK },
      { x: 7, y: 8, color: BLACK },
    ]);
    const res = checkRenjuForbidden(engine.board, 15, 7, 7);
    expect(res).toEqual({ forbidden: true, reason: 'DOUBLE_THREE' });
    expect(engine.forbiddenMask[7 * 15 + 7]).not.toBe(0);
    expect(engine.playMove(7, 7).reason).toBe('DOUBLE_THREE');
  });

  it('does not count an overline-blocked 4 as a four threat (preventing false DOUBLE_FOUR)', () => {
    const engine = new GomokuEngine(makeOmokConfig({ omokRuleset: 'renju' }));
    // Candidate (7,7):
    // - Vertical valid four: (7,4),(7,5),(7,6)
    // - Horizontal: (4,7),(5,7),(6,7) AND (9,7) -> playing (8,7) would make 6-in-a-row (4..9) OVERLINE, NOT exact-5!
    //   Wait: playing (3,7) would still make exact-5 (3..7), so block (3,7) with White!
    engine.setSetupStones([
      { x: 7, y: 4, color: BLACK },
      { x: 7, y: 5, color: BLACK },
      { x: 7, y: 6, color: BLACK },
      { x: 3, y: 7, color: WHITE },
      { x: 4, y: 7, color: BLACK },
      { x: 5, y: 7, color: BLACK },
      { x: 6, y: 7, color: BLACK },
      { x: 9, y: 7, color: BLACK },
    ]);
    expect(checkRenjuForbidden(engine.board, 15, 7, 7)).toEqual({ forbidden: false });
    expect(engine.playMove(7, 7).valid).toBe(true);
  });

  it('allows legal 4-3 (including Lesson 9 position) and keeps forbiddenMask in sync with getForbiddenPoints', () => {
    const engine = new GomokuEngine(makeOmokConfig({ omokRuleset: 'renju' }));
    engine.setSetupStones([
      { x: 3, y: 10, color: BLACK },
      { x: 4, y: 10, color: BLACK },
      { x: 2, y: 11, color: BLACK },
      { x: 2, y: 12, color: BLACK },
      { x: 7, y: 4, color: BLACK },
      { x: 7, y: 5, color: BLACK },
      { x: 7, y: 6, color: BLACK },
      { x: 8, y: 7, color: BLACK },
      { x: 9, y: 7, color: BLACK },
    ]);
    // (2,10) is 3-3 forbidden
    const forbidden = engine.getForbiddenPoints();
    expect(forbidden.some((pt) => pt.x === 2 && pt.y === 10)).toBe(true);
    expect(engine.forbiddenMask[10 * 15 + 2]).not.toBe(0);
    expect(engine.canPlay(2, 10, BLACK)).toBe(false);

    // Every non-zero mask cell appears in getForbiddenPoints
    let maskCount = 0;
    for (let i = 0; i < engine.forbiddenMask.length; i++) {
      if (engine.forbiddenMask[i] !== 0) maskCount++;
    }
    expect(maskCount).toBe(forbidden.length);

    // (7,7) is legal 4-3 winning attack
    expect(engine.canPlay(7, 7, BLACK)).toBe(true);
    expect(engine.playMove(7, 7).valid).toBe(true);
    expect(engine.phase).toBe('playing');

    // Undo restores setup board and forbidden mask
    engine.setCustomSetupStone(14, 14, WHITE);
    expect(engine.getStone(14, 14)).toBe(WHITE);
    expect(engine.playMove(10, 7).valid).toBe(true);
    expect(engine.undo(1)).toBe(true);
    expect(engine.getStone(14, 14)).toBe(WHITE);
    expect(engine.getStone(10, 7)).toBe(EMPTY);
  });

  it('supports 19x19 Omok boards, double-pass draw, full-board draw, and post-finish guards', () => {
    // 19x19 diagonal win + Renju forbidden
    const big = new GomokuEngine(makeOmokConfig({ boardSize: 19, omokRuleset: 'renju' }));
    expect(big.size).toBe(19);
    big.setSetupStones([
      { x: 9, y: 7, color: BLACK },
      { x: 9, y: 8, color: BLACK },
      { x: 7, y: 9, color: BLACK },
      { x: 8, y: 9, color: BLACK },
    ]);
    expect(big.forbiddenMask[9 * 19 + 9]).not.toBe(0);
    expect(checkWinAt(big.board, 19, 0, 0, BLACK, 'renju').won).toBe(false);

    // Double-pass draw + post-finish guards
    const passDraw = new GomokuEngine(makeOmokConfig());
    passDraw.pass();
    passDraw.pass();
    expect(passDraw.phase).toBe('finished');
    expect(passDraw.result?.winner).toBe('draw');
    expect(passDraw.result?.summaryText).toBe('합의 무승부');
    expect(passDraw.playMove(7, 7).reason).toBe('GAME_NOT_ACTIVE');
    expect(passDraw.pass()).toBeNull();
    expect(passDraw.resign(BLACK)).toEqual(passDraw.result);
    expect(passDraw.timeout(WHITE)).toEqual(passDraw.result);

    // Full-board draw on 15x15 (alternating 2-row stripes so neither color ever reaches 5)
    const full = new GomokuEngine(makeOmokConfig({ boardSize: 15, omokRuleset: 'freestyle' }));
    const boardPattern = new Uint8Array(15 * 15);
    for (let y = 0; y < 15; y++) {
      for (let x = 0; x < 15; x++) {
        // Guaranteed max contiguous run <= 2 in all 4 directions
        const block = (Math.floor(x / 2) + y) % 2;
        boardPattern[y * 15 + x] = block === 0 ? BLACK : WHITE;
      }
    }
    const lastEmptyX = 14;
    const lastEmptyY = 14;
    const lastColor = boardPattern[lastEmptyY * 15 + lastEmptyX] as 1 | 2;
    const setup = [];
    for (let y = 0; y < 15; y++) {
      for (let x = 0; x < 15; x++) {
        if (x === lastEmptyX && y === lastEmptyY) continue;
        setup.push({ x, y, color: boardPattern[y * 15 + x] as 1 | 2 });
      }
    }
    full.setSetupStones(setup);
    full.currentTurn = lastColor;
    const finalMove = full.playMove(lastEmptyX, lastEmptyY);
    expect(finalMove.valid).toBe(true);
    expect(full.phase).toBe('finished');
    expect(full.result?.winner).toBe('draw');
    expect(full.result?.summaryText).toBe('무승부 (만판)');
  });
});
