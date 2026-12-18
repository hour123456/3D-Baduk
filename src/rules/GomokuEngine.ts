import {
  BLACK, EMPTY, BoardEngine, BoardSize, BoardSnapshot, Coord,
  GameConfig, GamePhase, GameResult, MoveRecord, MoveValidation,
  OmokRulesetType, PlayerColor, SetupStone, StoneColor, opponentColor,
} from './types';
import { DRAW_AGREED_TEXT, DRAW_FULL_BOARD_TEXT, formatEndResultText, getIllegalReasonKorean } from './messages';
import {
  FORBIDDEN_NONE, LineCheckResult, checkRenjuForbidden, checkWinAt,
  computeForbiddenMask, decodeForbiddenReason,
} from './renjuRules';
import { combineHash, stoneZobristHi, stoneZobristLo, writeBoardHashDual } from './zobrist';

export { checkWinAt, checkRenjuForbidden };
export type { LineCheckResult };

export class GomokuEngine implements BoardEngine {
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
  public result: GameResult | null = null;
  public forbiddenMask: Uint8Array;

  private forbiddenPointsCache: Coord[] = [];
  private hashBuf = new Uint32Array(2);
  private initialHashHi = 0;
  private initialHashLo = 0;
  private currentHashHi = 0;
  private currentHashLo = 0;
  private historyHashHi: number[] = [];
  private historyHashLo: number[] = [];

  constructor(config: GameConfig) {
    this.config = { ...config, gameType: 'omok', omokRuleset: config.omokRuleset ?? 'renju' };
    this.size = this.normalizeSize(config.boardSize);
    this.board = new Uint8Array(this.size * this.size);
    this.initialBoard = new Uint8Array(this.size * this.size);
    this.forbiddenMask = new Uint8Array(this.size * this.size);
    this.reset(this.config);
  }

  private normalizeSize(size: BoardSize): BoardSize {
    return size === 19 || size === 15 ? size : 15;
  }

  public getOmokRuleset(): OmokRulesetType {
    return this.config.omokRuleset ?? 'renju';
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
    this.historyHashHi = [];
    this.historyHashLo = [];
    this.recomputeForbiddenPoints();
  }

  private clearForbidden(): void {
    this.forbiddenMask.fill(FORBIDDEN_NONE);
    this.forbiddenPointsCache = [];
  }

  public reset(newConfig?: Partial<GameConfig>): void {
    if (newConfig) {
      this.config = {
        ...this.config, ...newConfig, gameType: 'omok',
        omokRuleset: newConfig.omokRuleset ?? this.config.omokRuleset ?? 'renju',
      };
    }
    this.size = this.normalizeSize(this.config.boardSize);
    const total = this.size * this.size;
    this.board = new Uint8Array(total);
    if (this.forbiddenMask.length !== total) this.forbiddenMask = new Uint8Array(total);
    this.currentTurn = BLACK;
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

  public getForbiddenPoints(): Coord[] {
    return this.phase !== 'playing' || this.getOmokRuleset() !== 'renju' ? [] : this.forbiddenPointsCache;
  }

  private recomputeForbiddenPoints(): void {
    if (this.phase !== 'playing' || this.getOmokRuleset() !== 'renju') { this.clearForbidden(); return; }
    computeForbiddenMask(this.board, this.size, this.forbiddenMask, this.forbiddenPointsCache);
  }

  public canPlay(x: number, y: number, color: PlayerColor = this.currentTurn): boolean {
    if (this.phase !== 'playing' || x < 0 || x >= this.size || y < 0 || y >= this.size) return false;
    const idx = y * this.size + x;
    if (this.board[idx] !== EMPTY) return false;
    return !(color === BLACK && this.getOmokRuleset() === 'renju' && this.forbiddenMask[idx] !== FORBIDDEN_NONE);
  }

  private countNeighbors(x: number, y: number, color: PlayerColor): { opp: number; total: number } {
    let oppCount = 0;
    let totalCount = 0;
    const opp = opponentColor(color);
    for (let dy = -1; dy <= 1; dy++) {
      const ny = y + dy;
      if (ny < 0 || ny >= this.size) continue;
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        const nx = x + dx;
        if (nx < 0 || nx >= this.size) continue;
        const c = this.board[ny * this.size + nx];
        if (c !== EMPTY) {
          totalCount++;
          if (c === opp) oppCount++;
        }
      }
    }
    return { opp: oppCount, total: totalCount };
  }

  public validateMove(x: number, y: number, color: PlayerColor = this.currentTurn): MoveValidation {
    if (this.phase !== 'playing') return { valid: false, reason: 'GAME_NOT_ACTIVE' };
    if (x < 0 || x >= this.size || y < 0 || y >= this.size) return { valid: false, reason: 'OUT_OF_BOUNDS' };
    const idx = y * this.size + x;
    if (this.board[idx] !== EMPTY) return { valid: false, reason: 'OCCUPIED' };
    if (color === BLACK && this.getOmokRuleset() === 'renju' && this.forbiddenMask[idx] !== FORBIDDEN_NONE) {
      return { valid: false, reason: decodeForbiddenReason(this.forbiddenMask[idx]) };
    }
    const nbr = this.countNeighbors(x, y, color);
    const nextBoard = new Uint8Array(this.board);
    nextBoard[idx] = color;
    const nextHash = combineHash(
      (this.currentHashHi ^ stoneZobristHi(idx, color)) >>> 0,
      (this.currentHashLo ^ stoneZobristLo(idx, color)) >>> 0
    );
    return {
      valid: true, capturedCoords: [], resultingBoard: nextBoard, resultingHash: nextHash,
      nextKoPoint: null, adjacentOpponentCount: nbr.opp, adjacentTotalCount: nbr.total,
    };
  }

  public playMove(x: number, y: number): MoveValidation & { record?: MoveRecord } {
    if (this.phase !== 'playing') return { valid: false, reason: 'GAME_NOT_ACTIVE' };
    if (x < 0 || x >= this.size || y < 0 || y >= this.size) return { valid: false, reason: 'OUT_OF_BOUNDS' };
    const color = this.currentTurn;
    const idx = y * this.size + x;
    if (this.board[idx] !== EMPTY) return { valid: false, reason: 'OCCUPIED' };
    const ruleset = this.getOmokRuleset();
    if (color === BLACK && ruleset === 'renju' && this.forbiddenMask[idx] !== FORBIDDEN_NONE) {
      return { valid: false, reason: decodeForbiddenReason(this.forbiddenMask[idx]) };
    }

    const nbr = this.countNeighbors(x, y, color);
    this.board[idx] = color;
    this.currentHashHi = (this.currentHashHi ^ stoneZobristHi(idx, color)) >>> 0;
    this.currentHashLo = (this.currentHashLo ^ stoneZobristLo(idx, color)) >>> 0;
    this.currentHash = combineHash(this.currentHashHi, this.currentHashLo);
    this.consecutivePasses = 0;

    const record = this.pushRecord(color, { x, y });
    const winInfo = checkWinAt(this.board, this.size, x, y, color, ruleset);
    if (winInfo.won) {
      this.finish({
        winner: color, reason: 'five_in_row', winningLine: winInfo.winningLine,
        summaryText: formatEndResultText(color, 'five_in_row', 'omok', winInfo.winLength),
      });
    } else if (this.isBoardFull()) {
      this.finish({ winner: 'draw', reason: 'draw', summaryText: DRAW_FULL_BOARD_TEXT });
    } else {
      this.currentTurn = opponentColor(color);
      this.recomputeForbiddenPoints();
    }
    return {
      valid: true, capturedCoords: [], resultingBoard: record.boardAfter, resultingHash: this.currentHash,
      nextKoPoint: null, adjacentOpponentCount: nbr.opp, adjacentTotalCount: nbr.total, record,
    };
  }

  private pushRecord(color: PlayerColor, coord: Coord | null): MoveRecord {
    const record: MoveRecord = {
      moveNumber: this.history.length + 1, color, coord, captured: [],
      koPointAfter: null, boardAfter: new Uint8Array(this.board),
      capturesAfter: { ...this.captures }, hashAfter: this.currentHash,
      consecutivePasses: this.consecutivePasses, timestamp: Date.now(),
    };
    this.history.push(record);
    this.historyHashHi.push(this.currentHashHi);
    this.historyHashLo.push(this.currentHashLo);
    return record;
  }

  private finish(result: GameResult): GameResult {
    this.phase = 'finished';
    this.result = result;
    this.clearForbidden();
    return result;
  }

  private isBoardFull(): boolean {
    for (let i = 0; i < this.size * this.size; i++) if (this.board[i] === EMPTY) return false;
    return true;
  }

  public pass(): MoveRecord | null {
    if (this.phase !== 'playing') return null;
    const color = this.currentTurn;
    this.consecutivePasses += 1;
    const record = this.pushRecord(color, null);
    this.currentTurn = opponentColor(color);
    if (this.consecutivePasses >= 2) this.finish({ winner: 'draw', reason: 'draw', summaryText: DRAW_AGREED_TEXT });
    return record;
  }

  private finishBy(color: PlayerColor, reason: 'resign' | 'timeout'): GameResult {
    if (this.phase === 'finished' && this.result) return this.result;
    const winner = opponentColor(color);
    return this.finish({ winner, reason, summaryText: formatEndResultText(winner, reason, 'omok') });
  }
  public resign(resigningColor: PlayerColor): GameResult { return this.finishBy(resigningColor, 'resign'); }
  public timeout(timedOutColor: PlayerColor): GameResult { return this.finishBy(timedOutColor, 'timeout'); }

  public undo(steps = 1): boolean {
    if (this.history.length === 0 || steps <= 0) return false;
    const targetLen = this.history.length - Math.min(steps, this.history.length);
    this.history.length = targetLen;
    this.historyHashHi.length = targetLen;
    this.historyHashLo.length = targetLen;
    this.result = null;
    this.phase = 'playing';

    if (targetLen === 0) {
      this.board = new Uint8Array(this.initialBoard);
      this.currentHashHi = this.initialHashHi;
      this.currentHashLo = this.initialHashLo;
      this.currentHash = this.initialHash;
      this.consecutivePasses = 0;
      this.currentTurn = BLACK;
    } else {
      const last = this.history[targetLen - 1];
      this.board = new Uint8Array(last.boardAfter);
      this.currentHashHi = this.historyHashHi[targetLen - 1];
      this.currentHashLo = this.historyHashLo[targetLen - 1];
      this.currentHash = last.hashAfter;
      this.consecutivePasses = last.consecutivePasses;
      this.currentTurn = opponentColor(last.color);
    }
    this.recomputeForbiddenPoints();
    return true;
  }

  public getSnapshotAtMove(moveNumber: number): BoardSnapshot {
    if (moveNumber <= 0 || this.history.length === 0) {
      return { board: new Uint8Array(this.initialBoard), captures: { black: 0, white: 0 }, lastMove: null, nextTurn: BLACK };
    }
    const rec = this.history[Math.min(moveNumber, this.history.length) - 1];
    return { board: new Uint8Array(rec.boardAfter), captures: { ...rec.capturesAfter }, lastMove: rec, nextTurn: opponentColor(rec.color) };
  }

  public getIllegalReasonKorean(reason?: string): string { return getIllegalReasonKorean(reason); }
}
