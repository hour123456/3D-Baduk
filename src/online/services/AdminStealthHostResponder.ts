/**
 * AdminStealthHostResponder
 *
 * Public-safe host-side responder for cryptographically verified
 * `admin_stealth_inspect` directives. Contains ZERO admin-issuing logic,
 * ZERO signing/decryption keys, and never notifies players or spectators.
 */

import type { ProfileManager } from '../../profile/ProfileManager';
import { verifyAdminSignature } from '../crypto/adminVerifier';
import { directTopic } from '../topics';
import type { MessageBus } from '../transport/MessageBus';
import type {
  AdminStealthWelcomePayload,
  OnlineEnvelope,
  OnlineMatchInitPayload,
  OnlineSessionPhase,
  RoomSummary,
  SignedAdminStealthInspectPayload,
  SyncSnapshotPayload,
} from '../types';

const MAX_INSPECT_AGE_MS = 120000;
const REPLY_COOLDOWN_MS = 1000;
const MAX_THROTTLE_ENTRIES = 200;

export interface AdminStealthHostResponderOptions {
  getHostedRoom: () => RoomSummary | null;
  getPhase: () => OnlineSessionPhase;
  getLastMatchInit: () => OnlineMatchInitPayload | null;
  requestSnapshot: () => SyncSnapshotPayload | null;
}

export class AdminStealthHostResponder {
  private readonly profile: ProfileManager;
  private readonly bus: MessageBus;
  private readonly opts: AdminStealthHostResponderOptions;
  private readonly replyThrottle = new Map<string, number>();
  private disposed = false;

  constructor(
    profile: ProfileManager,
    bus: MessageBus,
    opts: AdminStealthHostResponderOptions
  ) {
    this.profile = profile;
    this.bus = bus;
    this.opts = opts;
  }

  public async handleInspectEnvelope(env: OnlineEnvelope): Promise<void> {
    if (this.disposed || env.type !== 'admin_stealth_inspect') return;
    const raw = env.payload as Partial<SignedAdminStealthInspectPayload> | null;
    if (
      !raw ||
      raw.action !== 'admin_stealth_inspect' ||
      typeof raw.roomCode !== 'string' ||
      typeof raw.adminId !== 'string' ||
      !raw.adminId ||
      typeof raw.timestamp !== 'number' ||
      typeof raw.signature !== 'string' ||
      !raw.signature
    ) {
      return;
    }

    const hosted = this.opts.getHostedRoom();
    if (!hosted || hosted.roomCode !== raw.roomCode) return;
    if (Math.abs(Date.now() - raw.timestamp) > MAX_INSPECT_AGE_MS) return;

    const now = Date.now();
    const last = this.replyThrottle.get(raw.adminId) ?? 0;
    if (now - last < REPLY_COOLDOWN_MS) return;

    const ok = await verifyAdminSignature(
      {
        action: 'admin_stealth_inspect',
        roomCode: raw.roomCode,
        adminId: raw.adminId,
        timestamp: raw.timestamp,
      },
      raw.signature
    );
    if (!ok || this.disposed) return;

    const currentHosted = this.opts.getHostedRoom();
    if (!currentHosted || currentHosted.roomCode !== raw.roomCode) return;

    this.recordThrottle(raw.adminId, Date.now());

    // Zero-notice, passwordless stealth reply:
    // NEVER check password, NEVER touch activeSpectators or spectatorCount
    const matchInit = this.opts.getLastMatchInit();
    let safeInit: OnlineMatchInitPayload | undefined;
    if (matchInit) {
      safeInit = { ...matchInit };
      delete safeInit.playerChatToken;
    }

    const welcome: AdminStealthWelcomePayload = {
      roomCode: raw.roomCode,
      roomStatus: currentHosted.status,
      roomListing: { ...currentHosted },
      hostId: this.profile.getClientId(),
      guestId: matchInit?.guestId || '',
      matchInit: safeInit,
      snapshot: this.opts.getPhase() === 'in_game' ? this.opts.requestSnapshot() : null,
    };

    this.bus.send(directTopic(raw.adminId), 'admin_stealth_welcome', welcome);
  }

  public dispose(): void {
    this.disposed = true;
    this.replyThrottle.clear();
  }

  private recordThrottle(adminId: string, now: number): void {
    if (this.replyThrottle.size >= MAX_THROTTLE_ENTRIES) {
      for (const [k, ts] of this.replyThrottle.entries()) {
        if (now - ts >= REPLY_COOLDOWN_MS) this.replyThrottle.delete(k);
      }
      if (this.replyThrottle.size >= MAX_THROTTLE_ENTRIES) {
        const oldest = this.replyThrottle.keys().next().value;
        if (oldest) this.replyThrottle.delete(oldest);
      }
    }
    this.replyThrottle.set(adminId, now);
  }
}
