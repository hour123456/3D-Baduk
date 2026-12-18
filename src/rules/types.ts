export type StoneColor = 0 | 1 | 2; // 0: Empty, 1: Black (흑), 2: White (백)
export type PlayerColor = 1 | 2;

export const EMPTY = 0 as const;
export const BLACK = 1 as const;
export const WHITE = 2 as const;

export function opponentColor(color: PlayerColor): PlayerColor {
  return color === BLACK ? WHITE : BLACK;
}

export type GameType = 'baduk' | 'omok';
export type OmokRulesetType = 'renju' | 'freestyle';
export type BoardSize = 9 | 13 | 15 | 19;
export type RulesetType = 'korean' | 'chinese';
export type AIDifficulty = 1 | 2 | 3 | 4 | 5;
export type GamePhase = 'setup' | 'playing' | 'scoring' | 'finished' | 'review';

export type IllegalMoveReason =
  | 'GAME_NOT_ACTIVE'
  | 'OUT_OF_BOUNDS'
  | 'OCCUPIED'
  | 'SUICIDE'
  | 'KO'
  | 'SUPERKO'
  | 'DOUBLE_THREE'
  | 'DOUBLE_FOUR'
  | 'OVERLINE';

export interface Coord {
  x: number;
  y: number;
}

export interface SetupStone {
  x: number;
  y: number;
  color: StoneColor;
}

export interface GameConfig {
  gameType?: GameType;
  omokRuleset?: OmokRulesetType;
  boardSize: BoardSize;
  ruleset: RulesetType;
  handicap: number; // 0 or 2..9
  komi: number;
  superko: boolean; // Enforce positional superko
  mode: 'ai' | 'local2p' | 'online';
  humanColor: PlayerColor;
  aiDifficulty: AIDifficulty;
  mainTimeSeconds: number; // 0 = unlimited
  byoyomiSeconds: number;
  byoyomiPeriods: number;
  blackName?: string;
  whiteName?: string;
  roomCode?: string;
}

export interface MoveRecord {
  moveNumber: number; // 1-indexed
  color: PlayerColor;
  coord: Coord | null; // null = PASS (한수쉼)
  captured: Coord[];
  koPointAfter: Coord | null;
  /** Optional legacy field kept for Wave 3 transition; engines no longer allocate per-move copies. */
  boardBefore?: Uint8Array;
  boardAfter: Uint8Array;
  capturesAfter: { black: number; white: number }; // stones captured BY black / BY white
  hashAfter: bigint;
  consecutivePasses: number;
  timestamp: number;
  winrateAfter?: number;
}

export interface MoveValidation {
  valid: boolean;
  reason?: IllegalMoveReason;
  capturedCoords?: Coord[];
  resultingBoard?: Uint8Array;
  resultingHash?: bigint;
  nextKoPoint?: Coord | null;
  adjacentOpponentCount?: number;
  adjacentTotalCount?: number;
}

export type WinReason = 'score' | 'resign' | 'timeout' | 'five_in_row' | 'draw';

export interface ScoreBreakdown {
  ruleset: RulesetType;
  komi: number;
  blackTerritory: number;
  whiteTerritory: number;
  blackAliveStones: number;
  whiteAliveStones: number;
  blackCapturesDuringPlay: number; // White stones captured by Black
  whiteCapturesDuringPlay: number; // Black stones captured by White
  deadBlackStones: number;
  deadWhiteStones: number;
  dameCount: number;
  blackTotal: number;
  whiteTotal: number;
  winner: PlayerColor | 'draw';
  margin: number; // |blackTotal - whiteTotal|
  territoryMap: Int8Array; // 0: neutral/occupied-alive, 1: black territory, 2: white territory
  deadStoneMask: Uint8Array; // 1 where stone on board is marked dead
}

export interface GameResult {
  winner: PlayerColor | 'draw';
  reason: WinReason;
  margin?: number;
  scoreBreakdown?: ScoreBreakdown;
  winningLine?: Coord[];
  summaryText: string;
}

export interface BoardSnapshot {
  board: Uint8Array;
  captures: { black: number; white: number };
  lastMove: MoveRecord | null;
  nextTurn: PlayerColor;
}

export interface BoardEngine {
  config: GameConfig;
  size: BoardSize;
  board: Uint8Array;
  initialBoard: Uint8Array;
  initialHash: bigint;
  currentHash: bigint;
  currentTurn: PlayerColor;
  phase: GamePhase;
  koPoint: Coord | null;
  captures: { black: number; white: number };
  consecutivePasses: number;
  history: MoveRecord[];
  result: GameResult | null;
  reset(newConfig?: Partial<GameConfig>): void;
  getStone(x: number, y: number): StoneColor;
  setSetupStones(stones: ReadonlyArray<SetupStone>): void;
  setCustomSetupStone(x: number, y: number, color: StoneColor): void;
  canPlay(x: number, y: number, color?: PlayerColor): boolean;
  validateMove(x: number, y: number, color?: PlayerColor): MoveValidation;
  playMove(x: number, y: number): MoveValidation & { record?: MoveRecord };
  pass(): MoveRecord | null;
  resign(resigningColor: PlayerColor): GameResult;
  timeout(timedOutColor: PlayerColor): GameResult;
  undo(steps?: number): boolean;
  getSnapshotAtMove(moveNumber: number): BoardSnapshot;
  getIllegalReasonKorean(reason?: string): string;
}
