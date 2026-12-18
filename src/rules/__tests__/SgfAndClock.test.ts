import { describe, it, expect } from 'vitest';
import { GoEngine } from '../GoEngine';
import { BLACK, WHITE, GameConfig } from '../types';
import { exportToSgf, parseSgf } from '../sgf';
import { GameClock, TimerHost, UrgentCountdownState } from '../clock';

function createGoConfig(overrides: Partial<GameConfig> = {}): GameConfig {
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

class FakeTimerHost implements TimerHost {
  public timeMs = 0;
  public nextId = 1;
  public intervals = new Map<number, { fn: () => void; ms: number }>();
  public clearedIds: number[] = [];

  public now(): number {
    return this.timeMs;
  }

  public setInterval(fn: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.intervals.set(id, { fn, ms });
    return id;
  }

  public clearInterval(id: unknown): void {
    if (typeof id === 'number') {
      this.clearedIds.push(id);
      this.intervals.delete(id);
    }
  }

  public advanceMs(deltaMs: number, tickStepMs = 100): void {
    const target = this.timeMs + deltaMs;
    while (this.timeMs < target) {
      this.timeMs = Math.min(target, this.timeMs + tickStepMs);
      for (const entry of Array.from(this.intervals.values())) {
        entry.fn();
      }
    }
  }

  public jumpMs(deltaMs: number): void {
    this.timeMs += deltaMs;
    for (const entry of Array.from(this.intervals.values())) {
      entry.fn();
    }
  }
}

describe('SGF Parser & Exporter v6', () => {
  it('keeps strictly the main line when nested variations appear', () => {
    const sgf = '(;FF[4]GM[1]SZ[9]KM[6.5];B[cc](;W[gg](;B[gc];W[cg])(;B[aa];W[bb]))(;W[ee];B[dd]))';
    const parsed = parseSgf(sgf);
    expect(parsed.boardSize).toBe(9);
    expect(parsed.moves).toEqual([
      { color: BLACK, coord: { x: 2, y: 2 } },
      { color: WHITE, coord: { x: 6, y: 6 } },
      { color: BLACK, coord: { x: 6, y: 2 } },
      { color: WHITE, coord: { x: 2, y: 6 } },
    ]);
  });

  it('handles semicolons, parens, escaped brackets, and backslashes inside C[...] and PB[...]', () => {
    const sgf =
      '(;FF[4]GM[1]SZ[9]PB[흑;기성\\] (Pro)]PW[백\\\\기사]C[note; with (parens) and ;B[aa] inside];B[dd]C[comment ;W[ee]];W[ff])';
    const parsed = parseSgf(sgf);
    expect(parsed.blackName).toBe('흑;기성] (Pro)');
    expect(parsed.whiteName).toBe('백\\기사');
    expect(parsed.moves).toEqual([
      { color: BLACK, coord: { x: 3, y: 3 } },
      { color: WHITE, coord: { x: 5, y: 5 } },
    ]);
  });

  it('resolves root metadata before decoding AB/AW placed before SZ and respects explicit GM[1] with SZ[15]', () => {
    const sgf = '(;FF[4]AB[aa][ii]AW[mm]GM[1]SZ[15]RU[Chinese]KM[7.5]PL[W];W[dd])';
    const parsed = parseSgf(sgf);
    expect(parsed.gameType).toBe('baduk'); // explicit GM[1] overrides SZ[15] heuristic
    expect(parsed.boardSize).toBe(15);
    expect(parsed.ruleset).toBe('chinese');
    expect(parsed.komi).toBe(7.5);
    expect(parsed.initialTurn).toBe(WHITE);
    expect(parsed.setupBlack).toEqual([
      { x: 0, y: 0 },
      { x: 8, y: 8 },
    ]);
    expect(parsed.setupWhite).toEqual([{ x: 12, y: 12 }]);
    expect(parsed.moves).toEqual([{ color: WHITE, coord: { x: 3, y: 3 } }]);
  });

  it('expands compressed ranges AB[aa:cc], applies AE deletions, and ignores child-node AB/AW', () => {
    const sgf = '(;FF[4]GM[1]SZ[9]AB[aa:cc]AE[bb]AW[hh];B[ee]AB[gg];W[tt])';
    const parsed = parseSgf(sgf);
    expect(parsed.setupBlack.length).toBe(8);
    expect(parsed.setupBlack.some((c) => c.x === 1 && c.y === 1)).toBe(false);
    expect(parsed.setupBlack.some((c) => c.x === 6 && c.y === 6)).toBe(false);
    expect(parsed.setupWhite).toEqual([{ x: 7, y: 7 }]);
    expect(parsed.moves).toEqual([
      { color: BLACK, coord: { x: 4, y: 4 } },
      { color: WHITE, coord: null }, // tt = pass
    ]);
  });

  it('exports custom setup stones, PL[W], AP[Sudam3DBaduk:6.0], and escaped player names cleanly', () => {
    const engine = new GoEngine(
      createGoConfig({
        boardSize: 9,
        handicap: 0,
        blackName: '흑[A]\\1',
        whiteName: '백[B]',
      })
    );
    engine.setSetupStones([
      { x: 2, y: 2, color: BLACK },
      { x: 6, y: 6, color: WHITE },
    ]);
    engine.currentTurn = WHITE;
    engine.playMove(4, 4);

    const sgf = exportToSgf(engine);
    expect(sgf).toContain('AP[Sudam3DBaduk:6.0]');
    expect(sgf).toContain('PL[W]');
    expect(sgf).toContain('AB[cc]');
    expect(sgf).toContain('AW[gg]');

    const parsed = parseSgf(sgf);
    expect(parsed.blackName).toBe('흑[A]\\1');
    expect(parsed.whiteName).toBe('백[B]');
    expect(parsed.initialTurn).toBe(WHITE);
    expect(parsed.setupBlack).toEqual([{ x: 2, y: 2 }]);
    expect(parsed.setupWhite).toEqual([{ x: 6, y: 6 }]);
    expect(parsed.moves).toEqual([{ color: WHITE, coord: { x: 4, y: 4 } }]);
  });
});

describe('GameClock with injected TimerHost (no window stub)', () => {
  it('applySnapshot preserves mid-byoyomi remaining time and immediately syncs <=10s urgent state', () => {
    const host = new FakeTimerHost();
    const warnings: Array<{ color: number; sec: number }> = [];
    const urgentEvents: UrgentCountdownState[] = [];
    const timeouts: number[] = [];

    const clock = new GameClock(
      {
        onTick: () => {},
        onByoyomiWarning: (color, sec) => warnings.push({ color, sec }),
        onTimeout: (color) => timeouts.push(color),
        onUrgentCountdown: (state) => urgentEvents.push(state),
      },
      host
    );

    clock.configure(0, 30, 3);
    clock.applySnapshot(
      {
        black: { mainTimeLeft: 0, byoyomiPeriodsLeft: 2, byoyomiTimeLeft: 8.4, inByoyomi: true },
        white: { mainTimeLeft: 0, byoyomiPeriodsLeft: 3, byoyomiTimeLeft: 30, inByoyomi: true },
      },
      BLACK
    );

    expect(clock.black.byoyomiTimeLeft).toBeCloseTo(8.4, 3);
    expect(clock.black.byoyomiPeriodsLeft).toBe(2);
    expect(warnings).toEqual([{ color: BLACK, sec: 9 }]);
    expect(urgentEvents[urgentEvents.length - 1]).toMatchObject({
      active: true,
      color: BLACK,
      secondsLeft: 9,
      periodsLeft: 2,
      isByoyomi: true,
    });

    // Idempotent duplicate startTurn must NOT reset mid-byoyomi time back to 30s
    clock.startTurn(BLACK);
    expect(clock.black.byoyomiTimeLeft).toBeCloseTo(8.4, 3);

    host.advanceMs(500);
    expect(clock.black.byoyomiTimeLeft).toBeCloseTo(7.9, 2);
    expect(timeouts).toEqual([]);

    clock.pause();
    expect(host.intervals.size).toBe(0);
    expect(urgentEvents[urgentEvents.length - 1]?.active).toBe(false);
  });

  it('supports sudden death countdown, warnings, urgent alert, and timeout', () => {
    const host = new FakeTimerHost();
    const warnings: number[] = [];
    const urgentEvents: UrgentCountdownState[] = [];
    const timeouts: number[] = [];

    const clock = new GameClock(
      {
        onTick: () => {},
        onByoyomiWarning: (_c, sec) => warnings.push(sec),
        onTimeout: (color) => timeouts.push(color),
        onUrgentCountdown: (state) => urgentEvents.push(state),
      },
      host
    );

    clock.configure(12, 0, 0);
    expect(clock.isUnlimited()).toBe(false);
    clock.startTurn(WHITE);
    expect(clock.formatClockText(WHITE)).toBe('00:12');

    host.advanceMs(2500); // 9.5s left -> ceil 10
    expect(warnings).toContain(10);
    expect(urgentEvents.some((e) => e.active && e.secondsLeft === 10 && !e.isByoyomi)).toBe(true);

    host.advanceMs(10_000);
    expect(timeouts).toEqual([WHITE]);
    expect(host.intervals.size).toBe(0);
    expect(urgentEvents[urgentEvents.length - 1]?.active).toBe(false);
  });

  it('handles multi-period byoyomi rollover from true wall-clock elapsed delta', () => {
    const host = new FakeTimerHost();
    const timeouts: number[] = [];

    const clock = new GameClock(
      {
        onTick: () => {},
        onByoyomiWarning: () => {},
        onTimeout: (color) => timeouts.push(color),
      },
      host
    );

    clock.configure(5, 10, 3);
    clock.startTurn(BLACK);

    // Jump 20 seconds in a single tick: consumes 5s main + 1 full 10s period (3 -> 2) + 5s into period 2 -> 5s left
    host.jumpMs(20_000);
    expect(clock.black.inByoyomi).toBe(true);
    expect(clock.black.byoyomiPeriodsLeft).toBe(2);
    expect(clock.black.byoyomiTimeLeft).toBeCloseTo(5, 3);
    expect(timeouts).toEqual([]);

    // Jump 25 seconds more -> consumes remaining 2 periods -> timeout
    host.jumpMs(25_000);
    expect(timeouts).toEqual([BLACK]);
    expect(clock.black.byoyomiPeriodsLeft).toBe(0);
    expect(clock.black.byoyomiTimeLeft).toBe(0);
  });
});
