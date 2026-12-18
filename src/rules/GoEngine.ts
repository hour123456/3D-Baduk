import {
  BLACK, WHITE, EMPTY, BoardEngine, BoardSize, BoardSnapshot, Coord,
  GameConfig, GamePhase, GameResult, MoveRecord, MoveValidation,
  PlayerColor, SetupStone, StoneColor, opponentColor,
} from './types';
import { GoBoardKernel, ChainInfo, inspectChain } from './goBoardKernel';
import { formatEndResultText, getIllegalReasonKorean } from './messages';
import { coordToLabel, getHandicapCoordinates, getStarPoints } from './topology';
import { combineHash, writeBoardHashDual } from './zobrist';

export { coordToLabel, getStarPoints, getHandicapCoordinates, inspectChain };
export type { ChainInfo };

export class GoEngine implements BoardEngine {
  public config: GameConfig;
  public size: BoardSize;
  public board: Uint8Array;
  public currentTurn: PlayerColor = BLACK;
  public phase: GamePhase = 'playing';
  public koPoint: Coord | null = null;
  public captures = { black: 0, white: 0 };
  public consecutivePasses = 0;
  public history: MoveRecord[] = [];
  public initialBoard: Uint8Array;
  public initialHash = 0n;
  public currentHash = 0n;
  public positionHashes = new Set<bigint>();
  public handicapStones: Coord[] = [];
  public result: GameResult | null = null;

  private kernel: GoBoardKernel;
  private hashBuf = new Uint32Array(2);
  private initialHashHi = 0;
  private initialHashLo = 0;
  private currentHashHi = 0;
  private currentHashLo = 0;
  private hashLoSet = new Set<number>();
  private historyHashHi: number[] = [];
  private historyHashLo: number[] = [];
  private readonly superkoChecker = (hi: number, lo: number): boolean => this.hasDualHash(hi, lo);

  constructor(config: GameConfig) {
    this.config = { ...config };
    this.size = config.boardSize;
    this.board = new Uint8Array(this.size * this.size);
    this.initialBoard = new Uint8Array(this.size * this.size);
    this.kernel = new GoBoardKernel(this.size);
    this.reset(config);
  }

  private hasDualHash(hi: number, lo: number): boolean {
    return this.hashLoSet.has(lo >>> 0) && this.positionHashes.has(combineHash(hi, lo));
  }

  private recordInitialState(): void {
    this.koPoint = null;
    this.captures = { black: 0, white: 0 };
    this.consecutivePasses = 0;
    this.history = [];
    this.result = null;
    this.phase = 'playing';
    this.initialBoard = new Uint8Array(this.board);
    writeBoardHashDual(this.board, this.size, this.hashBuf);
    this.initialHashHi = this.currentHashHi = this.hashBuf[0];
    this.initialHashLo = this.currentHashLo = this.hashBuf[1];
    this.initialHash = this.currentHash = combineHash(this.initialHashHi, this.initialHashLo);
    this.positionHashes = new Set<bigint>([this.initialHash]);
    this.hashLoSet = new Set<number>([this.initialHashLo]);
    this.historyHashHi = [];
    this.historyHashLo = [];
  }

  public reset(newConfig?: Partial<GameConfig>): void {
    if (newConfig) this.config = { ...this.config, ...newConfig };
    this.size = this.config.boardSize;
    if (this.kernel.size !== this.size) this.kernel = new GoBoardKernel(this.size);
    this.board = new Uint8Array(this.size * this.size);
    this.handicapStones = [];

    if (this.config.handicap >= 2) {
      const coords = getHandicapCoordinates(this.size, this.config.handicap);
      for (const pt of coords) {
        this.board[pt.y * this.size + pt.x] = BLACK;
        this.handicapStones.push(pt);
      }
      this.currentTurn = WHITE;
    } else {
      this.currentTurn = BLACK;
    }
    this.recordInitialState();
  }

  public getStone(x: number, y: number): StoneColor {
    if (x < 0 || x >= this.size || y < 0 || y >= this.size) return EMPTY;
    return this.board[y * this.size + x] as StoneColor;
  }

  public setSetupStones(stones: ReadonlyArray<SetupStone>): void {
    for (let i = 0; i < stones.length; i++) {
      const st = stones[i];
      if (st.x >= 0 && st.x < this.size && st.y >= 0 && st.y < this.size) this.board[st.y * this.size + st.x] = st.color;
    }
    this.recordInitialState();
  }

  public setCustomSetupStone(x: number, y: number, color: StoneColor): void {
    if (x < 0 || x >= this.size || y < 0 || y >= this.size) return;
    this.board[y * this.size + x] = color;
    this.recordInitialState();
  }

  private runProbe(x: number, y: number, color: PlayerColor, commit: boolean): boolean {
    const len = this.history.length;
    const hasPrev = len > 0;
    const prevHi = len === 1 ? this.initialHashHi : len >= 2 ? this.historyHashHi[len - 2] : 0;
    const prevLo = len === 1 ? this.initialHashLo : len >= 2 ? this.historyHashLo[len - 2] : 0;
    const koIdx = this.koPoint ? this.koPoint.y * this.size + this.koPoint.x : -1;
    const enforceSuperko = this.config.ruleset === 'chinese' || this.config.superko;
    return this.kernel.probeMove(
      this.board, y * this.size + x, color, this.currentHashHi, this.currentHashLo,
      koIdx, prevHi, prevLo, hasPrev, enforceSuperko ? this.superkoChecker : null, commit
    );
  }

  private buildCapturedCoords(): Coord[] {
    const len = this.kernel.captureLen;
    if (len === 0) return [];
    const coords: Coord[] = new Array(len);
    for (let i = 0; i < len; i++) {
      const cIdx = this.kernel.captureBuf[i];
      const cx = cIdx % this.size;
      coords[i] = { x: cx, y: (cIdx - cx) / this.size };
    }
    return coords;
  }

  public canPlay(x: number, y: number, color: PlayerColor = this.currentTurn): boolean {
    if (this.phase !== 'playing' || x < 0 || x >= this.size || y < 0 || y >= this.size) return false;
    return this.runProbe(x, y, color, false);
  }

  public validateMove(x: number, y: number, color: PlayerColor = this.currentTurn): MoveValidation {
    if (this.phase !== 'playing') return { valid: false, reason: 'GAME_NOT_ACTIVE' };
    if (x < 0 || x >= this.size || y < 0 || y >= this.size) return { valid: false, reason: 'OUT_OF_BOUNDS' };
    if (!this.runProbe(x, y, color, true)) return { valid: false, reason: this.kernel.lastFailReason };

    const capturedCoords = this.buildCapturedCoords();
    const resultingBoard = new Uint8Array(this.board);
    const resultingHash = combineHash(this.kernel.nextHashHi, this.kernel.nextHashLo);
    const koIdx = this.kernel.nextKoIdx;
    const nextKoPoint = koIdx >= 0 ? { x: koIdx % this.size, y: Math.floor(koIdx / this.size) } : null;
    this.kernel.rollback(this.board, y * this.size + x, opponentColor(color), this.currentHashHi, this.currentHashLo);

    return {
      valid: true, capturedCoords, resultingBoard, resultingHash, nextKoPoint,
      adjacentOpponentCount: this.kernel.adjacentOpponentCount,
      adjacentTotalCount: this.kernel.adjacentTotalCount,
    };
  }

  public playMove(x: number, y: number): MoveValidation & { record?: MoveRecord } {
    if (this.phase !== 'playing') return { valid: false, reason: 'GAME_NOT_ACTIVE' };
    if (x < 0 || x >= this.size || y < 0 || y >= this.size) return { valid: false, reason: 'OUT_OF_BOUNDS' };
    const color = this.currentTurn;
    if (!this.runProbe(x, y, color, true)) return { valid: false, reason: this.kernel.lastFailReason };

    const captured = this.buildCapturedCoords();
    const koIdx = this.kernel.nextKoIdx;
    const nextKoPoint = koIdx >= 0 ? { x: koIdx % this.size, y: Math.floor(koIdx / this.size) } : null;

    this.currentHashHi = this.kernel.nextHashHi;
    this.currentHashLo = this.kernel.nextHashLo;
    this.currentHash = combineHash(this.currentHashHi, this.currentHashLo);
    this.positionHashes.add(this.currentHash);
    this.hashLoSet.add(this.currentHashLo);
    this.koPoint = nextKoPoint;
    this.consecutivePasses = 0;
    if (color === BLACK) this.captures.black += captured.length;
    else this.captures.white += captured.length;
    const record = this.pushRecord(color, { x, y }, captured);
    this.currentTurn = opponentColor(color);
    return {
      valid: true, capturedCoords: captured, resultingBoard: record.boardAfter,
      resultingHash: this.currentHash, nextKoPoint,
      adjacentOpponentCount: this.kernel.adjacentOpponentCount,
      adjacentTotalCount: this.kernel.adjacentTotalCount, record,
    };
  }

  private pushRecord(color: PlayerColor, coord: Coord | null, captured: Coord[]): MoveRecord {
    const record: MoveRecord = {
      moveNumber: this.history.length + 1, color, coord, captured,
      koPointAfter: this.koPoint ? { ...this.koPoint } : null,
      boardAfter: new Uint8Array(this.board), capturesAfter: { ...this.captures },
      hashAfter: this.currentHash, consecutivePasses: this.consecutivePasses, timestamp: Date.now(),
    };
    this.history.push(record);
    this.historyHashHi.push(this.currentHashHi);
    this.historyHashLo.push(this.currentHashLo);
    return record;
  }

  public pass(): MoveRecord | null {
    if (this.phase !== 'playing') return null;
    const color = this.currentTurn;
    this.koPoint = null;
    this.consecutivePasses += 1;
    const record = this.pushRecord(color, null, []);
    this.currentTurn = opponentColor(color);
    if (this.consecutivePasses >= 2) this.phase = 'scoring';
    return record;
  }

  public resumePlayingFromScoring(): void {
    if (this.phase === 'scoring') {
      this.phase = 'playing';
      this.consecutivePasses = 0;
    }
  }

  private finishBy(color: PlayerColor, reason: 'resign' | 'timeout'): GameResult {
    if (this.phase === 'finished' && this.result) return this.result;
    const winner = opponentColor(color);
    this.phase = 'finished';
    this.result = { winner, reason, summaryText: formatEndResultText(winner, reason, 'baduk') };
    return this.result;
  }
  public resign(resigningColor: PlayerColor): GameResult { return this.finishBy(resigningColor, 'resign'); }
  public timeout(timedOutColor: PlayerColor): GameResult { return this.finishBy(timedOutColor, 'timeout'); }

  public finalizeScoreResult(result: GameResult): void { this.phase = 'finished'; this.result = result; }
  public getIllegalReasonKorean(reason?: string): string { return getIllegalReasonKorean(reason); }

  public undo(steps = 1): boolean {
    if (this.history.length === 0 || steps <= 0) return false;
    const targetLen = this.history.length - Math.min(steps, this.history.length);
    this.history.length = targetLen;
    this.historyHashHi.length = targetLen;
    this.historyHashLo.length = targetLen;
    this.result = null;
    this.phase = 'playing';
    this.positionHashes = new Set<bigint>([this.initialHash]);
    this.hashLoSet = new Set<number>([this.initialHashLo]);

    if (targetLen === 0) {
      this.board = new Uint8Array(this.initialBoard);
      this.currentHashHi = this.initialHashHi;
      this.currentHashLo = this.initialHashLo;
      this.currentHash = this.initialHash;
      this.koPoint = null;
      this.captures = { black: 0, white: 0 };
      this.consecutivePasses = 0;
      this.currentTurn = this.config.handicap >= 2 ? WHITE : BLACK;
    } else {
      const last = this.history[targetLen - 1];
      this.board = new Uint8Array(last.boardAfter);
      this.currentHashHi = this.historyHashHi[targetLen - 1];
      this.currentHashLo = this.historyHashLo[targetLen - 1];
      this.currentHash = last.hashAfter;
      this.koPoint = last.koPointAfter ? { ...last.koPointAfter } : null;
      this.captures = { ...last.capturesAfter };
      this.consecutivePasses = last.consecutivePasses;
      this.currentTurn = opponentColor(last.color);
      for (let i = 0; i < targetLen; i++) {
        this.positionHashes.add(this.history[i].hashAfter);
        this.hashLoSet.add(this.historyHashLo[i]);
      }
    }
    return true;
  }

  public getSnapshotAtMove(moveNumber: number): BoardSnapshot {
    if (moveNumber <= 0 || this.history.length === 0) {
      return {
        board: new Uint8Array(this.initialBoard), captures: { black: 0, white: 0 },
        lastMove: null, nextTurn: this.config.handicap >= 2 ? WHITE : BLACK,
      };
    }
    const rec = this.history[Math.min(moveNumber, this.history.length) - 1];
    return { board: new Uint8Array(rec.boardAfter), captures: { ...rec.capturesAfter }, lastMove: rec, nextTurn: opponentColor(rec.color) };
  }
}
