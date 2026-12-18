import { BoardSize, GameType, OmokRulesetType } from '../../rules/types';
import { OnlineSessionPhase, OnlineTransportStatus, QuickMatchSizePref, RoomSummary } from '../../online/types';
import { AppStore } from '../../app/AppStore';
import { EventBus } from '../../app/EventBus';
import { AppActions, AppEvents } from '../../app/types';
import { clearNode, createDisposableGroup, delegate, el, ModalStackManager, on, setHidden } from '../dom';
import { createField, createRulePresetState, createSegGroup, createSharedRuleControls, createTimeSelect, parseTimePreset, SegGroupHandle, visibleSizesForGameType } from './SetupModal';

export interface LobbyPanelOptions {
  store: AppStore; events: EventBus<AppEvents>; actions: AppActions; modals: ModalStackManager;
  onToast: (msg: string, isError?: boolean) => void; onBeforeOnlineAction?: () => void;
}

export class LobbyPanel {
  public readonly element: HTMLElement;
  public readonly passwordModalEl: HTMLElement;
  private readonly store: AppStore; private readonly actions: AppActions;
  private readonly modals: ModalStackManager; private readonly onToast: (msg: string, isError?: boolean) => void;
  private readonly onBeforeOnlineAction?: () => void;
  private readonly disposables = createDisposableGroup();
  private readonly qm = createRulePresetState(); private readonly room = createRulePresetState();
  private roomVis: 'public' | 'private' = 'public'; private roomTimePreset = '10m_30s';
  private roomHostColor: 'black' | 'white' | 'random' = 'random'; private roomFilter: 'all' | 'waiting' | 'in_game' = 'all';
  private cachedOpenRooms: ReadonlyArray<RoomSummary> = [];
  private readonly roomCardCache = new Map<string, { el: HTMLElement; sig: string }>();
  private pendingPasswordPrompt: { action: 'join' | 'spectate'; roomCode: string } | null = null;
  private lastPasswordSeq = -1; private lastWaitingRoomCode: string | null = null;
  private qmElapsedTimer: number | null = null; private qmStartTs = 0;

  private readonly statusDotEl: HTMLElement; private readonly statusTextEl: HTMLElement;
  private readonly subTabSeg: SegGroupHandle; private readonly subQuickEl: HTMLElement;
  private readonly subCreateEl: HTMLElement; private readonly subJoinEl: HTMLElement;
  private readonly qmIdleBoxEl: HTMLElement; private readonly qmSearchingBoxEl: HTMLElement;
  private readonly qmTimerTextEl: HTMLElement; private readonly qmOmokSec: HTMLElement;
  private readonly qmSizeSeg: SegGroupHandle; private readonly createFormBoxEl: HTMLElement;
  private readonly roomTitleInputEl: HTMLInputElement; private readonly roomPasswordWrapEl: HTMLElement;
  private readonly roomPasswordInputEl: HTMLInputElement; private readonly waitingRoomBoxEl: HTMLElement;
  private readonly waitingRoomCodeEl: HTMLElement; private readonly waitingRoomMetaEl: HTMLElement;
  private readonly joinCodeInputEl: HTMLInputElement; private readonly joiningStatusMsgEl: HTMLElement;
  private readonly openRoomsListEl: HTMLElement; private readonly pwTitleEl: HTMLElement;
  private readonly pwDescEl: HTMLElement; private readonly pwErrorEl: HTMLElement; private readonly pwInputEl: HTMLInputElement;

  constructor(options: LobbyPanelOptions) {
    this.store = options.store; this.actions = options.actions; this.modals = options.modals;
    this.onToast = options.onToast; this.onBeforeOnlineAction = options.onBeforeOnlineAction;

    this.statusDotEl = el('span', { id: 'online-status-dot', className: 'status-indicator' });
    this.statusTextEl = el('span', { id: 'online-status-text', text: '온라인 매칭 중계망 준비 중...' });
    this.subTabSeg = createSegGroup('seg-online-sub', [['quick', '빠른 매칭'], ['create', '방 만들기'], ['join', '방 참가 · 대기실 목록']], 'quick', (v) => this.switchSubTab(v as 'quick' | 'create' | 'join'));

    const qmGameSeg = createSegGroup('seg-qm-gametype', [['baduk', '정통 바둑'], ['omok', '오목']], this.qm.gameType, (v) => { this.qm.gameType = v as GameType; this.syncQmGameType(); });
    const qmOmokSeg = createSegGroup('seg-qm-omok-rule', [['renju', '렌주룰'], ['freestyle', '자유룰']], this.qm.omokRuleset, (v) => { this.qm.omokRuleset = v as OmokRulesetType; });
    this.qmOmokSec = el('div', { id: 'qm-omok-ruleset-sec', className: 'hidden' }, el('span', { className: 'form-label', text: '오목 규칙' }), qmOmokSeg.element);
    this.qmSizeSeg = createSegGroup('seg-qm-size', [['any', '전체 (가장 빠름)'], ['19', '19줄'], ['15', '15줄', true], ['13', '13줄'], ['9', '9줄']], String(this.qm.sizePref), (v) => { this.qm.sizePref = v === 'any' ? 'any' : (Number(v) as BoardSize); });
    this.qmIdleBoxEl = el('div', { id: 'qm-idle-box' },
      el('div', { className: 'qm-hero' }, el('h4', { text: '실시간 자동 빠른 매칭' }), el('p', { text: '접속 중인 다른 대국자와 즉시 연결되어 흑·백 돌가리기 후 실시간 2인 대국을 시작합니다.' })),
      el('div', { className: 'form-row-2 form-section' }, createField('매칭 종목', qmGameSeg.element, ''), this.qmOmokSec),
      createField('선호 판 크기', this.qmSizeSeg.element),
      el('div', { className: 'qm-start-wrap' }, el('button', { id: 'btn-qm-start', type: 'button', className: 'btn btn-gold btn-lg', text: '빠른 매칭 시작하기', on: { click: () => { this.onBeforeOnlineAction?.(); this.actions.startQuickMatch(this.qm.sizePref as QuickMatchSizePref, this.qm.gameType, this.qm.omokRuleset); } } }))
    );
    this.qmTimerTextEl = el('div', { id: 'qm-timer-text', className: 'qm-timer-text', text: '상대 대국자를 탐색하는 중... (00:00)' });
    this.qmSearchingBoxEl = el('div', { id: 'qm-searching-box', className: 'qm-searching-box hidden' },
      el('div', { className: 'stone-radar' }, el('div', { className: 'stone-radar-core' })), this.qmTimerTextEl,
      el('p', { className: 'online-sub-desc', text: '조건이 맞는 상대가 접속하면 자동으로 대국실이 열립니다.' }),
      el('button', { id: 'btn-qm-cancel', type: 'button', className: 'btn btn-danger', text: '매칭 탐색 취소', on: { click: () => this.actions.cancelOnlineWait() } })
    );
    this.subQuickEl = el('div', { id: 'online-sub-quick', className: 'online-sub-box' }, this.qmIdleBoxEl, this.qmSearchingBoxEl);

    this.roomTitleInputEl = el('input', { id: 'inp-room-title', type: 'text', className: 'text-input', maxLength: 28, placeholder: '예: 즐거운 수담 한 판 두실 분!' });
    this.roomPasswordInputEl = el('input', { id: 'inp-room-password', type: 'password', className: 'text-input', maxLength: 24, placeholder: '대국 입장 및 관전용 비밀번호를 입력하세요' });
    this.roomPasswordWrapEl = createField('비공개방 비밀번호 (방 목록에는 표시되지만 비밀번호 입력 시에만 입장/관전 가능)', this.roomPasswordInputEl, 'form-section hidden', 'inp-room-password');
    this.roomPasswordWrapEl.id = 'room-password-wrap';
    const visSeg = createSegGroup('seg-room-vis', [['public', '공개방'], ['private', '비공개 비밀번호방']], this.roomVis, (v) => {
      this.roomVis = v as 'public' | 'private'; setHidden(this.roomPasswordWrapEl, this.roomVis !== 'private');
      if (this.roomVis === 'private') this.roomPasswordInputEl.focus();
    });
    const roomRules = createSharedRuleControls(this.room, {
      gameType: 'seg-room-gametype', size: 'seg-room-size', badukRulesSec: 'room-baduk-rules-sec',
      badukRule: 'seg-room-rule', omokRulesSec: 'room-omok-rules-sec', omokRule: 'seg-room-omok-rule',
      handicapSec: 'room-baduk-handicap-sec', handicap: 'sel-room-handicap', komi: 'inp-room-komi',
    }, true);
    const roomColorSeg = createSegGroup('seg-room-color', [['black', '흑'], ['white', '백'], ['random', '돌가리기']], this.roomHostColor, (v) => { this.roomHostColor = v as 'black' | 'white' | 'random'; });
    this.createFormBoxEl = el('div', { id: 'create-form-box' },
      el('div', { className: 'form-row-2 form-section' }, createField('대국방 이름', this.roomTitleInputEl, '', 'inp-room-title'), createField('공개 설정', visSeg.element, '')),
      this.roomPasswordWrapEl,
      createField('종목 선택', roomRules.gameTypeEl),
      el('div', { className: 'form-row-2 form-section' }, createField('판 크기', roomRules.sizeEl, ''), roomRules.badukRulesSec, roomRules.omokRulesSec),
      roomRules.handicapSec,
      el('div', { className: 'form-row-2 form-section' }, createField('제한시간', createTimeSelect('sel-room-time', this.roomTimePreset, true, (v) => { this.roomTimePreset = v; }), '', 'sel-room-time'), createField('방장 돌 선택', roomColorSeg.element, '')),
      el('div', { className: 'modal-footer' }, el('button', { id: 'btn-create-room', type: 'button', className: 'btn btn-gold', text: '온라인 대국방 만들기', on: { click: () => this.submitCreateRoom() } }))
    );

    this.waitingRoomCodeEl = el('div', { id: 'waiting-room-code', className: 'room-code-big selectable-text', text: '------' });
    this.waitingRoomMetaEl = el('div', { id: 'waiting-room-meta', className: 'waiting-room-meta' });
    this.waitingRoomBoxEl = el('div', { id: 'waiting-room-box', className: 'waiting-room-box hidden' },
      el('div', { className: 'waiting-room-label', text: '대국방 입장 코드 (상대방에게 공유하세요)' }), this.waitingRoomCodeEl,
      el('div', { className: 'waiting-room-actions' },
        el('button', { id: 'btn-copy-code', type: 'button', className: 'btn btn-sm btn-gold', text: '방 코드 복사', on: { click: () => this.copyText(this.waitingRoomCodeEl.textContent?.trim() || '', '방 코드가 클립보드에 복사되었습니다.') } }),
        el('button', { id: 'btn-copy-invite', type: 'button', className: 'btn btn-sm', text: '초대 링크 복사', on: { click: () => this.copyText(this.actions.getInviteUrl(), '초대 링크가 복사되었습니다! 친구에게 전달해 보세요.') } })
      ),
      this.waitingRoomMetaEl,
      el('div', { className: 'waiting-pulse-msg', text: '상대 대국자 입장 대기 중... 입장 시 즉시 대국이 시작됩니다.' }),
      el('button', { id: 'btn-cancel-room', type: 'button', className: 'btn btn-danger', text: '대기방 닫기', on: { click: () => this.actions.cancelOnlineWait() } })
    );
    this.subCreateEl = el('div', { id: 'online-sub-create', className: 'online-sub-box hidden' }, this.createFormBoxEl, this.waitingRoomBoxEl);

    this.joinCodeInputEl = el('input', { id: 'inp-join-code', type: 'text', className: 'text-input', maxLength: 8, placeholder: '방 코드 입력 (예: K7M9P2)' });
    this.joiningStatusMsgEl = el('div', { id: 'joining-status-msg', className: 'waiting-pulse-msg hidden', text: '대국방에 연결하고 있습니다... 잠시만 기다려 주세요.' });
    const filterSeg = createSegGroup('seg-room-filter', [['all', '전체 보기'], ['waiting', '대기 중'], ['in_game', '대국 중 (관전 가능)']], this.roomFilter, (v) => { this.roomFilter = v as 'all' | 'waiting' | 'in_game'; this.renderOpenRooms(this.cachedOpenRooms); }, 'room-filter-bar');
    this.openRoomsListEl = el('div', { id: 'open-rooms-list', className: 'open-rooms-list' });
    this.subJoinEl = el('div', { id: 'online-sub-join', className: 'online-sub-box hidden' },
      el('span', { className: 'form-label', text: '6자리 방 코드로 바로 입장' }),
      el('div', { className: 'join-code-row' }, this.joinCodeInputEl, el('button', { id: 'btn-join-code', type: 'button', className: 'btn btn-gold', text: '코드로 입장', on: { click: () => this.triggerJoinByCode() } })),
      this.joiningStatusMsgEl,
      el('div', { className: 'open-rooms-header' }, el('span', { className: 'form-label', text: '실시간 대국방 목록 (공개 · 비공개 · 실시간 관전)' }), el('button', { id: 'btn-refresh-rooms', type: 'button', className: 'btn btn-sm', text: '목록 새로고침', on: { click: () => this.actions.refreshOpenRooms() } })),
      filterSeg.element, this.openRoomsListEl
    );
    this.element = el('div', { id: 'online-lobby-wrap', className: 'hidden' },
      el('div', { className: 'online-status-strip' }, el('div', { className: 'online-status-left' }, this.statusDotEl, this.statusTextEl), el('span', { text: '실시간 2인 동기화' })),
      this.subTabSeg.element, this.subQuickEl, this.subCreateEl, this.subJoinEl
    );

    this.pwTitleEl = el('h2', { id: 'pw-modal-title', text: '비공개 대국실 입장' });
    this.pwDescEl = el('p', { id: 'pw-modal-desc', className: 'pw-modal-desc', text: '이 대국실은 비밀번호로 보호되어 있습니다.' });
    this.pwInputEl = el('input', { id: 'inp-modal-room-password', type: 'password', className: 'text-input', maxLength: 24, placeholder: '비밀번호를 입력하세요' });
    this.pwErrorEl = el('div', { id: 'pw-modal-error', className: 'pw-modal-error hidden' });
    const pwCard = el('div', { className: 'modal-card modal-compact' },
      el('div', { className: 'modal-header' }, this.pwTitleEl, el('button', { id: 'btn-close-room-pw', type: 'button', className: 'btn btn-sm', text: '닫기', on: { click: () => this.closeRoomPasswordModal() } })),
      this.pwDescEl,
      el('div', { className: 'form-section' }, el('label', { className: 'form-label', htmlFor: 'inp-modal-room-password', text: '비밀번호 입력' }), this.pwInputEl, this.pwErrorEl),
      el('div', { className: 'modal-footer' },
        el('button', { id: 'btn-cancel-room-pw', type: 'button', className: 'btn', text: '취소', on: { click: () => this.closeRoomPasswordModal() } }),
        el('button', { id: 'btn-submit-room-pw', type: 'button', className: 'btn btn-gold', text: '확인', on: { click: () => this.submitRoomPassword() } })
      )
    );
    this.passwordModalEl = el('div', { id: 'modal-room-password', className: 'modal-backdrop hidden' }, pwCard);

    this.disposables.add(this.modals.register('room-password', this.passwordModalEl, {
      dialogEl: pwCard, ariaLabel: '비공개방 비밀번호 입력', dismissOnBackdrop: true, dismissOnEscape: true,
      initialFocusEl: () => this.pwInputEl, onClose: () => this.resetPasswordModalState(),
    }));
    this.disposables.add(on(this.joinCodeInputEl, 'keydown', (ev) => { if (ev.key === 'Enter') this.triggerJoinByCode(); }));
    this.disposables.add(on(this.pwInputEl, 'keydown', (ev) => { if (ev.key === 'Enter') this.submitRoomPassword(); }));
    this.disposables.add(delegate<HTMLButtonElement>(this.openRoomsListEl, 'click', 'button[data-action]', (btn) => {
      const code = btn.dataset.roomCode; if (!code) return;
      const act = btn.dataset.action;
      if (act === 'close-own') { this.actions.closeOwnRoom(code); return; }
      if (btn.dataset.private === '1') { this.promptRoomPassword(act === 'spectate' ? 'spectate' : 'join', code, btn.dataset.title); return; }
      this.onBeforeOnlineAction?.();
      if (act === 'spectate') this.actions.spectateOnlineRoom(code); else this.actions.joinOnlineRoom(code);
    }));
    this.disposables.add(this.store.subscribe('online', (o) => {
      this.updateTransport(o.transportStatus, o.brokerLabel);
      this.updatePhase(o.phase);
      if (o.waitingRoom) this.updateWaitingRoom(o.waitingRoom.room, o.waitingRoom.isPublic);
      else this.lastWaitingRoomCode = null;
      this.renderOpenRooms(o.openRooms);
    }));
    this.disposables.add(this.store.subscribe('ui', (u) => {
      const pp = u.passwordPrompt;
      if (pp && pp.seq !== this.lastPasswordSeq) { this.lastPasswordSeq = pp.seq; this.promptRoomPassword(pp.action, pp.roomCode, pp.title, pp.error); }
    }));
    this.disposables.add(() => this.clearQmTimer());
    this.renderOpenRooms(this.store.select('online').openRooms);
  }

  private syncQmGameType(): void {
    const isOmok = this.qm.gameType === 'omok';
    setHidden(this.qmOmokSec, !isOmok);
    this.qmSizeSeg.setVisibleValues(visibleSizesForGameType(this.qm.gameType, true));
    if (isOmok && this.qm.sizePref !== 'any' && this.qm.sizePref !== 15 && this.qm.sizePref !== 19) this.qm.sizePref = 'any';
    else if (!isOmok && this.qm.sizePref === 15) this.qm.sizePref = 'any';
    this.qmSizeSeg.setValue(String(this.qm.sizePref));
  }
  private submitCreateRoom(): void {
    this.onBeforeOnlineAction?.();
    const password = this.roomPasswordInputEl.value.trim();
    if (this.roomVis === 'private' && !password) { this.onToast('비공개 대국실 비밀번호를 입력해 주세요.', true); this.roomPasswordInputEl.focus(); return; }
    const isOmok = this.room.gameType === 'omok';
    this.actions.createOnlineRoom({
      title: this.roomTitleInputEl.value.trim(), isPublic: this.roomVis === 'public',
      password: this.roomVis === 'private' ? password : undefined,
      boardSize: this.room.boardSize, ruleset: this.room.ruleset, gameType: this.room.gameType, omokRuleset: this.room.omokRuleset,
      handicap: isOmok ? 0 : this.room.handicap, komi: isOmok ? 0 : this.room.komi,
      ...parseTimePreset(this.roomTimePreset), hostColorPref: this.roomHostColor,
    });
  }
  private triggerJoinByCode(): void { this.onBeforeOnlineAction?.(); this.actions.joinOnlineRoom(this.joinCodeInputEl.value); }
  private copyText(text: string, okMsg: string): void {
    if (!text) return;
    if (navigator.clipboard?.writeText) void navigator.clipboard.writeText(text).then(() => this.onToast(okMsg)).catch(() => this.onToast('클립보드 복사에 실패했습니다.', true));
    else this.onToast('이 브라우저에서는 자동 복사를 지원하지 않습니다.', true);
  }
  private updateTransport(status: OnlineTransportStatus, brokerLabel: string): void {
    this.statusDotEl.className = `status-indicator${status === 'connected' ? ' connected' : status === 'connecting' || status === 'reconnecting' ? ' connecting' : status === 'error' ? ' error' : ''}`;
    this.statusTextEl.textContent = status === 'connected' ? `실시간 연결됨 · ${brokerLabel}` : status === 'connecting' || status === 'reconnecting' ? `서버 연결 중... (${brokerLabel})` : status === 'error' ? `연결 오류 · ${brokerLabel}` : '온라인 대기실 준비';
  }
  private clearQmTimer(): void { if (this.qmElapsedTimer !== null) { window.clearInterval(this.qmElapsedTimer); this.qmElapsedTimer = null; } }
  private updatePhase(phase: OnlineSessionPhase): void {
    if (phase !== 'quick_matching') this.clearQmTimer();
    if (phase === 'quick_matching') {
      setHidden(this.qmIdleBoxEl, true); setHidden(this.qmSearchingBoxEl, false);
      if (this.qmElapsedTimer === null) {
        this.qmStartTs = Date.now();
        const tick = () => {
          const sec = Math.floor((Date.now() - this.qmStartTs) / 1000);
          this.qmTimerTextEl.textContent = `상대 대국자를 탐색하는 중... (${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')})`;
        };
        tick(); this.qmElapsedTimer = window.setInterval(tick, 500);
      }
    } else { setHidden(this.qmIdleBoxEl, false); setHidden(this.qmSearchingBoxEl, true); }
    if (phase !== 'waiting_room') { setHidden(this.createFormBoxEl, false); setHidden(this.waitingRoomBoxEl, true); }
    setHidden(this.joiningStatusMsgEl, phase !== 'joining_room');
  }
  private updateWaitingRoom(room: RoomSummary, isPublic: boolean): void {
    if (this.lastWaitingRoomCode !== room.roomCode) { this.lastWaitingRoomCode = room.roomCode; this.switchSubTab('create'); }
    setHidden(this.createFormBoxEl, true); setHidden(this.waitingRoomBoxEl, false);
    this.waitingRoomCodeEl.textContent = room.roomCode;
    const isOmok = room.gameType === 'omok';
    const vis = isPublic ? '공개 대기방' : '비공개 코드방';
    this.waitingRoomMetaEl.textContent = isOmok
      ? `${vis} · 오목 · ${room.boardSize}줄 · ${(room.omokRuleset ?? 'renju') === 'renju' ? '렌주룰' : '자유룰'}`
      : `${vis} · 정통 바둑 · ${room.boardSize}줄 · ${room.ruleset === 'korean' ? '한국식' : '중국식'} · ${room.handicap >= 2 ? `${room.handicap}점 접바둑` : `호선 (덤 ${room.komi}집)`}`;
  }
  private renderOpenRooms(rooms: ReadonlyArray<RoomSummary>): void {
    this.cachedOpenRooms = rooms;
    const filtered = rooms.filter((r) => (this.roomFilter === 'waiting' ? r.status !== 'in_game' : this.roomFilter === 'in_game' ? r.status === 'in_game' : true));
    if (filtered.length === 0) {
      this.roomCardCache.clear(); clearNode(this.openRoomsListEl);
      this.openRoomsListEl.appendChild(el('div', { className: 'empty-rooms-msg', text: this.roomFilter === 'in_game' ? '현재 관전 가능한 진행 중 대국이 없습니다. (대국이 시작되면 목록에 실시간 표시됩니다!)' : this.roomFilter === 'waiting' ? '현재 대기 중인 대국방이 없습니다. 직접 방을 만들거나 빠른 매칭을 시작해 보세요!' : '현재 열린 대국방이 없습니다. 직접 방을 만들거나 빠른 매칭을 시작해 보세요!' }));
      return;
    }
    const scrollTop = this.openRoomsListEl.scrollTop;
    const focused = document.activeElement instanceof HTMLElement && this.openRoomsListEl.contains(document.activeElement)
      ? { code: document.activeElement.dataset.roomCode, act: document.activeElement.dataset.action } : null;
    this.openRoomsListEl.querySelector('.empty-rooms-msg')?.remove();
    const keepKeys = new Set<string>();
    filtered.forEach((r, idx) => {
      const own = this.actions.isOwnRoom(r);
      const sig = `${r.status}|${r.title}|${r.hasPassword}|${r.isPublic}|${r.gameType}|${r.omokRuleset}|${r.boardSize}|${r.ruleset}|${r.handicap}|${r.komi}|${r.blackName}|${r.whiteName}|${r.moveCount}|${r.spectatorCount}|${r.mainTimeSeconds}|${r.byoyomiSeconds}|${r.byoyomiPeriods}|${own}`;
      keepKeys.add(r.roomCode);
      let entry = this.roomCardCache.get(r.roomCode);
      if (!entry) { entry = { el: this.buildRoomCard(r, own), sig }; this.roomCardCache.set(r.roomCode, entry); }
      else if (entry.sig !== sig) { const next = this.buildRoomCard(r, own); entry.el.replaceWith(next); entry.el = next; entry.sig = sig; }
      if (this.openRoomsListEl.children[idx] !== entry.el) this.openRoomsListEl.insertBefore(entry.el, this.openRoomsListEl.children[idx] ?? null);
    });
    for (const [key, entry] of this.roomCardCache.entries()) if (!keepKeys.has(key)) { entry.el.remove(); this.roomCardCache.delete(key); }
    this.openRoomsListEl.scrollTop = scrollTop;
    if (focused?.code && focused.act) {
      const match = Array.from(this.openRoomsListEl.querySelectorAll<HTMLButtonElement>('button[data-action]'))
        .find((b) => b.dataset.roomCode === focused.code && b.dataset.action === focused.act);
      match?.focus();
    }
  }
  private buildRoomCard(r: RoomSummary, own: boolean): HTMLElement {
    const isPrivate = r.hasPassword || !r.isPublic;
    const isLive = r.status === 'in_game';
    const isOmok = r.gameType === 'omok';
    const ruleTxt = isOmok ? ((r.omokRuleset ?? 'renju') === 'renju' ? '렌주룰' : '자유룰') : r.ruleset === 'korean' ? '한국식' : '중국식';
    const hcTxt = isOmok ? '' : r.handicap >= 2 ? ` · ${r.handicap}점` : ` · 덤 ${r.komi}집`;
    const timeTxt = r.mainTimeSeconds > 0 ? `${Math.round(r.mainTimeSeconds / 60)}분+${r.byoyomiSeconds}초` : r.byoyomiPeriods > 0 ? `초읽기 ${r.byoyomiSeconds}초` : '무제한';
    const subEl = isLive
      ? el('div', { className: 'room-item-sub' }, '흑 ', el('strong', { text: r.blackName || r.hostName }), ' vs 백 ', el('strong', { text: r.whiteName || '대국자' }), ` · ${r.boardSize}줄 · ${r.moveCount ?? 0}수 진행 · 👁 ${r.spectatorCount ?? 0}명 · [${r.roomCode}]`)
      : el('div', { className: 'room-item-sub' }, '방장: ', el('strong', { text: r.hostName }), ` · ${r.boardSize}줄 · ${ruleTxt}${hcTxt} · ${timeTxt} · [${r.roomCode}]`);
    const actionsEl = el('div', { className: 'room-item-actions' }, el('button', { type: 'button', className: isLive ? 'btn btn-sm btn-spectate' : 'btn btn-sm btn-gold', text: isLive ? `${isPrivate ? '🔒 ' : '👁 '}실시간 관전` : `${isPrivate ? '🔒 ' : ''}입장하기`, dataset: { action: isLive ? 'spectate' : 'join', roomCode: r.roomCode, private: isPrivate ? '1' : '0', title: r.title } }));
    if (own) actionsEl.appendChild(el('button', { type: 'button', className: 'btn btn-sm btn-danger', text: '내 방 닫기', dataset: { action: 'close-own', roomCode: r.roomCode } }));
    return el('div', { className: `room-item-card${isLive ? ' live-room' : ''}`, dataset: { roomKey: r.roomCode } },
      el('div', { className: 'room-item-info' }, el('div', { className: 'room-item-title' }, el('span', { className: isOmok ? 'room-badge omok' : 'room-badge baduk', text: isOmok ? '오목' : '바둑' }), el('span', { className: isPrivate ? 'room-badge private' : 'room-badge public', text: isPrivate ? '🔒 비공개' : '공개' }), el('span', { className: isLive ? 'room-badge live' : 'room-badge waiting', text: isLive ? '● 대국 중' : '대기 중' }), ` ${r.title}`), subEl),
      actionsEl
    );
  }
  private resetPasswordModalState(): void { this.pendingPasswordPrompt = null; setHidden(this.pwErrorEl, true); this.pwErrorEl.textContent = ''; this.actions.clearPasswordPrompt(); }
  private submitRoomPassword(): void {
    if (!this.pendingPasswordPrompt) return;
    const pw = this.pwInputEl.value.trim();
    if (!pw) { this.pwErrorEl.textContent = '비밀번호를 입력해 주세요.'; setHidden(this.pwErrorEl, false); this.pwInputEl.focus(); return; }
    const { action, roomCode } = this.pendingPasswordPrompt;
    this.modals.close('room-password', true); this.resetPasswordModalState(); this.onBeforeOnlineAction?.();
    if (action === 'spectate') this.actions.spectateOnlineRoom(roomCode, pw); else this.actions.joinOnlineRoom(roomCode, pw);
  }
  public switchSubTab(tab: 'quick' | 'create' | 'join'): void {
    this.subTabSeg.setValue(tab); setHidden(this.subQuickEl, tab !== 'quick'); setHidden(this.subCreateEl, tab !== 'create'); setHidden(this.subJoinEl, tab !== 'join');
    if (tab === 'join') this.actions.refreshOpenRooms();
  }
  public setJoinCode(roomCode: string): void { this.joinCodeInputEl.value = roomCode; }
  public promptRoomPassword(action: 'join' | 'spectate', roomCode: string, title?: string, errorMsg?: string): void {
    this.pendingPasswordPrompt = { action, roomCode };
    this.pwTitleEl.textContent = `비공개방 ${action === 'spectate' ? '실시간 관전' : '대국 입장'}`;
    this.pwDescEl.textContent = title ? `'${title}' [${roomCode}] 방의 비밀번호를 입력해 주세요.` : `대국방 [${roomCode}]의 비밀번호를 입력해 주세요.`;
    this.pwInputEl.value = '';
    if (errorMsg) { this.pwErrorEl.textContent = errorMsg; setHidden(this.pwErrorEl, false); } else { setHidden(this.pwErrorEl, true); this.pwErrorEl.textContent = ''; }
    this.modals.open('room-password', this.pwInputEl);
  }
  public closeRoomPasswordModal(): void { this.modals.close('room-password'); }
  public dispose(): void { this.clearQmTimer(); this.disposables.dispose(); this.roomCardCache.clear(); }
}
