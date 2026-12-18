import { BLACK, GameConfig, PlayerColor, WHITE } from '../../rules/types';
import { ClockSnapshot } from '../../rules/clock';
import type { ProfileManager } from '../../profile/ProfileManager';
import { formatBanDurationRemaining } from '../crypto/adminVerifier';
import { directTopic, generateChatToken, normalizeRoomCode, roomTopic, spectatorChatTopic } from '../topics';
import type { MessageBus } from '../transport/MessageBus';
import type {
  LeavePayload, OnlineEnvelope, OnlineEnvelopePayloadMap, OnlineMatchCallbacks, OnlineMatchInitPayload,
  OnlineRoleInfo, OnlineScoreAgreementState, OnlineSessionPhase, OnlineSessionRole, OnlineTransport,
  PingPayload, PongPayload, RematchRequestPayload, RematchResponsePayload, ResignPayload,
  RoomJoinRejectPayload, RoomJoinReqPayload, RoomPasswordRequiredPayload, ScoreAgreePacketPayload,
  ScoreResumePayload, SpectateJoinReqPayload, SpectateWelcomePayload, SpectatorCountPayload,
  SpectatorHeartbeatPayload, SpectatorLeavePayload, SyncSnapshotPayload, TimeoutPayload,
  UndoRequestPayload, UndoResponsePayload,
} from '../types';
import type { ModerationEnforcer } from './ModerationEnforcer';
import { PRESENCE_TTL_MS } from './PresenceTracker';
import type { RoomDirectoryService } from './RoomDirectoryService';

type RoomMsgType =
  | 'move' | 'pass' | 'dead_toggle' | 'score_agree' | 'score_resume' | 'resign' | 'timeout'
  | 'undo_request' | 'undo_response' | 'rematch_request' | 'rematch_response' | 'ping' | 'pong'
  | 'sync_request' | 'sync_snapshot' | 'leave' | 'spectator_hb' | 'spectator_leave' | 'spectator_count' | 'match_start';

export function buildGameConfigFromInit(init: OnlineMatchInitPayload, myColor: PlayerColor): GameConfig {
  return {
    boardSize: init.boardSize, ruleset: init.ruleset, gameType: init.gameType ?? 'baduk', omokRuleset: init.omokRuleset ?? 'renju',
    handicap: init.handicap, komi: init.komi, superko: true, mode: 'online', humanColor: myColor, aiDifficulty: 3,
    mainTimeSeconds: init.mainTimeSeconds, byoyomiSeconds: init.byoyomiSeconds, byoyomiPeriods: init.byoyomiPeriods,
    blackName: init.blackName, whiteName: init.whiteName, roomCode: init.roomCode,
  };
}

const randomCoinFlip = (): boolean => { const a = new Uint8Array(1); globalThis.crypto.getRandomValues(a); return (a[0] & 1) === 0; };
const maskToIndices = (m: Uint8Array): number[] => { const o: number[] = []; for (let i = 0; i < m.length; i++) if (m[i]) o.push(i); return o; };

export interface MatchProtocolServiceOptions {
  callbacks: OnlineMatchCallbacks; ensureConnected: () => Promise<void>;
  getIdentity: () => { ipHash: string; encryptedIp: string }; enforceBanOnSelf: () => boolean;
  cancelQuickMatch: (keepRoomCode?: string | null) => void; cancelAll: () => Promise<void>;
  onPhaseChanged: (phase: OnlineSessionPhase, detail?: string) => void;
}

export class MatchProtocolService {
  public phase: OnlineSessionPhase = 'idle';
  public sessionRole: OnlineSessionRole = 'none';
  public sessionSeq = 0;
  public activeRoomCode: string | null = null;
  public roleInfo: OnlineRoleInfo | null = null;
  public lastMatchInit: OnlineMatchInitPayload | null = null;

  private activeMatchStartedAt = 0;
  private pendingPlayerChatToken = '';
  private pendingJoinAction: 'join' | 'spectate' = 'join';
  private pendingExpectedHostId = '';
  private activeSpectators = new Map<string, { name: string; updatedAt: number }>();
  private scoreAgreement: OnlineScoreAgreementState = { blackAgreed: false, whiteAgreed: false };
  private lastAgreedMaskKey: string | null = null;
  private joinRetryTimer: ReturnType<typeof setInterval> | null = null;
  private joinTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private spectatorHbTimer: ReturnType<typeof setInterval> | null = null;
  private spectatorPruneTimer: ReturnType<typeof setInterval> | null = null;
  private pingInitTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;

  constructor(
    private readonly profile: ProfileManager, private readonly transport: OnlineTransport,
    private readonly bus: MessageBus, private readonly moderation: ModerationEnforcer,
    private readonly roomDir: RoomDirectoryService, private readonly opts: MatchProtocolServiceOptions
  ) {}

  public getSpectatorCount(): number { return this.activeSpectators.size; }
  public getScoreAgreement(): OnlineScoreAgreementState { return { ...this.scoreAgreement }; }
  public getRoleInfo(): OnlineRoleInfo | null { return this.roleInfo ? { ...this.roleInfo } : null; }
  public getPlayerChatToken(): string | undefined { return this.lastMatchInit?.playerChatToken; }
  public setPhase(next: OnlineSessionPhase, detail?: string): void { this.phase = next; this.opts.onPhaseChanged(next, detail); }
  public resetScoreAgreement(): void { this.scoreAgreement = { blackAgreed: false, whiteAgreed: false }; this.lastAgreedMaskKey = null; }
  public joinRoom(rawCode: string, password?: string): Promise<void> { return this.beginJoinOrSpectate('join', rawCode, password); }
  public spectateRoom(rawCode: string, password?: string): Promise<void> { return this.beginJoinOrSpectate('spectate', rawCode, password); }
  public dispose(): void { this.disposed = true; this.clearSessionTimers(); this.activeSpectators.clear(); }

  public clearSessionTimers(): void {
    this.bus.timers.clearInterval(this.joinRetryTimer); this.bus.timers.clearTimeout(this.joinTimeoutTimer);
    this.bus.timers.clearInterval(this.spectatorHbTimer); this.bus.timers.clearInterval(this.spectatorPruneTimer);
    this.bus.timers.clearTimeout(this.pingInitTimer); this.bus.timers.clearInterval(this.pingTimer);
    this.joinRetryTimer = this.joinTimeoutTimer = this.spectatorHbTimer = this.spectatorPruneTimer = this.pingInitTimer = this.pingTimer = null;
  }

  public resetForCancel(): { prevRoomCode: string | null; wasInGame: boolean; wasSpectating: boolean; seq: number } {
    const seq = ++this.sessionSeq; this.clearSessionTimers();
    const out = { prevRoomCode: this.activeRoomCode, wasInGame: this.phase === 'in_game' && this.sessionRole === 'player', wasSpectating: this.phase === 'spectating' && this.sessionRole === 'spectator', seq };
    this.activeSpectators.clear(); this.activeRoomCode = null; this.pendingExpectedHostId = '';
    this.roleInfo = null; this.lastMatchInit = null; this.activeMatchStartedAt = 0; this.pendingPlayerChatToken = ''; this.sessionRole = 'none';
    this.resetScoreAgreement(); if (this.phase !== 'idle') this.setPhase('idle');
    return out;
  }

  private async beginJoinOrSpectate(action: 'join' | 'spectate', rawCode: string, password?: string): Promise<void> {
    const roomCode = normalizeRoomCode(rawCode);
    if (!roomCode) { this.opts.callbacks.onError('올바른 6자리 방 코드를 입력해 주세요.'); return; }
    await this.opts.cancelAll();
    const seq = ++this.sessionSeq;
    this.activeRoomCode = roomCode; this.pendingJoinAction = action; this.pendingExpectedHostId = this.roomDir.getKnownHostId(roomCode);
    this.setPhase('joining_room', roomCode);
    try { await this.opts.ensureConnected(); } catch (err) { if (seq === this.sessionSeq) this.setPhase('idle'); throw err; }
    if (this.disposed || seq !== this.sessionSeq || this.opts.enforceBanOnSelf()) return;
    await this.transport.subscribe(roomTopic(roomCode));
    if (this.disposed || seq !== this.sessionSeq) { void this.transport.unsubscribe(roomTopic(roomCode)); return; }
    if (action === 'spectate') { await this.transport.subscribe(spectatorChatTopic(roomCode)); if (this.disposed || seq !== this.sessionSeq) { void this.transport.unsubscribe(roomTopic(roomCode)); void this.transport.unsubscribe(spectatorChatTopic(roomCode)); return; } }
    const sendReq = () => {
      if (this.phase !== 'joining_room' || this.activeRoomCode !== roomCode) return;
      const hostId = this.roomDir.getKnownHostId(roomCode) || this.pendingExpectedHostId;
      if (hostId) this.pendingExpectedHostId = hostId;
      const target = hostId ? directTopic(hostId) : roomTopic(roomCode), pw = password?.trim() || undefined, ipHash = this.opts.getIdentity().ipHash;
      if (action === 'join') this.bus.send(target, 'room_join_req', { roomCode, guestId: this.profile.getClientId(), guestName: this.profile.getNickname(), accountId: this.getAccountId(), ipHash, password: pw });
      else this.bus.send(target, 'spectate_join_req', { roomCode, spectatorId: this.profile.getClientId(), spectatorName: this.profile.getNickname(), accountId: this.getAccountId(), ipHash, password: pw });
    };
    sendReq();
    this.joinRetryTimer = this.bus.timers.setInterval(sendReq, 1100);
    this.joinTimeoutTimer = this.bus.timers.setTimeout(() => {
      if (this.phase === 'joining_room' && this.activeRoomCode === roomCode) {
        void this.opts.cancelAll();
        this.opts.callbacks.onError(action === 'join' ? '해당 방을 찾을 수 없거나 이미 대국이 시작되었습니다.' : '관전 가능한 대국방을 찾을 수 없습니다.');
      }
    }, 8000);
  }

  public handleDirectSignaling(env: OnlineEnvelope): boolean {
    const t = env.type, s = env.senderId, cb = this.opts.callbacks;
    if (t === 'room_join_req' || t === 'spectate_join_req') { this.handleJoinOrSpectateRequest(env); return true; }
    if (t === 'match_start') { void this.handleMatchStartPacket(s, env.payload as OnlineMatchInitPayload, false); return true; }
    if (t === 'spectate_welcome') { void this.handleSpectateWelcome(s, env.payload as SpectateWelcomePayload); return true; }
    if (t === 'room_password_required' || t === 'room_password_rejected') {
      const p = env.payload as RoomPasswordRequiredPayload & { reason?: string };
      if (this.phase === 'joining_room' && this.activeRoomCode === p?.roomCode && this.matchesExpectedHost(s)) {
        void this.opts.cancelAll().then(() => t === 'room_password_required' ? cb.onRoomPasswordRequired?.(p.action, p.roomCode, p.title) : cb.onRoomPasswordRejected?.(p.action, p.roomCode, p.reason || '비밀번호가 일치하지 않습니다.'));
      }
      return true;
    }
    if (t === 'room_join_reject') {
      const p = env.payload as RoomJoinRejectPayload;
      if (this.phase === 'joining_room' && p?.targetGuestId === this.profile.getClientId() && this.matchesExpectedHost(s)) { void this.opts.cancelAll(); cb.onError(p.reason || '방에 입장할 수 없습니다.'); }
      return true;
    }
    if (t === 'rematch_response') {
      const p = env.payload as RematchResponsePayload;
      if (this.phase === 'in_game' && this.isOpponent(s) && p?.accepted && p.nextMatch) void this.handleMatchStartPacket(s, p.nextMatch, true);
      return true;
    }
    return false;
  }

  public handleRoomEnvelope(env: OnlineEnvelope): void {
    const t = env.type, s = env.senderId, cb = this.opts.callbacks;
    if (t === 'room_join_req' || t === 'spectate_join_req') { this.handleJoinOrSpectateRequest(env); return; }
    if (t === 'room_join_reject') {
      const r = env.payload as RoomJoinRejectPayload;
      if (this.phase === 'joining_room' && r?.targetGuestId === this.profile.getClientId() && this.matchesExpectedHost(s)) { void this.opts.cancelAll(); cb.onError(r.reason || '방에 입장할 수 없습니다.'); }
      return;
    }
    if (t === 'spectator_hb') {
      const p = env.payload as Partial<SpectatorHeartbeatPayload>;
      const ex = p?.spectatorId ? this.activeSpectators.get(p.spectatorId) : undefined;
      if (this.roleInfo?.isHost && this.phase === 'in_game' && p?.roomCode === this.activeRoomCode && p.spectatorId === s && ex) ex.updatedAt = Date.now();
      return;
    }
    if (t === 'spectator_leave') {
      const p = env.payload as Partial<SpectatorLeavePayload>;
      if (this.roleInfo?.isHost && this.phase === 'in_game' && p?.spectatorId === s && this.activeSpectators.delete(p.spectatorId)) this.syncSpectatorCountToAll();
      return;
    }
    if (t === 'spectator_count') {
      const p = env.payload as Partial<SpectatorCountPayload>;
      if ((this.phase === 'in_game' || this.phase === 'spectating') && this.lastMatchInit && s === this.lastMatchInit.hostId && typeof p?.count === 'number') {
        if (this.roleInfo) this.roleInfo.spectatorCount = p.count;
        cb.onSpectatorCountUpdated?.(p.count);
      }
      return;
    }
    if (t === 'match_start') { void this.handleMatchStartPacket(s, env.payload as OnlineMatchInitPayload, false); return; }
    if (t === 'ping') { if (this.isOpponent(s)) this.sendRoomPacket('pong', { pingSentAt: (env.payload as PingPayload).pingSentAt }); return; }
    if (t === 'pong') { if (this.isOpponent(s)) cb.onLatencyUpdated(Math.max(1, Math.round(Date.now() - (env.payload as PongPayload).pingSentAt))); return; }
    if (t === 'undo_request') { if (this.isOpponent(s)) { const p = env.payload as UndoRequestPayload; cb.onUndoRequested(p.requesterColor, p.steps); } return; }
    if (t === 'rematch_request') { if (this.isOpponent(s)) cb.onRematchRequested((env.payload as RematchRequestPayload).requesterColor); return; }
    if (t === 'sync_request') { if (this.roleInfo?.isHost && this.isOpponent(s)) { const snap = cb.onSyncRequested(); if (snap) this.sendRoomPacket('sync_snapshot', snap); } return; }
    if (!this.isAuthorizedGameSender(s)) return;
    if (t === 'move') cb.onRemoteMove(env.payload as OnlineEnvelopePayloadMap['move']);
    else if (t === 'pass') cb.onRemotePass(env.payload as OnlineEnvelopePayloadMap['pass']);
    else if (t === 'dead_toggle') { this.resetScoreAgreement(); cb.onRemoteDeadToggle(env.payload as OnlineEnvelopePayloadMap['dead_toggle']); cb.onScoreAgreementChanged(this.getScoreAgreement()); }
    else if (t === 'score_agree') { const p = env.payload as ScoreAgreePacketPayload; if (Array.isArray(p?.deadIndices)) this.applyScoreAgree(p.color, p.deadIndices, true); }
    else if (t === 'score_resume') { this.resetScoreAgreement(); cb.onRemoteScoreResume((env.payload as ScoreResumePayload).color); }
    else if (t === 'resign') cb.onRemoteResign((env.payload as ResignPayload).color);
    else if (t === 'timeout') cb.onRemoteTimeout((env.payload as TimeoutPayload).timedOutColor);
    else if (t === 'undo_response') { const u = env.payload as UndoResponsePayload; if (!(this.phase === 'spectating' && !u.accepted)) cb.onUndoResolved(u.accepted, u.steps, u.clock); }
    else if (t === 'rematch_response') {
      const p = env.payload as RematchResponsePayload;
      if (this.phase === 'spectating') { if (p.accepted && p.nextMatch) this.handleSpectateRematch(p.nextMatch); }
      else if (p.accepted && p.nextMatch) void this.handleMatchStartPacket(s, p.nextMatch, true); else cb.onRematchDeclined();
    } else if (t === 'sync_snapshot') cb.onSyncSnapshotReceived(env.payload as SyncSnapshotPayload);
    else if (t === 'leave') { if (this.roleInfo?.isHost && this.activeRoomCode) this.roomDir.clearHostedRoomListing(this.activeRoomCode); cb.onOpponentLeft((env.payload as LeavePayload)?.senderName || this.roleInfo?.opponentName || '상대 대국자'); }
  }

  public async handleMatchStartPacket(senderId: string, init: OnlineMatchInitPayload, isRematch: boolean): Promise<void> {
    const myId = this.profile.getClientId();
    if (!init || (init.hostId !== myId && init.guestId !== myId)) return;
    if (senderId !== init.hostId && senderId !== myId && !(isRematch && this.isOpponent(senderId))) return;
    if (init.playerChatToken) {
      this.pendingPlayerChatToken = init.playerChatToken;
      if (this.lastMatchInit?.startedAt === init.startedAt) this.lastMatchInit.playerChatToken = init.playerChatToken;
    }
    if (this.activeMatchStartedAt === init.startedAt) return;
    this.activeMatchStartedAt = init.startedAt; const seq = this.sessionSeq;
    this.bus.timers.clearInterval(this.joinRetryTimer); this.bus.timers.clearTimeout(this.joinTimeoutTimer);
    this.opts.cancelQuickMatch(init.roomCode); this.activeRoomCode = init.roomCode;
    await this.transport.subscribe(roomTopic(init.roomCode));
    if (this.disposed || seq !== this.sessionSeq) { void this.transport.unsubscribe(roomTopic(init.roomCode)); return; }
    const token = init.playerChatToken || this.pendingPlayerChatToken || (isRematch ? this.lastMatchInit?.playerChatToken : undefined);
    this.lastMatchInit = { ...init, playerChatToken: token }; this.sessionRole = 'player'; this.resetScoreAgreement();
    const myColor: PlayerColor = init.blackId === myId ? BLACK : WHITE;
    this.roleInfo = { roomCode: init.roomCode, isHost: init.hostId === myId, myColor, opponentName: myColor === BLACK ? init.whiteName : init.blackName, opponentId: myColor === BLACK ? init.whiteId : init.blackId, sessionRole: 'player', spectatorCount: this.activeSpectators.size };
    const hosted = this.roomDir.getHostedRoom();
    if (this.roleInfo.isHost && hosted) { hosted.status = 'in_game'; hosted.blackName = init.blackName; hosted.whiteName = init.whiteName; hosted.moveCount = 0; hosted.spectatorCount = this.activeSpectators.size; this.startSpectatorPruneLoop(); }
    this.setPhase('in_game', init.roomCode); if (this.roleInfo.isHost && hosted) this.roomDir.touchHostActivity(0);
    this.startPingLoop(); this.opts.callbacks.onMatchStart(buildGameConfigFromInit(init, myColor), { ...this.roleInfo }, isRematch);
  }

  public sendMove(x: number, y: number, color: PlayerColor, moveNumber: number, clock?: ClockSnapshot): void { if (this.phase === 'in_game' && this.activeRoomCode) this.sendRoomPacket('move', { roomCode: this.activeRoomCode, x, y, color, moveNumber, clock }); }
  public sendPass(color: PlayerColor, moveNumber: number, clock?: ClockSnapshot): void { if (this.phase === 'in_game' && this.activeRoomCode) this.sendRoomPacket('pass', { roomCode: this.activeRoomCode, color, moveNumber, clock }); }
  public sendDeadToggle(x: number, y: number, deadMask: Uint8Array): void { if (this.phase === 'in_game' && this.activeRoomCode) { this.resetScoreAgreement(); this.sendRoomPacket('dead_toggle', { roomCode: this.activeRoomCode, x, y, deadIndices: maskToIndices(deadMask) }); this.opts.callbacks.onScoreAgreementChanged(this.getScoreAgreement()); } }
  public sendScoreAgree(deadMask: Uint8Array): void { if (this.phase === 'in_game' && this.activeRoomCode && this.roleInfo) { const idx = maskToIndices(deadMask); this.sendRoomPacket('score_agree', { roomCode: this.activeRoomCode, color: this.roleInfo.myColor, deadIndices: idx }); this.applyScoreAgree(this.roleInfo.myColor, idx, false); } }
  public sendScoreResume(): void { if (this.phase === 'in_game' && this.activeRoomCode && this.roleInfo) { this.resetScoreAgreement(); this.sendRoomPacket('score_resume', { color: this.roleInfo.myColor }); } }
  public sendResign(color: PlayerColor): void { if (this.phase === 'in_game' && this.activeRoomCode) this.sendRoomPacket('resign', { color }); }
  public sendTimeout(timedOutColor: PlayerColor): void { if (this.phase === 'in_game' && this.activeRoomCode) this.sendRoomPacket('timeout', { timedOutColor }); }
  public requestUndo(steps: number): void { if (this.phase === 'in_game' && this.activeRoomCode && this.roleInfo) this.sendRoomPacket('undo_request', { requesterColor: this.roleInfo.myColor, steps }); }
  public respondUndo(accepted: boolean, steps: number, clock?: ClockSnapshot): void { if (this.phase === 'in_game' && this.activeRoomCode) this.sendRoomPacket('undo_response', { accepted, steps, clock }); }
  public requestRematch(): void { if (this.phase === 'in_game' && this.activeRoomCode && this.roleInfo) this.sendRoomPacket('rematch_request', { requesterColor: this.roleInfo.myColor }); }
  public respondRematch(accepted: boolean): void {
    if (this.phase !== 'in_game' || this.sessionRole !== 'player' || !this.activeRoomCode || !this.lastMatchInit || !this.roleInfo) return;
    if (!accepted) { this.sendRoomPacket('rematch_response', { accepted: false }); return; }
    const prev = this.lastMatchInit;
    const nextPub: OnlineMatchInitPayload = { ...prev, blackId: prev.whiteId, whiteId: prev.blackId, blackName: prev.whiteName, whiteName: prev.blackName, startedAt: Date.now() };
    delete nextPub.playerChatToken;
    const nextPriv: OnlineMatchInitPayload = { ...nextPub, playerChatToken: prev.playerChatToken || generateChatToken() };
    this.roomDir.touchHostActivity();
    this.bus.send(directTopic(this.roleInfo.opponentId), 'rematch_response', { accepted: true, nextMatch: nextPriv });
    this.sendRoomPacket('rematch_response', { accepted: true, nextMatch: nextPub });
    void this.handleMatchStartPacket(this.profile.getClientId(), nextPriv, true);
  }
  public sendRoomPacket<K extends RoomMsgType>(type: K, payload: OnlineEnvelopePayloadMap[K]): void { if (this.activeRoomCode) this.bus.send(roomTopic(this.activeRoomCode), type, payload); }
  private applyScoreAgree(color: PlayerColor, deadIndices: number[], passToCb: boolean): void {
    const maskKey = deadIndices.slice().sort((a, b) => a - b).join(',');
    if (this.lastAgreedMaskKey !== null && this.lastAgreedMaskKey !== maskKey) this.scoreAgreement = { blackAgreed: false, whiteAgreed: false };
    this.lastAgreedMaskKey = maskKey;
    if (color === BLACK) this.scoreAgreement.blackAgreed = true; else this.scoreAgreement.whiteAgreed = true;
    this.opts.callbacks.onScoreAgreementChanged(this.getScoreAgreement(), passToCb ? deadIndices : undefined);
    if (this.scoreAgreement.blackAgreed && this.scoreAgreement.whiteAgreed) this.opts.callbacks.onScoreBothAgreed();
  }

  private handleJoinOrSpectateRequest(env: OnlineEnvelope): void {
    const hosted = this.roomDir.getHostedRoom();
    if (!hosted) return;
    if (env.type === 'room_join_req') {
      const req = env.payload as Partial<RoomJoinReqPayload>;
      if (!req?.guestId || req.guestId !== env.senderId || req.roomCode !== hosted.roomCode) return;
      if (this.phase !== 'waiting_room') {
        if (this.phase === 'in_game' && this.lastMatchInit && req.guestId === this.lastMatchInit.guestId) this.bus.send(directTopic(req.guestId), 'match_start', this.lastMatchInit);
        else if (this.roleInfo?.isHost) this.bus.send(directTopic(req.guestId), 'room_join_reject', { targetGuestId: req.guestId, reason: '이미 다른 대국자와 경기가 진행 중입니다.' });
        return;
      }
      const ban = this.moderation.findBanForIdentity({ accountId: req.accountId, clientId: req.guestId, ipHash: req.ipHash });
      if (ban) { this.bus.send(directTopic(req.guestId), 'room_join_reject', { targetGuestId: req.guestId, reason: `관리자에 의해 온라인 이용이 제한된 사용자입니다 (${formatBanDurationRemaining(ban.expiresAt)}).` }); return; }
      if (!this.roomDir.verifyPassword(req.guestId, 'join', req.password, req.authProof)) return;
      const myId = this.profile.getClientId(), myName = this.profile.getNickname();
      const hostIsBlack = hosted.hostColorPref === 'white' ? false : hosted.hostColorPref === 'random' ? randomCoinFlip() : true;
      const initBase: OnlineMatchInitPayload = {
        roomCode: hosted.roomCode, hostId: myId, guestId: req.guestId, blackId: hostIsBlack ? myId : req.guestId, whiteId: hostIsBlack ? req.guestId : myId,
        blackName: hostIsBlack ? myName : req.guestName || '도전자', whiteName: hostIsBlack ? req.guestName || '도전자' : myName,
        boardSize: hosted.boardSize, ruleset: hosted.ruleset, gameType: hosted.gameType ?? 'baduk', omokRuleset: hosted.omokRuleset ?? 'renju',
        handicap: hosted.handicap, komi: hosted.komi, mainTimeSeconds: hosted.mainTimeSeconds, byoyomiSeconds: hosted.byoyomiSeconds, byoyomiPeriods: hosted.byoyomiPeriods, startedAt: Date.now(),
      };
      hosted.status = 'in_game'; hosted.blackName = initBase.blackName; hosted.whiteName = initBase.whiteName; hosted.moveCount = 0; hosted.spectatorCount = this.activeSpectators.size;
      this.roomDir.publishHostedRoomListing();
      const initForGuest: OnlineMatchInitPayload = { ...initBase, playerChatToken: generateChatToken() };
      this.bus.send(directTopic(req.guestId), 'match_start', initForGuest); this.bus.send(roomTopic(hosted.roomCode), 'match_start', initBase);
      void this.handleMatchStartPacket(myId, initForGuest, false);
      return;
    }
    const req = env.payload as Partial<SpectateJoinReqPayload>;
    if (!this.roleInfo?.isHost || this.phase !== 'in_game' || !this.lastMatchInit || !req?.spectatorId || req.spectatorId !== env.senderId || req.roomCode !== this.activeRoomCode) return;
    const ban = this.moderation.findBanForIdentity({ accountId: req.accountId, clientId: req.spectatorId, ipHash: req.ipHash });
    if (ban) { this.bus.send(directTopic(req.spectatorId), 'room_join_reject', { targetGuestId: req.spectatorId, reason: `관리자에 의해 관전 입장이 제한되었습니다 (${formatBanDurationRemaining(ban.expiresAt)}).` }); return; }
    if (!this.roomDir.verifyPassword(req.spectatorId, 'spectate', req.password, req.authProof)) return;
    this.activeSpectators.set(req.spectatorId, { name: req.spectatorName || '관전자', updatedAt: Date.now() });
    this.syncSpectatorCountToAll();
    const safeInit: OnlineMatchInitPayload = { ...this.lastMatchInit }; delete safeInit.playerChatToken;
    this.bus.send(directTopic(req.spectatorId), 'spectate_welcome', { roomCode: req.roomCode, matchInit: safeInit, snapshot: this.opts.callbacks.onSyncRequested(), spectatorCount: this.activeSpectators.size });
  }

  private async handleSpectateWelcome(senderId: string, welcome: SpectateWelcomePayload): Promise<void> {
    if (this.phase !== 'joining_room' || this.pendingJoinAction !== 'spectate' || !welcome || this.activeRoomCode !== welcome.roomCode || senderId !== welcome.matchInit?.hostId || !this.matchesExpectedHost(senderId)) return;
    const seq = this.sessionSeq;
    this.bus.timers.clearInterval(this.joinRetryTimer); this.bus.timers.clearTimeout(this.joinTimeoutTimer); this.joinRetryTimer = this.joinTimeoutTimer = null;
    await this.transport.subscribe(roomTopic(welcome.roomCode));
    if (this.disposed || seq !== this.sessionSeq) { void this.transport.unsubscribe(roomTopic(welcome.roomCode)); return; }
    await this.transport.subscribe(spectatorChatTopic(welcome.roomCode));
    if (this.disposed || seq !== this.sessionSeq) { void this.transport.unsubscribe(roomTopic(welcome.roomCode)); void this.transport.unsubscribe(spectatorChatTopic(welcome.roomCode)); return; }
    const safeInit: OnlineMatchInitPayload = { ...welcome.matchInit }; delete safeInit.playerChatToken;
    this.sessionRole = 'spectator'; this.lastMatchInit = safeInit; this.resetScoreAgreement();
    this.roleInfo = { roomCode: welcome.roomCode, isHost: false, myColor: BLACK, opponentName: safeInit.whiteName, opponentId: '', sessionRole: 'spectator', spectatorCount: welcome.spectatorCount };
    this.setPhase('spectating', welcome.roomCode); this.bus.timers.clearInterval(this.spectatorHbTimer);
    this.spectatorHbTimer = this.bus.timers.setInterval(() => { if (this.phase === 'spectating' && this.activeRoomCode) this.sendRoomPacket('spectator_hb', { roomCode: this.activeRoomCode, spectatorId: this.profile.getClientId() }); }, 10000);
    this.opts.callbacks.onSpectateStart?.(buildGameConfigFromInit(safeInit, BLACK), safeInit, welcome.snapshot, welcome.spectatorCount);
  }
  private handleSpectateRematch(nextInit: OnlineMatchInitPayload): void {
    if (this.phase !== 'spectating' || this.sessionRole !== 'spectator' || this.lastMatchInit?.startedAt === nextInit.startedAt) return;
    const safeInit: OnlineMatchInitPayload = { ...nextInit }; delete safeInit.playerChatToken;
    this.lastMatchInit = safeInit; this.resetScoreAgreement();
    this.opts.callbacks.onSpectateStart?.(buildGameConfigFromInit(safeInit, BLACK), safeInit, null, this.roleInfo?.spectatorCount ?? 1);
  }
  private startSpectatorPruneLoop(): void {
    this.bus.timers.clearInterval(this.spectatorPruneTimer);
    this.spectatorPruneTimer = this.bus.timers.setInterval(() => {
      if (!this.roleInfo?.isHost || this.phase !== 'in_game') return;
      const now = Date.now(); let changed = false;
      for (const [id, info] of this.activeSpectators.entries()) if (now - info.updatedAt > PRESENCE_TTL_MS) { this.activeSpectators.delete(id); changed = true; }
      if (changed) this.syncSpectatorCountToAll();
    }, 7000);
  }
  private syncSpectatorCountToAll(): void {
    const count = this.activeSpectators.size; if (this.roleInfo) this.roleInfo.spectatorCount = count;
    if (this.roomDir.getHostedRoom()) this.roomDir.publishHostedRoomListing();
    if (this.activeRoomCode) this.sendRoomPacket('spectator_count', { roomCode: this.activeRoomCode, count });
    this.opts.callbacks.onSpectatorCountUpdated?.(count);
  }
  private startPingLoop(): void {
    this.bus.timers.clearTimeout(this.pingInitTimer); this.bus.timers.clearInterval(this.pingTimer);
    const send = () => { if (this.phase === 'in_game' && this.activeRoomCode) this.sendRoomPacket('ping', { pingSentAt: Date.now() }); };
    this.pingInitTimer = this.bus.timers.setTimeout(send, 450); this.pingTimer = this.bus.timers.setInterval(send, 5000);
  }

  private matchesExpectedHost(senderId: string): boolean { return !this.pendingExpectedHostId || senderId === this.pendingExpectedHostId; }
  private isOpponent(senderId: string): boolean { return this.phase === 'in_game' && this.sessionRole === 'player' && Boolean(this.roleInfo?.opponentId) && senderId === this.roleInfo!.opponentId; }
  private isAuthorizedGameSender(senderId: string): boolean { return this.isOpponent(senderId) || (this.phase === 'spectating' && this.sessionRole === 'spectator' && Boolean(this.lastMatchInit) && (senderId === this.lastMatchInit!.hostId || senderId === this.lastMatchInit!.guestId)); }
  private getAccountId(): string { return typeof this.profile.getAccountId === 'function' ? this.profile.getAccountId() : this.profile.getClientId(); }
}
