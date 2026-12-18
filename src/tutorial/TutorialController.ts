import { BLACK, EMPTY, WHITE, type BoardSize, type Coord, type GameConfig, type PlayerColor } from '../rules/types';
import { toggleDeadChainAt } from '../rules/scoring';
import {
  TUTORIAL_LESSONS,
  type TutorialLesson,
  type TutorialStep,
  type TutorialStepActionType,
  type TutorialStepHighlight,
} from './TutorialCurriculum';

const TUTORIAL_PROGRESS_KEY = 'sudam_tutorial_progress_v1';
const VALID_LESSON_IDS = new Set<string>(TUTORIAL_LESSONS.map((l) => l.id));

export interface TutorialOpponentReply { x: number; y: number; color: PlayerColor; }

export interface TutorialAttemptOutcome {
  accepted: boolean;
  feedback: string;
  stepCompleted: boolean;
  lessonCompleted: boolean;
  needsOpponentReply?: TutorialOpponentReply | null;
}

export interface TutorialEngineAdapter {
  readonly size: BoardSize;
  board: Uint8Array;
  currentTurn: PlayerColor;
  phase: string;
  playMove: (x: number, y: number) => unknown;
  pass: () => unknown;
  setCustomSetupStone?: (x: number, y: number, color: PlayerColor | 0) => void;
  reset?: () => void;
}

export interface TutorialStepAppliedResult {
  applied: boolean;
  baseStepIndex: number;
  deadStoneMask: Uint8Array;
}

type StorageHost = { window?: { localStorage?: Storage }; localStorage?: Storage };

function getSafeLocalStorage(): Storage | null {
  try {
    const host = globalThis as unknown as StorageHost;
    return host.window?.localStorage ?? host.localStorage ?? null;
  } catch {
    return null;
  }
}

export class TutorialController {
  private completedLessonIds = new Set<string>();
  private activeLesson: TutorialLesson | null = null;
  private currentStepIdx = 0;
  private showingHint = false;
  private awaitNextStep = false;
  private pendingOpponentReply: TutorialOpponentReply | null = null;

  constructor() { this.loadProgress(); }

  private loadProgress(): void {
    try {
      const raw = getSafeLocalStorage()?.getItem(TUTORIAL_PROGRESS_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return;
      for (const id of parsed) {
        if (typeof id === 'string' && VALID_LESSON_IDS.has(id)) this.completedLessonIds.add(id);
      }
    } catch { /* ignore storage restrictions or malformed JSON */ }
  }

  private saveProgress(): void {
    try {
      getSafeLocalStorage()?.setItem(TUTORIAL_PROGRESS_KEY, JSON.stringify(Array.from(this.completedLessonIds)));
    } catch { /* ignore storage quota issues */ }
  }

  public getLessons(): ReadonlyArray<TutorialLesson> { return TUTORIAL_LESSONS; }
  public getCompletedLessonIds(): ReadonlySet<string> { return this.completedLessonIds; }
  public isActive(): boolean { return this.activeLesson !== null; }
  public getCurrentLesson(): TutorialLesson | null { return this.activeLesson; }
  public getCurrentStepIndex(): number { return this.currentStepIdx; }
  public getCurrentStep(): TutorialStep | null { return this.activeLesson?.steps[this.currentStepIdx] ?? null; }
  public isAwaitingNextStep(): boolean { return this.awaitNextStep; }
  public isShowingHint(): boolean { return this.showingHint; }
  public setShowingHint(on: boolean): void { this.showingHint = on; }
  public toggleHint(): boolean { this.showingHint = !this.showingHint; return this.showingHint; }

  public resetProgress(): void {
    this.completedLessonIds.clear();
    try { getSafeLocalStorage()?.removeItem(TUTORIAL_PROGRESS_KEY); } catch { /* ignore storage errors */ }
  }

  public getPendingOpponentReply(): TutorialOpponentReply | null {
    return this.pendingOpponentReply ? { ...this.pendingOpponentReply } : null;
  }

  public consumePendingOpponentReply(): TutorialOpponentReply | null {
    const reply = this.pendingOpponentReply;
    this.pendingOpponentReply = null;
    return reply ? { ...reply } : null;
  }

  public clearPendingOpponentReply(): void { this.pendingOpponentReply = null; }

  public startLesson(lessonId: string): TutorialLesson | null {
    const found = TUTORIAL_LESSONS.find((l) => l.id === lessonId);
    if (!found) return null;
    this.activeLesson = found;
    this.currentStepIdx = 0;
    this.resetCurrentStep();
    return found;
  }

  public resetCurrentStep(): void {
    this.awaitNextStep = false;
    this.showingHint = false;
    this.pendingOpponentReply = null;
  }

  public exit(): void {
    this.activeLesson = null;
    this.currentStepIdx = 0;
    this.resetCurrentStep();
  }

  public buildGameConfigForLesson(lesson: TutorialLesson): GameConfig {
    return {
      gameType: lesson.gameType,
      omokRuleset: lesson.omokRuleset ?? 'renju',
      boardSize: lesson.boardSize,
      ruleset: 'korean',
      handicap: 0,
      komi: 0,
      superko: false,
      mode: 'local2p',
      humanColor: BLACK,
      aiDifficulty: 1,
      mainTimeSeconds: 0,
      byoyomiSeconds: 30,
      byoyomiPeriods: 0,
      blackName: '수련생 (흑)',
      whiteName: '사범 도우미 (백)',
    };
  }

  public applyStepToEngine(engine: TutorialEngineAdapter, stepIdx = this.currentStepIdx): TutorialStepAppliedResult {
    let currentMask: Uint8Array = new Uint8Array(engine.size * engine.size);
    const lesson = this.activeLesson;
    const targetStep = lesson?.steps[stepIdx];
    if (!lesson || !targetStep) return { applied: false, baseStepIndex: 0, deadStoneMask: currentMask };

    engine.reset?.();
    let baseIdx = 0;
    for (let i = stepIdx; i >= 0; i--) {
      if (lesson.steps[i].setupStones !== undefined) { baseIdx = i; break; }
    }

    for (const pt of lesson.steps[baseIdx]?.setupStones ?? []) {
      if (typeof engine.setCustomSetupStone === 'function') engine.setCustomSetupStone(pt.x, pt.y, pt.color);
      else engine.board[pt.y * engine.size + pt.x] = pt.color;
    }

    for (let i = baseIdx; i < stepIdx; i++) {
      const prev = lesson.steps[i];
      engine.currentTurn = prev.turnColor;
      if (prev.actionType === 'move' && prev.acceptedMoves?.[0]) {
        engine.playMove(prev.acceptedMoves[0].x, prev.acceptedMoves[0].y);
        if (engine.phase === 'finished') engine.phase = 'playing';
        if (prev.opponentReply) {
          engine.currentTurn = prev.opponentReply.color;
          engine.playMove(prev.opponentReply.x, prev.opponentReply.y);
          if (engine.phase === 'finished') engine.phase = 'playing';
        }
      } else if (prev.actionType === 'pass') {
        engine.pass();
        engine.pass();
      } else if (prev.actionType === 'mark_dead' && prev.targetDeadCoord) {
        engine.phase = 'scoring';
        currentMask = toggleDeadChainAt(engine.board, engine.size, currentMask, prev.targetDeadCoord.x, prev.targetDeadCoord.y);
      }
    }

    engine.currentTurn = targetStep.turnColor;
    if (targetStep.actionType === 'mark_dead' || targetStep.actionType === 'confirm_score') engine.phase = 'scoring';
    return { applied: true, baseStepIndex: baseIdx, deadStoneMask: currentMask };
  }

  public getActiveHighlights(): TutorialStepHighlight[] {
    const step = this.getCurrentStep();
    if (!step) return [];
    const seen = new Set<string>();
    const list: TutorialStepHighlight[] = [];
    const pushUnique = (h: TutorialStepHighlight): void => {
      const key = `${h.x},${h.y},${h.kind}`;
      if (seen.has(key)) return;
      seen.add(key);
      list.push({ x: h.x, y: h.y, kind: h.kind });
    };
    for (const h of step.initialHighlights ?? []) pushUnique(h);
    if (this.showingHint && step.hintCoords) {
      for (const c of step.hintCoords) pushUnique({ x: c.x, y: c.y, kind: 'target' });
    }
    return list;
  }

  private reject(feedback: string): TutorialAttemptOutcome {
    return { accepted: false, feedback, stepCompleted: false, lessonCompleted: false };
  }

  private guardStep(expected: TutorialStepActionType, fallback: string): TutorialStep | TutorialAttemptOutcome {
    const step = this.getCurrentStep();
    if (!this.activeLesson || !step) return this.reject('활성화된 튜토리얼이 없습니다.');
    if (this.awaitNextStep) return this.reject('단계 완료! 아래 [다음 단계 →] 버튼을 눌러 계속 진행하세요.');
    if (step.actionType !== expected) return this.reject(step.wrongMoveFeedback || fallback);
    return step;
  }

  public evaluateMoveAttempt(x: number, y: number): TutorialAttemptOutcome {
    const res = this.guardStep('move', '지금은 착수 단계가 아닙니다.');
    if ('accepted' in res) return res;
    if (!res.acceptedMoves?.some((m) => m.x === x && m.y === y)) return this.reject(res.wrongMoveFeedback);
    return this.completeCurrentStep(res);
  }

  public evaluatePassAttempt(): TutorialAttemptOutcome {
    const res = this.guardStep('pass', '이 단계에서는 한수쉼을 사용하지 않습니다.');
    return 'accepted' in res ? res : this.completeCurrentStep(res);
  }

  public evaluateDeadStoneAttempt(x: number, y: number): TutorialAttemptOutcome {
    const res = this.guardStep('mark_dead', '사석 지정 단계가 아닙니다.');
    if ('accepted' in res) return res;
    if (!res.targetDeadCoord || res.targetDeadCoord.x !== x || res.targetDeadCoord.y !== y) {
      return this.reject(res.wrongMoveFeedback);
    }
    return this.completeCurrentStep(res);
  }

  public evaluateConfirmScoreAttempt(): TutorialAttemptOutcome {
    const res = this.guardStep('confirm_score', '계가 확정 단계가 아닙니다.');
    return 'accepted' in res ? res : this.completeCurrentStep(res);
  }

  private completeCurrentStep(step: TutorialStep): TutorialAttemptOutcome {
    this.showingHint = false;
    const isLast = this.activeLesson ? this.currentStepIdx >= this.activeLesson.steps.length - 1 : true;
    this.awaitNextStep = true;
    this.pendingOpponentReply = step.opponentReply ? { ...step.opponentReply } : null;
    if (isLast && this.activeLesson) {
      this.completedLessonIds.add(this.activeLesson.id);
      this.saveProgress();
    }
    return {
      accepted: true,
      feedback: step.successFeedback,
      stepCompleted: true,
      lessonCompleted: isLast,
      needsOpponentReply: this.getPendingOpponentReply(),
    };
  }

  public advanceToNextStep(): { hasNextStep: boolean; nextLesson: TutorialLesson | null } {
    if (!this.activeLesson) return { hasNextStep: false, nextLesson: null };
    this.resetCurrentStep();
    if (this.currentStepIdx + 1 < this.activeLesson.steps.length) {
      this.currentStepIdx += 1;
      return { hasNextStep: true, nextLesson: null };
    }
    const nextLesson = TUTORIAL_LESSONS.find((l) => l.number === this.activeLesson!.number + 1) ?? null;
    return { hasNextStep: false, nextLesson };
  }
}

export { BLACK, WHITE, EMPTY };
export type { Coord };
