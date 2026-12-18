import {
  BanIdentity,
  isBanActive,
  matchActiveBan,
  verifyAdminSignature,
} from '../crypto/adminVerifier';
import {
  adminBansTopic,
  adminClosedRoomsTopic,
  adminEventsTopic,
  lobbyRoomTopic,
} from '../topics';
import type { MessageBus } from '../transport/MessageBus';
import type {
  AdminBanEntry,
  AdminClosedRoomEntry,
  OnlineEnvelope,
  OnlineTransport,
  SignedAdminForceClosePayload,
  SignedBanRegistryPayload,
  SignedClosedRoomsPayload,
} from '../types';

const ADMIN_CMD_MAX_AGE_MS = 120000;
const ZOMBIE_CLEAR_COOLDOWN_MS = 12000;
const MAX_THROTTLE_ENTRIES = 500;
const MAX_SEEN_CMD_SIGS = 500;

export interface ModerationEnforcerOptions {
  adminMode: boolean;
  onBanRegistryChanged?: (bans: AdminBanEntry[]) => void;
  onClosedRoomsChanged?: (closedRooms: AdminClosedRoomEntry[]) => void;
  onSelfBanDetected: () => AdminBanEntry | null;
  onRoomClosedByRegistry: (roomCode: string, reason: string) => void;
  onRoomForceClosed: (roomCode: string, reason: string) => void;
}

export class ModerationEnforcer {
  private readonly transport: OnlineTransport;
  private readonly bus: MessageBus;
  private readonly opts: ModerationEnforcerOptions;

  private subscribed = false;
  private banRegistry: AdminBanEntry[] = [];
  private closedRooms: AdminClosedRoomEntry[] = [];
  private lastBanVersion = -1;
  private lastClosedRoomsVersion = -1;

  // Serialized async ECDSA verification chains prevent out-of-order overwrites
  private banQueue: Promise<void> = Promise.resolve();
  private closedRoomsQueue: Promise<void> = Promise.resolve();

  // Bounded signed-command deduplication & zombie-purge throttle maps
  private seenForceCloseSigs = new Set<string>();
  private seenForceCloseOrder: string[] = [];
  private zombieClearThrottle = new Map<string, number>();
  private disposed = false;

  constructor(
    transport: OnlineTransport,
    bus: MessageBus,
    opts: ModerationEnforcerOptions
  ) {
    this.transport = transport;
    this.bus = bus;
    this.opts = opts;
  }

  public resetSubscriptionFlag(): void {
    this.subscribed = false;
  }

  public async subscribeChannels(): Promise<void> {
    if (this.disposed || this.subscribed || !this.transport.isConnected()) return;
    this.subscribed = true;
    try {
      await this.transport.subscribe(adminBansTopic());
      await this.transport.subscribe(adminClosedRoomsTopic());
      await this.transport.subscribe(adminEventsTopic());
      await this.awaitPendingVerifications();
    } catch {
      this.subscribed = false;
    }
  }

  public async awaitPendingVerifications(): Promise<void> {
    await Promise.all([this.banQueue, this.closedRoomsQueue]);
  }

  public getLastBanVersion(): number {
    return this.lastBanVersion;
  }

  public getLastClosedRoomsVersion(): number {
    return this.lastClosedRoomsVersion;
  }

  public getBanRegistry(): AdminBanEntry[] {
    return this.banRegistry.filter((b) => isBanActive(b));
  }

  public getClosedRooms(now = Date.now()): AdminClosedRoomEntry[] {
    return this.closedRooms
      .filter((entry) => entry.expiresAt > now)
      .sort((a, b) => b.closedAt - a.closedAt);
  }

  public isRoomClosedByAdmin(roomCode: string, now = Date.now()): boolean {
    return this.closedRooms.some((entry) => entry.roomCode === roomCode && entry.expiresAt > now);
  }

  public findBanForIdentity(identity: BanIdentity): AdminBanEntry | null {
    return matchActiveBan(this.banRegistry, identity);
  }

  public maybeClearZombieListing(roomCode: string, now = Date.now()): void {
    if (!this.opts.adminMode || this.disposed || !this.transport.isConnected()) return;
    const prev = this.zombieClearThrottle.get(roomCode) ?? 0;
    if (now - prev <= ZOMBIE_CLEAR_COOLDOWN_MS) return;

    this.pruneThrottleMap(now);
    this.zombieClearThrottle.set(roomCode, now);
    this.bus.sendRaw(lobbyRoomTopic(roomCode), null, { retain: true });
  }

  public handleSignedBanRegistry(rawData: unknown): Promise<boolean> {
    // Reject unsigned null clears — only a validly signed empty array clears bans
    if (rawData === null || typeof rawData !== 'object') {
      return Promise.resolve(false);
    }
    const p = rawData as Partial<SignedBanRegistryPayload>;
    if (
      typeof p.version !== 'number' ||
      !Number.isFinite(p.version) ||
      typeof p.updatedAt !== 'number' ||
      !Array.isArray(p.bans) ||
      typeof p.signature !== 'string' ||
      !p.signature
    ) {
      return Promise.resolve(false);
    }

    const version = p.version;
    const updatedAt = p.updatedAt;
    const bans = p.bans;
    const signature = p.signature;

    let accepted = false;
    this.banQueue = this.banQueue.then(async () => {
      if (this.disposed || version <= this.lastBanVersion) return;
      const ok = await verifyAdminSignature({ version, updatedAt, bans }, signature);
      if (!ok || this.disposed || version <= this.lastBanVersion) return;

      this.lastBanVersion = version;
      this.banRegistry = bans.filter((b) => isBanActive(b));
      this.opts.onBanRegistryChanged?.(this.getBanRegistry());
      if (!this.opts.adminMode) {
        this.opts.onSelfBanDetected();
      }
      accepted = true;
    });
    return this.banQueue.then(() => accepted);
  }

  public handleSignedClosedRooms(rawData: unknown): Promise<boolean> {
    // Reject unsigned null clears — only a validly signed empty array clears closed rooms
    if (rawData === null || typeof rawData !== 'object') {
      return Promise.resolve(false);
    }
    const p = rawData as Partial<SignedClosedRoomsPayload>;
    if (
      typeof p.version !== 'number' ||
      !Number.isFinite(p.version) ||
      typeof p.updatedAt !== 'number' ||
      !Array.isArray(p.closedRooms) ||
      typeof p.signature !== 'string' ||
      !p.signature
    ) {
      return Promise.resolve(false);
    }

    const version = p.version;
    const updatedAt = p.updatedAt;
    const closedRooms = p.closedRooms;
    const signature = p.signature;

    let accepted = false;
    this.closedRoomsQueue = this.closedRoomsQueue.then(async () => {
      if (this.disposed || version <= this.lastClosedRoomsVersion) return;
      const ok = await verifyAdminSignature({ version, updatedAt, closedRooms }, signature);
      if (!ok || this.disposed || version <= this.lastClosedRoomsVersion) return;

      this.lastClosedRoomsVersion = version;
      const now = Date.now();
      this.closedRooms = closedRooms.filter(
        (entry) =>
          entry &&
          typeof entry.roomCode === 'string' &&
          typeof entry.expiresAt === 'number' &&
          entry.expiresAt > now
      );

      for (const entry of this.closedRooms) {
        if (this.opts.adminMode && this.transport.isConnected()) {
          this.bus.sendRaw(lobbyRoomTopic(entry.roomCode), null, { retain: true });
        }
        this.opts.onRoomClosedByRegistry(entry.roomCode, entry.reason || '관리자에 의해 닫힌 대국방입니다.');
      }
      this.opts.onClosedRoomsChanged?.(this.getClosedRooms(now));
      accepted = true;
    });
    return this.closedRoomsQueue.then(() => accepted);
  }

  public async handleEventEnvelope(env: OnlineEnvelope): Promise<void> {
    if (this.disposed || env.type !== 'admin_force_close') return;
    const raw = env.payload as Partial<SignedAdminForceClosePayload> | null;
    if (
      !raw ||
      raw.action !== 'admin_force_close' ||
      typeof raw.roomCode !== 'string' ||
      typeof raw.reason !== 'string' ||
      typeof raw.issuedAt !== 'number' ||
      typeof raw.signature !== 'string' ||
      !raw.signature
    ) {
      return;
    }
    if (Math.abs(Date.now() - raw.issuedAt) > ADMIN_CMD_MAX_AGE_MS) return;
    if (this.seenForceCloseSigs.has(raw.signature)) return;

    const ok = await verifyAdminSignature(
      {
        action: 'admin_force_close',
        roomCode: raw.roomCode,
        reason: raw.reason,
        issuedAt: raw.issuedAt,
      },
      raw.signature
    );
    if (!ok || this.disposed || this.seenForceCloseSigs.has(raw.signature)) return;

    this.recordSeenCommand(raw.signature);
    this.opts.onRoomForceClosed(
      raw.roomCode,
      raw.reason || '관리자에 의해 대국방이 강제 종료되었습니다.'
    );
  }

  public dispose(): void {
    this.disposed = true;
    this.zombieClearThrottle.clear();
    this.seenForceCloseSigs.clear();
    this.seenForceCloseOrder = [];
  }

  private recordSeenCommand(sig: string): void {
    if (this.seenForceCloseSigs.has(sig)) return;
    this.seenForceCloseSigs.add(sig);
    this.seenForceCloseOrder.push(sig);
    if (this.seenForceCloseOrder.length > MAX_SEEN_CMD_SIGS) {
      const oldest = this.seenForceCloseOrder.shift();
      if (oldest) this.seenForceCloseSigs.delete(oldest);
    }
  }

  private pruneThrottleMap(now: number): void {
    if (this.zombieClearThrottle.size < MAX_THROTTLE_ENTRIES) return;
    for (const [code, ts] of this.zombieClearThrottle.entries()) {
      if (now - ts > ZOMBIE_CLEAR_COOLDOWN_MS) {
        this.zombieClearThrottle.delete(code);
      }
    }
    while (this.zombieClearThrottle.size >= MAX_THROTTLE_ENTRIES) {
      const oldest = this.zombieClearThrottle.keys().next().value;
      if (!oldest) break;
      this.zombieClearThrottle.delete(oldest);
    }
  }
}
