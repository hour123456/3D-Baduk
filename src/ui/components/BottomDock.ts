import type { AppStore } from '../../app/AppStore';
import type { AppActions, ChatSlice, GameSlice, OnlineSlice } from '../../app/types';
import type { UserSettings } from '../../settings/SettingsManager';
import { createDisposableGroup, el, on, onWindow, setHidden } from '../dom';

export interface BottomDockOptions {
  mount: HTMLElement;
  store: AppStore;
  actions: AppActions;
  onToggleChat: () => void;
  onRequestResign: () => void;
  onShowResult: () => void;
}

export class BottomDock {
  public readonly pendingMoveBarEl: HTMLElement;
  public readonly reviewBarEl: HTMLElement;
  public readonly dockEl: HTMLElement;
  private readonly pendingCoordEl: HTMLElement;
  private readonly reviewSliderEl: HTMLInputElement;
  private readonly reviewLabelEl: HTMLElement;
  private readonly revChartWrapEl: HTMLElement;
  private readonly revChartCanvasEl: HTMLCanvasElement;
  private readonly revWinrateLabelEl: HTMLElement;
  private readonly passBtn: HTMLButtonElement;
  private readonly undoBtn: HTMLButtonElement;
  private readonly resignBtn: HTMLButtonElement;
  private readonly chatToggleBtn: HTMLButtonElement;
  private readonly chatToggleLabelEl: HTMLElement;
  private readonly chatUnreadBadgeEl: HTMLElement;
  private readonly aiHintBtn: HTMLButtonElement;
  private readonly hintBtn: HTMLButtonElement;
  private readonly moveNumBtn: HTMLButtonElement;
  private readonly coordsBtn: HTMLButtonElement;
  private readonly showResultBtn: HTMLButtonElement;
  private readonly disposables = createDisposableGroup();
  private resizeObserver: ResizeObserver | null = null;
  private lastReview: GameSlice['review'] | null = null;
  private readonly store: AppStore;

  constructor(opts: BottomDockOptions) {
    this.store = opts.store;

    this.pendingCoordEl = el('span', { id: 'pending-move-coord', className: 'pending-coord-pill', text: '착수 예정: --' });
    const nL = el('button', { id: 'btn-nudge-left', className: 'nudge-btn', type: 'button', title: '왼쪽 1칸', text: '◀' });
    const nU = el('button', { id: 'btn-nudge-up', className: 'nudge-btn', type: 'button', title: '위쪽 1칸', text: '▲' });
    const nD = el('button', { id: 'btn-nudge-down', className: 'nudge-btn', type: 'button', title: '아래쪽 1칸', text: '▼' });
    const nR = el('button', { id: 'btn-nudge-right', className: 'nudge-btn', type: 'button', title: '오른쪽 1칸', text: '▶' });
    const cancelBtn = el('button', { id: 'btn-pending-cancel', className: 'btn-cancel-move', type: 'button', text: '취소' });
    const confirmBtn = el('button', { id: 'btn-pending-confirm', className: 'btn-confirm-move', type: 'button', text: '착수 확정' });
    this.pendingMoveBarEl = el(
      'div', { id: 'pending-move-bar', className: 'hidden interactive' }, this.pendingCoordEl,
      el('div', { className: 'pending-nudge-pad', attrs: { 'aria-label': '1칸 미세 이동' } }, nL, nU, nD, nR),
      el('div', { className: 'pending-actions' }, cancelBtn, confirmBtn)
    );

    const revFirst = el('button', { id: 'rev-first', className: 'btn btn-sm', type: 'button', title: '초수 전으로', text: '|<' });
    const revPrev = el('button', { id: 'rev-prev', className: 'btn btn-sm', type: 'button', title: '이전 수', text: '<' });
    this.reviewSliderEl = el('input', { id: 'rev-slider', className: 'review-slider', type: 'range', min: '0', max: '0', value: '0', attrs: { 'aria-label': '복기 수순 이동' } });
    const revNext = el('button', { id: 'rev-next', className: 'btn btn-sm', type: 'button', title: '다음 수', text: '>' });
    const revLast = el('button', { id: 'rev-last', className: 'btn btn-sm', type: 'button', title: '마지막 수', text: '>|' });
    this.reviewLabelEl = el('span', { id: 'rev-label', className: 'review-label', text: '0 / 0수' });
    this.revWinrateLabelEl = el('span', { id: 'rev-winrate-label', text: '--%' });
    this.revChartCanvasEl = el('canvas', { id: 'rev-winrate-chart', width: 380, height: 46, attrs: { 'aria-label': 'AI 기대승률 그래프' } });
    this.revChartWrapEl = el(
      'div', { id: 'rev-chart-wrap', className: 'review-chart-wrap hidden' },
      el('div', { className: 'review-chart-caption' }, el('span', { text: '흑 기준 AI 기대승률 추이 (Review)' }), this.revWinrateLabelEl),
      this.revChartCanvasEl
    );
    this.reviewBarEl = el(
      'div', { id: 'review-bar', className: 'review-bar interactive hidden' },
      revFirst, revPrev, this.reviewSliderEl, revNext, revLast, this.reviewLabelEl, this.revChartWrapEl
    );

    this.passBtn = el('button', { id: 'btn-pass', className: 'btn', type: 'button', text: '한수쉼 (Pass)' });
    this.undoBtn = el('button', { id: 'btn-undo', className: 'btn', type: 'button', text: '무르기' });
    this.resignBtn = el('button', { id: 'btn-resign', className: 'btn btn-danger', type: 'button', text: '기권' });
    this.chatToggleLabelEl = el('span', { id: 'chat-toggle-label', text: '수담 인사·채팅' });
    this.chatUnreadBadgeEl = el('span', { id: 'chat-unread-badge', className: 'chat-unread-badge hidden', text: '0' });
    this.chatToggleBtn = el('button', { id: 'btn-chat-toggle', className: 'btn hidden', type: 'button' }, this.chatToggleLabelEl, this.chatUnreadBadgeEl);
    this.aiHintBtn = el('button', { id: 'btn-ai-hint', className: 'btn btn-ai-hint', type: 'button', title: 'AI가 분석한 최선 추천수 Top 3 보기', text: 'AI 추천수' });
    this.hintBtn = el('button', { id: 'btn-territory-hint', className: 'btn', type: 'button', text: '형세·집 보기' });
    this.moveNumBtn = el('button', { id: 'btn-move-nums', className: 'btn', type: 'button', text: '수순 번호' });
    this.coordsBtn = el('button', { id: 'btn-coords', className: 'btn btn-active', type: 'button', text: '좌표 눈금' });
    const saveSgfBtn = el('button', { id: 'btn-save-sgf', className: 'btn', type: 'button', text: '기보 저장(SGF)' });
    const openSgfBtn = el('button', { id: 'btn-open-sgf', className: 'btn', type: 'button', text: '기보 열기' });
    this.showResultBtn = el('button', { id: 'btn-show-result', className: 'btn btn-gold hidden', type: 'button', text: '계가 결과표' });

    this.dockEl = el(
      'div', { className: 'bottom-dock interactive' },
      this.passBtn, this.undoBtn, this.resignBtn, el('div', { className: 'divider-v' }),
      this.chatToggleBtn, this.aiHintBtn, this.hintBtn, this.moveNumBtn, this.coordsBtn,
      el('div', { className: 'divider-v' }), saveSgfBtn, openSgfBtn, this.showResultBtn
    );

    opts.mount.append(this.pendingMoveBarEl, this.reviewBarEl, this.dockEl);

    const d = this.disposables;
    d.add(on(nL, 'click', () => opts.actions.nudgePendingMove(-1, 0)));
    d.add(on(nR, 'click', () => opts.actions.nudgePendingMove(1, 0)));
    d.add(on(nU, 'click', () => opts.actions.nudgePendingMove(0, -1)));
    d.add(on(nD, 'click', () => opts.actions.nudgePendingMove(0, 1)));
    d.add(on(cancelBtn, 'click', () => opts.actions.cancelPendingMove()));
    d.add(on(confirmBtn, 'click', () => opts.actions.confirmPendingMove()));

    const scrub = (idx: number) => opts.actions.scrubReviewMove(idx);
    d.add(on(revFirst, 'click', () => scrub(0)));
    d.add(on(revPrev, 'click', () => scrub(Math.max(0, this.store.select('game').review.currentMove - 1))));
    d.add(on(revNext, 'click', () => { const r = this.store.select('game').review; scrub(Math.min(r.totalMoves, r.currentMove + 1)); }));
    d.add(on(revLast, 'click', () => scrub(this.store.select('game').review.totalMoves)));
    d.add(on(this.reviewSliderEl, 'input', () => scrub(Number(this.reviewSliderEl.value))));

    d.add(on(this.passBtn, 'click', () => opts.actions.pass()));
    d.add(on(this.undoBtn, 'click', () => opts.actions.undo()));
    d.add(on(this.resignBtn, 'click', opts.onRequestResign));
    d.add(on(this.chatToggleBtn, 'click', opts.onToggleChat));
    d.add(on(this.aiHintBtn, 'click', () => opts.actions.requestAIHint()));
    d.add(on(this.hintBtn, 'click', () => opts.actions.toggleTerritoryHint()));
    d.add(on(this.moveNumBtn, 'click', () => opts.actions.toggleMoveNumbers()));
    d.add(on(this.coordsBtn, 'click', () => opts.actions.toggleCoordinates()));
    d.add(on(saveSgfBtn, 'click', () => opts.actions.saveSgf()));
    d.add(on(openSgfBtn, 'click', () => opts.actions.openSgf()));
    d.add(on(this.showResultBtn, 'click', opts.onShowResult));

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => { if (this.lastReview?.active) this.renderSparkline(this.lastReview); });
      this.resizeObserver.observe(this.revChartCanvasEl);
    } else {
      d.add(onWindow('resize', () => { if (this.lastReview?.active) this.renderSparkline(this.lastReview); }));
    }

    d.add(this.store.subscribe('game', (g) => this.renderGame(g, this.store.select('online'))));
    d.add(this.store.subscribe('online', (o) => { this.renderOnline(o); this.renderGame(this.store.select('game'), o); }));
    d.add(this.store.subscribe('settings', (s) => this.renderSettings(s)));
    d.add(this.store.subscribe('chat', (c) => this.renderChat(c)));

    const init = this.store.getState();
    this.renderOnline(init.online);
    this.renderSettings(init.settings);
    this.renderChat(init.chat);
    this.renderGame(init.game, init.online);
  }

  public setChatActive(active: boolean): void { this.chatToggleBtn.classList.toggle('btn-active', active); }

  private renderGame(game: GameSlice, online: OnlineSlice): void {
    const isOmok = game.config.gameType === 'omok';
    const isOnline = game.config.mode === 'online';
    const isSpectator = online.sessionRole === 'spectator' || online.sessionRole === 'admin_stealth';
    const isPlaying = game.phase === 'playing';
    const isMyTurn = !isSpectator && (!isOnline || game.currentTurn === game.config.humanColor);

    setHidden(this.hintBtn, isOmok);
    setHidden(this.passBtn, isOmok);
    this.undoBtn.textContent = !isSpectator && isOnline ? '무르기 요청' : '무르기';
    this.passBtn.disabled = isSpectator || !isPlaying || game.aiThinking || !isMyTurn;
    this.undoBtn.disabled = isSpectator || !isPlaying || game.aiThinking || game.moveCount === 0;
    this.resignBtn.disabled = isSpectator || !isPlaying || game.aiThinking;
    this.aiHintBtn.disabled = isSpectator || !isPlaying || game.aiThinking || !isMyTurn || isOnline;
    this.aiHintBtn.textContent = game.hintThinking ? '수읽기 중...' : 'AI 추천수';
    this.aiHintBtn.classList.toggle('btn-active', game.hintThinking);
    this.hintBtn.classList.toggle('btn-active', game.showTerritoryHint);
    this.moveNumBtn.classList.toggle('btn-active', game.showMoveNumbers);
    setHidden(this.showResultBtn, game.phase !== 'finished' && game.phase !== 'review');

    setHidden(this.pendingMoveBarEl, !game.pendingMove);
    if (game.pendingMove) {
      this.pendingCoordEl.textContent = game.pendingMove.subLabel
        ? `${game.pendingMove.subLabel}: ${game.pendingMove.label}` : `착수 예정: ${game.pendingMove.label}`;
    }

    this.lastReview = game.review;
    setHidden(this.reviewBarEl, !game.review.active);
    this.reviewSliderEl.max = String(game.review.totalMoves);
    this.reviewSliderEl.value = String(game.review.currentMove);
    this.reviewLabelEl.textContent = `${game.review.currentMove} / ${game.review.totalMoves}수`;
    const hasWrData = game.review.active && game.review.blackWinrates.some((v) => typeof v === 'number' && !Number.isNaN(v));
    setHidden(this.revChartWrapEl, !hasWrData);
    if (hasWrData) this.renderSparkline(game.review);
  }

  private renderOnline(online: OnlineSlice): void {
    const active = online.sessionRole !== 'none';
    const isStealth = online.sessionRole === 'admin_stealth';
    setHidden(this.chatToggleBtn, !active || isStealth);
    this.chatToggleLabelEl.textContent = (online.sessionRole === 'spectator' || isStealth) ? '관전자 채팅' : '대국자 채팅';
  }

  private renderSettings(s: UserSettings): void { this.coordsBtn.classList.toggle('btn-active', s.showCoordinates); }

  private renderChat(chat: ChatSlice): void {
    this.chatUnreadBadgeEl.textContent = chat.unreadCount > 99 ? '99+' : String(chat.unreadCount);
    setHidden(this.chatUnreadBadgeEl, chat.unreadCount <= 0);
  }

  private renderSparkline(review: GameSlice['review']): void {
    const canvas = this.revChartCanvasEl;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const rect = canvas.getBoundingClientRect();
    const cssW = Math.max(120, Math.round(rect.width || 380));
    const cssH = Math.max(36, Math.round(rect.height || 46));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const bw = Math.round(cssW * dpr), bh = Math.round(cssH * dpr);
    if (canvas.width !== bw || canvas.height !== bh) { canvas.width = bw; canvas.height = bh; }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.16)';
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(0, cssH / 2); ctx.lineTo(cssW, cssH / 2); ctx.stroke();

    const { blackWinrates, totalMoves, currentMove } = review;
    ctx.strokeStyle = '#6fe09a';
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    let started = false;
    for (let i = 0; i <= totalMoves; i++) {
      const wr = blackWinrates[i];
      if (typeof wr !== 'number' || Number.isNaN(wr)) continue;
      const x = totalMoves > 0 ? (i / totalMoves) * (cssW - 8) + 4 : 4;
      const y = cssH - 4 - Math.max(0, Math.min(1, wr)) * (cssH - 8);
      if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
    }
    if (started) ctx.stroke();

    const curX = totalMoves > 0 ? (currentMove / totalMoves) * (cssW - 8) + 4 : 4;
    ctx.strokeStyle = '#e6b85c';
    ctx.lineWidth = 1.4;
    ctx.beginPath(); ctx.moveTo(curX, 2); ctx.lineTo(curX, cssH - 2); ctx.stroke();

    let latestWr = blackWinrates[currentMove];
    for (let i = Math.min(currentMove, totalMoves); latestWr === undefined && i >= 0; i--) {
      if (typeof blackWinrates[i] === 'number') latestWr = blackWinrates[i];
    }
    this.revWinrateLabelEl.textContent = typeof latestWr === 'number' ? `흑 ${(latestWr * 100).toFixed(1)}%` : '--%';
  }

  public dispose(): void {
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.disposables.dispose();
    this.pendingMoveBarEl.remove();
    this.reviewBarEl.remove();
    this.dockEl.remove();
  }
}
