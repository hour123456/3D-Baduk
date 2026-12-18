import { BoardSize, Coord, GameConfig, GameResult, GameType, OmokRulesetType, PlayerColor, RulesetType } from '../rules/types';
import { ClockSnapshot } from '../rules/clock';

// ── Transport & Session ──
export type OnlineTransportStatus = 'disconnected' | 'connecting' | 'connected' | 'reconnecting' | 'error';
export type OnlineSessionPhase = 'idle' | 'quick_matching' | 'waiting_room' | 'joining_room' | 'in_game' | 'spectating';
export type OnlineSessionRole = 'none' | 'player' | 'spectator' | 'admin_stealth';
export type RoomLifecycleStatus = 'waiting' | 'in_game';
export type PresenceActivity = 'lobby' | 'playing' | 'spectating';
export type BanTargetType = 'account' | 'ip' | 'both';
export type QuickMatchSizePref = BoardSize | 'any';
export type OnlineAdminSignFn = (canonicalJson: string) => Promise<string>;

export interface OnlineTransport {
  connect(): Promise<void>;
  disconnect(): void;
  isConnected(): boolean;
  getBrokerLabel(): string;
  subscribe(topic: string): Promise<void>;
  unsubscribe(topic: string): Promise<void>;
  publish(topic: string, data: unknown, options?: { retain?: boolean }): void;
  onMessage(handler: (topic: string, data: unknown) => void): () => void;
  onStatusChange(handler: (status: OnlineTransportStatus, brokerLabel: string) => void): () => void;
}
export type TransportAdapter = OnlineTransport;

// ── Presence & Moderation ──
export interface LiveConnectedUserRecord {
  clientId: string; accountId: string; nickname: string; platform: 'web' | 'desktop';
  activity: PresenceActivity; roomCode?: string; ipHash?: string; encryptedIp?: string;
  decryptedIp?: string; connectedAt: number; updatedAt: number;
}
export interface PresenceStats { onlineUsers: number; inGameUsers: number; spectatingUsers: number; }
export interface AdminBanEntry {
  banId: string; targetType: BanTargetType; accountId?: string; clientId?: string;
  ipHash?: string; maskedIpLabel?: string; targetNickname?: string;
  reason: string; createdAt: number; expiresAt: number | null;
}
export interface AdminClosedRoomEntry {
  roomCode: string; hostId?: string; title?: string; reason: string; closedAt: number; expiresAt: number;
}

export interface SignedClosedRoomsPayload { version: number; updatedAt: number; closedRooms: AdminClosedRoomEntry[]; signature: string; }
export interface SignedBanRegistryPayload { version: number; updatedAt: number; bans: AdminBanEntry[]; signature: string; }
export interface SignedAdminForceClosePayload { action: 'admin_force_close'; roomCode: string; reason: string; issuedAt: number; signature: string; }
export interface SignedAdminStealthInspectPayload { action: 'admin_stealth_inspect'; roomCode: string; adminId: string; timestamp: number; signature: string; }

export interface AdminStealthWelcomePayload {
  roomCode: string;
  roomStatus: RoomLifecycleStatus;
  roomListing?: RoomSummary;
  hostId: string;
  guestId: string;
  matchInit?: OnlineMatchInitPayload;
  snapshot?: SyncSnapshotPayload | null;
}

export interface AdminInterceptedChatMessage {
  channel: 'player' | 'spectator';
  roomCode: string;
  senderId: string;
  senderName: string;
  senderColor?: PlayerColor;
  text: string;
  sentAt: number;
}

// ── Rooms & Match Metadata ──
export interface CreateRoomOptions {
  title?: string;
  isPublic: boolean;
  password?: string;
  gameType?: GameType;
  omokRuleset?: OmokRulesetType;
  boardSize: BoardSize;
  ruleset: RulesetType;
  handicap: number;
  komi: number;
  mainTimeSeconds: number;
  byoyomiSeconds: number;
  byoyomiPeriods: number;
  hostColorPref: 'black' | 'white' | 'random';
}

export interface RoomSummary {
  roomCode: string;
  title: string;
  hostId: string;
  accountId?: string;
  hostName: string;
  isPublic: boolean;
  hasPassword: boolean;
  status: RoomLifecycleStatus;
  blackName?: string;
  whiteName?: string;
  moveCount?: number;
  spectatorCount?: number;
  gameType?: GameType;
  omokRuleset?: OmokRulesetType;
  boardSize: BoardSize;
  ruleset: RulesetType;
  handicap: number;
  komi: number;
  mainTimeSeconds: number;
  byoyomiSeconds: number;
  byoyomiPeriods: number;
  hostColorPref: 'black' | 'white' | 'random';
  createdAt: number;
  updatedAt: number;
}

export interface OnlineMatchInitPayload {
  roomCode: string;
  hostId: string;
  guestId: string;
  blackId: string;
  whiteId: string;
  blackName: string;
  whiteName: string;
  playerChatToken?: string;
  gameType?: GameType;
  omokRuleset?: OmokRulesetType;
  boardSize: BoardSize;
  ruleset: RulesetType;
  handicap: number;
  komi: number;
  mainTimeSeconds: number;
  byoyomiSeconds: number;
  byoyomiPeriods: number;
  startedAt: number;
}

export interface OnlineRoleInfo {
  roomCode: string;
  isHost: boolean;
  myColor: PlayerColor;
  opponentName: string;
  opponentId: string;
  sessionRole?: OnlineSessionRole;
  spectatorCount?: number;
}
export interface OnlineScoreAgreementState { blackAgreed: boolean; whiteAgreed: boolean; }

// ── Gameplay & Signaling Packet Payloads ──
export interface MovePacketPayload { roomCode: string; x: number; y: number; color: PlayerColor; moveNumber: number; clock?: ClockSnapshot; }
export interface PassPacketPayload { roomCode: string; color: PlayerColor; moveNumber: number; clock?: ClockSnapshot; }
export interface DeadTogglePacketPayload { roomCode: string; x: number; y: number; deadIndices: number[]; }
export interface ScoreAgreePacketPayload { roomCode: string; color: PlayerColor; deadIndices: number[]; }
export interface ScoreResumePayload { roomCode?: string; color: PlayerColor; }
export interface ResignPayload { roomCode?: string; color: PlayerColor; }
export interface TimeoutPayload { roomCode?: string; timedOutColor: PlayerColor; }
export interface UndoRequestPayload { roomCode?: string; requesterColor: PlayerColor; steps: number; }
export interface UndoResponsePayload { roomCode?: string; accepted: boolean; steps: number; clock?: ClockSnapshot; }
export interface RematchRequestPayload { roomCode?: string; requesterColor: PlayerColor; }
export interface RematchResponsePayload { roomCode?: string; accepted: boolean; nextMatch?: OnlineMatchInitPayload; }
export interface PingPayload { roomCode?: string; pingSentAt: number; }
export interface PongPayload { roomCode?: string; pingSentAt: number; }
export interface SyncRequestPayload { roomCode?: string; }
export interface LeavePayload { roomCode?: string; senderName?: string; }
export interface SyncSnapshotPayload {
  roomCode: string;
  moves: Array<{ color: PlayerColor; coord: Coord | null }>;
  phase: 'playing' | 'scoring' | 'finished';
  deadIndices: number[];
  scoreAgreement: OnlineScoreAgreementState;
  clock: ClockSnapshot;
  result?: GameResult | null;
}

export interface PresenceHeartbeatPayload {
  clientId: string; accountId?: string; nickname?: string; platform?: 'web' | 'desktop';
  activity?: PresenceActivity; roomCode?: string; ipHash?: string; encryptedIp?: string; connectedAt?: number; sentAt?: number;
}
export interface PresenceByePayload { clientId: string; }
export interface PresenceReqPayload { requesterId: string; }
export interface RoomsPingPayload { requesterId?: string; }
export interface QuickMatchSeekPayload { clientId: string; nickname: string; preferredSize: QuickMatchSizePref; gameType?: GameType; omokRuleset?: OmokRulesetType; joinedAt: number; }
export interface QuickMatchOfferPayload { roomCode: string; hostId: string; hostName: string; guestId: string; boardSize: BoardSize; gameType?: GameType; omokRuleset?: OmokRulesetType; }
export interface QuickMatchAcceptPayload { roomCode: string; hostId: string; guestId: string; guestName: string; boardSize: BoardSize; gameType?: GameType; omokRuleset?: OmokRulesetType; }
export interface RoomJoinReqPayload { roomCode: string; guestId: string; guestName: string; accountId?: string; ipHash?: string; password?: string; authProof?: string; }
export interface RoomJoinRejectPayload { targetGuestId: string; reason: string; }
export interface SpectateJoinReqPayload { roomCode: string; spectatorId: string; spectatorName: string; accountId?: string; ipHash?: string; password?: string; authProof?: string; }
export interface SpectateWelcomePayload { roomCode: string; matchInit: OnlineMatchInitPayload; snapshot: SyncSnapshotPayload | null; spectatorCount: number; }
export interface SpectatorHeartbeatPayload { roomCode: string; spectatorId: string; }
export interface SpectatorLeavePayload { roomCode: string; spectatorId: string; }
export interface SpectatorCountPayload { roomCode: string; count: number; }
export interface RoomPasswordRequiredPayload { action: 'join' | 'spectate'; roomCode: string; title?: string; }
export interface RoomPasswordRejectedPayload { action: 'join' | 'spectate'; roomCode: string; reason: string; }
export interface PlayerChatPayload { roomCode: string; token: string; senderName: string; senderColor: PlayerColor; text: string; }
export interface SpectatorChatPayload { roomCode: string; senderName: string; text: string; }
export interface LegacyChatPayload { roomCode?: string; senderName: string; senderColor: PlayerColor; text: string; }

// ── Discriminated Envelope Union ──
export interface OnlineEnvelopePayloadMap {
  presence_hb: PresenceHeartbeatPayload; presence_bye: PresenceByePayload; presence_req: PresenceReqPayload;
  rooms_ping: RoomsPingPayload;
  qm_seek: QuickMatchSeekPayload; qm_offer: QuickMatchOfferPayload; qm_accept: QuickMatchAcceptPayload;
  room_join_req: RoomJoinReqPayload; room_join_reject: RoomJoinRejectPayload;
  room_password_required: RoomPasswordRequiredPayload; room_password_rejected: RoomPasswordRejectedPayload;
  spectate_join_req: SpectateJoinReqPayload; spectate_welcome: SpectateWelcomePayload;
  spectator_hb: SpectatorHeartbeatPayload; spectator_leave: SpectatorLeavePayload; spectator_count: SpectatorCountPayload;
  match_start: OnlineMatchInitPayload;
  move: MovePacketPayload; pass: PassPacketPayload; dead_toggle: DeadTogglePacketPayload;
  score_agree: ScoreAgreePacketPayload; score_resume: ScoreResumePayload;
  resign: ResignPayload; timeout: TimeoutPayload;
  undo_request: UndoRequestPayload; undo_response: UndoResponsePayload;
  rematch_request: RematchRequestPayload; rematch_response: RematchResponsePayload;
  player_chat: PlayerChatPayload; spectator_chat: SpectatorChatPayload; chat: LegacyChatPayload;
  ping: PingPayload; pong: PongPayload;
  sync_request: SyncRequestPayload; sync_snapshot: SyncSnapshotPayload; leave: LeavePayload;
  admin_force_close: SignedAdminForceClosePayload;
  admin_stealth_inspect: SignedAdminStealthInspectPayload;
  admin_stealth_welcome: AdminStealthWelcomePayload;
}
export type OnlineEnvelopeType = keyof OnlineEnvelopePayloadMap;
export interface OnlineEnvelope<T = unknown> { msgId: string; senderId: string; sentAt: number; type: string; payload: T; }
export type TypedOnlineEnvelope = {
  [K in OnlineEnvelopeType]: { msgId: string; senderId: string; sentAt: number; type: K; payload: OnlineEnvelopePayloadMap[K] };
}[OnlineEnvelopeType];

// ── Callbacks, Options & Detached Admin Port ──
export interface OnlineMatchCallbacks {
  onStatusChange: (status: OnlineTransportStatus, brokerLabel: string) => void;
  onPhaseChange: (phase: OnlineSessionPhase, detail?: string) => void;
  onOpenRoomsUpdated: (rooms: RoomSummary[]) => void;
  onWaitingRoomReady: (room: RoomSummary, isPublic: boolean) => void;
  onMatchStart: (config: GameConfig, role: OnlineRoleInfo, isRematch: boolean) => void;
  onSpectateStart?: (config: GameConfig, matchInit: OnlineMatchInitPayload, snapshot: SyncSnapshotPayload | null, spectatorCount: number) => void;
  onSpectatorCountUpdated?: (spectatorCount: number) => void;
  onPresenceUpdated?: (stats: PresenceStats) => void;
  onRoomPasswordRequired?: (action: 'join' | 'spectate', roomCode: string, title?: string) => void;
  onRoomPasswordRejected?: (action: 'join' | 'spectate', roomCode: string, reason: string) => void;
  onRemoteMove: (payload: MovePacketPayload) => void;
  onRemotePass: (payload: PassPacketPayload) => void;
  onRemoteDeadToggle: (payload: DeadTogglePacketPayload) => void;
  onScoreAgreementChanged: (state: OnlineScoreAgreementState, deadIndices?: number[]) => void;
  onScoreBothAgreed: () => void;
  onRemoteScoreResume: (byColor: PlayerColor) => void;
  onRemoteResign: (color: PlayerColor) => void;
  onRemoteTimeout: (timedOutColor: PlayerColor) => void;
  onUndoRequested: (requesterColor: PlayerColor, steps: number) => void;
  onUndoResolved: (accepted: boolean, steps: number, clock?: ClockSnapshot) => void;
  onRematchRequested: (requesterColor: PlayerColor) => void;
  onRematchDeclined: () => void;
  onRemoteChat: (senderName: string, senderColor: PlayerColor, text: string) => void;
  onRemotePlayerChat?: (senderName: string, senderColor: PlayerColor, text: string) => void;
  onRemoteSpectatorChat?: (senderName: string, senderId: string, text: string) => void;
  onOpponentLeft: (opponentName: string) => void;
  onLatencyUpdated: (pingMs: number) => void;
  onSyncRequested: () => SyncSnapshotPayload | null;
  onSyncSnapshotReceived: (snapshot: SyncSnapshotPayload) => void;
  onError: (message: string) => void;
  onLiveUsersChanged?: (users: LiveConnectedUserRecord[]) => void;
  onBanRegistryChanged?: (bans: AdminBanEntry[]) => void;
  onClosedRoomsChanged?: (closedRooms: AdminClosedRoomEntry[]) => void;
  onSelfBanned?: (ban: AdminBanEntry) => void;
  onRoomForceClosed?: (reason: string) => void;
  onAdminMonitorChat?: (msg: AdminInterceptedChatMessage) => void;
  onAdminStealthJoined?: (welcome: AdminStealthWelcomePayload) => void;
}

export interface OnlineAdminPort {
  initializeMonitoring(): Promise<void>;
  publishBanRegistry(bans: AdminBanEntry[], signFn: OnlineAdminSignFn): Promise<SignedBanRegistryPayload>;
  publishClosedRooms(entries: AdminClosedRoomEntry[], signFn: OnlineAdminSignFn): Promise<SignedClosedRoomsPayload>;
  forceCloseRoom(rawCode: string, reason: string, signFn: OnlineAdminSignFn): Promise<SignedClosedRoomsPayload>;
  reopenClosedRoom(rawCode: string, signFn: OnlineAdminSignFn): Promise<SignedClosedRoomsPayload>;
  stealthJoinRoom(roomOrCode: RoomSummary | string, signFn: OnlineAdminSignFn): Promise<void>;
  handlePacket(topic: string, env: OnlineEnvelope): boolean;
  getTargetIds(): { hostId: string; guestId: string };
  resetSession(): void;
  dispose(): void;
}

export interface OnlineMatchManagerOptions {
  adminMode?: boolean;
  simulatedPublicIp?: string;
  transport?: TransportAdapter;
  adminPort?: OnlineAdminPort;
}
