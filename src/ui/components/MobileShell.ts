import { BLACK, WHITE, PlayerColor } from '../../rules/types';
import type { CameraPreset } from '../../scene/types';
import type { AppStore } from '../../app/AppStore';
import type { AppActions, ChatSlice, GameSlice, OnlineSlice } from '../../app/types';
import type { UserSettings } from '../../settings/SettingsManager';
import { createDisposableGroup, delegate, el, ModalStackManager, on, setHidden } from '../dom';

export interface MobileShellOptions {
  headerMount: HTMLElement;
  bottomMount: HTMLElement;
  store: AppStore;
  actions: AppActions;
  modalStack: ModalStackManager;
  onOpenSetup: () => void;
  onOpenOptions: () => void;
  onOpenNickname: () => void;
  onRequestLeaveOnline: () => void;
  onRequestResign: () => void;
  onToggleChat: () => void;
  onBeforeOpenSheet: () => void;
  onShowResult: () => void;
}

const mkStrip = (kind: 'opp' | 'self', withCoord: boolean) => {
  const dot = el('span', { id: `mob-${kind}-dot`, className: `stone-icon ${kind === 'opp' ? 'white' : 'black'} mob-dot` });
  const name = el('span', { id: `mob-${kind}-name`, className: 'mob-player-name', text: kind === 'opp' ? '백 대국자' : '흑 대국자' });
  const coord = withCoord ? el('span', { id: 'mob-coord-badge', className: 'mob-coord-badge', text: '대기' }) : null;
  const cap = el('strong', { id: `mob-${kind}-cap`, text: '0' });
  const capWrap = el('span', { className: 'mob-cap-pill' }, '사석 ', cap);
  const clock = el('span', { id: `mob-${kind}-clock`, className: 'mob-clock-pill', text: '무제한' });
  const bar = el(
    'div', { id: kind === 'opp' ? 'mobile-opponent-bar' : 'mobile-self-bar', className: `mobile-player-strip ${kind} mobile-only` },
    el('div', { className: 'mob-player-left' }, dot, name, coord),
    el('div', { className: 'mob-player-right' }, capWrap, clock)
  );
  return { bar, dot, name, coord, cap, capWrap, clock };
};

export class MobileShell {
  public readonly topBarEl: HTMLElement;
  public readonly oppStripEl: HTMLElement;
  public readonly selfStripEl: HTMLElement;
  public readonly dockEl: HTMLElement;
  public readonly moreSheetEl: HTMLElement;
  private readonly titleEl: HTMLElement;
  private readonly onlineBadgeEl: HTMLElement;
  private readonly leaveBtn: HTMLButtonElement;
  private readonly opp: ReturnType<typeof mkStrip>;
  private readonly self: ReturnType<typeof mkStrip>;
  private readonly passBtn: HTMLButtonElement;
  private readonly undoBtn: HTMLButtonElement;
  private readonly aiHintBtn: HTMLButtonElement;
  private readonly chatBtn: HTMLButtonElement;
  private readonly chatBadgeEl: HTMLElement;
  private readonly moreBtn: HTMLButtonElement;
  private readonly sheetCoordsBtn: HTMLButtonElement;
  private readonly sheetNumsBtn: HTMLButtonElement;
  private readonly sheetHintBtn: HTMLButtonElement;
  private readonly sheetResultBtn: HTMLButtonElement;
  private readonly sheetResignBtn: HTMLButtonElement;
  private readonly sheetMuteBtn: HTMLButtonElement;
  private readonly sheetVolSlider: HTMLInputElement;
  private readonly sheetVolLabel: HTMLElement;
  private readonly sheetCamBtns: HTMLButtonElement[] = [];
  private readonly disposables = createDisposableGroup();
  private volRafId: number | null = null;
  private pendingVol = 0.78;
  private readonly modalStack: ModalStackManager;
  private readonly store: AppStore;
  private readonly actions: AppActions;
  private readonly onBeforeOpenSheet: () => void;

  constructor(opts: MobileShellOptions) {
    this.store = opts.store;
    this.actions = opts.actions;
    this.modalStack = opts.modalStack;
    this.onBeforeOpenSheet = opts.onBeforeOpenSheet;
    const init = opts.store.getState();

    this.titleEl = el('span', { id: 'mob-ui-title', className: 'mob-title', text: '수담 3D' });
    this.onlineBadgeEl = el('span', { id: 'mob-online-badge', className: 'mob-online-badge hidden', text: '온라인' });
    this.leaveBtn = el('button', { id: 'mob-btn-leave-online', className: 'btn btn-sm btn-danger hidden', type: 'button', text: '나가기' });
    const tutBtn = el('button', { id: 'mob-btn-tutorial', className: 'btn btn-sm btn-tutorial-nav', type: 'button', text: '학습' });
    const vviewBtn = el('button', { id: 'mob-btn-vview', className: 'btn btn-sm', type: 'button', dataset: { cam: 'true_top' }, text: '수직뷰' });
    const setupBtn = el('button', { id: 'mob-btn-setup', className: 'btn btn-sm btn-gold', type: 'button', text: '대국' });
    const optBtn = el('button', { id: 'mob-btn-options', className: 'btn btn-sm', type: 'button', attrs: { 'aria-label': '옵션' }, text: '⚙' });
    this.topBarEl = el(
      'div', { id: 'mobile-top-bar', className: 'mobile-top-bar mobile-only interactive' },
      el('div', { className: 'mob-top-left' }, el('span', { className: 'mob-brand-seal', text: '手談' }), this.titleEl, this.onlineBadgeEl, this.leaveBtn),
      el('div', { className: 'mob-top-actions' }, tutBtn, vviewBtn, setupBtn, optBtn)
    );

    this.opp = mkStrip('opp', false);
    this.self = mkStrip('self', true);
    this.oppStripEl = this.opp.bar;
    this.selfStripEl = this.self.bar;

    this.passBtn = el('button', { id: 'mob-btn-pass', className: 'btn mob-dock-btn', type: 'button', text: '한수쉼' });
    this.undoBtn = el('button', { id: 'mob-btn-undo', className: 'btn mob-dock-btn', type: 'button', text: '무르기' });
    this.aiHintBtn = el('button', { id: 'mob-btn-ai-hint', className: 'btn mob-dock-btn btn-ai-hint', type: 'button', text: 'AI추천' });
    this.chatBadgeEl = el('span', { id: 'mob-chat-unread-badge', className: 'chat-unread-badge hidden', text: '0' });
    this.chatBtn = el('button', { id: 'mob-btn-chat', className: 'btn mob-dock-btn hidden', type: 'button' }, el('span', { text: '채팅' }), this.chatBadgeEl);
    this.moreBtn = el('button', { id: 'mob-btn-more', className: 'btn mob-dock-btn', type: 'button', text: '더보기 ▴' });
    this.dockEl = el('div', { id: 'mobile-bottom-dock', className: 'mobile-bottom-dock mobile-only interactive' }, this.passBtn, this.undoBtn, this.aiHintBtn, this.chatBtn, this.moreBtn);

    const closeMoreBtn = el('button', { id: 'mob-btn-close-more', className: 'btn btn-sm', type: 'button', text: '닫기' });
    const camTrue = el('button', { className: 'btn btn-sm', type: 'button', dataset: { cam: 'true_top' }, text: '수직뷰' });
    const camDef = el('button', { className: 'btn btn-sm', type: 'button', dataset: { cam: 'default' }, text: '기본뷰' });
    const camCin = el('button', { className: 'btn btn-sm', type: 'button', dataset: { cam: 'cinema' }, text: '입체뷰' });
    this.sheetCamBtns.push(vviewBtn, camTrue, camDef, camCin);

    this.sheetCoordsBtn = el('button', { id: 'mob-sheet-coords', className: 'btn btn-sm', type: 'button', text: '좌표 눈금' });
    this.sheetNumsBtn = el('button', { id: 'mob-sheet-nums', className: 'btn btn-sm', type: 'button', text: '수순 번호' });
    this.sheetHintBtn = el('button', { id: 'mob-sheet-hint', className: 'btn btn-sm', type: 'button', text: '형세 보기' });
    const stirBtn = el('button', { id: 'mob-sheet-stir', className: 'btn btn-sm', type: 'button', text: '잘그락' });
    const nickBtn = el('button', { id: 'mob-sheet-nick', className: 'btn btn-sm', type: 'button', text: '닉네임' });
    const saveSgfBtn = el('button', { id: 'mob-sheet-save-sgf', className: 'btn btn-sm', type: 'button', text: 'SGF 저장' });
    const openSgfBtn = el('button', { id: 'mob-sheet-open-sgf', className: 'btn btn-sm', type: 'button', text: '기보 열기' });
    this.sheetResultBtn = el('button', { id: 'mob-sheet-result', className: 'btn btn-sm btn-gold hidden', type: 'button', text: '계가 결과' });
    this.sheetResignBtn = el('button', { id: 'mob-sheet-resign', className: 'btn btn-sm btn-danger', type: 'button', text: '기권하기' });

    const initPct = Math.round(init.settings.soundVolume * 100);
    this.sheetMuteBtn = el('button', { id: 'mob-sheet-mute', className: 'btn btn-sm', type: 'button', text: '음향' });
    this.sheetVolSlider = el('input', {
      id: 'mob-slider-volume', className: 'mob-volume-slider', type: 'range', min: '0', max: '100',
      value: String(initPct), attrs: { 'aria-label': '모바일 음량 조절' },
    });
    this.sheetVolLabel = el('span', { id: 'mob-volume-label', className: 'mob-vol-label', text: `${initPct}%` });
    this.moreSheetEl = el(
      'div', { id: 'mobile-more-sheet', className: 'mobile-more-sheet mobile-only interactive hidden' },
      el('div', { className: 'mob-sheet-header' }, el('span', { text: '대국 보조 · 시점 · 음향 설정' }), closeMoreBtn),
      el('div', { className: 'mob-audio-row' }, this.sheetMuteBtn, this.sheetVolSlider, this.sheetVolLabel),
      el('div', { className: 'mob-sheet-grid' },
        camTrue, camDef, camCin, this.sheetCoordsBtn, this.sheetNumsBtn, this.sheetHintBtn,
        stirBtn, nickBtn, saveSgfBtn, openSgfBtn, this.sheetResultBtn, this.sheetResignBtn)
    );

    opts.headerMount.append(this.topBarEl, this.oppStripEl);
    opts.bottomMount.append(this.selfStripEl, this.dockEl, this.moreSheetEl);

    const d = this.disposables;
    d.add(this.modalStack.register('mobile-more', this.moreSheetEl, {
      ariaLabel: '모바일 더보기 메뉴', isPopover: true, dismissOnEscape: true, dismissOnBackdrop: false,
      onClose: () => this.moreBtn.classList.remove('btn-active'),
    }));
    d.add(on(this.leaveBtn, 'click', opts.onRequestLeaveOnline));
    d.add(on(tutBtn, 'click', () => opts.actions.openTutorialModal()));
    d.add(on(setupBtn, 'click', opts.onOpenSetup));
    d.add(on(optBtn, 'click', opts.onOpenOptions));
    d.add(on(vviewBtn, 'click', () => opts.actions.setCameraPreset('true_top')));
    d.add(on(this.passBtn, 'click', () => opts.actions.pass()));
    d.add(on(this.undoBtn, 'click', () => opts.actions.undo()));
    d.add(on(this.aiHintBtn, 'click', () => opts.actions.requestAIHint()));
    d.add(on(this.chatBtn, 'click', () => { this.closeMoreSheet(); opts.onToggleChat(); }));
    d.add(on(this.moreBtn, 'click', () => this.toggleMoreSheet()));
    d.add(on(closeMoreBtn, 'click', () => this.closeMoreSheet()));
    d.add(delegate<HTMLButtonElement>(this.moreSheetEl, 'click', '[data-cam]', (btn) => {
      const preset = btn.dataset.cam as CameraPreset | undefined;
      if (preset) opts.actions.setCameraPreset(preset);
      this.closeMoreSheet();
    }));
    d.add(on(this.sheetCoordsBtn, 'click', () => opts.actions.toggleCoordinates()));
    d.add(on(this.sheetNumsBtn, 'click', () => opts.actions.toggleMoveNumbers()));
    d.add(on(this.sheetHintBtn, 'click', () => opts.actions.toggleTerritoryHint()));
    d.add(on(stirBtn, 'click', () => opts.actions.stirBowls()));
    d.add(on(nickBtn, 'click', () => { this.closeMoreSheet(); opts.onOpenNickname(); }));
    d.add(on(saveSgfBtn, 'click', () => { opts.actions.saveSgf(); this.closeMoreSheet(); }));
    d.add(on(openSgfBtn, 'click', () => { opts.actions.openSgf(); this.closeMoreSheet(); }));
    d.add(on(this.sheetResultBtn, 'click', () => { this.closeMoreSheet(); opts.onShowResult(); }));
    d.add(on(this.sheetResignBtn, 'click', () => { this.closeMoreSheet(); opts.onRequestResign(); }));
    d.add(on(this.sheetMuteBtn, 'click', () => opts.actions.toggleMute()));
    d.add(on(this.sheetVolSlider, 'input', () => {
      const pct = Number(this.sheetVolSlider.value);
      this.sheetVolLabel.textContent = `${pct}%`;
      this.pendingVol = pct / 100;
      if (this.volRafId !== null) return;
      this.volRafId = window.requestAnimationFrame(() => { this.volRafId = null; this.actions.setVolume(this.pendingVol, false); });
    }));
    d.add(on(this.sheetVolSlider, 'change', () => {
      if (this.volRafId !== null) { window.cancelAnimationFrame(this.volRafId); this.volRafId = null; }
      this.actions.setVolume(Number(this.sheetVolSlider.value) / 100, true);
    }));

    d.add(this.store.subscribe('game', (g) => this.renderGame(g, this.store.select('online'))));
    d.add(this.store.subscribe('online', (o) => { this.renderOnline(o); this.renderGame(this.store.select('game'), o); }));
    d.add(this.store.subscribe('settings', (s) => this.renderSettings(s)));
    d.add(this.store.subscribe('chat', (c) => this.renderChat(c)));
    d.add(this.store.subscribe('ui', (ui) => { if (ui.effectiveLayout === 'desktop') this.closeMoreSheet(); }));

    this.renderOnline(init.online); this.renderSettings(init.settings);
    this.renderChat(init.chat); this.renderGame(init.game, init.online);
  }
  public toggleMoreSheet(): void {
    if (this.modalStack.isOpen('mobile-more')) { this.closeMoreSheet(); return; }
    this.onBeforeOpenSheet();
    this.modalStack.open('mobile-more');
    this.moreBtn.classList.add('btn-active');
  }
  public closeMoreSheet(): void {
    this.modalStack.close('mobile-more');
    this.moreBtn.classList.remove('btn-active');
  }
  public setChatActive(active: boolean): void { this.chatBtn.classList.toggle('btn-active', active); }

  private renderGame(game: GameSlice, online: OnlineSlice): void {
    const cfg = game.config;
    const isOmok = cfg.gameType === 'omok';
    const isOnline = cfg.mode === 'online';
    const isSpectator = online.sessionRole === 'spectator' || online.sessionRole === 'admin_stealth';
    const isPlaying = game.phase === 'playing';
    const isMyTurn = !isSpectator && (!isOnline || game.currentTurn === cfg.humanColor);

    this.titleEl.textContent = isOmok ? `오목 ${cfg.boardSize}` : `바둑 ${cfg.boardSize}`;
    if (this.self.coord) this.self.coord.textContent = game.coordStatus || '대기';

    const selfColor: PlayerColor = cfg.humanColor === WHITE ? WHITE : BLACK;
    const oppColor: PlayerColor = selfColor === BLACK ? WHITE : BLACK;
    const bName = cfg.blackName || '흑 대국자', wName = cfg.whiteName || '백 대국자';

    this.self.dot.className = `stone-icon ${selfColor === BLACK ? 'black' : 'white'} mob-dot`;
    this.opp.dot.className = `stone-icon ${oppColor === BLACK ? 'black' : 'white'} mob-dot`;
    this.self.name.textContent = selfColor === BLACK ? bName : wName;
    this.opp.name.textContent = oppColor === BLACK ? bName : wName;

    setHidden(this.self.capWrap, isOmok);
    setHidden(this.opp.capWrap, isOmok);
    this.self.cap.textContent = String(selfColor === BLACK ? game.captures.black : game.captures.white);
    this.opp.cap.textContent = String(oppColor === BLACK ? game.captures.black : game.captures.white);

    this.selfStripEl.classList.toggle('active-turn', isPlaying && game.currentTurn === selfColor);
    this.oppStripEl.classList.toggle('active-turn', isPlaying && game.currentTurn === oppColor);

    const selfIsBlack = selfColor === BLACK;
    this.self.clock.textContent = selfIsBlack ? game.clocks.blackText : game.clocks.whiteText;
    this.opp.clock.textContent = selfIsBlack ? game.clocks.whiteText : game.clocks.blackText;
    this.self.clock.classList.toggle('urgent', selfIsBlack ? game.clocks.blackUrgent : game.clocks.whiteUrgent);
    this.opp.clock.classList.toggle('urgent', selfIsBlack ? game.clocks.whiteUrgent : game.clocks.blackUrgent);

    setHidden(this.passBtn, isOmok);
    setHidden(this.sheetHintBtn, isOmok);
    this.passBtn.disabled = isSpectator || !isPlaying || game.aiThinking || !isMyTurn;
    this.undoBtn.disabled = isSpectator || !isPlaying || game.aiThinking || game.moveCount === 0;
    this.sheetResignBtn.disabled = isSpectator || !isPlaying || game.aiThinking;
    this.aiHintBtn.disabled = isSpectator || !isPlaying || game.aiThinking || !isMyTurn || isOnline;
    this.aiHintBtn.textContent = game.hintThinking ? '수읽기...' : 'AI추천';
    this.aiHintBtn.classList.toggle('btn-active', game.hintThinking);
    this.sheetHintBtn.classList.toggle('btn-active', game.showTerritoryHint);
    this.sheetNumsBtn.classList.toggle('btn-active', game.showMoveNumbers);
    setHidden(this.sheetResultBtn, game.phase !== 'finished' && game.phase !== 'review');
    for (const btn of this.sheetCamBtns) btn.classList.toggle('btn-active', btn.dataset.cam === game.activeCameraPreset);
  }

  private renderOnline(online: OnlineSlice): void {
    const active = online.sessionRole !== 'none' && Boolean(online.roomCode);
    const isStealth = online.sessionRole === 'admin_stealth';
    setHidden(this.onlineBadgeEl, !active);
    setHidden(this.leaveBtn, !active);
    setHidden(this.chatBtn, online.sessionRole === 'none' || isStealth);
    if (!active || !online.roomCode) return;
    if (isStealth) this.onlineBadgeEl.textContent = `🛡 ${online.roomCode}`;
    else if (online.sessionRole === 'spectator') this.onlineBadgeEl.textContent = `👁 ${online.spectatorCount}`;
    else {
      const stoneTxt = online.myColor === BLACK ? '흑' : online.myColor === WHITE ? '백' : '';
      this.onlineBadgeEl.textContent = `${online.roomCode}${stoneTxt ? `(${stoneTxt})` : ''}`;
    }
  }

  private renderSettings(s: UserSettings): void {
    const pct = Math.round(s.soundVolume * 100);
    if (document.activeElement !== this.sheetVolSlider) this.sheetVolSlider.value = String(pct);
    this.sheetVolLabel.textContent = `${pct}%`;
    this.sheetMuteBtn.textContent = s.soundMuted ? '음소거됨' : '음향';
    this.sheetMuteBtn.classList.toggle('btn-danger', s.soundMuted);
    this.sheetMuteBtn.setAttribute('aria-pressed', String(s.soundMuted));
    this.sheetCoordsBtn.classList.toggle('btn-active', s.showCoordinates);
  }

  private renderChat(chat: ChatSlice): void {
    this.chatBadgeEl.textContent = chat.unreadCount > 99 ? '99+' : String(chat.unreadCount);
    setHidden(this.chatBadgeEl, chat.unreadCount <= 0);
  }

  public dispose(): void {
    if (this.volRafId !== null) window.cancelAnimationFrame(this.volRafId);
    this.disposables.dispose();
    this.topBarEl.remove();
    this.oppStripEl.remove();
    this.selfStripEl.remove();
    this.dockEl.remove();
    this.moreSheetEl.remove();
  }
}
