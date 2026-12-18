import type {
  AIDifficulty,
  BoardSize,
  Coord,
  GameType,
  OmokRulesetType,
  PlayerColor,
  RulesetType,
} from '../rules/types';

export type AIEngineBackend = 'katago-native' | 'katago-neural' | 'katago-omok-puct';

export interface AISearchMoveEntry {
  color: PlayerColor;
  coord: Coord | null;
}

export interface AISearchStoneEntry {
  color: PlayerColor;
  coord: Coord;
}

export interface AISearchRequest {
  gameType?: GameType;
  omokRuleset?: OmokRulesetType;
  includeHints?: boolean;
  board: Uint8Array;
  size: BoardSize;
  color: PlayerColor;
  ruleset: RulesetType;
  komi: number;
  koPoint: Coord | null;
  captures: { black: number; white: number };
  lastMove: Coord | null;
  opponentPassed: boolean;
  moveCount: number;
  positionHashes: string[]; // serialized bigint strings
  difficulty: AIDifficulty;
  moveHistory?: AISearchMoveEntry[];
  initialStones?: AISearchStoneEntry[];
}

export interface AISuggestion {
  coord: Coord;
  winrate: number;
  visits: number;
}

export interface AISearchResult {
  coord: Coord | null; // null = PASS
  winrate: number; // 0..1 for side-to-move
  simulations: number;
  elapsedMs: number;
  topSuggestions?: AISuggestion[];
  engineBackend?: AIEngineBackend;
  scoreLead?: number; // expected points for side-to-move
}

export type MainToWorkerMessage =
  | { type: 'hydrateWeights'; bytes: Uint8Array }
  | { type: 'cancel'; id?: number }
  | { type: 'search'; id: number; payload: AISearchRequest; cancelFlag?: SharedArrayBuffer }
  | { id: number; payload: AISearchRequest; cancelFlag?: SharedArrayBuffer };

export type WorkerToMainMessage =
  | { type: 'hydrated'; ok: boolean }
  | { type: 'result'; id: number; result: AISearchResult }
  | { type: 'cancelled'; id: number }
  | { type: 'error'; id: number; error: string };
