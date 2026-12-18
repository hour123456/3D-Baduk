import type { ProfileManager } from '../../profile/ProfileManager';
import { detectPublicIp, encryptIpForAdmin, hashIpAddress } from '../crypto/adminVerifier';
import { presenceTopic } from '../topics';
import type { MessageBus } from '../transport/MessageBus';
import type {
  LiveConnectedUserRecord, OnlineEnvelope, OnlineTransport, PresenceActivity,
  PresenceByePayload, PresenceHeartbeatPayload, PresenceReqPayload, PresenceStats,
} from '../types';

export const PRESENCE_TTL_MS = 28000;
const HB_INTERVAL_MS = 10000;
const PRUNE_INTERVAL_MS = 5000;
const DEFAULT_REPLY_THROTTLE_MS = 3500;
const MAX_THROTTLE_ENTRIES = 500;

export interface PresenceTrackerOptions {
  adminMode: boolean;
  simulatedPublicIp?: string;
  replyJitterMs?: number;
  replyThrottleMs?: number;
  ensureConnected: () => Promise<void>;
  getActivity: () => PresenceActivity;
  getRoomCode: () => string | null;
  onPresenceUpdated?: (stats: PresenceStats) => void;
  onLiveUsersChanged?: (users: LiveConnectedUserRecord[]) => void;
}

const isElectronClient = (): boolean => typeof window !== 'undefined' && Boolean(window.electronAPI?.isElectron);

export class PresenceTracker {
  private readonly profile: ProfileManager;
  private readonly transport: OnlineTransport;
  private readonly bus: MessageBus;
  private readonly opts: PresenceTrackerOptions;
  private readonly replyJitterMs: number;
  private readonly replyThrottleMs: number;
  private readonly connectedAt = Date.now();

  private tracking = false;
  private peers = new Map<string, { activity: PresenceActivity; updatedAt: number }>();
  private liveUsers = new Map<string, LiveConnectedUserRecord>();
  private replyThrottle = new Map<string, number>();
  private hbTimer: ReturnType<typeof setInterval> | null = null;
  private pruneTimer: ReturnType<typeof setInterval> | null = null;
  private pendingReplyTimers = new Set<ReturnType<typeof setTimeout>>();

  private myIpHash = '';
  private myEncryptedIp = '';
  private hasRealIp = false;
  private ipInFlight: Promise<void> | null = null;
  private disposed = false;

  constructor(profile: ProfileManager, transport: OnlineTransport, bus: MessageBus, opts: PresenceTrackerOptions) {
    this.profile = profile;
    this.transport = transport;
    this.bus = bus;
    this.opts = opts;
    this.replyJitterMs = Math.max(0, opts.replyJitterMs ?? 450);
    this.replyThrottleMs = Math.max(0, opts.replyThrottleMs ?? DEFAULT_REPLY_THROTTLE_MS);
  }

  public getIdentity(): { ipHash: string; encryptedIp: string } {
    return { ipHash: this.myIpHash, encryptedIp: this.myEncryptedIp };
  }

  public async ensureIdentity(): Promise<void> {
    if (this.opts.adminMode || this.hasRealIp) return;
    if (this.ipInFlight) { await this.ipInFlight; return; }
    let job: Promise<void> | null = null;
    job = (async () => {
      try {
        const ip = (this.opts.simulatedPublicIp ? this.opts.simulatedPublicIp.trim() : await detectPublicIp({ forceRefresh: false })) || 'local-network';
        this.myIpHash = await hashIpAddress(ip);
        this.myEncryptedIp = await encryptIpForAdmin(ip);
        if (ip !== 'local-network') this.hasRealIp = true;
      } catch {
        if (!this.myIpHash) this.myIpHash = await hashIpAddress('0.0.0.0').catch(() => '');
        this.myEncryptedIp = '';
      } finally {
        if (this.ipInFlight === job) this.ipInFlight = null;
      }
    })();
    this.ipInFlight = job;
    await job;
  }

  public async startTracking(): Promise<void> {
    if (this.disposed) return;
    if (this.tracking) { if (!this.opts.adminMode) this.publishHeartbeat(); this.emitStats(); return; }
    this.tracking = true;
    await this.opts.ensureConnected();
    if (!this.tracking || this.disposed) return;
    await this.transport.subscribe(presenceTopic());
    if (!this.tracking || this.disposed) return;

    this.bus.send(presenceTopic(), 'presence_req', { requesterId: this.profile.getClientId() });
    if (!this.opts.adminMode) {
      this.publishHeartbeat();
      this.hbTimer = this.bus.timers.setInterval(() => {
        if (!this.hasRealIp && !this.opts.simulatedPublicIp) void this.ensureIdentity();
        this.publishHeartbeat();
      }, HB_INTERVAL_MS);
    }
    this.emitStats();
    this.pruneTimer = this.bus.timers.setInterval(() => this.prunePeers(), PRUNE_INTERVAL_MS);
  }

  public stopTracking(): void {
    this.clearTimers();
    if (this.tracking && this.transport.isConnected()) {
      if (!this.opts.adminMode) this.publishBye();
      void this.transport.unsubscribe(presenceTopic());
    }
    this.tracking = false;
    this.peers.clear(); this.liveUsers.clear(); this.replyThrottle.clear();
  }

  public publishUnloadBye(): void { if (!this.opts.adminMode && this.tracking && this.transport.isConnected()) this.publishBye(); }
  public notifyActivityChanged(): void { if (this.tracking && !this.disposed) { this.publishHeartbeat(); this.emitStats(); } }

  public publishHeartbeat(): void {
    if (this.opts.adminMode || !this.tracking || this.disposed || !this.transport.isConnected()) return;
    this.bus.send(presenceTopic(), 'presence_hb', {
      clientId: this.profile.getClientId(), accountId: this.getAccountId(), nickname: this.profile.getNickname(),
      platform: isElectronClient() ? 'desktop' : 'web', activity: this.opts.getActivity(),
      roomCode: this.opts.getRoomCode() || undefined, ipHash: this.myIpHash, encryptedIp: this.myEncryptedIp,
      connectedAt: this.connectedAt, sentAt: Date.now(),
    });
  }

  public handleEnvelope(env: OnlineEnvelope): void {
    if (this.disposed) return;
    if (env.type === 'presence_hb') {
      const p = env.payload as Partial<PresenceHeartbeatPayload> | null;
      if (!p?.clientId) return;
      const now = Date.now();
      this.peers.set(p.clientId, { activity: p.activity ?? 'lobby', updatedAt: now });
      this.liveUsers.set(p.clientId, {
        clientId: p.clientId, accountId: p.accountId || p.clientId, nickname: p.nickname || '익명 기객',
        platform: p.platform === 'desktop' ? 'desktop' : 'web', activity: p.activity ?? 'lobby',
        roomCode: p.roomCode, ipHash: p.ipHash || '', encryptedIp: p.encryptedIp || '',
        connectedAt: p.connectedAt || p.sentAt || now, updatedAt: now,
      });
      this.emitStats();
    } else if (env.type === 'presence_bye') {
      const p = env.payload as Partial<PresenceByePayload> | null;
      if (!p?.clientId) return;
      const del = this.peers.delete(p.clientId) || this.liveUsers.delete(p.clientId);
      if (del) this.emitStats();
    } else if (env.type === 'presence_req' && !this.opts.adminMode) {
      const p = env.payload as Partial<PresenceReqPayload> | null;
      this.schedulePresenceReply(p?.requesterId || env.senderId);
    }
  }

  public getStats(): PresenceStats {
    const now = Date.now();
    const myId = this.profile.getClientId();
    let onlineUsers = 0, inGameUsers = 0, spectatingUsers = 0;
    if (this.tracking && !this.opts.adminMode) {
      onlineUsers = 1;
      const act = this.opts.getActivity();
      if (act === 'playing') inGameUsers++; else if (act === 'spectating') spectatingUsers++;
    }
    for (const [id, entry] of this.peers.entries()) {
      if (id === myId) continue;
      if (now - entry.updatedAt > PRESENCE_TTL_MS) { this.peers.delete(id); this.liveUsers.delete(id); continue; }
      onlineUsers++;
      if (entry.activity === 'playing') inGameUsers++; else if (entry.activity === 'spectating') spectatingUsers++;
    }
    return { onlineUsers, inGameUsers, spectatingUsers };
  }

  public getLiveConnectedUsers(): LiveConnectedUserRecord[] {
    const now = Date.now();
    const out: LiveConnectedUserRecord[] = [];
    for (const [id, rec] of this.liveUsers.entries()) {
      if (now - rec.updatedAt > PRESENCE_TTL_MS) { this.liveUsers.delete(id); continue; }
      out.push({ ...rec });
    }
    if (this.tracking && !this.opts.adminMode) {
      const myId = this.profile.getClientId();
      if (!this.liveUsers.has(myId)) {
        out.push({
          clientId: myId, accountId: this.getAccountId(), nickname: this.profile.getNickname(),
          platform: isElectronClient() ? 'desktop' : 'web', activity: this.opts.getActivity(),
          roomCode: this.opts.getRoomCode() || undefined, ipHash: this.myIpHash, encryptedIp: this.myEncryptedIp,
          connectedAt: this.connectedAt, updatedAt: now,
        });
      }
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearTimers();
    this.tracking = false; this.peers.clear(); this.liveUsers.clear(); this.replyThrottle.clear();
  }

  private schedulePresenceReply(requesterId: string): void {
    const now = Date.now();
    const last = this.replyThrottle.get(requesterId) ?? 0;
    if (this.replyThrottleMs > 0 && now - last < this.replyThrottleMs) return;
    if (this.replyThrottle.size >= MAX_THROTTLE_ENTRIES) {
      for (const [k, t] of this.replyThrottle.entries()) if (now - t >= this.replyThrottleMs) this.replyThrottle.delete(k);
      if (this.replyThrottle.size >= MAX_THROTTLE_ENTRIES) {
        const oldest = this.replyThrottle.keys().next().value;
        if (oldest) this.replyThrottle.delete(oldest);
      }
    }
    this.replyThrottle.set(requesterId, now);
    if (this.replyJitterMs <= 0) { this.publishHeartbeat(); return; }
    const timer = this.bus.timers.setTimeout(() => { this.pendingReplyTimers.delete(timer); this.publishHeartbeat(); }, Math.floor(Math.random() * this.replyJitterMs));
    this.pendingReplyTimers.add(timer);
  }

  private publishBye(): void { this.bus.send(presenceTopic(), 'presence_bye', { clientId: this.profile.getClientId() }); }
  private prunePeers(): void {
    const now = Date.now();
    let changed = false;
    for (const [id, entry] of this.peers.entries()) if (now - entry.updatedAt > PRESENCE_TTL_MS) { this.peers.delete(id); this.liveUsers.delete(id); changed = true; }
    if (changed) this.emitStats();
  }
  private emitStats(): void { this.opts.onPresenceUpdated?.(this.getStats()); this.opts.onLiveUsersChanged?.(this.getLiveConnectedUsers()); }
  private clearTimers(): void {
    this.bus.timers.clearInterval(this.hbTimer); this.hbTimer = null;
    this.bus.timers.clearInterval(this.pruneTimer); this.pruneTimer = null;
    for (const t of this.pendingReplyTimers) this.bus.timers.clearTimeout(t);
    this.pendingReplyTimers.clear();
  }
  private getAccountId(): string { return typeof this.profile.getAccountId === 'function' ? this.profile.getAccountId() : this.profile.getClientId(); }
}
