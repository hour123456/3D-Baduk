import { BLACK, WHITE, PlayerColor } from '../../rules/types';
import type { AppStore } from '../../app/AppStore';
import type { AppActions, ChatBubblePayload, GameSlice, OnlineSlice, OnlinePromptState } from '../../app/types';
import { createDisposableGroup, el, on, setHidden } from '../dom';

export interface PlayerCardsHUDOptions {
  mount: HTMLElement;
  store: AppStore;
  actions: AppActions;
}

export class PlayerCardsHUD {
  public readonly rowEl: HTMLElement;
  private readonly whiteCardEl: HTMLElement;
  private readonly blackCardEl: HTMLElement;
  private readonly whiteNameEl: HTMLElement;
  private readonly blackNameEl: HTMLElement;
  private readonly whiteSubEl: HTMLElement;
  private readonly blackSubEl: HTMLElement;
  private readonly whiteTurnPill: HTMLElement;
  private readonly blackTurnPill: HTMLElement;
  private readonly whiteCapWrapEl: HTMLElement;
  private readonly blackCapWrapEl: HTMLElement;
  private readonly whiteCapEl: HTMLElement;
  private readonly blackCapEl: HTMLElement;
  private readonly whiteClockEl: HTMLElement;
  private readonly blackClockEl: HTMLElement;
  private readonly whiteBubbleEl: HTMLElement;
  private readonly blackBubbleEl: HTMLElement;
  private readonly promptBannerEl: HTMLElement;
  private readonly promptTextEl: HTMLElement;
  private readonly scoringBannerEl: HTMLElement;
  private readonly scoringDescEl: HTMLElement;
  private readonly scoringTallyEl: HTMLElement;
  private readonly confirmScoreBtn: HTMLButtonElement;
  private readonly resumeScoreBtn: HTMLButtonElement;
  private readonly disposables = createDisposableGroup();
  private bubbleTimers: Partial<Record<PlayerColor, number>> = {};
  private lastBubbleSeq = 0;
  private activePrompt: OnlinePromptState | null = null;
  private readonly store: AppStore;

  constructor(opts: PlayerCardsHUDOptions) {
    this.store = opts.store;

    // White card
    this.whiteNameEl = el('div', { id: 'name-white', className: 'player-name', text: '백 대국자' });
    this.whiteSubEl = el('div', { id: 'sub-white', className: 'player-sub', text: '덤 6.5집' });
    this.whiteTurnPill = el('span', { id: 'pill-white', className: 'turn-pill', text: '차례' });
    this.whiteCapEl = el('strong', { id: 'cap-white', text: '0' });
    this.whiteCapWrapEl = el('span', { className: 'stat-captures' }, '사석 ', this.whiteCapEl);
    this.whiteClockEl = el('span', { id: 'clock-white', className: 'stat-clock', text: '무제한' });
    this.whiteCardEl = el(
      'div',
      { id: 'card-white', className: 'player-card' },
      el(
        'div',
        { className: 'player-header' },
        el('div', { className: 'stone-icon white' }),
        el('div', { className: 'player-title-box' }, this.whiteNameEl, this.whiteSubEl),
        this.whiteTurnPill
      ),
      el('div', { className: 'player-stats' }, this.whiteCapWrapEl, this.whiteClockEl)
    );
    this.whiteBubbleEl = el('div', { id: 'bubble-white', className: 'chat-bubble hidden', attrs: { 'aria-live': 'polite' } });

    // Center banners
    this.promptTextEl = el('span', { id: 'online-prompt-text', text: '상대방 요청' });
    const acceptBtn = el('button', { id: 'btn-prompt-accept', className: 'btn btn-sm btn-gold', type: 'button', text: '수락' });
    const declineBtn = el('button', { id: 'btn-prompt-decline', className: 'btn btn-sm btn-danger', type: 'button', text: '거절' });
    this.promptBannerEl = el(
      'div',
      { id: 'online-prompt-banner', className: 'online-prompt-banner hidden', attrs: { role: 'status', 'aria-live': 'polite' } },
      this.promptTextEl,
      acceptBtn,
      declineBtn
    );

    this.scoringDescEl = el('p', {
      id: 'scoring-desc-text',
      text: '반상 위의 죽은 돌(사석)을 클릭해 지정·해제한 뒤 계가를 확정하세요.',
    });
    this.scoringTallyEl = el('div', { id: 'scoring-live-tally', className: 'scoring-live-tally', text: '흑 0 vs 백 6.5' });
    this.confirmScoreBtn = el('button', { id: 'btn-confirm-score', className: 'btn btn-gold', type: 'button', text: '계가 확정' });
    this.resumeScoreBtn = el('button', { id: 'btn-resume-play', className: 'btn', type: 'button', text: '대국 재개' });
    this.scoringBannerEl = el(
      'div',
      { id: 'scoring-banner', className: 'scoring-banner hidden' },
      el('div', { className: 'scoring-banner-text' }, el('h4', { text: '사석 지정 및 계가 합의' }), this.scoringDescEl),
      this.scoringTallyEl,
      this.confirmScoreBtn,
      this.resumeScoreBtn
    );

    // Black card
    this.blackNameEl = el('div', { id: 'name-black', className: 'player-name', text: '흑 대국자' });
    this.blackSubEl = el('div', { id: 'sub-black', className: 'player-sub', text: '선번' });
    this.blackTurnPill = el('span', { id: 'pill-black', className: 'turn-pill', text: '차례' });
    this.blackCapEl = el('strong', { id: 'cap-black', text: '0' });
    this.blackCapWrapEl = el('span', { className: 'stat-captures' }, '사석 ', this.blackCapEl);
    this.blackClockEl = el('span', { id: 'clock-black', className: 'stat-clock', text: '무제한' });
    this.blackCardEl = el(
      'div',
      { id: 'card-black', className: 'player-card active-turn' },
      el(
        'div',
        { className: 'player-header' },
        el('div', { className: 'stone-icon black' }),
        el('div', { className: 'player-title-box' }, this.blackNameEl, this.blackSubEl),
        this.blackTurnPill
      ),
      el('div', { className: 'player-stats' }, this.blackCapWrapEl, this.blackClockEl)
    );
    this.blackBubbleEl = el('div', { id: 'bubble-black', className: 'chat-bubble hidden', attrs: { 'aria-live': 'polite' } });

    this.rowEl = el(
      'div',
      { className: 'players-hud-row' },
      el('div', { className: 'player-col-wrap' }, this.whiteCardEl, this.whiteBubbleEl),
      el('div', { className: 'center-banner-slot' }, this.promptBannerEl, this.scoringBannerEl),
      el('div', { className: 'player-col-wrap' }, this.blackCardEl, this.blackBubbleEl)
    );
    opts.mount.appendChild(this.rowEl);

    // Events
    this.disposables.add(on(this.confirmScoreBtn, 'click', () => opts.actions.confirmScoring()));
    this.disposables.add(on(this.resumeScoreBtn, 'click', () => opts.actions.resumeFromScoring()));
    this.disposables.add(
      on(acceptBtn, 'click', () => {
        const prompt = this.activePrompt;
        opts.actions.clearOnlinePrompt();
        prompt?.onAccept();
      })
    );
    this.disposables.add(
      on(declineBtn, 'click', () => {
        const prompt = this.activePrompt;
        opts.actions.clearOnlinePrompt();
        prompt?.onDecline();
      })
    );

    // Subscriptions
    this.disposables.add(this.store.subscribe('game', (g) => this.renderGame(g, this.store.select('online'))));
    this.disposables.add(this.store.subscribe('online', (o) => this.renderGame(this.store.select('game'), o)));
    this.disposables.add(this.store.subscribe('ui', (ui) => this.renderPrompt(ui.onlinePrompt)));
    this.disposables.add(
      this.store.subscribe('chat', (c) => {
        if (c.latestBubble && c.latestBubble.seq !== this.lastBubbleSeq) {
          this.lastBubbleSeq = c.latestBubble.seq;
          this.showBubble(c.latestBubble);
        }
      })
    );

    const init = this.store.getState();
    this.renderGame(init.game, init.online);
    this.renderPrompt(init.ui.onlinePrompt);
  }

  private renderGame(game: GameSlice, online: OnlineSlice): void {
    const cfg = game.config;
    const isOmok = cfg.gameType === 'omok';
    const isStealth = online.sessionRole === 'admin_stealth';
    const isSpectator = online.sessionRole === 'spectator' || isStealth;

    this.blackNameEl.textContent = cfg.blackName || '흑 대국자';
    this.whiteNameEl.textContent = cfg.whiteName || '백 대국자';

    const tagBlack = !isSpectator && cfg.mode === 'online' ? (cfg.humanColor === BLACK ? ' · 나' : ' · 상대') : '';
    const tagWhite = !isSpectator && cfg.mode === 'online' ? (cfg.humanColor === WHITE ? ' · 나' : ' · 상대') : '';

    if (isOmok) {
      const renju = (cfg.omokRuleset ?? 'renju') === 'renju';
      this.blackSubEl.textContent = (renju ? '흑 선공 (3·3/4·4/6목 금수)' : '흑 선공') + tagBlack;
      this.whiteSubEl.textContent = '백 후공 (금수 없음)' + tagWhite;
    } else {
      this.blackSubEl.textContent = (cfg.handicap >= 2 ? `치석 ${cfg.handicap}점` : '흑 선번') + tagBlack;
      this.whiteSubEl.textContent = `덤 ${cfg.komi}집` + tagWhite;
    }

    setHidden(this.blackCapWrapEl, isOmok);
    setHidden(this.whiteCapWrapEl, isOmok);
    this.blackCapEl.textContent = String(game.captures.black);
    this.whiteCapEl.textContent = String(game.captures.white);

    const isPlaying = game.phase === 'playing';
    this.blackCardEl.classList.toggle('active-turn', isPlaying && game.currentTurn === BLACK);
    this.whiteCardEl.classList.toggle('active-turn', isPlaying && game.currentTurn === WHITE);
    this.blackTurnPill.textContent = game.aiThinking && game.currentTurn === BLACK ? '수읽기 중...' : '착수 차례';
    this.whiteTurnPill.textContent = game.aiThinking && game.currentTurn === WHITE ? '수읽기 중...' : '착수 차례';

    this.blackClockEl.textContent = game.clocks.blackText;
    this.whiteClockEl.textContent = game.clocks.whiteText;
    this.blackClockEl.classList.toggle('urgent', game.clocks.blackUrgent);
    this.whiteClockEl.classList.toggle('urgent', game.clocks.whiteUrgent);

    setHidden(this.scoringBannerEl, game.phase !== 'scoring');
    if (game.phase === 'scoring') {
      this.renderScoring(game, online, isStealth, isSpectator);
    }
  }

  private renderScoring(game: GameSlice, online: OnlineSlice, isStealth: boolean, isSpectator: boolean): void {
    const score = game.scoring.breakdown;
    if (score) {
      const leader =
        score.winner === BLACK
          ? `흑 +${score.margin}집 우세`
          : score.winner === WHITE
            ? `백 +${score.margin}집 우세`
            : '동점';
      this.scoringTallyEl.textContent = `흑 ${score.blackTotal} vs 백 ${score.whiteTotal} (${leader})`;
    }

    const agreement = game.scoring.onlineAgreement;
    const isOnline = game.config.mode === 'online';
    if (isSpectator && agreement) {
      const count = (agreement.blackAgreed ? 1 : 0) + (agreement.whiteAgreed ? 1 : 0);
      this.confirmScoreBtn.disabled = true;
      this.resumeScoreBtn.disabled = true;
      this.confirmScoreBtn.textContent = `양측 계가 합의 대기 (${count}/2)`;
      this.scoringDescEl.textContent = isStealth
        ? '관리자 은밀 관전 모드: 양측 대국자가 사석을 합의·계가 중입니다.'
        : '관전 모드: 양측 대국자가 사석을 합의·계가 중입니다.';
      return;
    }
    if (isSpectator) {
      this.confirmScoreBtn.disabled = true;
      this.resumeScoreBtn.disabled = true;
      return;
    }

    const myColor = online.myColor ?? game.scoring.humanColor;
    if (!isOnline || !myColor || !agreement) {
      this.confirmScoreBtn.disabled = false;
      this.resumeScoreBtn.disabled = false;
      this.confirmScoreBtn.textContent = '계가 확정';
      this.scoringDescEl.textContent = '반상 위의 죽은 돌(사석)을 클릭해 지정·해제한 뒤 계가를 확정하세요.';
      return;
    }

    const count = (agreement.blackAgreed ? 1 : 0) + (agreement.whiteAgreed ? 1 : 0);
    const iAgreed = myColor === BLACK ? agreement.blackAgreed : agreement.whiteAgreed;
    this.resumeScoreBtn.disabled = false;
    this.scoringDescEl.textContent = '사석을 클릭하면 상대 화면에도 실시간 반영됩니다. 양측 모두 동의하면 계가가 확정됩니다.';
    this.confirmScoreBtn.disabled = iAgreed;
    this.confirmScoreBtn.textContent = iAgreed ? `상대 동의 대기 중 (${count}/2)` : `계가 동의 (${count}/2)`;
  }

  private renderPrompt(prompt: OnlinePromptState | null): void {
    this.activePrompt = prompt;
    setHidden(this.promptBannerEl, !prompt);
    if (prompt) this.promptTextEl.textContent = prompt.message;
  }

  private showBubble(payload: ChatBubblePayload): void {
    const target = payload.color === BLACK ? this.blackBubbleEl : this.whiteBubbleEl;
    const prevTimer = this.bubbleTimers[payload.color];
    if (prevTimer !== undefined) window.clearTimeout(prevTimer);
    target.textContent = payload.text;
    setHidden(target, false);
    this.bubbleTimers[payload.color] = window.setTimeout(() => {
      setHidden(target, true);
      delete this.bubbleTimers[payload.color];
    }, 4600);
  }

  public dispose(): void {
    for (const key of [BLACK, WHITE] as PlayerColor[]) {
      const id = this.bubbleTimers[key];
      if (id !== undefined) window.clearTimeout(id);
    }
    this.bubbleTimers = {};
    this.disposables.dispose();
    this.rowEl.remove();
  }
}
