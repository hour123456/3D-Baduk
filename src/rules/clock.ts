import { BLACK, PlayerColor } from './types';

export interface PlayerClockState {
  mainTimeLeft: number;
  byoyomiPeriodsLeft: number;
  byoyomiTimeLeft: number;
  inByoyomi: boolean;
}

export interface ClockSnapshot {
  black: PlayerClockState;
  white: PlayerClockState;
}

export interface UrgentCountdownState {
  active: boolean;
  color: PlayerColor | null;
  secondsLeft: number;
  periodsLeft: number;
  totalWindowSeconds: number;
  isByoyomi: boolean;
}

export interface ClockCallbacks {
  onTick: (state: { black: PlayerClockState; white: PlayerClockState; activeColor: PlayerColor | null }) => void;
  onByoyomiWarning: (color: PlayerColor, secondsRemaining: number) => void;
  onTimeout: (color: PlayerColor) => void;
  onUrgentCountdown?: (state: UrgentCountdownState) => void;
}

export interface TimerHost {
  now(): number;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(id: unknown): void;
}

const DEFAULT_TIMER_HOST: TimerHost = {
  now: () => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now()),
  setInterval: (fn, ms) => globalThis.setInterval(fn, ms),
  clearInterval: (id) => globalThis.clearInterval(id as ReturnType<typeof setInterval>),
};

export class GameClock {
  private unlimited = true;
  private byoyomiDuration = 30;
  private initialPeriods = 3;

  public black: PlayerClockState;
  public white: PlayerClockState;
  private activeColor: PlayerColor | null = null;
  private timerId: unknown = null;
  private lastTimestamp = 0;
  private lastAnnouncedSecond: { [K in PlayerColor]: number } = { 1: -1, 2: -1 };
  private lastUrgentSignature = '';
  private readonly callbacks: ClockCallbacks;
  private readonly host: TimerHost;

  constructor(callbacks: ClockCallbacks, host: TimerHost = DEFAULT_TIMER_HOST) {
    this.callbacks = callbacks;
    this.host = host;
    this.black = this.makeInitialState(0, 30, 3);
    this.white = this.makeInitialState(0, 30, 3);
  }

  private makeInitialState(mainSeconds: number, byoyomiSeconds: number, periods: number): PlayerClockState {
    return {
      mainTimeLeft: Math.max(0, mainSeconds),
      byoyomiPeriodsLeft: periods,
      byoyomiTimeLeft: byoyomiSeconds,
      inByoyomi: mainSeconds <= 0 && periods > 0,
    };
  }

  public configure(mainSeconds: number, byoyomiSeconds: number, periods: number): void {
    this.stop();
    this.unlimited = mainSeconds <= 0 && periods <= 0;
    this.byoyomiDuration = Math.max(5, byoyomiSeconds);
    this.initialPeriods = Math.max(0, periods);
    this.black = this.makeInitialState(mainSeconds, this.byoyomiDuration, this.initialPeriods);
    this.white = this.makeInitialState(mainSeconds, this.byoyomiDuration, this.initialPeriods);
    this.lastAnnouncedSecond = { 1: -1, 2: -1 };
    this.lastUrgentSignature = '';
    this.emitTick();
  }

  public isUnlimited(): boolean {
    return this.unlimited;
  }

  private ensureInterval(): void {
    if (this.timerId === null) {
      this.timerId = this.host.setInterval(() => this.step(), 100);
    }
  }

  private syncWarning(color: PlayerColor, st: PlayerClockState): void {
    const sec = st.inByoyomi
      ? Math.ceil(st.byoyomiTimeLeft)
      : this.initialPeriods === 0
        ? Math.ceil(st.mainTimeLeft)
        : -1;
    if (sec >= 1 && sec <= 10 && this.lastAnnouncedSecond[color] !== sec) {
      this.lastAnnouncedSecond[color] = sec;
      this.callbacks.onByoyomiWarning(color, sec);
    }
  }

  public startTurn(color: PlayerColor): void {
    if (this.unlimited) {
      if (this.activeColor === color) return;
      this.activeColor = color;
      this.emitTick();
      return;
    }
    // Idempotent guard: never grant free byoyomi reset on duplicate startTurn for the active turn
    if (this.activeColor === color && this.timerId !== null) return;

    const st = color === BLACK ? this.black : this.white;
    if (st.inByoyomi) st.byoyomiTimeLeft = this.byoyomiDuration;
    this.lastAnnouncedSecond[color] = -1;
    this.activeColor = color;
    this.lastTimestamp = this.host.now();
    this.ensureInterval();
    this.syncWarning(color, st);
    this.emitTick();
  }

  public pause(): void {
    if (this.timerId !== null) {
      this.host.clearInterval(this.timerId);
      this.timerId = null;
    }
    this.activeColor = null;
    this.emitTick();
  }

  public stop(): void {
    this.pause();
  }

  public getSnapshot(): ClockSnapshot {
    return { black: { ...this.black }, white: { ...this.white } };
  }

  private resumeFromSnapshot(color: PlayerColor): void {
    if (this.unlimited) {
      this.activeColor = color;
      this.emitTick();
      return;
    }
    const st = color === BLACK ? this.black : this.white;
    this.lastAnnouncedSecond[color] = -1;
    this.activeColor = color;
    this.lastTimestamp = this.host.now();
    this.ensureInterval();
    this.syncWarning(color, st);
    this.emitTick();
  }

  public applySnapshot(snapshot: ClockSnapshot, nextActiveColor?: PlayerColor | null): void {
    this.black = { ...snapshot.black };
    this.white = { ...snapshot.white };
    if (nextActiveColor === undefined) this.emitTick();
    else if (nextActiveColor === null) this.pause();
    else this.resumeFromSnapshot(nextActiveColor); // Preserves mid-byoyomi remaining time
  }

  private step(): void {
    if (!this.activeColor || this.unlimited) return;
    const now = this.host.now();
    const dt = Math.max(0, (now - this.lastTimestamp) / 1000);
    this.lastTimestamp = now;

    const color = this.activeColor;
    const st = color === BLACK ? this.black : this.white;

    if (!st.inByoyomi) {
      st.mainTimeLeft -= dt;
      if (st.mainTimeLeft <= 0) {
        const overflow = -st.mainTimeLeft;
        st.mainTimeLeft = 0;
        if (st.byoyomiPeriodsLeft > 0) {
          st.inByoyomi = true;
          st.byoyomiTimeLeft = this.byoyomiDuration - overflow;
          this.lastAnnouncedSecond[color] = -1;
        } else {
          this.stop();
          this.callbacks.onTimeout(color);
          return;
        }
      } else {
        this.syncWarning(color, st);
      }
    } else {
      st.byoyomiTimeLeft -= dt;
    }

    if (st.inByoyomi) {
      while (st.byoyomiTimeLeft <= 0) {
        st.byoyomiPeriodsLeft -= 1;
        if (st.byoyomiPeriodsLeft <= 0) {
          st.byoyomiTimeLeft = 0;
          this.stop();
          this.callbacks.onTimeout(color);
          return;
        }
        st.byoyomiTimeLeft += this.byoyomiDuration;
        this.lastAnnouncedSecond[color] = -1;
      }
      this.syncWarning(color, st);
    }

    this.emitTick();
  }

  private computeUrgentState(): UrgentCountdownState {
    if (!this.activeColor || this.unlimited) {
      return { active: false, color: null, secondsLeft: 0, periodsLeft: 0, totalWindowSeconds: 10, isByoyomi: false };
    }
    const st = this.activeColor === BLACK ? this.black : this.white;
    if (st.inByoyomi) {
      const sec = Math.ceil(st.byoyomiTimeLeft);
      if (sec >= 1 && sec <= 10) {
        return {
          active: true,
          color: this.activeColor,
          secondsLeft: sec,
          periodsLeft: st.byoyomiPeriodsLeft,
          totalWindowSeconds: Math.min(10, Math.max(1, this.byoyomiDuration)),
          isByoyomi: true,
        };
      }
    } else if (this.initialPeriods === 0) {
      const sec = Math.ceil(st.mainTimeLeft);
      if (sec >= 1 && sec <= 10) {
        return {
          active: true,
          color: this.activeColor,
          secondsLeft: sec,
          periodsLeft: 0,
          totalWindowSeconds: 10,
          isByoyomi: false,
        };
      }
    }
    return {
      active: false,
      color: this.activeColor,
      secondsLeft: 0,
      periodsLeft: st.byoyomiPeriodsLeft,
      totalWindowSeconds: 10,
      isByoyomi: st.inByoyomi,
    };
  }

  private emitTick(): void {
    this.callbacks.onTick({
      black: { ...this.black },
      white: { ...this.white },
      activeColor: this.activeColor,
    });
    if (this.callbacks.onUrgentCountdown) {
      const urgent = this.computeUrgentState();
      const sig = `${urgent.active}:${urgent.color}:${urgent.secondsLeft}:${urgent.periodsLeft}:${urgent.isByoyomi}`;
      if (sig !== this.lastUrgentSignature) {
        this.lastUrgentSignature = sig;
        this.callbacks.onUrgentCountdown(urgent);
      }
    }
  }

  public formatClockText(color: PlayerColor): string {
    if (this.unlimited) return '무제한';
    const st = color === BLACK ? this.black : this.white;
    if (!st.inByoyomi) {
      const totalSec = Math.ceil(st.mainTimeLeft);
      return `${String(Math.floor(totalSec / 60)).padStart(2, '0')}:${String(totalSec % 60).padStart(2, '0')}`;
    }
    return `초읽기 ${Math.ceil(st.byoyomiTimeLeft)}초 (${st.byoyomiPeriodsLeft}회)`;
  }
}
