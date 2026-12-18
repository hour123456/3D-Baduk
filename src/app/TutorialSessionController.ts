import type { AcousticStoneAudioEngine } from '../audio/AcousticStoneAudioEngine';
import type { SceneFacade } from '../scene/SceneFacade';
import type { TutorialController } from '../tutorial/TutorialController';
import { EMPTY, type BoardEngine, type GameConfig, type PlayerColor } from '../rules/types';
import { buildScoreGameResult, calculateScore, toggleDeadChainAt } from '../rules/scoring';
import type { AppStore } from './AppStore';
import type { EventBus } from './EventBus';
import type { AppEvents } from './types';

export interface TutorialSessionHost {
  getEngine(): BoardEngine;
  setEngine(engine: BoardEngine): void;
  createEngine(cfg: GameConfig): BoardEngine;
  getDeadStoneMask(): Uint8Array;
  setDeadStoneMask(mask: Uint8Array): void;
  clearTransientGameState(): void;
  applyMoveToScene(
    x: number, y: number, color: PlayerColor,
    captured: ReadonlyArray<{ x: number; y: number }>, adjacentCount: number
  ): void;
  refreshForbiddenOverlay(): void;
  refreshScoringPreview(): void;
  pickPreferredCameraPreset(cfg: GameConfig): void;
  syncGameUI(): void;
  cancelOnlineForLocal(): void;
  startDefaultAIGame(): void;
}

/** Lazy-loads `TutorialController` & `TutorialCurriculum` on first open; generation-guards reply timer. */
export class TutorialSessionController {
  private controller: TutorialController | null = null;
  private loadPromise: Promise<TutorialController> | null = null;
  private replyTimer: ReturnType<typeof setTimeout> | null = null;
  private stepGeneration = 0;
  private disposed = false;

  constructor(
    private readonly store: AppStore,
    private readonly events: EventBus<AppEvents>,
    private readonly scene: SceneFacade,
    private readonly audio: AcousticStoneAudioEngine,
    private readonly host: TutorialSessionHost
  ) {}

  public isActive(): boolean { return this.controller?.isActive() ?? false; }
  public isAwaitingNextStep(): boolean { return this.controller?.isAwaitingNextStep() ?? false; }

  private ensureLoaded(): Promise<TutorialController> {
    if (this.controller) return Promise.resolve(this.controller);
    if (!this.loadPromise) {
      this.loadPromise = Promise.all([
        import('../tutorial/TutorialController'),
        import('../tutorial/TutorialCurriculum'),
      ]).then(([ctrlMod]) => {
        const ctrl = new ctrlMod.TutorialController();
        this.controller = ctrl;
        if (!this.disposed) {
          this.store.patchSlice('tutorial', {
            lessons: ctrl.getLessons(),
            completedIds: Array.from(ctrl.getCompletedLessonIds()),
          });
        }
        return ctrl;
      });
    }
    return this.loadPromise;
  }

  public async openModal(): Promise<void> {
    const ctrl = await this.ensureLoaded();
    if (this.disposed) return;
    this.store.patchSlice('tutorial', {
      lessons: ctrl.getLessons(),
      completedIds: Array.from(ctrl.getCompletedLessonIds()),
    });
    this.events.emit('openTutorialModal');
  }

  public async startLesson(lessonId: string): Promise<void> {
    const ctrl = await this.ensureLoaded();
    if (this.disposed) return;
    this.cancelPendingReply();
    this.host.cancelOnlineForLocal();
    this.host.clearTransientGameState();
    if (!ctrl.startLesson(lessonId)) return;
    this.events.emit('gameStartedCloseModals');
    this.events.emit('closeTutorialModal');
    this.loadCurrentStep();
  }

  public loadCurrentStep(): void {
    const ctrl = this.controller;
    const lesson = ctrl?.getCurrentLesson();
    const step = ctrl?.getCurrentStep();
    if (!ctrl || !lesson || !step || this.disposed) return;

    this.cancelPendingReply();
    ctrl.resetCurrentStep();
    const cfg = ctrl.buildGameConfigForLesson(lesson);
    const engine = this.host.createEngine(cfg);
    const applied = ctrl.applyStepToEngine(engine);
    this.host.setEngine(engine);
    this.host.setDeadStoneMask(applied.deadStoneMask);
    this.host.clearTransientGameState();

    this.scene.setBoardSize(cfg.boardSize);
    this.scene.stoneAnimator.syncBoardSnapshot(engine.board, cfg.boardSize, engine.captures);
    this.scene.updateMarkers(null, null, engine.koPoint);
    this.scene.clearMoveNumbers();
    this.scene.renderOmokWinningLine(null);
    this.host.refreshForbiddenOverlay();

    if (engine.phase === 'scoring') {
      this.store.patchSlice('game', {
        scoring: { active: true, breakdown: null, onlineAgreement: null, humanColor: null },
      });
      this.host.refreshScoringPreview();
    } else {
      this.scene.stoneAnimator.updateDeadMaskVisuals(null);
      this.scene.clearTerritoryMarkers();
    }

    this.host.pickPreferredCameraPreset(cfg);
    this.host.syncGameUI();
    this.refreshCoach(null, false);
  }

  public handleBoardClick(x: number, y: number): void {
    const ctrl = this.controller;
    const step = ctrl?.getCurrentStep();
    if (!ctrl || !step) return;
    const engine = this.host.getEngine();

    if (step.actionType === 'mark_dead') {
      const outcome = ctrl.evaluateDeadStoneAttempt(x, y);
      if (!outcome.accepted) {
        this.refreshCoach(outcome.feedback, true);
        this.events.emit('toast', { message: outcome.feedback, isError: true });
        return;
      }
      this.host.setDeadStoneMask(toggleDeadChainAt(engine.board, engine.size, this.host.getDeadStoneMask(), x, y));
      this.audio.playStonePickup('right', true);
      this.audio.playCeremonialChime('start');
      this.host.refreshScoringPreview();
      this.refreshCoach(outcome.feedback, false);
      return;
    }

    const outcome = ctrl.evaluateMoveAttempt(x, y);
    if (!outcome.accepted) {
      const illegal = engine.validateMove(x, y, engine.currentTurn);
      const msg = !illegal.valid && illegal.reason && illegal.reason !== 'OCCUPIED'
        ? engine.getIllegalReasonKorean(illegal.reason) : outcome.feedback;
      this.events.emit('toast', { message: msg, isError: true });
      this.refreshCoach(outcome.feedback, true);
      return;
    }

    engine.currentTurn = step.turnColor;
    const moveRes = engine.playMove(x, y);
    if (moveRes.valid && moveRes.record) {
      this.scene.clearHover();
      this.host.applyMoveToScene(x, y, moveRes.record.color, moveRes.capturedCoords ?? [], moveRes.adjacentTotalCount ?? 0);
      if (engine.phase === 'finished' && engine.result?.winningLine) {
        this.scene.renderOmokWinningLine(engine.result.winningLine);
        engine.phase = 'playing';
      }
    }

    const reply = ctrl.consumePendingOpponentReply();
    if (reply) {
      const gen = this.stepGeneration;
      this.replyTimer = setTimeout(() => {
        this.replyTimer = null;
        if (this.disposed || gen !== this.stepGeneration || !ctrl.isActive()) return;
        const cur = this.host.getEngine();
        cur.currentTurn = reply.color;
        const rep = cur.playMove(reply.x, reply.y);
        if (rep.valid && rep.record) {
          this.host.applyMoveToScene(reply.x, reply.y, rep.record.color, rep.capturedCoords ?? [], rep.adjacentTotalCount ?? 0);
          this.host.syncGameUI();
        }
      }, 420);
    }

    this.audio.playCeremonialChime('start');
    this.host.syncGameUI();
    this.refreshCoach(outcome.feedback, false);
  }

  public handlePass(): void {
    const ctrl = this.controller;
    if (!ctrl) return;
    const outcome = ctrl.evaluatePassAttempt();
    if (!outcome.accepted) {
      this.refreshCoach(outcome.feedback, true);
      this.events.emit('toast', { message: outcome.feedback, isError: true });
      return;
    }
    const engine = this.host.getEngine();
    engine.pass();
    engine.pass();
    this.host.setDeadStoneMask(new Uint8Array(engine.size * engine.size));
    this.scene.updateMarkers(null, null, null);
    this.store.patchSlice('game', {
      scoring: { active: true, breakdown: null, onlineAgreement: null, humanColor: null },
    });
    this.host.refreshScoringPreview();
    this.host.syncGameUI();
    this.audio.playCeremonialChime('start');
    this.refreshCoach(outcome.feedback, false);
  }

  public handleConfirmScore(): void {
    const ctrl = this.controller;
    if (!ctrl) return;
    const outcome = ctrl.evaluateConfirmScoreAttempt();
    if (!outcome.accepted) {
      this.refreshCoach(outcome.feedback, true);
      this.events.emit('toast', { message: outcome.feedback, isError: true });
      return;
    }
    const engine = this.host.getEngine();
    const res = buildScoreGameResult(calculateScore({
      board: engine.board, size: engine.size, ruleset: engine.config.ruleset,
      komi: engine.config.komi, captures: engine.captures, deadStoneMask: this.host.getDeadStoneMask(),
    }));
    this.audio.playWinCelebrationChime();
    this.refreshCoach(`${outcome.feedback} (최종 결과: ${res.summaryText})`, false);
  }

  public toggleHint(): void {
    if (!this.controller) return;
    this.controller.toggleHint();
    this.refreshCoach(null, false);
  }

  public advanceStep(): void {
    const ctrl = this.controller;
    if (!ctrl) return;
    const res = ctrl.advanceToNextStep();
    if (res.hasNextStep) { this.loadCurrentStep(); return; }
    if (res.nextLesson) {
      this.events.emit('toast', { message: '과정을 완료했습니다! 다음 과정으로 이어집니다.' });
      void this.startLesson(res.nextLesson.id);
      return;
    }
    this.exit(true);
    this.events.emit('toast', { message: '축하합니다! 전 입문 과정을 모두 수료하셨습니다!' });
    void this.openModal();
  }

  public exit(silent: boolean): void {
    this.cancelPendingReply();
    const ctrl = this.controller;
    if (!ctrl?.isActive()) return;
    ctrl.exit();
    this.scene.clearTutorialTargets();
    this.store.patchSlice('tutorial', {
      active: false, currentLesson: null, currentStep: null, stepIndex: 0, totalSteps: 0,
      feedback: null, isErrorFeedback: false, hintVisible: false, awaitingNext: false,
      isFinalStep: false, completedIds: Array.from(ctrl.getCompletedLessonIds()),
    });
    if (!silent) {
      this.host.startDefaultAIGame();
      this.events.emit('toast', { message: '입문 튜토리얼을 종료했습니다.' });
    }
  }

  public isHoverValidAt(x: number, y: number): { handled: boolean; valid: boolean; status?: string } {
    const ctrl = this.controller;
    if (!ctrl?.isActive()) return { handled: false, valid: false };
    if (ctrl.isAwaitingNextStep()) return { handled: true, valid: false, status: '다음 단계 진행 대기' };
    const step = ctrl.getCurrentStep();
    if (step?.actionType === 'mark_dead') {
      const hasStone = this.host.getEngine().getStone(x, y) !== EMPTY;
      return { handled: true, valid: hasStone, status: hasStone ? '클릭하여 사석 지정' : undefined };
    }
    return step?.actionType !== 'move' ? { handled: true, valid: false } : { handled: false, valid: true };
  }

  private refreshCoach(feedback: string | null, isError: boolean): void {
    const ctrl = this.controller;
    const lesson = ctrl?.getCurrentLesson();
    const step = ctrl?.getCurrentStep();
    if (!ctrl || !lesson || !step) return;
    const awaitingNext = ctrl.isAwaitingNextStep();
    const stepIdx = ctrl.getCurrentStepIndex();
    this.scene.renderTutorialTargets(awaitingNext ? [] : ctrl.getActiveHighlights());
    this.store.patchSlice('tutorial', {
      active: true, lessons: ctrl.getLessons(), completedIds: Array.from(ctrl.getCompletedLessonIds()),
      currentLesson: lesson, currentStep: step, stepIndex: stepIdx, totalSteps: lesson.steps.length,
      feedback, isErrorFeedback: isError, hintVisible: ctrl.isShowingHint(), awaitingNext,
      isFinalStep: stepIdx >= lesson.steps.length - 1,
    });
  }

  private cancelPendingReply(): void {
    this.stepGeneration += 1;
    if (this.replyTimer !== null) { clearTimeout(this.replyTimer); this.replyTimer = null; }
  }

  public dispose(): void { this.disposed = true; this.cancelPendingReply(); }
}
