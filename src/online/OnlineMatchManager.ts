import type { GameType, OmokRulesetType, PlayerColor } from '../rules/types';
import type { ClockSnapshot } from '../rules/clock';
import type { ProfileManager } from '../profile/ProfileManager';
import { formatBanDurationRemaining } from './crypto/adminVerifier';
import {
  adminBansTopic, adminClosedRoomsTopic, adminEventsTopic, directTopic, generateRoomCode,
  lobbyRoomsPrefix, lobbyRoomsReqTopic, normalizeRoomCode, presenceTopic, quickMatchTopic,
  roomTopic, spectatorChatTopic,
} from './topics';
import { MessageBus } from './transport/MessageBus';
import type {
  AdminBanEntry, AdminClosedRoomEntry, CreateRoomOptions, LiveConnectedUserRecord, OnlineAdminPort,
  OnlineEnvelope, OnlineMatchCallbacks, OnlineMatchManagerOptions, OnlineRoleInfo, OnlineScoreAgreementState,
  OnlineSessionPhase, OnlineSessionRole, OnlineTransport, PresenceActivity, PresenceStats, QuickMatchSizePref,
  RoomSummary, SignedBanRegistryPayload, SignedClosedRoomsPayload,
} from './types';
import { AdminStealthHostResponder } from './services/AdminStealthHostResponder';
import { ChatChannelService } from './services/ChatChannelService';
import { MatchProtocolService } from './services/MatchProtocolService';
import { ModerationEnforcer } from './services/ModerationEnforcer';
import { PresenceTracker } from './services/PresenceTracker';
import { QuickMatchService } from './services/QuickMatchService';
import { RoomDirectoryService } from './services/RoomDirectoryService';

export { generateRoomCode, normalizeRoomCode };
export type { OnlineMatchCallbacks, OnlineMatchManagerOptions };

export class OnlineMatchManager {
  private readonly profile: ProfileManager;
  private readonly transport: OnlineTransport;
  private readonly callbacks: OnlineMatchCallbacks;
  private readonly adminMode: boolean;
  private readonly adminPort: OnlineAdminPort | null;
  private readonly bus: MessageBus;
  private readonly presence: PresenceTracker;
  private readonly moderation: ModerationEnforcer;
  private readonly roomDir: RoomDirectoryService;
  private readonly quickMatch: QuickMatchService;
  private readonly match: MatchProtocolService;
  private readonly chat: ChatChannelService;
  private readonly stealthHost: AdminStealthHostResponder;
  private readonly unsubStatus: () => void;
  private readonly unsubRaw: () => void;
  private readonly unsubEnv: () => void;
  private readonly unloadHandler: (() => void) | null = null;
  private disposed = false;

  constructor(profile: ProfileManager, transport: OnlineTransport, callbacks: OnlineMatchCallbacks, options?: OnlineMatchManagerOptions) {
    this.profile = profile;
    this.transport = options?.transport ?? transport;
    this.callbacks = callbacks;
    this.adminMode = Boolean(options?.adminMode);
    this.adminPort = options?.adminPort ?? null;
    this.bus = new MessageBus(this.transport, () => this.profile.getClientId(), 1000);
    const isBrowser = typeof window !== 'undefined' && typeof document !== 'undefined';

    this.presence = new PresenceTracker(this.profile, this.transport, this.bus, {
      adminMode: this.adminMode, simulatedPublicIp: options?.simulatedPublicIp, replyJitterMs: isBrowser ? 450 : 0,
      ensureConnected: () => this.ensureConnected(),
      getActivity: (): PresenceActivity => (this.match.phase === 'in_game' ? 'playing' : this.match.phase === 'spectating' ? 'spectating' : 'lobby'),
      getRoomCode: () => this.match.activeRoomCode,
      onPresenceUpdated: callbacks.onPresenceUpdated, onLiveUsersChanged: callbacks.onLiveUsersChanged,
    });
    this.moderation = new ModerationEnforcer(this.transport, this.bus, {
      adminMode: this.adminMode, onBanRegistryChanged: callbacks.onBanRegistryChanged, onClosedRoomsChanged: callbacks.onClosedRoomsChanged,
      onSelfBanDetected: () => this.enforceBanOnSelf(),
      onRoomClosedByRegistry: (code, reason) => {
        this.roomDir.removeOpenRoom(code);
        if (!this.adminMode && this.match.activeRoomCode === code) { this.roomDir.clearHostedRoomListing(code); void this.cancelMatchmakingOrRoom(); this.callbacks.onRoomForceClosed?.(reason); }
      },
      onRoomForceClosed: (code, reason) => {
        this.roomDir.removeOpenRoom(code);
        if (this.match.activeRoomCode !== code) return;
        this.roomDir.clearHostedRoomListing(code);
        void this.cancelMatchmakingOrRoom();
        if (!this.adminMode) this.callbacks.onRoomForceClosed?.(reason);
      },
    });
    this.roomDir = new RoomDirectoryService(this.profile, this.transport, this.bus, this.moderation, {
      ensureConnected: () => this.ensureConnected(), isHostingActive: () => this.match.phase === 'waiting_room' || this.match.phase === 'in_game',
      getSpectatorCount: () => this.match.getSpectatorCount(), getActiveRoomCode: () => this.match.activeRoomCode,
      cancelActiveSession: () => this.cancelMatchmakingOrRoom(), onOpenRoomsUpdated: callbacks.onOpenRoomsUpdated,
    });
    this.match = new MatchProtocolService(this.profile, this.transport, this.bus, this.moderation, this.roomDir, {
      callbacks, ensureConnected: () => this.ensureConnected(), getIdentity: () => this.presence.getIdentity(),
      enforceBanOnSelf: () => Boolean(this.enforceBanOnSelf()), cancelQuickMatch: (keep) => this.quickMatch.cancel(keep),
      cancelAll: () => this.cancelMatchmakingOrRoom(),
      onPhaseChanged: (phase, detail) => { this.callbacks.onPhaseChange(phase, detail); this.presence.notifyActivityChanged(); },
    });
    this.quickMatch = new QuickMatchService(this.profile, this.transport, this.bus, this.roomDir, {
      ensureConnected: () => this.ensureConnected(), cancelActiveSession: () => this.cancelMatchmakingOrRoom(),
      enforceBanOnSelf: () => Boolean(this.enforceBanOnSelf()), nextSessionSeq: () => ++this.match.sessionSeq,
      getSessionSeq: () => this.match.sessionSeq, getPhase: () => this.match.phase,
      setPhase: (phase, detail) => this.match.setPhase(phase, detail), setPendingRoomCode: (code) => { this.match.activeRoomCode = code; },
      onMatchStart: (init, isRematch) => this.match.handleMatchStartPacket(this.profile.getClientId(), init, isRematch),
    });
    this.chat = new ChatChannelService(this.profile, this.bus, {
      getPhase: () => this.match.phase, getSessionRole: () => this.match.sessionRole, getActiveRoomCode: () => this.match.activeRoomCode,
      getRoleInfo: () => this.match.roleInfo, getPlayerChatToken: () => this.match.getPlayerChatToken(),
      onRemoteChat: callbacks.onRemoteChat, onRemotePlayerChat: callbacks.onRemotePlayerChat, onRemoteSpectatorChat: callbacks.onRemoteSpectatorChat,
    });
    this.stealthHost = new AdminStealthHostResponder(this.profile, this.bus, {
      getHostedRoom: () => this.roomDir.getHostedRoom(), getPhase: () => this.match.phase,
      getLastMatchInit: () => this.match.lastMatchInit, requestSnapshot: () => this.callbacks.onSyncRequested(),
    });

    this.unsubStatus = this.transport.onStatusChange((status, label) => {
      if (this.disposed) return;
      this.callbacks.onStatusChange(status, label);
      if (status === 'connected') {
        this.moderation.resetSubscriptionFlag();
        void this.moderation.subscribeChannels();
        if (this.match.phase === 'in_game' && this.match.activeRoomCode) this.match.sendRoomPacket('sync_request', { roomCode: this.match.activeRoomCode });
      }
    });
    this.unsubRaw = this.bus.onRawMessage((topic, data) => this.handleRaw(topic, data));
    this.unsubEnv = this.bus.onEnvelope((topic, env) => this.handleEnvelope(topic, env));

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      this.unloadHandler = () => { this.presence.publishUnloadBye(); this.leaveCurrentSession(true); };
      window.addEventListener('beforeunload', this.unloadHandler);
      window.addEventListener('pagehide', this.unloadHandler);
    }
  }

  public getPhase(): OnlineSessionPhase { return this.match.phase; }
  public getSessionRole(): OnlineSessionRole { return this.match.sessionRole; }
  public getRoleInfo(): OnlineRoleInfo | null { return this.match.getRoleInfo(); }
  public getActiveRoomCode(): string | null { return this.match.activeRoomCode; }
  public getScoreAgreement(): OnlineScoreAgreementState { return this.match.getScoreAgreement(); }
  public getBanRegistry(): AdminBanEntry[] { return this.moderation.getBanRegistry(); }
  public getClosedRooms(now?: number): AdminClosedRoomEntry[] { return this.moderation.getClosedRooms(now); }
  public getLiveConnectedUsers(): LiveConnectedUserRecord[] { return this.presence.getLiveConnectedUsers(); }
  public getPresenceStats(): PresenceStats { return this.presence.getStats(); }
  public getOpenRooms(): RoomSummary[] { return this.roomDir.getOpenRooms(); }
  public isOwnRoom(room: RoomSummary): boolean { return this.roomDir.isOwnRoom(room); }
  public startPresenceTracking(): Promise<void> { return this.presence.startTracking(); }
  public stopPresenceTracking(): void { this.presence.stopTracking(); }
  public startWatchingLobby(): Promise<void> { return this.roomDir.startWatchingLobby(); }
  public stopWatchingLobby(): Promise<void> { return this.roomDir.stopWatchingLobby(); }
  public refreshOpenRooms(): void { this.roomDir.refreshOpenRooms(); }
  public closeOwnOrLingeringRoom(rawCode: string): Promise<boolean> { return this.roomDir.closeOwnOrLingeringRoom(rawCode); }
  public joinRoom(rawCode: string, password?: string): Promise<void> { return this.match.joinRoom(rawCode, password); }
  public spectateRoom(rawCode: string, password?: string): Promise<void> { return this.match.spectateRoom(rawCode, password); }
  public startQuickMatch(preferredSize: QuickMatchSizePref = 'any', gameType: GameType = 'baduk', omokRuleset: OmokRulesetType = 'renju'): Promise<void> { return this.quickMatch.start(preferredSize, gameType, omokRuleset); }
  public sendMove(x: number, y: number, color: PlayerColor, moveNumber: number, clock?: ClockSnapshot): void { this.match.sendMove(x, y, color, moveNumber, clock); }
  public sendPass(color: PlayerColor, moveNumber: number, clock?: ClockSnapshot): void { this.match.sendPass(color, moveNumber, clock); }
  public resetScoreAgreement(): void { this.match.resetScoreAgreement(); }
  public sendDeadToggle(x: number, y: number, deadMask: Uint8Array): void { this.match.sendDeadToggle(x, y, deadMask); }
  public sendScoreAgree(deadMask: Uint8Array): void { this.match.sendScoreAgree(deadMask); }
  public sendScoreResume(): void { this.match.sendScoreResume(); }
  public sendResign(color: PlayerColor): void { this.match.sendResign(color); }
  public sendTimeout(timedOutColor: PlayerColor): void { this.match.sendTimeout(timedOutColor); }
  public requestUndo(steps: number): void { this.match.requestUndo(steps); }
  public respondUndo(accepted: boolean, steps: number, clock?: ClockSnapshot): void { this.match.respondUndo(accepted, steps, clock); }
  public requestRematch(): void { this.match.requestRematch(); }
  public respondRematch(accepted: boolean): void { this.match.respondRematch(accepted); }
  public sendPlayerChat(text: string): boolean { return this.chat.sendPlayerChat(text); }
  public sendSpectatorChat(text: string): boolean { return this.chat.sendSpectatorChat(text); }
  public sendChat(text: string): void { this.chat.sendChat(text); }
  public applySignedBanRegistry(signed: SignedBanRegistryPayload): Promise<boolean> { return this.moderation.handleSignedBanRegistry(signed); }
  public applySignedClosedRooms(signed: SignedClosedRoomsPayload): Promise<boolean> { return this.moderation.handleSignedClosedRooms(signed); }

  public async ensureConnected(): Promise<void> {
    await this.presence.ensureIdentity();
    await this.transport.connect();
    await this.transport.subscribe(directTopic(this.profile.getClientId()));
    await this.moderation.subscribeChannels();
    await this.moderation.awaitPendingVerifications();
  }

  public getActiveBanForSelf(): AdminBanEntry | null {
    if (this.adminMode) return null;
    return this.moderation.findBanForIdentity({
      accountId: typeof this.profile.getAccountId === 'function' ? this.profile.getAccountId() : this.profile.getClientId(),
      clientId: this.profile.getClientId(), ipHash: this.presence.getIdentity().ipHash,
    });
  }

  public async createRoom(options: CreateRoomOptions): Promise<RoomSummary> {
    await this.cancelMatchmakingOrRoom();
    const seq = ++this.match.sessionSeq;
    await this.ensureConnected();
    const activeBan = this.enforceBanOnSelf();
    if (activeBan) throw new Error(`이용 제한 중입니다 (${formatBanDurationRemaining(activeBan.expiresAt)})`);
    if (seq !== this.match.sessionSeq) throw new Error('대국방 생성 요청이 취소되었습니다.');
    const summary = await this.roomDir.prepareHostedRoom(options);
    if (seq !== this.match.sessionSeq) { this.roomDir.clearHostedRoomListing(summary.roomCode); throw new Error('대국방 생성 요청이 취소되었습니다.'); }
    this.match.activeRoomCode = summary.roomCode;
    await this.transport.subscribe(roomTopic(summary.roomCode));
    await this.roomDir.startAdvertisingHostedRoom(summary, false);
    this.match.setPhase('waiting_room', summary.roomCode);
    this.callbacks.onWaitingRoomReady(summary, options.isPublic);
    return summary;
  }

  public updateHostMoveCount(moveCount: number): void {
    if (this.roomDir.getHostedRoom() && this.match.roleInfo?.isHost && this.match.phase === 'in_game') this.roomDir.touchHostActivity(moveCount);
  }

  public async cancelMatchmakingOrRoom(): Promise<void> {
    this.quickMatch.cancel(null);
    this.adminPort?.resetSession();
    const prevHostedCode = this.roomDir.getHostedRoom()?.roomCode;
    const { prevRoomCode, wasInGame, wasSpectating, seq } = this.match.resetForCancel();
    if (prevHostedCode) this.roomDir.clearHostedRoomListing(prevHostedCode);
    if (prevRoomCode) {
      if (wasInGame) this.bus.send(roomTopic(prevRoomCode), 'leave', { roomCode: prevRoomCode, senderName: this.profile.getNickname() });
      else if (wasSpectating) this.bus.send(roomTopic(prevRoomCode), 'spectator_leave', { roomCode: prevRoomCode, spectatorId: this.profile.getClientId() });
      if (seq === this.match.sessionSeq) { await this.transport.unsubscribe(roomTopic(prevRoomCode)); await this.transport.unsubscribe(spectatorChatTopic(prevRoomCode)); }
    }
    if (seq === this.match.sessionSeq) await this.transport.unsubscribe(quickMatchTopic());
  }

  public leaveCurrentSession(silent = false): void {
    const hosted = this.roomDir.getHostedRoom();
    if (hosted) this.roomDir.clearHostedRoomListing(hosted.roomCode);
    if (this.match.phase === 'in_game' && this.match.activeRoomCode) this.match.sendRoomPacket('leave', { roomCode: this.match.activeRoomCode, senderName: this.profile.getNickname() });
    else if (this.match.phase === 'spectating' && this.match.sessionRole === 'spectator' && this.match.activeRoomCode) this.match.sendRoomPacket('spectator_leave', { roomCode: this.match.activeRoomCode, spectatorId: this.profile.getClientId() });
    if (!silent) void this.cancelMatchmakingOrRoom();
  }

  public getInviteUrl(): string {
    if (!this.match.activeRoomCode || typeof window === 'undefined') return '';
    const url = new URL(window.location.href);
    url.searchParams.set('room', this.match.activeRoomCode);
    return url.toString();
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.unloadHandler && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('beforeunload', this.unloadHandler);
      window.removeEventListener('pagehide', this.unloadHandler);
    }
    this.unsubStatus(); this.unsubRaw(); this.unsubEnv();
    this.adminPort?.dispose(); this.presence.dispose(); this.moderation.dispose(); this.roomDir.dispose();
    this.quickMatch.dispose(); this.match.dispose(); this.chat.dispose(); this.stealthHost.dispose(); this.bus.dispose();
  }

  private enforceBanOnSelf(): AdminBanEntry | null {
    const ban = this.getActiveBanForSelf();
    if (!ban) return null;
    if (this.match.phase !== 'idle') void this.cancelMatchmakingOrRoom();
    this.callbacks.onSelfBanned?.(ban);
    return ban;
  }

  private handleRaw(topic: string, data: unknown): void {
    if (topic === adminBansTopic()) { void this.moderation.handleSignedBanRegistry(data); return; }
    if (topic === adminClosedRoomsTopic()) { void this.moderation.handleSignedClosedRooms(data); return; }
    if (topic.startsWith(lobbyRoomsPrefix())) this.roomDir.handleLobbyRoomUpdate(topic, data);
  }

  private handleEnvelope(topic: string, env: OnlineEnvelope): void {
    const myId = this.profile.getClientId();
    if (env.senderId === myId || this.adminPort?.handlePacket(topic, env)) return;
    if (topic === adminEventsTopic()) { void this.moderation.handleEventEnvelope(env); return; }
    if (topic === presenceTopic()) { this.presence.handleEnvelope(env); return; }
    if (this.match.activeRoomCode && topic === spectatorChatTopic(this.match.activeRoomCode)) { this.chat.handleSpectatorEnvelope(env); return; }
    if (topic === lobbyRoomsReqTopic() && env.type === 'rooms_ping') { this.roomDir.handleRoomsPing(); return; }
    if (topic === quickMatchTopic() && env.type === 'qm_seek') { this.quickMatch.handleSeekEnvelope(env); return; }
    if (topic === directTopic(myId)) {
      if (env.type === 'admin_stealth_inspect') { void this.stealthHost.handleInspectEnvelope(env); return; }
      if (env.type === 'qm_offer') { void this.quickMatch.handleOfferEnvelope(env); return; }
      if (env.type === 'qm_accept') { void this.quickMatch.handleAcceptEnvelope(env); return; }
      if (this.match.handleDirectSignaling(env)) return;
      this.chat.handlePlayerEnvelope(env);
      return;
    }
    if (this.match.activeRoomCode && topic === roomTopic(this.match.activeRoomCode)) {
      if (env.type === 'admin_stealth_inspect') { void this.stealthHost.handleInspectEnvelope(env); return; }
      if (env.type === 'chat') { this.chat.handleLegacyRoomChat(env); return; }
      this.match.handleRoomEnvelope(env);
    }
  }
}
