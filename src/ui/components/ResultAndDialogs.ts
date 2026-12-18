import { GameConfig, GameResult } from '../../rules/types';
import { AdminBanEntry, OnlineSessionRole } from '../../online/types';
import { formatBanDurationRemaining } from '../../online/crypto/adminVerifier';
import { AppStore } from '../../app/AppStore';
import { EventBus } from '../../app/EventBus';
import { AppActions, AppEvents } from '../../app/types';
import {
  clearNode, createDisposableGroup, el, ModalStackManager, on, prefersReducedMotion, setHidden,
} from '../dom';

export interface ConfirmDialogOptions {
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  onConfirm: () => void;
  onCancel?: () => void;
}

export interface ResultAndDialogsOptions {
  store: AppStore;
  events: EventBus<AppEvents>;
  actions: AppActions;
  modals: ModalStackManager;
  onToast: (msg: string, isError?: boolean) => void;
}

const MAX_TOASTS = 3;

export class ResultAndDialogs {
  public readonly resultModalEl: HTMLElement;
  public readonly nicknameModalEl: HTMLElement;
  public readonly banModalEl: HTMLElement;
  public readonly confirmModalEl: HTMLElement;
  public readonly toastContainerEl: HTMLElement;

  private readonly store: AppStore;
  private readonly actions: AppActions;
  private readonly modals: ModalStackManager;
  private readonly onToast: (msg: string, isError?: boolean) => void;
  private readonly disposables = createDisposableGroup();

  private readonly resultBodyEl: HTMLElement;
  private readonly rematchBtnEl: HTMLButtonElement;
  private readonly nickInputEl: HTMLInputElement;
  private readonly banBodyEl: HTMLElement;
  private readonly confirmTitleEl: HTMLElement;
  private readonly confirmDescEl: HTMLElement;
  private readonly confirmOkBtnEl: HTMLButtonElement;
  private readonly confirmCancelBtnEl: HTMLButtonElement;

  private confirmHandler: (() => void) | null = null;
  private confirmCancelHandler: (() => void) | null = null;
  private readonly toastTimers = new Set<number>();

  constructor(options: ResultAndDialogsOptions) {
    this.store = options.store; this.actions = options.actions;
    this.modals = options.modals; this.onToast = options.onToast;

    this.resultBodyEl = el('div', { id: 'result-modal-body' });
    this.rematchBtnEl = el('button', {
      id: 'btn-res-rematch', type: 'button', className: 'btn btn-gold hidden',
      text: '온라인 재대국 신청', on: { click: () => this.actions.requestOnlineRematch() },
    });
    const resCard = el('div', { className: 'modal-card' },
      el('div', { className: 'modal-header' }, el('h2', { text: '대국 결과서' }), el('button', { id: 'btn-close-result', type: 'button', className: 'btn btn-sm', text: '닫기', on: { click: () => this.closeResult() } })),
      this.resultBodyEl,
      el('div', { className: 'modal-footer' },
        el('button', { id: 'btn-res-review', type: 'button', className: 'btn', text: '기보 복기하기', on: { click: () => { this.closeResult(); this.actions.enterReview(); } } }),
        el('button', { id: 'btn-res-sgf', type: 'button', className: 'btn', text: 'SGF 기보 저장', on: { click: () => this.actions.saveSgf() } }),
        this.rematchBtnEl,
        el('button', { id: 'btn-res-new', type: 'button', className: 'btn btn-gold', text: '새 대국 시작', on: { click: () => { this.closeResult(); options.events.emit('openSetup', {}); } } }))
    );
    this.resultModalEl = el('div', { id: 'modal-result', className: 'modal-backdrop hidden' }, resCard);

    this.nickInputEl = el('input', { id: 'inp-modal-nick', type: 'text', className: 'text-input', maxLength: 14, value: this.store.select('profile').nickname });
    const nickCard = el('div', { className: 'modal-card modal-compact' },
      el('div', { className: 'modal-header' }, el('h2', { text: '내 닉네임 설정' }), el('button', { id: 'btn-close-nick', type: 'button', className: 'btn btn-sm', text: '닫기', on: { click: () => this.closeNicknameModal() } })),
      el('div', { className: 'form-section' },
        el('label', { className: 'form-label', htmlFor: 'inp-modal-nick', text: '표시할 대국자 닉네임 (1~14자)' }),
        el('div', { className: 'pw-modal-actions' }, this.nickInputEl, el('button', { id: 'btn-modal-nick-random', type: 'button', className: 'btn', text: '랜덤 추천', on: { click: () => { this.nickInputEl.value = this.actions.generateRandomNickname(); } } }))),
      el('div', { className: 'modal-footer' },
        el('button', { id: 'btn-cancel-nick', type: 'button', className: 'btn', text: '취소', on: { click: () => this.closeNicknameModal() } }),
        el('button', { id: 'btn-save-nick', type: 'button', className: 'btn btn-gold', text: '닉네임 저장', on: { click: () => this.commitNickname() } }))
    );
    this.nicknameModalEl = el('div', { id: 'modal-nickname', className: 'modal-backdrop hidden' }, nickCard);

    this.banBodyEl = el('div', { id: 'ban-notice-body', className: 'ban-notice-body' });
    const banCard = el('div', { className: 'modal-card modal-ban-card' },
      el('div', { className: 'modal-header' }, el('h2', { text: '온라인 서비스 이용 제한 안내' })),
      this.banBodyEl,
      el('div', { className: 'modal-footer' }, el('button', { id: 'btn-close-ban-modal', type: 'button', className: 'btn btn-gold', text: '확인', on: { click: () => this.closeBanNotice() } }))
    );
    this.banModalEl = el('div', { id: 'modal-ban-notice', className: 'modal-backdrop hidden' }, banCard);

    this.confirmTitleEl = el('h2', { id: 'confirm-modal-title', text: '확인' });
    this.confirmDescEl = el('p', { id: 'confirm-modal-desc', className: 'confirm-dialog-msg' });
    this.confirmCancelBtnEl = el('button', { id: 'btn-confirm-cancel', type: 'button', className: 'btn', text: '취소', on: { click: () => this.closeConfirm() } });
    this.confirmOkBtnEl = el('button', {
      id: 'btn-confirm-ok', type: 'button', className: 'btn btn-danger', text: '확인',
      on: { click: () => { const fn = this.confirmHandler; this.confirmHandler = null; this.confirmCancelHandler = null; this.modals.close('confirm', true); fn?.(); } },
    });
    const confirmCard = el('div', { className: 'modal-card modal-confirm-card' },
      el('div', { className: 'modal-header' }, this.confirmTitleEl, el('button', { id: 'btn-close-confirm', type: 'button', className: 'btn btn-sm', text: '닫기', on: { click: () => this.closeConfirm() } })),
      this.confirmDescEl,
      el('div', { className: 'modal-footer' }, this.confirmCancelBtnEl, this.confirmOkBtnEl)
    );
    this.confirmModalEl = el('div', { id: 'modal-confirm', className: 'modal-backdrop hidden' }, confirmCard);
    this.toastContainerEl = el('div', { id: 'toast-container', className: 'toast-container', attrs: { 'aria-live': 'polite' } });

    this.disposables.add(this.modals.register('result', this.resultModalEl, { dialogEl: resCard, ariaLabel: '대국 결과서', dismissOnBackdrop: true, dismissOnEscape: true }));
    this.disposables.add(this.modals.register('nickname', this.nicknameModalEl, { dialogEl: nickCard, ariaLabel: '내 닉네임 설정', dismissOnBackdrop: true, dismissOnEscape: true, initialFocusEl: () => this.nickInputEl }));
    this.disposables.add(this.modals.register('ban-notice', this.banModalEl, { dialogEl: banCard, ariaLabel: '이용 제한 안내', dismissOnBackdrop: false, dismissOnEscape: true }));
    this.disposables.add(this.modals.register('confirm', this.confirmModalEl, {
      dialogEl: confirmCard, ariaLabel: '확인 대화상자', dismissOnBackdrop: true, dismissOnEscape: true,
      initialFocusEl: () => this.confirmCancelBtnEl,
      onClose: () => { const cancel = this.confirmCancelHandler; this.confirmHandler = null; this.confirmCancelHandler = null; cancel?.(); },
    }));
    this.disposables.add(on(this.nickInputEl, 'keydown', (ev) => { if (ev.key === 'Enter') this.commitNickname(); }));
    this.disposables.add(options.events.on('showResultModal', (p) => this.showResult(p.result, p.config, p.sessionRole)));
    this.disposables.add(options.events.on('closeResultModal', () => this.closeResult()));
    this.disposables.add(options.events.on('gameStartedCloseModals', () => this.closeResult()));
    this.disposables.add(options.events.on('setRematchPending', () => this.setRematchButtonPending()));
    this.disposables.add(options.events.on('resetRematchButton', () => this.resetRematchButton()));
    this.disposables.add(options.events.on('showBanNotice', (ban) => this.showBanNotice(ban)));
    this.disposables.add(options.events.on('toast', (p) => this.showToast(p.message, p.isError)));
    this.disposables.add(this.store.subscribe('online', (o) => { if (o.rematchPending) this.setRematchButtonPending(); }));
    this.disposables.add(() => { for (const t of this.toastTimers) window.clearTimeout(t); this.toastTimers.clear(); });
  }

  private commitNickname(): void {
    const saved = this.actions.saveNickname(this.nickInputEl.value);
    this.nickInputEl.value = saved; this.closeNicknameModal();
    this.onToast(`닉네임이 '${saved}'(으)로 설정되었습니다.`);
  }
  private scoreRow(label: string, b: string, w: string, total = false): HTMLElement {
    return el('tr', total ? { className: 'total-row' } : undefined, el('td', { text: label }), el('td', { text: b }), el('td', { text: w }));
  }
  public showResult(result: GameResult, config: GameConfig, sessionRole?: OnlineSessionRole): void {
    const role = sessionRole ?? this.store.select('online').sessionRole;
    const isOmok = config.gameType === 'omok';
    const sb = result.scoreBreakdown;
    const ruleName = isOmok ? ((config.omokRuleset ?? 'renju') === 'renju' ? '오목 렌주룰' : '오목 자유룰')
      : config.ruleset === 'korean' ? '한국식 계가 (집 + 사석)' : '중국식 계가 (생존돌 + 집 면적)';
    clearNode(this.resultBodyEl);
    this.resultBodyEl.appendChild(el('div', { className: 'result-headline' },
      el('span', { className: 'winner-badge', text: `대국 종료${isOmok ? ` · ${ruleName}` : ''}` }),
      el('h3', { text: result.summaryText })));
    if (!isOmok && sb) {
      const rows = sb.ruleset === 'korean'
        ? [this.scoreRow('영역 (집)', `${sb.blackTerritory}집`, `${sb.whiteTerritory}집`), this.scoreRow('대국 중 따낸 사석', `${sb.blackCapturesDuringPlay}개`, `${sb.whiteCapturesDuringPlay}개`), this.scoreRow('종국 시 사석 수거', `+${sb.deadWhiteStones}개`, `+${sb.deadBlackStones}개`), this.scoreRow('덤 (Komi)', '—', `+${sb.komi}집`), this.scoreRow('최종 합계', `${sb.blackTotal}집`, `${sb.whiteTotal}집`, true)]
        : [this.scoreRow('반상 위 살아있는 돌', `${sb.blackAliveStones}개`, `${sb.whiteAliveStones}개`), this.scoreRow('둘러싼 빈 집', `${sb.blackTerritory}집`, `${sb.whiteTerritory}집`), this.scoreRow('덤 (Komi)', '—', `+${sb.komi}집`), this.scoreRow('최종 면적 합계', `${sb.blackTotal}점`, `${sb.whiteTotal}점`, true)];
      this.resultBodyEl.appendChild(el('table', { className: 'score-table' },
        el('thead', {}, el('tr', {}, el('th', { text: `항목 (${ruleName})` }), el('th', { text: `흑 (${config.blackName || '흑'})` }), el('th', { text: `백 (${config.whiteName || '백'})` }))),
        el('tbody', {}, ...rows)));
    }
    setHidden(this.rematchBtnEl, config.mode !== 'online' || role === 'spectator' || role === 'admin_stealth');
    this.resetRematchButton();
    this.modals.open('result');
  }
  public openLastResult(): void {
    const g = this.store.select('game');
    if (g.lastResult) this.showResult(g.lastResult, g.config, this.store.select('online').sessionRole);
    else this.modals.open('result');
  }
  public closeResult(): void { this.modals.close('result'); }
  public setRematchButtonPending(): void { this.rematchBtnEl.disabled = true; this.rematchBtnEl.textContent = '상대방 수락 대기 중...'; }
  public resetRematchButton(): void { this.rematchBtnEl.disabled = false; this.rematchBtnEl.textContent = '온라인 재대국 신청'; }
  public openNicknameModal(): void {
    this.nickInputEl.value = this.store.select('profile').nickname;
    this.modals.open('nickname', this.nickInputEl);
    queueMicrotask(() => this.nickInputEl.select());
  }
  public closeNicknameModal(): void { this.modals.close('nickname'); }
  public showBanNotice(ban: AdminBanEntry): void {
    const target = ban.targetType === 'both' ? '계정 + 접속 IP 동시 차단' : ban.targetType === 'ip' ? '접속 IP 차단' : '계정 ID 차단';
    clearNode(this.banBodyEl);
    this.banBodyEl.append(
      el('div', { className: 'ban-alert-badge', text: '🚫 온라인 멀티플레이 접근이 제한되었습니다' }),
      el('div', { className: 'ban-info-grid' },
        el('div', {}, el('span', { text: '제한 구분' }), el('strong', { text: target })),
        el('div', {}, el('span', { text: '대상 닉네임' }), el('strong', { text: ban.targetNickname || '알 수 없음' })),
        el('div', {}, el('span', { text: '남은 기간' }), el('strong', { className: 'ban-duration', text: formatBanDurationRemaining(ban.expiresAt) })),
        el('div', {}, el('span', { text: '사유' }), el('strong', { text: ban.reason || '관리자 정책 위반' }))),
      el('p', { className: 'ban-help-note', text: '오프라인 AI 대국 및 입문 튜토리얼은 계속 이용하실 수 있습니다.' })
    );
    this.modals.open('ban-notice');
  }
  public closeBanNotice(): void { this.modals.close('ban-notice'); }
  public openConfirm(opts: ConfirmDialogOptions): void {
    this.confirmTitleEl.textContent = opts.title; this.confirmDescEl.textContent = opts.message;
    this.confirmOkBtnEl.textContent = opts.confirmLabel ?? '확인'; this.confirmCancelBtnEl.textContent = opts.cancelLabel ?? '취소';
    this.confirmOkBtnEl.className = opts.danger === false ? 'btn btn-gold' : 'btn btn-danger';
    this.confirmHandler = opts.onConfirm; this.confirmCancelHandler = opts.onCancel ?? null;
    this.modals.open('confirm', this.confirmCancelBtnEl);
  }
  public closeConfirm(): void { this.modals.close('confirm'); }
  public confirmResign(): void {
    this.openConfirm({
      title: '대국 기권 확인', message: '정말 현재 대국을 기권하시겠습니까? 기권 즉시 상대방의 불계승으로 종료됩니다.',
      confirmLabel: '기권하기', danger: true, onConfirm: () => this.actions.resign(),
    });
  }
  public confirmLeaveOnline(role?: OnlineSessionRole): void {
    const r = role ?? this.store.select('online').sessionRole;
    const isStealth = r === 'admin_stealth';
    const isSpec = r === 'spectator' || isStealth;
    this.openConfirm({
      title: isStealth ? '은밀 관전 종료' : isSpec ? '관전 종료 확인' : '온라인 대국방 나가기',
      message: isSpec ? '현재 관전 중인 대국방에서 나가시겠습니까?' : '진행 중인 온라인 대국방에서 나가시겠습니까? 상대방과의 연결이 종료됩니다.',
      confirmLabel: isStealth ? '종료하기' : isSpec ? '관전 종료' : '방 나가기',
      danger: true, onConfirm: () => this.actions.leaveOnlineMatch(),
    });
  }
  public showToast(message: string, isError = false): void {
    while (this.toastContainerEl.children.length >= MAX_TOASTS) this.toastContainerEl.firstElementChild?.remove();
    const item = el('div', { className: `toast-item${isError ? ' error' : ''}`, text: message });
    this.toastContainerEl.appendChild(item);
    const hideTimer = window.setTimeout(() => {
      this.toastTimers.delete(hideTimer); if (!item.isConnected) return;
      if (prefersReducedMotion() || typeof item.animate !== 'function') { item.remove(); return; }
      const anim = item.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 240, easing: 'ease', fill: 'forwards' });
      const rmTimer = window.setTimeout(() => { this.toastTimers.delete(rmTimer); anim.cancel(); item.remove(); }, 260);
      this.toastTimers.add(rmTimer);
    }, 2800);
    this.toastTimers.add(hideTimer);
  }
  public dispose(): void { this.disposables.dispose(); }
}
