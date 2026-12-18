import type { TutorialLesson } from '../../tutorial/TutorialCurriculum';
import { AppStore } from '../../app/AppStore';
import { EventBus } from '../../app/EventBus';
import { AppActions, AppEvents, TutorialSlice } from '../../app/types';
import {
  clearNode,
  createDisposableGroup,
  delegate,
  el,
  ModalStackManager,
  on,
  setHidden,
} from '../dom';

export interface TutorialOverlayOptions {
  store: AppStore;
  events: EventBus<AppEvents>;
  actions: AppActions;
  modals: ModalStackManager;
}

export class TutorialOverlay {
  public readonly modalEl: HTMLElement;
  public readonly coachEl: HTMLElement;

  private readonly store: AppStore;
  private readonly actions: AppActions;
  private readonly modals: ModalStackManager;
  private readonly disposables = createDisposableGroup();

  private readonly progressSummaryEl: HTMLElement;
  private readonly lessonGridEl: HTMLElement;

  private readonly coachTitleEl: HTMLElement;
  private readonly coachStepEl: HTMLElement;
  private readonly coachTextEl: HTMLElement;
  private readonly coachFeedbackEl: HTMLElement;
  private readonly coachHintEl: HTMLElement;
  private readonly coachNextBtn: HTMLButtonElement;

  constructor(options: TutorialOverlayOptions) {
    this.store = options.store;
    this.actions = options.actions;
    this.modals = options.modals;

    this.progressSummaryEl = el('div', {
      id: 'tutorial-progress-summary',
      className: 'modal-subline',
      text: '완료한 학습: 0 / 9',
    });
    this.lessonGridEl = el('div', {
      id: 'tutorial-lesson-grid',
      className: 'tutorial-lesson-grid',
    });
    const closeBtn = el('button', {
      id: 'btn-close-tutorial',
      type: 'button',
      className: 'btn btn-sm',
      text: '닫기',
    });
    const modalCard = el(
      'div',
      { className: 'modal-card modal-wide modal-tutorial-card' },
      el(
        'div',
        { className: 'modal-header' },
        el('div', {}, el('h2', { text: '초보자 입문 튜토리얼 & 실전 학습' }), this.progressSummaryEl),
        closeBtn
      ),
      this.lessonGridEl
    );
    this.modalEl = el('div', { id: 'modal-tutorial', className: 'modal-backdrop hidden' }, modalCard);

    this.coachTitleEl = el('h4', { id: 'tut-coach-title', className: 'tut-coach-title', text: '단수와 따내기' });
    this.coachStepEl = el('span', { id: 'tut-coach-step', className: 'tut-coach-step', text: '1 / 3단계' });
    this.coachTextEl = el('p', { id: 'tut-coach-text', className: 'tut-coach-text' });
    this.coachFeedbackEl = el('div', { id: 'tut-coach-feedback', className: 'tut-coach-feedback hidden' });
    this.coachHintEl = el('div', { id: 'tut-coach-hint', className: 'tut-coach-hint hidden' });
    this.coachNextBtn = el('button', { id: 'btn-tut-next', type: 'button', className: 'btn btn-sm btn-gold hidden', text: '다음 단계 ▶' });

    const hintBtn = el('button', { id: 'btn-tut-hint', type: 'button', className: 'btn btn-sm', text: '힌트 보기' });
    const retryBtn = el('button', { id: 'btn-tut-retry', type: 'button', className: 'btn btn-sm', text: '단계 초기화' });
    const exitBtn = el('button', { id: 'btn-tut-exit', type: 'button', className: 'btn btn-sm btn-danger', text: '학습 종료' });

    this.coachEl = el(
      'div',
      { id: 'tutorial-coach-panel', className: 'tutorial-coach-panel interactive hidden' },
      el(
        'div',
        { className: 'tut-coach-header' },
        el('div', {}, el('div', { className: 'tut-coach-badge', text: '초보자 입문 튜토리얼' }), this.coachTitleEl),
        this.coachStepEl
      ),
      this.coachTextEl,
      this.coachFeedbackEl,
      this.coachHintEl,
      el('div', { className: 'tut-coach-actions' }, hintBtn, retryBtn, this.coachNextBtn, exitBtn)
    );

    this.disposables.add(
      this.modals.register('tutorial', this.modalEl, {
        dialogEl: modalCard,
        ariaLabel: '초보자 입문 튜토리얼',
        dismissOnBackdrop: true,
        dismissOnEscape: true,
      })
    );
    this.disposables.add(on(closeBtn, 'click', () => this.closeModal()));
    this.disposables.add(on(hintBtn, 'click', () => this.actions.toggleTutorialHint()));
    this.disposables.add(on(retryBtn, 'click', () => this.actions.retryTutorialStep()));
    this.disposables.add(on(this.coachNextBtn, 'click', () => this.actions.tutorialNextStep()));
    this.disposables.add(on(exitBtn, 'click', () => this.actions.exitTutorial()));

    this.disposables.add(
      delegate<HTMLButtonElement>(this.lessonGridEl, 'click', '[data-tut-lesson]', (btn) => {
        const id = btn.dataset.tutLesson;
        if (!id) return;
        this.closeModal();
        this.actions.startTutorialLesson(id);
      })
    );

    this.disposables.add(this.store.subscribe('tutorial', (tut) => this.syncFromState(tut)));
    this.disposables.add(options.events.on('openTutorialModal', () => this.openModal()));
    this.disposables.add(options.events.on('closeTutorialModal', () => this.closeModal()));
    this.syncFromState(this.store.select('tutorial'));
  }

  private renderLessons(lessons: ReadonlyArray<TutorialLesson>, completedIds: ReadonlyArray<string>): void {
    const completed = new Set(completedIds);
    this.progressSummaryEl.textContent = `완료한 학습: ${completed.size} / ${lessons.length}`;
    const basics = lessons.filter(
      (l) => l.category === '기초' || l.category === '규칙' || l.category === '종국 · 계가'
    );
    const tactics = lessons.filter(
      (l) => l.category !== '기초' && l.category !== '규칙' && l.category !== '종국 · 계가'
    );

    const buildGroup = (heading: string, list: TutorialLesson[]) => {
      const row = el('div', { className: 'tutorial-cards-row' });
      for (const lesson of list) {
        const done = completed.has(lesson.id);
        const badge = lesson.gameType === 'omok' ? '오목 렌주' : `${lesson.boardSize}줄 바둑`;
        row.appendChild(
          el(
            'button',
            {
              type: 'button',
              className: `tutorial-lesson-card${done ? ' completed' : ''}`,
              dataset: { tutLesson: lesson.id },
            },
            el(
              'div',
              { className: 'tut-card-top' },
              el('span', { className: 'tut-card-badge', text: `${badge} · ${lesson.steps.length}단계` }),
              el('span', { className: 'tut-card-status', text: done ? '✓ 완료' : '학습하기 ▶' })
            ),
            el('div', { className: 'tut-card-title', text: lesson.title }),
            el('div', { className: 'tut-card-desc', text: lesson.subtitle })
          )
        );
      }
      return el('div', { className: 'tutorial-group' }, el('div', { className: 'tutorial-group-title', text: heading }), row);
    };

    clearNode(this.lessonGridEl);
    this.lessonGridEl.appendChild(buildGroup('바둑 기초 · 규칙 · 계가 입문', basics));
    this.lessonGridEl.appendChild(buildGroup('사활·맥점 & 오목 렌주룰', tactics));
  }

  private syncFromState(tut: TutorialSlice): void {
    if (this.modals.isOpen('tutorial') || this.lessonGridEl.children.length === 0) {
      this.renderLessons(tut.lessons, tut.completedIds);
    }

    if (!tut.active || !tut.currentLesson || !tut.currentStep) {
      setHidden(this.coachEl, true);
      return;
    }

    setHidden(this.coachEl, false);
    this.coachTitleEl.textContent = tut.currentLesson.title;
    this.coachStepEl.textContent = `${tut.stepIndex + 1} / ${tut.totalSteps}단계`;
    this.coachTextEl.textContent = tut.currentStep.instruction;

    if (tut.feedback) {
      this.coachFeedbackEl.textContent = tut.feedback;
      setHidden(this.coachFeedbackEl, false);
      this.coachFeedbackEl.classList.toggle('error', tut.isErrorFeedback);
    } else {
      setHidden(this.coachFeedbackEl, true);
    }

    if (tut.hintVisible && tut.currentStep.hintText) {
      this.coachHintEl.textContent = `💡 힌트: ${tut.currentStep.hintText}`;
      setHidden(this.coachHintEl, false);
    } else {
      setHidden(this.coachHintEl, true);
    }

    setHidden(this.coachNextBtn, !tut.awaitingNext);
    this.coachNextBtn.textContent = tut.isFinalStep ? '과정 완료하기 ✓' : '다음 단계 ▶';
  }

  public openModal(): void {
    const tut = this.store.select('tutorial');
    this.renderLessons(tut.lessons, tut.completedIds);
    this.modals.open('tutorial');
  }

  public closeModal(): void {
    this.modals.close('tutorial');
  }

  public dispose(): void {
    this.disposables.dispose();
  }
}
