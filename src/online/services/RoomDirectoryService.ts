import type { ProfileManager } from '../../profile/ProfileManager';
import { getSubtle } from '../crypto/adminVerifier';
import {
  directTopic, generateRoomCode, lobbyRoomsPrefix, lobbyRoomsReqTopic,
  lobbyRoomsWildcardTopic, lobbyRoomTopic, normalizeRoomCode, roomTopic,
} from '../topics';
import type { MessageBus } from '../transport/MessageBus';
import type { CreateRoomOptions, OnlineTransport, RoomSummary } from '../types';
import type { ModerationEnforcer } from './ModerationEnforcer';

const ROOM_TTL_MS = 25000;
const HOST_ADVERTISE_MS = 6000;
const LOBBY_PRUNE_MS = 3500;
const ROOMS_PING_COOLDOWN_MS = 1500;
const HOST_IDLE_MAX_MS = 30 * 60 * 1000;

export interface RoomDirectoryServiceOptions {
  ensureConnected: () => Promise<void>;
  isHostingActive: () => boolean;
  getSpectatorCount: () => number;
  getActiveRoomCode: () => string | null;
  cancelActiveSession: () => Promise<void>;
  onOpenRoomsUpdated: (rooms: RoomSummary[]) => void;
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function computeRoomAuthProof(roomCode: string, password: string): Promise<string> {
  const digest = await getSubtle().digest('SHA-256', new TextEncoder().encode(`sudam-room-auth-v1:${roomCode}:${password.trim()}`));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

export class RoomDirectoryService {
  private readonly profile: ProfileManager;
  private readonly transport: OnlineTransport;
  private readonly bus: MessageBus;
  private readonly moderation: ModerationEnforcer;
  private readonly opts: RoomDirectoryServiceOptions;

  private openRooms = new Map<string, RoomSummary>();
  private watchingLobby = false;
  private lobbyPruneTimer: ReturnType<typeof setInterval> | null = null;
  // Password stays strictly inside host memory (never in RoomSummary)
  private hostedRoom: RoomSummary | null = null;
  private hostRoomPassword = '';
  private hostPasswordProof = '';
  private hostAdvertiseTimer: ReturnType<typeof setInterval> | null = null;
  private lastHostActivityAt = Date.now();
  private lastPingReplyAt = 0;
  private disposed = false;

  constructor(profile: ProfileManager, transport: OnlineTransport, bus: MessageBus, moderation: ModerationEnforcer, opts: RoomDirectoryServiceOptions) {
    this.profile = profile;
    this.transport = transport;
    this.bus = bus;
    this.moderation = moderation;
    this.opts = opts;
  }

  public getHostedRoom(): RoomSummary | null { return this.hostedRoom; }
  public getKnownHostId(roomCode: string): string { return this.openRooms.get(roomCode)?.hostId || ''; }

  public async startWatchingLobby(): Promise<void> {
    if (this.disposed) return;
    await this.opts.ensureConnected();
    if (this.disposed) return;
    if (!this.watchingLobby) {
      this.watchingLobby = true;
      await this.transport.subscribe(lobbyRoomsWildcardTopic());
      if (!this.lobbyPruneTimer && this.watchingLobby && !this.disposed) {
        this.lobbyPruneTimer = this.bus.timers.setInterval(() => this.pruneStaleRooms(), LOBBY_PRUNE_MS);
      }
    }
    this.bus.send(lobbyRoomsReqTopic(), 'rooms_ping', { requesterId: this.profile.getClientId() });
    this.emitOpenRooms();
  }

  public async stopWatchingLobby(): Promise<void> {
    if (!this.watchingLobby) return;
    this.watchingLobby = false;
    this.bus.timers.clearInterval(this.lobbyPruneTimer); this.lobbyPruneTimer = null;
    await this.transport.unsubscribe(lobbyRoomsWildcardTopic());
  }

  public refreshOpenRooms(): void {
    if (!this.transport.isConnected()) return;
    this.pruneStaleRooms();
    this.bus.send(lobbyRoomsReqTopic(), 'rooms_ping', { requesterId: this.profile.getClientId() });
    this.emitOpenRooms();
  }

  public getOpenRooms(): RoomSummary[] {
    this.pruneStaleRooms();
    const now = Date.now();
    return Array.from(this.openRooms.values())
      .filter((r) => !this.moderation.isRoomClosedByAdmin(r.roomCode, now) && now - r.updatedAt <= ROOM_TTL_MS)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  public removeOpenRoom(roomCode: string): boolean {
    const deleted = this.openRooms.delete(roomCode);
    if (deleted) this.emitOpenRooms();
    return deleted;
  }

  public isOwnRoom(room: RoomSummary): boolean {
    if (!room) return false;
    if (room.hostId === this.profile.getClientId()) return true;
    const myAcc = this.getAccountId();
    return Boolean(room.accountId && myAcc && room.accountId === myAcc);
  }

  public async closeOwnOrLingeringRoom(rawCode: string): Promise<boolean> {
    const roomCode = normalizeRoomCode(rawCode);
    if (!roomCode) return false;
    await this.opts.ensureConnected();
    const cached = this.openRooms.get(roomCode);
    if (this.hostedRoom?.roomCode !== roomCode && !(cached && this.isOwnRoom(cached))) return false;
    if (this.opts.getActiveRoomCode() === roomCode) await this.opts.cancelActiveSession();
    this.bus.send(roomTopic(roomCode), 'leave', { roomCode, senderName: this.profile.getNickname() });
    this.bus.sendRaw(lobbyRoomTopic(roomCode), null, { retain: true });
    this.removeOpenRoom(roomCode);
    return true;
  }

  public async prepareHostedRoom(options: CreateRoomOptions): Promise<RoomSummary> {
    const trimmedPassword = (options.password ?? '').trim();
    if (!options.isPublic && !trimmedPassword) throw new Error('비공개 대국실은 비밀번호를 입력해야 합니다.');
    const roomCode = generateRoomCode(6);
    const now = Date.now();
    const hostName = this.profile.getNickname();
    const summary: RoomSummary = {
      roomCode, title: options.title?.trim() || `${hostName}님의 수담 대국실`,
      hostId: this.profile.getClientId(), accountId: this.getAccountId(), hostName,
      isPublic: options.isPublic, hasPassword: !options.isPublic, status: 'waiting',
      moveCount: 0, spectatorCount: 0, boardSize: options.boardSize, ruleset: options.ruleset,
      gameType: options.gameType ?? 'baduk', omokRuleset: options.omokRuleset ?? 'renju',
      handicap: options.handicap, komi: options.komi, mainTimeSeconds: options.mainTimeSeconds,
      byoyomiSeconds: options.byoyomiSeconds, byoyomiPeriods: options.byoyomiPeriods,
      hostColorPref: options.hostColorPref, createdAt: now, updatedAt: now,
    };
    this.hostedRoom = summary;
    this.hostRoomPassword = options.isPublic ? '' : trimmedPassword;
    this.hostPasswordProof = options.isPublic || !trimmedPassword ? '' : await computeRoomAuthProof(roomCode, trimmedPassword).catch(() => '');
    this.lastHostActivityAt = now;
    return summary;
  }

  public async startAdvertisingHostedRoom(summary: RoomSummary, resetPassword = false): Promise<void> {
    this.hostedRoom = summary;
    if (resetPassword) { this.hostRoomPassword = ''; this.hostPasswordProof = ''; }
    this.lastHostActivityAt = Date.now();
    await this.transport.subscribe(lobbyRoomsReqTopic());
    if (this.disposed || this.hostedRoom?.roomCode !== summary.roomCode) return;
    this.publishHostedRoomListing();
    this.bus.timers.clearInterval(this.hostAdvertiseTimer);
    this.hostAdvertiseTimer = this.bus.timers.setInterval(() => this.publishHostedRoomListing(), HOST_ADVERTISE_MS);
  }

  public touchHostActivity(moveCount?: number): void {
    if (!this.hostedRoom) return;
    this.lastHostActivityAt = Date.now();
    if (typeof moveCount === 'number') this.hostedRoom.moveCount = moveCount;
    this.publishHostedRoomListing();
  }

  public publishHostedRoomListing(): void {
    if (!this.hostedRoom || this.disposed || !this.opts.isHostingActive()) return;
    const now = Date.now();
    if (this.moderation.isRoomClosedByAdmin(this.hostedRoom.roomCode, now) || now - this.lastHostActivityAt > HOST_IDLE_MAX_MS) {
      this.clearHostedRoomListing(this.hostedRoom.roomCode);
      return;
    }
    this.hostedRoom.hostName = this.profile.getNickname();
    this.hostedRoom.spectatorCount = this.opts.getSpectatorCount();
    this.hostedRoom.updatedAt = now;
    this.bus.sendRaw(lobbyRoomTopic(this.hostedRoom.roomCode), this.hostedRoom, { retain: true });
  }

  public clearHostedRoomListing(roomCode?: string): void {
    const code = roomCode ?? this.hostedRoom?.roomCode;
    this.bus.timers.clearInterval(this.hostAdvertiseTimer); this.hostAdvertiseTimer = null;
    if (code) this.bus.sendRaw(lobbyRoomTopic(code), null, { retain: true });
    this.hostedRoom = null; this.hostRoomPassword = ''; this.hostPasswordProof = '';
    void this.transport.unsubscribe(lobbyRoomsReqTopic());
  }

  public verifyPassword(requesterId: string, action: 'join' | 'spectate', password?: string, authProof?: string): boolean {
    const room = this.hostedRoom;
    if (!room || room.isPublic || !this.hostRoomPassword) return true;
    const trimmedPw = password?.trim() ?? '';
    const trimmedProof = authProof?.trim() ?? '';
    if (!trimmedPw && !trimmedProof) {
      this.bus.send(directTopic(requesterId), 'room_password_required', { action, roomCode: room.roomCode, title: room.title });
      return false;
    }
    const proofOk = Boolean(trimmedProof && this.hostPasswordProof && timingSafeEqual(trimmedProof, this.hostPasswordProof));
    const pwOk = Boolean(trimmedPw && timingSafeEqual(trimmedPw, this.hostRoomPassword));
    if (proofOk || pwOk) return true;
    this.bus.send(directTopic(requesterId), 'room_password_rejected', { action, roomCode: room.roomCode, reason: '비밀번호가 일치하지 않습니다.' });
    return false;
  }

  public handleRoomsPing(): void {
    const now = Date.now();
    if (now - this.lastPingReplyAt < ROOMS_PING_COOLDOWN_MS) return;
    this.lastPingReplyAt = now;
    this.publishHostedRoomListing();
  }

  public handleLobbyRoomUpdate(topic: string, rawData: unknown): void {
    const prefix = lobbyRoomsPrefix();
    if (!topic.startsWith(prefix)) return;
    const code = topic.slice(prefix.length);
    if (!code) return;
    if (rawData === null) { this.removeOpenRoom(code); return; }
    const room = rawData as Partial<RoomSummary>;
    if (!room || typeof room.roomCode !== 'string' || typeof room.hostId !== 'string') return;
    const now = Date.now();
    if (this.moderation.isRoomClosedByAdmin(room.roomCode, now)) {
      this.removeOpenRoom(room.roomCode);
      this.moderation.maybeClearZombieListing(room.roomCode, now);
      return;
    }
    this.openRooms.set(room.roomCode, room as RoomSummary);
    this.emitOpenRooms();
  }

  public dispose(): void {
    this.disposed = true;
    this.bus.timers.clearInterval(this.lobbyPruneTimer); this.lobbyPruneTimer = null;
    this.bus.timers.clearInterval(this.hostAdvertiseTimer); this.hostAdvertiseTimer = null;
    this.watchingLobby = false; this.hostedRoom = null; this.hostRoomPassword = ''; this.hostPasswordProof = '';
    this.openRooms.clear();
  }

  private pruneStaleRooms(): void {
    const now = Date.now();
    let removed = false;
    for (const [code, s] of this.openRooms.entries()) if (now - s.updatedAt > ROOM_TTL_MS) { this.openRooms.delete(code); removed = true; }
    if (removed) this.emitOpenRooms();
  }

  private emitOpenRooms(): void {
    const myId = this.profile.getClientId();
    const now = Date.now();
    this.opts.onOpenRoomsUpdated(
      Array.from(this.openRooms.values())
        .filter((r) => r.hostId !== myId && !this.moderation.isRoomClosedByAdmin(r.roomCode, now) && now - r.updatedAt <= ROOM_TTL_MS)
        .sort((a, b) => b.createdAt - a.createdAt)
    );
  }

  private getAccountId(): string { return typeof this.profile.getAccountId === 'function' ? this.profile.getAccountId() : this.profile.getClientId(); }
}
