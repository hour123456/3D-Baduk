import type { BoardSize, Coord, GameType, OmokRulesetType, PlayerColor } from '../rules/types';
import { BADUK_BASIC_LESSONS } from './lessons/badukBasic';
import { BADUK_TACTICS_LESSONS } from './lessons/badukTactics';

export interface TutorialSetupStone {
  x: number;
  y: number;
  color: PlayerColor;
}

export type TutorialStepActionType = 'move' | 'pass' | 'mark_dead' | 'confirm_score';

export interface TutorialStepHighlight {
  x: number;
  y: number;
  kind: 'target' | 'warning' | 'info';
}

export interface TutorialStep {
  id: string;
  stepTitle: string;
  instruction: string;
  actionType: TutorialStepActionType;
  turnColor: PlayerColor;
  setupStones?: TutorialSetupStone[];
  acceptedMoves?: Coord[];
  targetDeadCoord?: Coord;
  initialHighlights?: TutorialStepHighlight[];
  hintCoords?: Coord[];
  hintText: string;
  wrongMoveFeedback: string;
  successFeedback: string;
  opponentReply?: { x: number; y: number; color: PlayerColor } | null;
}

export interface TutorialLesson {
  id: string;
  number: number;
  category: '기초' | '규칙' | '사활 · 맥점' | '종국 · 계가' | '오목 · 렌주';
  title: string;
  subtitle: string;
  estimatedMinutes: number;
  gameType: GameType;
  omokRuleset?: OmokRulesetType;
  boardSize: BoardSize;
  steps: TutorialStep[];
}

export { BADUK_BASIC_LESSONS, BADUK_TACTICS_LESSONS };

export const TUTORIAL_LESSONS: TutorialLesson[] = [
  ...BADUK_BASIC_LESSONS,
  ...BADUK_TACTICS_LESSONS,
];
