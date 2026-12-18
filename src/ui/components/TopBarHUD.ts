import { BLACK, WHITE, AIDifficulty } from '../../rules/types';
import type { CameraPreset } from '../../scene/types';
import type { AppStore } from '../../app/AppStore';
import type { AppActions, GameSlice, OnlineSlice, ProfileSlice } from '../../app/types';
import type { UserSettings } from '../../settings/SettingsManager';
import { createDisposableGroup, delegate, el, on, setHidden } from '../dom';

export const AI_LEVEL_LABELS: Record<AIDifficulty, string> = {
  1: '입문', 2: '초급', 3: '중급', 4: '고급', 5: '마스터',
};

const CAM_PRESETS: ReadonlyArray<{ preset: CameraPreset; label: string; title: string }> = [
  { preset: 'default', label: '기본뷰', title: '흑 정면 기본 시점' },
  { preset: 'white', label: '백시점', title: '백 정면 시점' },
  { preset: 'top', label: '조감도', title: '원근 조감도 시점' },
  { preset: 'true_top', label: '수직뷰', title: '원근 왜곡 없는 90° 정밀 수직뷰' },
  { preset: 'cinema', label: '입체뷰', title: '입체 사선 시점' },
];

export interface TopBarHUDOptions {
  presenceMount: HTMLElement;
  headerMount: HTMLElement;
  store: AppStore;
  actions: AppActions;
  onOpenSetup: () => void;
  onOpenOptions: () => void;
  onOpenNickname: () => void;
  onRequestLeaveOnline: () => void;
}

export class TopBarHUD {
  public readonly presenceBadgeEl: HTMLElement;
  public readonly topBarEl: HTMLElement;
  private readonly presenceCountEl: HTMLElement;
  private readonly presenceDetailEl: HTMLElement;
  private readonly brandTitleEl: HTMLElement;
  private readonly metaBadgeEl: HTMLElement;
  private readonly coordBadgeEl: HTMLElement;
  private readonly onlinePillEl: HTMLElement;
  private readonly onlinePillTextEl: HTMLElement;
  private readonly leaveOnlineBtn: HTMLButtonElement;
  private readonly topNickLabelEl: HTMLElement;
  private readonly muteBtn: HTMLButtonElement;
  private readonly volumeSlider: HTMLInputElement;
  private readonly camBtns: HTMLButtonElement[] = [];
  private readonly disposables = createDisposableGroup();
  private volRafId: number | null = null;
  private pendingVol = 0.78;
  private readonly store: AppStore;
  private readonly actions: AppActions;

  constructor(opts: TopBarHUDOptions) {
    this.store = opts.store;
    this.actions = opts.actions;
    const init = opts.store.getState();

    this.presenceCountEl = el('strong', { id: 'web-presence-count', text: '1' });
    this.presenceDetailEl = el('span', { id: 'web-presence-detail', className: 'presence-detail hidden' });
    this.presenceBadgeEl = el(
      'div',
      {
        id: 'web-live-users-badge',
        className: `web-live-users-badge interactive${init.online.isElectron ? ' hidden' : ''}`,
        title: '웹 실시간 접속자 수',
      },
      el('span', { className: 'presence-pulse-dot' }),
      el('span', { className: 'presence-main' }, '실시간 접속 ', this.presenceCountEl, '명'),
      this.presenceDetailEl
    );

    this.brandTitleEl = el('span', { id: 'ui-brand-title', className: 'brand-title', text: '수담 3D 바둑' });
    this.metaBadgeEl = el('span', { id: 'ui-meta-badge', className: 'game-meta-badge', text: '19줄 · 한국식 · 덤 6.5집' });
    this.coordBadgeEl = el('span', { id: 'ui-coord-badge', className: 'coord-badge', text: '대기 중' });
    this.onlinePillTextEl = el('span', { id: 'ui-online-pill-text', text: '온라인 대국' });
    this.onlinePillEl = el('span', { id: 'ui-online-pill', className: 'online-hud-pill hidden' }, el('span', { className: 'conn-dot' }), this.onlinePillTextEl);
    this.leaveOnlineBtn = el('button', { id: 'btn-leave-online', className: 'btn btn-sm btn-danger hidden', type: 'button', title: '온라인 대국방 나가기', text: '방 나가기' });

    const brandCluster = el(
      'div', { className: 'brand-cluster interactive' },
      el('div', { className: 'brand-seal', text: '手談' }),
      this.brandTitleEl, this.metaBadgeEl, this.coordBadgeEl, this.onlinePillEl, this.leaveOnlineBtn
    );

    this.topNickLabelEl = el('span', { id: 'top-nick-label', text: init.profile.nickname });
    const nickBtn = el(
      'button', { id: 'btn-profile-nick', className: 'btn btn-sm nick-pill-btn', type: 'button', title: '내 닉네임 변경' },
      el('span', { className: 'nick-dot' }), this.topNickLabelEl, el('span', { className: 'nick-edit-tag', text: '닉네임' })
    );
    for (const item of CAM_PRESETS) {
      this.camBtns.push(el('button', { className: 'btn btn-sm', type: 'button', title: item.title, text: item.label, dataset: { cam: item.preset } }));
    }
    const stirBtn = el('button', { id: 'btn-stir-bowls', className: 'btn btn-sm', type: 'button', title: '바둑통 속 바둑돌 잘그락 소리 듣기', text: '바둑통 잘그락' });
    this.muteBtn = el('button', { id: 'btn-mute', className: 'btn btn-sm', type: 'button', title: '음소거 전환', text: '음향' });
    this.volumeSlider = el('input', {
      id: 'slider-volume', className: 'volume-slider', type: 'range', min: '0', max: '100',
      value: String(Math.round(init.settings.soundVolume * 100)), attrs: { 'aria-label': '음량 조절' },
    });
    const setupBtn = el('button', { id: 'btn-open-setup', className: 'btn btn-sm btn-gold', type: 'button', text: '새 대국 · 온라인' });
    const tutBtn = el('button', { id: 'btn-open-tutorial', className: 'btn btn-sm btn-tutorial-nav', type: 'button', title: '초보자를 위한 바둑·오목 입문 튜토리얼', text: '입문 학습' });
    const optBtn = el('button', { id: 'btn-open-options', className: 'btn btn-sm', type: 'button', title: '조명 밝기 · 반상 선명도 · 모션 · 모바일 UI 설정', text: '⚙ 옵션' });
    const fsBtn = el('button', { id: 'btn-fullscreen', className: 'btn btn-sm', type: 'button', title: '전체화면 (F11)', text: '전체화면' });

    const topActions = el(
      'div', { className: 'top-actions interactive' },
      nickBtn, el('div', { className: 'divider-v' }),
      ...this.camBtns, el('div', { className: 'divider-v' }),
      stirBtn, el('div', { className: 'volume-wrap' }, this.muteBtn, this.volumeSlider),
      el('div', { className: 'divider-v' }), setupBtn, tutBtn, optBtn, fsBtn
    );

    this.topBarEl = el('div', { className: 'top-bar' }, brandCluster, topActions);
    opts.presenceMount.appendChild(this.presenceBadgeEl);
    opts.headerMount.appendChild(this.topBarEl);

    const d = this.disposables;
    d.add(on(nickBtn, 'click', opts.onOpenNickname));
    d.add(on(this.leaveOnlineBtn, 'click', opts.onRequestLeaveOnline));
    d.add(on(stirBtn, 'click', () => opts.actions.stirBowls()));
    d.add(on(this.muteBtn, 'click', () => opts.actions.toggleMute()));
    d.add(on(setupBtn, 'click', opts.onOpenSetup));
    d.add(on(tutBtn, 'click', () => opts.actions.openTutorialModal()));
    d.add(on(optBtn, 'click', opts.onOpenOptions));
    d.add(on(fsBtn, 'click', () => opts.actions.toggleFullscreen()));
    d.add(delegate<HTMLButtonElement>(topActions, 'click', '[data-cam]', (btn) => {
      const preset = btn.dataset.cam as CameraPreset | undefined;
      if (preset) opts.actions.setCameraPreset(preset);
    }));
    d.add(on(this.volumeSlider, 'input', () => {
      this.pendingVol = Number(this.volumeSlider.value) / 100;
      if (this.volRafId !== null) return;
      this.volRafId = window.requestAnimationFrame(() => {
        this.volRafId = null;
        this.actions.setVolume(this.pendingVol, false);
      });
    }));
    d.add(on(this.volumeSlider, 'change', () => {
      if (this.volRafId !== null) { window.cancelAnimationFrame(this.volRafId); this.volRafId = null; }
      this.actions.setVolume(Number(this.volumeSlider.value) / 100, true);
    }));

    d.add(this.store.subscribe('game', (g) => this.renderGame(g, this.store.select('online'))));
    d.add(this.store.subscribe('online', (o) => { this.renderOnline(o); this.renderGame(this.store.select('game'), o); }));
    d.add(this.store.subscribe('profile', (p) => this.renderProfile(p)));
    d.add(this.store.subscribe('settings', (s) => this.renderSettings(s)));

    this.renderProfile(init.profile);
    this.renderSettings(init.settings);
    this.renderOnline(init.online);
    this.renderGame(init.game, init.online);
  }

  private renderGame(game: GameSlice, online: OnlineSlice): void {
    const cfg = game.config;
    const isOmok = cfg.gameType === 'omok';
    this.brandTitleEl.textContent = isOmok ? '수담 3D 오목' : '수담 3D 바둑';
    this.coordBadgeEl.textContent = game.coordStatus || '대기 중';

    const isStealth = online.sessionRole === 'admin_stealth';
    const isSpectator = online.sessionRole === 'spectator' || isStealth;
    const modeText = isStealth
      ? '관리자 은밀 관전'
      : isSpectator ? '실시간 관전 중계'
      : cfg.mode === 'ai' ? `AI ${AI_LEVEL_LABELS[cfg.aiDifficulty]}`
      : cfg.mode === 'online' ? '온라인 실시간' : '2인 맞대국';

    if (isOmok) {
      const rule = (cfg.omokRuleset ?? 'renju') === 'renju' ? '렌주룰(금수)' : '자유룰';
      this.metaBadgeEl.textContent = `오목 ${cfg.boardSize}줄 · ${rule} · ${modeText}`;
    } else {
      const rule = cfg.ruleset === 'korean' ? '한국식' : '중국식';
      const hc = cfg.handicap >= 2 ? `${cfg.handicap}점 접바둑` : `덤 ${cfg.komi}집`;
      this.metaBadgeEl.textContent = `${cfg.boardSize}줄 · ${rule} · ${hc} · ${modeText}`;
    }
    for (const btn of this.camBtns) btn.classList.toggle('btn-active', btn.dataset.cam === game.activeCameraPreset);
  }

  private renderOnline(online: OnlineSlice): void {
    setHidden(this.presenceBadgeEl, online.isElectron);
    this.presenceCountEl.textContent = String(Math.max(1, online.presence.onlineUsers));
    const parts: string[] = [];
    if (online.presence.inGameUsers > 0) parts.push(`대국 ${online.presence.inGameUsers}`);
    if (online.presence.spectatingUsers > 0) parts.push(`관전 ${online.presence.spectatingUsers}`);
    this.presenceDetailEl.textContent = parts.length > 0 ? `(${parts.join(' · ')})` : '';
    setHidden(this.presenceDetailEl, parts.length === 0);

    const active = online.sessionRole !== 'none' && Boolean(online.roomCode);
    setHidden(this.onlinePillEl, !active);
    setHidden(this.leaveOnlineBtn, !active);
    if (!active || !online.roomCode) return;

    const isStealth = online.sessionRole === 'admin_stealth';
    const isSpectator = online.sessionRole === 'spectator' || isStealth;
    this.onlinePillEl.classList.toggle('stealth', isStealth);
    this.leaveOnlineBtn.textContent = isStealth ? '은밀 관전 종료' : isSpectator ? '관전 종료' : '방 나가기';
    if (isStealth) this.onlinePillTextEl.textContent = `🛡 은밀 관전 (${online.roomCode})`;
    else if (isSpectator) this.onlinePillTextEl.textContent = `👁 실시간 관전 (${online.roomCode}) · 관전자 ${online.spectatorCount}명`;
    else {
      const stoneTxt = online.myColor === BLACK ? '흑번' : online.myColor === WHITE ? '백번' : '';
      const pingPart = typeof online.pingMs === 'number' ? ` · ${online.pingMs}ms` : '';
      const specPart = online.spectatorCount > 0 ? ` · 👁 ${online.spectatorCount}명` : '';
      this.onlinePillTextEl.textContent = `방 ${online.roomCode}${stoneTxt ? ` (${stoneTxt})` : ''}${pingPart}${specPart}`;
    }
  }

  private renderProfile(profile: ProfileSlice): void { this.topNickLabelEl.textContent = profile.nickname; }

  private renderSettings(s: UserSettings): void {
    if (document.activeElement !== this.volumeSlider) this.volumeSlider.value = String(Math.round(s.soundVolume * 100));
    this.muteBtn.textContent = s.soundMuted ? '음소거됨' : '음향';
    this.muteBtn.classList.toggle('btn-danger', s.soundMuted);
    this.muteBtn.setAttribute('aria-pressed', String(s.soundMuted));
  }

  public dispose(): void {
    if (this.volRafId !== null) window.cancelAnimationFrame(this.volRafId);
    this.disposables.dispose();
    this.presenceBadgeEl.remove();
    this.topBarEl.remove();
  }
}
