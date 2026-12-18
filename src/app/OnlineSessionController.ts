import type { AcousticStoneAudioEngine } from '../audio/AcousticStoneAudioEngine';
import type { OnlineMatchManager } from '../online/OnlineMatchManager';
import type { CreateRoomOptions, OnlineMatchCallbacks, OnlineSessionRole, OnlineTransport, QuickMatchSizePref, RoomSummary, SyncSnapshotPayload } from '../online/types';
import type { ProfileManager } from '../profile/ProfileManager';
import type { ClockSnapshot } from '../rules/clock';
import { BLACK, opponentColor, type GameConfig, type GameType, type OmokRulesetType } from '../rules/types';
import type { AppStore } from './AppStore';
import type { EventBus } from './EventBus';
import type { AdminPlugin, AppEvents, OnlinePromptState } from './types';

const SYNC_RECOVERY_COOLDOWN_MS = 1500;
const PRESENCE_IDLE_FALLBACK_MS = 1200;

export interface OnlineSessionHost {
  getGameConfig(): GameConfig;
  getGamePhase(): string;
  getMoveCount(): number;
  startOnlineMatch(cfg: GameConfig, isSpectate: boolean, stopClockImmediately: boolean): void;
  exitTutorialSilent(): void;
  applyRemoteMove(x: number, y: number, clock?: ClockSnapshot): void;
  applyRemotePass(color: 1 | 2, clock?: ClockSnapshot): void;
  applyRemoteDeadToggle(deadIndices: number[]): void;
  applyScoreAgreement(deadIndices?: number[]): void;
  finalizeScoringFromRemote(): void;
  resumeFromScoringRemote(byColor: 1 | 2): void;
  applyRemoteResign(color: 1 | 2, message: string): void;
  applyRemoteTimeout(color: 1 | 2): void;
  performUndoSteps(steps: number, clock?: ClockSnapshot): void;
  getClockSnapshot(): ClockSnapshot;
  stopClock(): void;
  buildSyncSnapshot(roomCode: string, manager: OnlineMatchManager): SyncSnapshotPayload | null;
  applySyncSnapshot(snap: SyncSnapshotPayload, force?: boolean): void;
}

/** Lazily loads `OnlineMatchManager`/`MultiBrokerTransport`; adds sync recovery & admin_stealth isolation. */
export class OnlineSessionController {
  private manager: OnlineMatchManager | null = null;
  private transport: OnlineTransport | null = null;
  private loadPromise: Promise<OnlineMatchManager> | null = null;
  private idleHandle: number | ReturnType<typeof setTimeout> | null = null;
  private idleUsedRic = false;
  private lastSyncRecoveryAt = 0;
  private disposed = false;

  constructor(
    private readonly profile: ProfileManager,
    private readonly audio: AcousticStoneAudioEngine,
    private readonly store: AppStore,
    private readonly events: EventBus<AppEvents>,
    private readonly host: OnlineSessionHost,
    private readonly adminPlugin?: AdminPlugin
  ) {}

  public getManager(): OnlineMatchManager | null { return this.manager; }
  public isSpectating(): boolean { return this.store.select('online').phase === 'spectating'; }
  public isStealth(): boolean { return this.store.select('online').sessionRole === 'admin_stealth'; }

  public ensureManager(): Promise<OnlineMatchManager> {
    if (this.manager) return Promise.resolve(this.manager);
    if (!this.loadPromise) {
      this.loadPromise = Promise.all([
        import('../online/OnlineMatchManager'),
        import('../online/transport/MultiBrokerTransport'),
      ]).then(([mgrMod, trMod]) => {
        const transport = new trMod.MultiBrokerTransport(this.profile.getClientId());
        const callbacks = this.buildCallbacks();
        const adminPort = this.adminPlugin?.createAdminPort?.({ profile: this.profile, transport, callbacks });
        const mgr = new mgrMod.OnlineMatchManager(this.profile, transport, callbacks, {
          adminMode: Boolean(this.adminPlugin?.adminMode),
          adminPort,
        });
        if (this.disposed) {
          mgr.dispose();
          transport.disconnect();
          return mgr;
        }
        this.transport = transport;
        this.manager = mgr;
        this.adminPlugin?.onOnlineManagerReady?.(mgr);
        return mgr;
      });
    }
    return this.loadPromise;
  }

  public schedulePresenceTracking(): void {
    if (this.disposed) return;
    const start = () => { if (!this.disposed) void this.ensureManager().then((m) => (!this.disposed ? m.startPresenceTracking() : undefined)).catch(() => {}); };
    const ric = typeof window !== 'undefined' ? (window as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }).requestIdleCallback : undefined;
    if (typeof ric === 'function') { this.idleUsedRic = true; this.idleHandle = ric(start, { timeout: 2500 }); }
    else { this.idleUsedRic = false; this.idleHandle = setTimeout(start, PRESENCE_IDLE_FALLBACK_MS); }
  }

  public checkUrlRoomInvite(): void {
    if (typeof window === 'undefined') return;
    try {
      const url = new URL(window.location.href);
      const raw = url.searchParams.get('room');
      if (!raw) return;
      const code = raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
      url.searchParams.delete('room');
      window.history.replaceState({}, '', url.toString());
      if (!code) return;
      this.events.emit('openSetup', { onlineTab: true, joinCode: code });
      void this.ensureManager().then((m) => m.joinRoom(code)).catch((e: Error) => this.emitError(e.message));
    } catch { /* ignore malformed custom protocol URLs */ }
  }

  private runWithManager(fn: (m: OnlineMatchManager) => Promise<unknown>, readyAudio = false): void {
    if (readyAudio) this.audio.ensureReady();
    void this.ensureManager().then(fn).catch((e: Error) => this.emitError(e.message));
  }

  public enterOnlineTab(): void { this.runWithManager((m) => m.startWatchingLobby()); }
  public refreshOpenRooms(): void { this.runWithManager((m) => m.startWatchingLobby().then(() => m.refreshOpenRooms())); }
  public startQuickMatch(pref: QuickMatchSizePref, gt: GameType, omok: OmokRulesetType): void { this.runWithManager((m) => m.startQuickMatch(pref, gt, omok), true); }
  public createRoom(options: CreateRoomOptions): void { this.runWithManager((m) => m.createRoom(options), true); }
  public joinRoom(code: string, password?: string): void { this.runWithManager((m) => m.joinRoom(code, password), true); }
  public spectateRoom(code: string, password?: string): void { this.runWithManager((m) => m.spectateRoom(code, password), true); }
  public cancelWait(): void { if (this.manager) { void this.manager.cancelMatchmakingOrRoom(); this.store.patchSlice('online', { waitingRoom: null }); } }
  public cancelQuietly(): void { if (this.manager) void this.manager.cancelMatchmakingOrRoom(); }
  public getInviteUrl(): string { return this.manager?.getInviteUrl() ?? ''; }
  public isOwnRoom(room: RoomSummary): boolean { return this.manager?.isOwnRoom(room) ?? false; }

  public closeOwnRoom(code: string): void {
    void this.ensureManager()
      .then((m) => m.closeOwnOrLingeringRoom(code))
      .then(() => this.events.emit('toast', { message: `방 ${code}을(를) 닫았습니다.` }))
      .catch((e: Error) => this.emitError(e.message || '방 닫기에 실패했습니다.'));
  }

  public leaveMatch(): void {
    const wasStealth = this.isStealth(), wasSpec = this.isSpectating();
    this.manager?.leaveCurrentSession(false);
    this.host.stopClock();
    this.clearInGameHUD();
    if (!wasStealth) this.events.emit('openSetup', { onlineTab: true });
    this.events.emit('toast', { message: wasStealth ? '은밀 관전을 종료했습니다.' : wasSpec ? '관전을 종료했습니다.' : '온라인 대국방에서 퇴장했습니다.' });
  }

  public sendChat(text: string): void {
    if (!this.manager || this.host.getGameConfig().mode !== 'online' || this.isStealth()) return;
    const nick = this.profile.getNickname();
    if (this.isSpectating()) {
      if (this.manager.sendSpectatorChat(text)) this.emitChat('spectator', nick, text, true, '관전');
      return;
    }
    const myColor = this.host.getGameConfig().humanColor;
    if (this.manager.sendPlayerChat(text)) {
      this.pushBubble(myColor, nick, text);
      this.emitChat('player', nick, text, true, myColor === BLACK ? '흑' : '백');
    }
  }

  public requestRematch(): void {
    if (!this.manager || this.host.getGameConfig().mode !== 'online' || this.isSpectating()) return;
    this.manager.requestRematch();
    this.store.patchSlice('online', { rematchPending: true });
    this.events.emit('setRematchPending');
    this.events.emit('toast', { message: '상대방에게 온라인 재대국을 신청했습니다.' });
  }

  public requestUndo(steps: number): void {
    if (!this.manager) return;
    this.store.patchSlice('online', { pendingUndo: true });
    this.manager.requestUndo(steps);
    this.events.emit('toast', { message: `상대방에게 ${steps}수 무르기를 요청했습니다.` });
  }

  public clearInGameHUD(): void {
    this.store.patchSlice('online', {
      sessionRole: 'none', roomCode: null, myColor: null, opponentName: null,
      pingMs: null, spectatorCount: 0, waitingRoom: null, pendingUndo: false, rematchPending: false,
    });
    this.store.patchSlice('game', { scoring: { ...this.store.select('game').scoring, onlineAgreement: null, humanColor: null } });
    this.store.clearChatMessages();
  }

  public clearOnlinePrompt(): void { this.store.patchSlice('ui', { onlinePrompt: null }); this.events.emit('onlinePrompt', null); }
  public clearPasswordPrompt(): void { this.store.patchSlice('ui', { passwordPrompt: null }); this.events.emit('passwordPrompt', null); }

  private requestSyncRecovery(): void {
    const now = Date.now(), mgr = this.manager, transport = this.transport, code = mgr?.getActiveRoomCode();
    if (!mgr || !transport || !code || now - this.lastSyncRecoveryAt < SYNC_RECOVERY_COOLDOWN_MS) return;
    this.lastSyncRecoveryAt = now;
    const isHost = Boolean(mgr.getRoleInfo()?.isHost);
    void import('../online/topics').then(({ generateMessageId, roomTopic }) => {
      if (this.disposed) return;
      if (isHost) {
        const snap = this.host.buildSyncSnapshot(code, mgr);
        if (snap) transport.publish(roomTopic(code), { msgId: generateMessageId(), senderId: this.profile.getClientId(), sentAt: Date.now(), type: 'sync_snapshot', payload: snap });
      } else {
        transport.publish(roomTopic(code), { msgId: generateMessageId(), senderId: this.profile.getClientId(), sentAt: Date.now(), type: 'sync_request', payload: { roomCode: code } });
      }
    });
  }

  private setPrompt(prompt: OnlinePromptState): void { this.store.patchSlice('ui', { onlinePrompt: prompt }); this.events.emit('onlinePrompt', prompt); }
  private emitChat(channel: 'player' | 'spectator', senderName: string, text: string, isSelf: boolean, colorLabel: string): void {
    this.events.emit('chatMessage', this.store.appendChatMessage({ channel, senderName, text, isSelf, colorLabel }));
  }
  private pushBubble(color: 1 | 2, senderName: string, text: string): void {
    this.store.patchSlice('chat', { latestBubble: { color, senderName, text, seq: this.store.nextBubbleSeq() } });
    this.events.emit('chatBubble', { color, senderName, text });
  }
  private emitError(message: string): void { this.events.emit('toast', { message, isError: true }); }
  private isPacketReady(moveNumber: number): boolean {
    if (this.host.getGameConfig().mode !== 'online' || this.host.getGamePhase() !== 'playing') return false;
    const expected = this.host.getMoveCount() + 1;
    if (moveNumber > expected) this.requestSyncRecovery();
    return moveNumber === expected;
  }

  private buildCallbacks(): OnlineMatchCallbacks {
    const adminCb = this.adminPlugin?.callbacks;
    const toast = (message: string) => this.events.emit('toast', { message });
    const emitPw = (action: 'join' | 'spectate', roomCode: string, title?: string, error?: string) => {
      const p = { action, roomCode, title, error };
      this.store.patchSlice('ui', { passwordPrompt: { ...p, seq: this.store.nextPasswordPromptSeq() } });
      this.events.emit('passwordPrompt', p);
    };
    return {
      onStatusChange: (status, brokerLabel) => { this.store.patchSlice('online', { transportStatus: status, brokerLabel }); adminCb?.onStatusChange?.(status, brokerLabel); },
      onPhaseChange: (phase, detail) => { this.store.patchSlice('online', { phase }); adminCb?.onPhaseChange?.(phase, detail); },
      onOpenRoomsUpdated: (openRooms) => { this.store.patchSlice('online', { openRooms }); adminCb?.onOpenRoomsUpdated?.(openRooms); },
      onWaitingRoomReady: (room, isPublic) => {
        this.store.patchSlice('online', { waitingRoom: { room, isPublic } });
        toast(isPublic ? `공개 대국방(${room.roomCode})이 개설되었습니다.` : `비공개 대국방(${room.roomCode})이 개설되었습니다.`);
      },
      onMatchStart: (cfg, role, isRematch) => {
        this.host.exitTutorialSilent(); this.audio.ensureReady(); this.store.clearChatMessages();
        this.store.patchSlice('online', { sessionRole: 'player', roomCode: role.roomCode, myColor: role.myColor, opponentName: role.opponentName, spectatorCount: role.spectatorCount ?? 0, waitingRoom: null, pendingUndo: false, rematchPending: false });
        this.events.emit('gameStartedCloseModals');
        this.host.startOnlineMatch(cfg, false, false);
        this.manager?.updateHostMoveCount(0);
        toast(`${isRematch ? '재대국 시작!' : '온라인 매칭 성사!'} ${role.opponentName}님과 대국합니다 (${role.myColor === BLACK ? '흑번(선공)' : '백번(덤 수령)'})`);
      },
      onSpectateStart: (cfg, init, snapshot, spectatorCount) => {
        this.host.exitTutorialSilent(); this.audio.ensureReady(); this.store.clearChatMessages();
        const role: OnlineSessionRole = this.manager?.getSessionRole() === 'admin_stealth' ? 'admin_stealth' : 'spectator';
        this.store.patchSlice('online', { sessionRole: role, roomCode: cfg.roomCode ?? null, myColor: null, opponentName: null, spectatorCount, waitingRoom: null, pendingUndo: false, rematchPending: false });
        this.events.emit('gameStartedCloseModals');
        const waitingOnly = role === 'admin_stealth' && !init.guestId && init.whiteName === '도전자 대기 중';
        this.host.startOnlineMatch(cfg, true, waitingOnly);
        if (snapshot) this.host.applySyncSnapshot(snapshot, true);
        if (waitingOnly) this.host.stopClock();
        toast(`${role === 'admin_stealth' ? '🛡 은밀 관전 연결됨' : '실시간 관전 입장!'}: ${cfg.blackName || '흑'} vs ${cfg.whiteName || '백'}`);
        adminCb?.onSpectateStart?.(cfg, init, snapshot, spectatorCount);
      },
      onSpectatorCountUpdated: (spectatorCount) => this.store.patchSlice('online', { spectatorCount }),
      onPresenceUpdated: (presence) => { this.store.patchSlice('online', { presence }); adminCb?.onPresenceUpdated?.(presence); },
      onRoomPasswordRequired: (action, code, title) => emitPw(action, code, title),
      onRoomPasswordRejected: (action, code, reason) => emitPw(action, code, undefined, reason),
      onSelfBanned: (ban) => { this.host.stopClock(); this.clearInGameHUD(); this.store.patchSlice('ui', { banNotice: ban }); this.events.emit('showBanNotice', ban); },
      onRoomForceClosed: (reason) => { this.host.stopClock(); this.clearOnlinePrompt(); this.clearInGameHUD(); this.events.emit('openSetup', { onlineTab: true }); this.emitError(reason || '관리자에 의해 대국방이 강제 종료되었습니다.'); },
      onLiveUsersChanged: adminCb?.onLiveUsersChanged,
      onBanRegistryChanged: adminCb?.onBanRegistryChanged,
      onClosedRoomsChanged: adminCb?.onClosedRoomsChanged,
      onAdminMonitorChat: adminCb?.onAdminMonitorChat,
      onAdminStealthJoined: adminCb?.onAdminStealthJoined,
      onRemoteMove: (p) => { if (this.isPacketReady(p.moveNumber)) this.host.applyRemoteMove(p.x, p.y, p.clock); },
      onRemotePass: (p) => { if (this.isPacketReady(p.moveNumber)) this.host.applyRemotePass(p.color, p.clock); },
      onRemoteDeadToggle: (p) => this.host.applyRemoteDeadToggle(p.deadIndices),
      onScoreAgreementChanged: (_s, deadIndices) => this.host.applyScoreAgreement(deadIndices),
      onScoreBothAgreed: () => this.host.finalizeScoringFromRemote(),
      onRemoteScoreResume: (byColor) => this.host.resumeFromScoringRemote(byColor),
      onRemoteResign: (color) => this.host.applyRemoteResign(color, '상대방이 기권하였습니다.'),
      onRemoteTimeout: (color) => this.host.applyRemoteTimeout(color),
      onUndoRequested: (reqColor, steps) => {
        if (this.host.getGameConfig().mode !== 'online' || this.host.getGamePhase() !== 'playing') return;
        this.setPrompt({
          message: `${reqColor === BLACK ? '흑' : '백'} 대국자가 ${steps}수 무르기를 요청했습니다. 수락하시겠습니까?`,
          onAccept: () => { this.host.performUndoSteps(steps); this.manager?.respondUndo(true, steps, this.host.getClockSnapshot()); this.clearOnlinePrompt(); toast(`${steps}수 무르기를 수락했습니다.`); },
          onDecline: () => { this.manager?.respondUndo(false, steps); this.clearOnlinePrompt(); toast('무르기 요청을 거절했습니다.'); },
        });
      },
      onUndoResolved: (accepted, steps, clock) => {
        this.store.patchSlice('online', { pendingUndo: false });
        if (accepted) { this.host.performUndoSteps(steps, clock); toast(`상대방이 수락하여 ${steps}수 무르기가 적용되었습니다.`); }
        else this.emitError('상대방이 무르기 요청을 거절했습니다.');
      },
      onRematchRequested: (reqColor) => this.setPrompt({
        message: `${reqColor === BLACK ? '흑' : '백'} 대국자가 흑·백 교대 재대국을 신청했습니다. 수락하시겠습니까?`,
        onAccept: () => { this.clearOnlinePrompt(); this.manager?.respondRematch(true); },
        onDecline: () => { this.clearOnlinePrompt(); this.manager?.respondRematch(false); },
      }),
      onRematchDeclined: () => { this.store.patchSlice('online', { rematchPending: false }); this.events.emit('resetRematchButton'); this.emitError('상대방이 재대국 신청을 정중히 거절했습니다.'); },
      onRemoteChat: () => { /* isolated via player/spectator callbacks */ },
      onRemotePlayerChat: (name, color, text) => {
        if (this.isSpectating() || this.isStealth()) return;
        this.audio.playStonePickup(color === BLACK ? 'right' : 'left', true);
        this.pushBubble(color, name, text);
        this.emitChat('player', name, text, false, color === BLACK ? '흑' : '백');
      },
      onRemoteSpectatorChat: (name, _id, text) => {
        if (this.isSpectating() && !this.isStealth()) this.emitChat('spectator', name, text, false, '관전');
      },
      onOpponentLeft: (name) => {
        this.clearOnlinePrompt();
        if (this.isSpectating()) {
          const wasStealth = this.isStealth();
          this.host.stopClock();
          void this.manager?.cancelMatchmakingOrRoom();
          this.clearInGameHUD();
          if (!wasStealth) { this.events.emit('openSetup', { onlineTab: true }); toast(`대국자(${name})가 퇴장하여 관전을 종료합니다.`); }
          else toast(`은밀 관전 중 대국자(${name})가 퇴장했습니다.`);
          adminCb?.onOpponentLeft?.(name);
          return;
        }
        const phase = this.host.getGamePhase();
        if (phase === 'playing' || phase === 'scoring') this.host.applyRemoteResign(opponentColor(this.host.getGameConfig().humanColor), `${name}님이 대국방을 퇴장하여 기권승 처리되었습니다.`);
        else toast(`${name}님이 대국방을 나갔습니다.`);
      },
      onLatencyUpdated: (pingMs) => { if (!this.isSpectating() && this.host.getGameConfig().mode === 'online') this.store.patchSlice('online', { pingMs }); },
      onSyncRequested: () => { const c = this.manager?.getActiveRoomCode(); return c && this.manager ? this.host.buildSyncSnapshot(c, this.manager) : null; },
      onSyncSnapshotReceived: (snap) => this.host.applySyncSnapshot(snap, false),
      onError: (msg) => { this.emitError(msg); adminCb?.onError?.(msg); },
    };
  }

  public dispose(): void {
    this.disposed = true;
    if (this.idleHandle !== null) {
      if (this.idleUsedRic && typeof window !== 'undefined') (window as { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback?.(this.idleHandle as number);
      else clearTimeout(this.idleHandle as ReturnType<typeof setTimeout>);
      this.idleHandle = null;
    }
    this.manager?.dispose(); this.manager = null;
    this.transport?.disconnect(); this.transport = null;
  }
}
