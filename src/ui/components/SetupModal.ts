import { AIDifficulty, BLACK, BoardSize, GameConfig, GameType, OmokRulesetType, PlayerColor, RulesetType, WHITE } from '../../rules/types';
import { QuickMatchSizePref } from '../../online/types';
import { AppStore } from '../../app/AppStore';
import { EventBus } from '../../app/EventBus';
import { AppActions, AppEvents, EngineStatusState } from '../../app/types';
import { createDisposableGroup, el, ModalStackManager, on, setHidden } from '../dom';
import type { LobbyPanel } from './LobbyPanel';

export const AI_LEVEL_NAMES: Record<AIDifficulty, string> = { 1: '입문', 2: '초급', 3: '중급', 4: '고급', 5: '마스터' };

export const AI_LEVEL_DESCRIPTIONS: Record<AIDifficulty, string> = {
  1: 'Lv.1 입문 — KataGo 신경망·PUCT 기반이지만 아주 쉽게 두어 바둑 규칙과 따내기를 부담 없이 익힐 수 있습니다.',
  2: 'Lv.2 초급 — KataGo 신경망 감각을 가볍게 완화해 단수·활로 등 기초 수읽기 연습에 알맞은 쉬운 대국입니다.',
  3: 'Lv.3 중급 — KataGo 신경망·PUCT 기반의 자연스러운 착수를 구사하되, 일반인도 편하게 즐기고 승리할 수 있는 표준 난이도입니다.',
  4: 'Lv.4 고급 — KataGo 신경망·PUCT 정밀 탐색과 축·환격·맥점을 결합해 치열한 포석·전투를 펼칩니다.',
  5: 'Lv.5 마스터 — KataGo 풀 신경망·PUCT 수읽기와 형세 판단으로 최고 수준의 빈틈없는 승부를 구사합니다.',
};

export const OMOK_AI_LEVEL_DESCRIPTIONS: Record<AIDifficulty, string> = {
  1: 'Lv.1 입문 — KataGo PUCT·VCF 기반이지만 아주 쉽게 두어 오목 규칙과 5목 만들기를 부담 없이 익힐 수 있습니다.',
  2: 'Lv.2 초급 — KataGo PUCT 감각을 가볍게 완화해 기본적인 3·4 방어와 연습 대국을 쉽게 즐길 수 있습니다.',
  3: 'Lv.3 중급 — KataGo PUCT·VCF 기반의 자연스러운 공방 감각을 갖추되, 일반인도 편하게 즐기고 승리할 수 있는 표준 난이도입니다.',
  4: 'Lv.4 고급 — KataGo PUCT 탐색과 VCF(연속 4수 필승)를 결합해 날카롭고 공격적인 포석·전투를 구사합니다.',
  5: 'Lv.5 마스터 — KataGo PUCT·딥 VCF와 공수 완급 조절로 최고 수준의 정밀 수읽기와 냉철한 승부를 펼칩니다.',
};

export function parseTimePreset(preset: string) {
  switch (preset) {
    case '5m_30s': return { mainTimeSeconds: 300, byoyomiSeconds: 30, byoyomiPeriods: 3 };
    case '20m_40s': return { mainTimeSeconds: 1200, byoyomiSeconds: 40, byoyomiPeriods: 3 };
    case '0m_30s': return { mainTimeSeconds: 0, byoyomiSeconds: 30, byoyomiPeriods: 3 };
    case 'unlimited': return { mainTimeSeconds: 0, byoyomiSeconds: 0, byoyomiPeriods: 0 };
    default: return { mainTimeSeconds: 600, byoyomiSeconds: 30, byoyomiPeriods: 3 };
  }
}

export type SegItem = readonly [value: string, label: string, hidden?: boolean];
export interface SegGroupHandle { element: HTMLElement; setValue: (v: string) => void; setVisibleValues: (vis: ReadonlySet<string>) => void; }
export interface RulePresetState {
  gameType: GameType; omokRuleset: OmokRulesetType; boardSize: BoardSize;
  sizePref: QuickMatchSizePref; ruleset: RulesetType; handicap: number; komi: number;
}

export const createRulePresetState = (): RulePresetState => ({
  gameType: 'baduk', omokRuleset: 'renju', boardSize: 19, sizePref: 'any',
  ruleset: 'korean', handicap: 0, komi: 6.5,
});

export const getDefaultKomi = (ruleset: RulesetType, handicap: number): number =>
  handicap >= 2 ? 0.5 : ruleset === 'korean' ? 6.5 : 7.5;

export const visibleSizesForGameType = (gameType: GameType, allowAny = false): ReadonlySet<string> =>
  new Set([...(allowAny ? ['any'] : []), ...(gameType === 'omok' ? ['15', '19'] : ['19', '13', '9'])]);

export function formatEngineBadgeText(gameType: GameType, status: EngineStatusState): string {
  if (gameType === 'omok') return '엔진: KataGo · KataGomo (PUCT · VCF 하이브리드)';
  if (status.nativeAvailable) return '엔진: KataGo v1.18 Native Eigen · PUCT';
  return '엔진: KataGo (b6c96 Neural · PUCT)';
}

export function createSegGroup(id: string, items: ReadonlyArray<SegItem>, initial: string, onSelect: (val: string) => void, extraClass = ''): SegGroupHandle {
  const group = el('div', { id, className: extraClass ? `seg-group ${extraClass}` : 'seg-group' });
  const btns = items.map(([value, label, hidden]) => {
    const btn = el('button', {
      type: 'button', text: label, dataset: { val: value },
      className: `seg-btn${value === initial ? ' selected' : ''}${hidden ? ' hidden' : ''}`,
    });
    btn.addEventListener('click', () => { setValue(value); onSelect(value); });
    group.appendChild(btn);
    return btn;
  });
  const setValue = (val: string) => { for (const b of btns) b.classList.toggle('selected', b.dataset.val === val); };
  const setVisibleValues = (vis: ReadonlySet<string>) => { for (const b of btns) setHidden(b, !vis.has(b.dataset.val ?? '')); };
  return { element: group, setValue, setVisibleValues };
}

export function createTimeSelect(id: string, initial: string, compact: boolean, onChange: (v: string) => void): HTMLSelectElement {
  const opts: ReadonlyArray<[string, string]> = compact
    ? [['10m_30s', '10분 + 초읽기 30초 3회'], ['5m_30s', '5분 + 초읽기 30초 3회'], ['20m_40s', '20분 + 초읽기 40초 3회'], ['0m_30s', '초읽기 30초 3회'], ['unlimited', '시간 무제한']]
    : [['10m_30s', '표준 대국 (제한시간 10분 + 초읽기 30초 3회)'], ['5m_30s', '속기 대국 (제한시간 5분 + 초읽기 30초 3회)'], ['20m_40s', '장고 대국 (제한시간 20분 + 초읽기 40초 3회)'], ['0m_30s', '초읽기 전용 (30초 3회)'], ['unlimited', '시간 무제한 (여유로운 수담)']];
  const sel = el('select', { id, className: 'select-input' });
  for (const [v, t] of opts) { const o = el('option', { value: v, text: t }); if (v === initial) o.selected = true; sel.appendChild(o); }
  sel.addEventListener('change', () => onChange(sel.value));
  return sel;
}

export function createField(label: string, child: Node, cls = 'form-section', forId?: string, labelId?: string): HTMLElement {
  const lbl = forId
    ? el('label', { id: labelId, className: 'form-label', htmlFor: forId, text: label })
    : el('span', { id: labelId, className: 'form-label', text: label });
  return el('div', { className: cls }, lbl, child);
}

/** Shared Baduk/Omok rule, size, handicap & komi controls reused by SetupModal and LobbyPanel. */
export function createSharedRuleControls(
  state: RulePresetState,
  ids: { gameType: string; size: string; badukRulesSec: string; badukRule: string; omokRulesSec: string; omokRule: string; handicapSec: string; handicap: string; komi: string; },
  compact: boolean
) {
  const hcSel = el('select', { id: ids.handicap, className: 'select-input' });
  for (const [v, t] of [['0', '호선 (맞바둑)'], ['2', compact ? '2점 접바둑' : '2점 접바둑 (백 선수)'], ...[3, 4, 5, 6, 7, 8, 9].map((n) => [String(n), `${n}점 접바둑`])]) {
    const o = el('option', { value: v, text: t }); if (v === String(state.handicap)) o.selected = true; hcSel.appendChild(o);
  }
  const komiInp = el('input', { id: ids.komi, type: 'number', step: '0.5', className: 'num-input', value: String(state.komi) });
  const syncKomi = () => { state.komi = getDefaultKomi(state.ruleset, state.handicap); komiInp.value = String(state.komi); };
  hcSel.addEventListener('change', () => { state.handicap = Number(hcSel.value); syncKomi(); });
  komiInp.addEventListener('change', () => { const p = parseFloat(komiInp.value); if (!Number.isNaN(p)) state.komi = p; });

  const sizeSeg = createSegGroup(ids.size, compact
    ? [['19', '19줄'], ['15', '15줄', true], ['13', '13줄'], ['9', '9줄']]
    : [['19', '19줄 (정식 대국)'], ['15', '15줄 (오목 표준)', true], ['13', '13줄 (중형 전략)'], ['9', '9줄 (입문·속기)']],
    String(state.boardSize), (v) => { state.boardSize = Number(v) as BoardSize; });
  const ruleSeg = createSegGroup(ids.badukRule, compact
    ? [['korean', '한국식'], ['chinese', '중국식']]
    : [['korean', '한국식 규칙 (집 + 사석)'], ['chinese', '중국식 규칙 (생존돌 + 집 면적)']],
    state.ruleset, (v) => { state.ruleset = v as RulesetType; syncKomi(); });
  const omokSeg = createSegGroup(ids.omokRule, compact
    ? [['renju', '렌주룰'], ['freestyle', '자유룰']]
    : [['renju', '렌주룰 (흑 3·3 / 4·4 / 장목 금수)'], ['freestyle', '자유룰 (흑·백 금수 없음)']],
    state.omokRuleset, (v) => { state.omokRuleset = v as OmokRulesetType; });
  const badukRulesSec = el('div', { id: ids.badukRulesSec, className: compact ? '' : 'form-section' },
    el('span', { className: 'form-label', text: compact ? '계가 규칙' : '바둑 규칙 및 계가 방식' }), ruleSeg.element);
  const omokRulesSec = el('div', { id: ids.omokRulesSec, className: compact ? 'hidden' : 'form-section hidden' },
    el('span', { className: 'form-label', text: '오목 규칙' }), omokSeg.element);
  const handicapSec = el('div', { id: ids.handicapSec, className: 'form-row-2 form-section' },
    createField('접바둑 (치석)', hcSel, '', ids.handicap),
    createField(compact ? '덤 (집)' : '덤 (Komi, 집)', komiInp, '', ids.komi));

  const syncUI = () => {
    const isOmok = state.gameType === 'omok';
    setHidden(badukRulesSec, isOmok); setHidden(handicapSec, isOmok); setHidden(omokRulesSec, !isOmok);
    sizeSeg.setVisibleValues(visibleSizesForGameType(state.gameType, false));
    if (isOmok && state.boardSize !== 15 && state.boardSize !== 19) state.boardSize = 15;
    else if (!isOmok && state.boardSize === 15) state.boardSize = 19;
    sizeSeg.setValue(String(state.boardSize));
  };
  const gameTypeSeg = createSegGroup(ids.gameType, compact
    ? [['baduk', '정통 바둑'], ['omok', '오목 (Omok)']]
    : [['baduk', '정통 바둑 (Baduk)'], ['omok', '오목 (Omok · 5목)']],
    state.gameType, (v) => { state.gameType = v as GameType; state.boardSize = state.gameType === 'omok' ? 15 : 19; syncUI(); });

  return { gameTypeEl: gameTypeSeg.element, sizeEl: sizeSeg.element, badukRulesSec, omokRulesSec, handicapSec, syncUI };
}

export interface SetupModalOptions {
  store: AppStore; events: EventBus<AppEvents>; actions: AppActions;
  modals: ModalStackManager; lobbyPanel: LobbyPanel; onToast: (msg: string, isError?: boolean) => void;
}

export class SetupModal {
  public readonly element: HTMLElement;
  private readonly store: AppStore; private readonly actions: AppActions;
  private readonly modals: ModalStackManager; private readonly lobbyPanel: LobbyPanel;
  private readonly onToast: (msg: string, isError?: boolean) => void;
  private readonly disposables = createDisposableGroup();
  private readonly draft = createRulePresetState();
  private draftMode: 'ai' | 'local2p' | 'online' = 'ai';
  private draftDifficulty: AIDifficulty = 3;
  private draftColorChoice: 'black' | 'white' | 'random' = 'black';
  private draftTimePreset = '10m_30s';
  private lastEngineText = '';
  private readonly nickInputEl: HTMLInputElement; private readonly closeBtnEl: HTMLButtonElement;
  private readonly modeSeg: SegGroupHandle; private readonly offlineWrapEl: HTMLElement;
  private readonly aiPanelEl: HTMLElement; private readonly aiDescEl: HTMLElement;
  private readonly engineDotEl: HTMLElement; private readonly engineBadgeTextEl: HTMLElement;

  constructor(options: SetupModalOptions) {
    this.store = options.store; this.actions = options.actions;
    this.modals = options.modals; this.lobbyPanel = options.lobbyPanel; this.onToast = options.onToast;

    this.nickInputEl = el('input', {
      id: 'inp-setup-nick', type: 'text', className: 'text-input', maxLength: 14,
      value: this.store.select('profile').nickname, placeholder: '닉네임 입력 (최대 14자)',
    });
    this.closeBtnEl = el('button', { id: 'btn-close-setup', type: 'button', className: 'btn btn-sm', text: '닫기' });
    this.modeSeg = createSegGroup('seg-mode', [
      ['ai', '1인 대국 (인공지능)'], ['local2p', '2인 대국 (맞대국)'], ['online', '온라인 멀티 (실시간)'],
    ], this.draftMode, (v) => this.applyMode(v as 'ai' | 'local2p' | 'online'));

    const rules = createSharedRuleControls(this.draft, {
      gameType: 'seg-game-type', size: 'seg-size', badukRulesSec: 'offline-baduk-rules-sec',
      badukRule: 'seg-ruleset', omokRulesSec: 'offline-omok-rules-sec', omokRule: 'seg-omok-ruleset',
      handicapSec: 'offline-baduk-handicap-sec', handicap: 'sel-handicap', komi: 'inp-komi',
    }, false);
    const origSync = rules.syncUI;
    const syncAll = () => { origSync(); this.syncAiHint(); this.refreshEngineBadge(); };

    this.aiDescEl = el('div', { id: 'ai-desc-hint', className: 'ai-desc-hint', text: AI_LEVEL_DESCRIPTIONS[3] });
    this.lastEngineText = formatEngineBadgeText(this.draft.gameType, this.store.select('game').engineStatus);
    this.engineDotEl = el('span', { className: 'ai-engine-dot' });
    this.engineBadgeTextEl = el('span', { id: 'ai-engine-badge-text', text: this.lastEngineText });
    const diffSeg = createSegGroup('seg-difficulty', ([1, 2, 3, 4, 5] as AIDifficulty[]).map((lv) => [String(lv), AI_LEVEL_NAMES[lv]] as const), String(this.draftDifficulty), (v) => {
      this.draftDifficulty = Number(v) as AIDifficulty; this.syncAiHint();
    });
    const colorSeg = createSegGroup('seg-color', [['black', '흑 (선번)'], ['white', '백 (덤 수령)'], ['random', '돌가리기 (랜덤)']], this.draftColorChoice, (v) => {
      this.draftColorChoice = v as 'black' | 'white' | 'random';
    });

    this.aiPanelEl = el('div', { id: 'ai-options-panel' },
      el('div', { className: 'form-section' }, el('span', { className: 'form-label', text: '인공지능 난이도 (5단계)' }), diffSeg.element, this.aiDescEl,
        el('div', { id: 'ai-engine-badge', className: 'ai-engine-badge' }, this.engineDotEl, this.engineBadgeTextEl)),
      createField('내 돌 선택', colorSeg.element));
    const startBtn = el('button', { id: 'btn-start-game', type: 'button', className: 'btn btn-gold', text: '대국 시작하기' });
    this.offlineWrapEl = el('div', { id: 'offline-options-wrap' },
      createField('종목 선택', rules.gameTypeEl), this.aiPanelEl,
      createField('판 크기', rules.sizeEl, 'form-section', undefined, 'lbl-offline-size'),
      rules.badukRulesSec, rules.omokRulesSec, rules.handicapSec,
      createField('제한시간 및 초읽기', createTimeSelect('sel-time', this.draftTimePreset, false, (v) => { this.draftTimePreset = v; }), 'form-section', 'sel-time'),
      el('div', { className: 'modal-footer' }, startBtn));
    const card = el('div', { className: 'modal-card modal-wide' },
      el('div', { className: 'modal-header' }, el('h2', { text: '대국 설정 — 수담(手談)' }),
        el('div', { className: 'modal-header-actions' },
          el('button', { id: 'btn-setup-open-tutorial', type: 'button', className: 'btn btn-sm btn-tutorial-nav', text: '📖 초보자 입문·학습', on: { click: () => this.actions.openTutorialModal() } }),
          this.closeBtnEl)),
      el('div', { className: 'nickname-bar' }, el('span', { className: 'nickname-bar-label', text: '내 닉네임' }), this.nickInputEl,
        el('button', { id: 'btn-setup-nick-random', type: 'button', className: 'btn btn-sm', title: '멋진 바둑 닉네임 자동 추천', text: '랜덤', on: { click: () => { const s = this.actions.saveNickname(this.actions.generateRandomNickname()); this.nickInputEl.value = s; this.onToast(`새 닉네임 '${s}' 적용 완료`); } } }),
        el('button', { id: 'btn-setup-nick-save', type: 'button', className: 'btn btn-sm btn-gold', text: '저장', on: { click: () => this.commitNick() } })),
      createField('대국 모드 선택', this.modeSeg.element), this.offlineWrapEl, this.lobbyPanel.element);
    this.element = el('div', { id: 'modal-setup', className: 'modal-backdrop hidden' }, card);

    this.disposables.add(on(this.closeBtnEl, 'click', () => this.close()));
    this.disposables.add(on(startBtn, 'click', () => this.submitOfflineGame()));
    this.disposables.add(on(this.nickInputEl, 'keydown', (ev) => { if (ev.key === 'Enter') this.commitNick(); }));
    this.disposables.add(on(rules.gameTypeEl, 'click', () => queueMicrotask(syncAll)));
    this.disposables.add(this.modals.register('setup', this.element, { dialogEl: card, ariaLabel: '대국 설정', dismissOnBackdrop: true, dismissOnEscape: true }));
    this.disposables.add(this.store.subscribe('game', () => this.refreshEngineBadge()));
    this.disposables.add(this.store.subscribe('profile', (p) => { if (document.activeElement !== this.nickInputEl) this.nickInputEl.value = p.nickname; }));
    this.disposables.add(this.store.subscribe('ui', (u) => { if (u.hasGameStarted) setHidden(this.closeBtnEl, false); }));
    this.disposables.add(options.events.on('openSetup', (p) => { if (p?.joinCode) this.openOnlineJoinWithCode(p.joinCode); else this.open(Boolean(p?.onlineTab)); }));
    this.disposables.add(options.events.on('closeSetup', () => this.close()));
    this.disposables.add(options.events.on('gameStartedCloseModals', () => this.markGameStarted()));
    syncAll();
  }

  private refreshEngineBadge(): void {
    const status = this.store.select('game').engineStatus;
    const next = formatEngineBadgeText(this.draft.gameType, status);
    if (next !== this.lastEngineText) { this.lastEngineText = next; this.engineBadgeTextEl.textContent = next; }
    this.engineDotEl.className = `ai-engine-dot${!status.loaded ? ' loading' : this.draft.gameType === 'baduk' && !status.nativeAvailable ? ' fallback' : ''}`;
  }
  private syncAiHint(): void {
    this.aiDescEl.textContent = (this.draft.gameType === 'omok' ? OMOK_AI_LEVEL_DESCRIPTIONS : AI_LEVEL_DESCRIPTIONS)[this.draftDifficulty];
  }
  private applyMode(mode: 'ai' | 'local2p' | 'online'): void {
    this.draftMode = mode;
    const isOnline = mode === 'online';
    setHidden(this.offlineWrapEl, isOnline); setHidden(this.lobbyPanel.element, !isOnline); setHidden(this.aiPanelEl, mode !== 'ai');
    if (isOnline) { this.syncNicknameSilently(); this.actions.enterOnlineTab(); }
  }
  private commitNick(): void {
    const saved = this.actions.saveNickname(this.nickInputEl.value);
    this.nickInputEl.value = saved; this.onToast(`닉네임이 '${saved}'(으)로 저장되었습니다.`);
  }
  public syncNicknameSilently(): void {
    const raw = this.nickInputEl.value.trim();
    if (raw && raw !== this.store.select('profile').nickname) this.nickInputEl.value = this.actions.saveNickname(raw);
  }
  private submitOfflineGame(): void {
    this.syncNicknameSilently();
    const humanColor: PlayerColor = this.draftColorChoice === 'white' ? WHITE : this.draftColorChoice === 'random' ? (Math.random() < 0.5 ? BLACK : WHITE) : BLACK;
    const myNick = this.store.select('profile').nickname;
    const aiLabel = `AI ${AI_LEVEL_NAMES[this.draftDifficulty]} (Lv.${this.draftDifficulty})`;
    const mode = this.draftMode === 'online' ? 'local2p' : this.draftMode;
    const isOmok = this.draft.gameType === 'omok';
    const cfg: GameConfig = {
      boardSize: this.draft.boardSize, ruleset: this.draft.ruleset, gameType: this.draft.gameType, omokRuleset: this.draft.omokRuleset,
      handicap: isOmok ? 0 : this.draft.handicap, komi: isOmok ? 0 : this.draft.komi, superko: true,
      mode, humanColor, aiDifficulty: this.draftDifficulty, ...parseTimePreset(this.draftTimePreset),
      blackName: mode === 'ai' ? (humanColor === BLACK ? myNick : aiLabel) : `${myNick} (흑)`,
      whiteName: mode === 'ai' ? (humanColor === WHITE ? myNick : aiLabel) : '백 대국자',
    };
    this.markGameStarted(); this.actions.startNewGame(cfg);
  }
  public markGameStarted(): void { setHidden(this.closeBtnEl, false); this.modals.close('setup', true); }
  public open(selectOnlineTab = false): void {
    this.nickInputEl.value = this.store.select('profile').nickname; this.modals.open('setup');
    if (selectOnlineTab) { this.modeSeg.setValue('online'); this.applyMode('online'); }
  }
  public openOnlineJoinWithCode(roomCode: string): void { this.open(true); this.lobbyPanel.switchSubTab('join'); this.lobbyPanel.setJoinCode(roomCode); }
  public close(): void { this.modals.close('setup'); }
  public dispose(): void { this.disposables.dispose(); }
}
