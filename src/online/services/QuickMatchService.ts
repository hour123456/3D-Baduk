import type { BoardSize, GameType, OmokRulesetType } from '../../rules/types';
import type { ProfileManager } from '../../profile/ProfileManager';
import { directTopic, generateChatToken, generateRoomCode, quickMatchTopic, roomTopic } from '../topics';
import type { MessageBus } from '../transport/MessageBus';
import type {
  OnlineEnvelope, OnlineMatchInitPayload, OnlineSessionPhase, OnlineTransport,
  QuickMatchAcceptPayload, QuickMatchOfferPayload, QuickMatchSeekPayload, QuickMatchSizePref, RoomSummary,
} from '../types';
import type { RoomDirectoryService } from './RoomDirectoryService';

const SEEK_INTERVAL_MS = 1200;
const SEEK_REPLY_COOLDOWN_MS = 2500;
const OFFER_TIMEOUT_MS = 2600;
const ACCEPT_TIMEOUT_MS = 3200;
const MAX_SEEK_THROTTLE = 200;

export interface QuickMatchServiceOptions {
  ensureConnected: () => Promise<void>;
  cancelActiveSession: () => Promise<void>;
  enforceBanOnSelf: () => boolean;
  nextSessionSeq: () => number;
  getSessionSeq: () => number;
  getPhase: () => OnlineSessionPhase;
  setPhase: (phase: OnlineSessionPhase, detail?: string) => void;
  setPendingRoomCode: (roomCode: string | null) => void;
  onMatchStart: (init: OnlineMatchInitPayload, isRematch: boolean) => Promise<void>;
}

interface PendingOfferState {
  peerId: string; roomCode: string; boardSize: BoardSize;
  gameType: GameType; omokRuleset: OmokRulesetType; expiresAt: number;
}

const randomCoinFlip = (): boolean => {
  const arr = new Uint8Array(1);
  globalThis.crypto.getRandomValues(arr);
  return (arr[0] & 1) === 0;
};

export class QuickMatchService {
  private readonly profile: ProfileManager;
  private readonly transport: OnlineTransport;
  private readonly bus: MessageBus;
  private readonly roomDir: RoomDirectoryService;
  private readonly opts: QuickMatchServiceOptions;

  private preferredSize: QuickMatchSizePref = 'any';
  private gameType: GameType = 'baduk';
  private omokRuleset: OmokRulesetType = 'renju';
  private seekTimer: ReturnType<typeof setInterval> | null = null;
  private offerTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private acceptTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingOffer: PendingOfferState | null = null;
  private acceptedRoomCode: string | null = null;
  private seekReplyThrottle = new Map<string, number>();
  private disposed = false;

  constructor(profile: ProfileManager, transport: OnlineTransport, bus: MessageBus, roomDir: RoomDirectoryService, opts: QuickMatchServiceOptions) {
    this.profile = profile;
    this.transport = transport;
    this.bus = bus;
    this.roomDir = roomDir;
    this.opts = opts;
  }

  public async start(preferredSize: QuickMatchSizePref = 'any', gameType: GameType = 'baduk', omokRuleset: OmokRulesetType = 'renju'): Promise<void> {
    if (this.disposed) return;
    this.gameType = gameType; this.omokRuleset = omokRuleset;
    await this.opts.cancelActiveSession();
    const seq = this.opts.nextSessionSeq();
    this.preferredSize = preferredSize; this.pendingOffer = null; this.acceptedRoomCode = null;
    this.seekReplyThrottle.clear();
    this.opts.setPhase('quick_matching');

    try { await this.opts.ensureConnected(); } catch (err) {
      if (seq === this.opts.getSessionSeq()) this.opts.setPhase('idle');
      throw err;
    }
    if (seq !== this.opts.getSessionSeq() || this.disposed || this.opts.enforceBanOnSelf()) return;

    await this.transport.subscribe(quickMatchTopic());
    if (seq !== this.opts.getSessionSeq() || this.disposed) { void this.transport.unsubscribe(quickMatchTopic()); return; }

    this.broadcastSeek();
    this.seekTimer = this.bus.timers.setInterval(() => this.broadcastSeek(), SEEK_INTERVAL_MS);
  }

  public cancel(keepRoomCode?: string | null): void {
    this.bus.timers.clearInterval(this.seekTimer); this.seekTimer = null;
    this.bus.timers.clearTimeout(this.offerTimeoutTimer); this.offerTimeoutTimer = null;
    this.bus.timers.clearTimeout(this.acceptTimeoutTimer); this.acceptTimeoutTimer = null;
    const offerRoom = this.pendingOffer?.roomCode;
    const acceptedRoom = this.acceptedRoomCode;
    this.pendingOffer = null; this.acceptedRoomCode = null; this.seekReplyThrottle.clear();
    if (offerRoom && offerRoom !== keepRoomCode) void this.transport.unsubscribe(roomTopic(offerRoom));
    if (acceptedRoom && acceptedRoom !== keepRoomCode) void this.transport.unsubscribe(roomTopic(acceptedRoom));
  }

  public handleSeekEnvelope(env: OnlineEnvelope): void {
    if (this.disposed || this.opts.getPhase() !== 'quick_matching') return;
    const peer = env.payload as Partial<QuickMatchSeekPayload> | null;
    const myId = this.profile.getClientId();
    if (!peer?.clientId || peer.clientId === myId || peer.clientId !== env.senderId) return;
    if ((peer.gameType ?? 'baduk') !== this.gameType) return;
    if (this.gameType === 'omok' && (peer.omokRuleset ?? 'renju') !== this.omokRuleset) return;

    const peerSize: QuickMatchSizePref = peer.preferredSize ?? 'any';
    if (this.preferredSize !== 'any' && peerSize !== 'any' && this.preferredSize !== peerSize) return;
    const resolvedSize: BoardSize = this.preferredSize !== 'any' ? this.preferredSize : peerSize !== 'any' ? peerSize : this.gameType === 'omok' ? 15 : 19;

    if (myId < peer.clientId) {
      const now = Date.now();
      if ((this.pendingOffer && now < this.pendingOffer.expiresAt) || this.acceptedRoomCode) return;
      const seq = this.opts.getSessionSeq();
      const code = generateRoomCode(6);
      const peerId = peer.clientId;
      this.pendingOffer = { peerId, roomCode: code, boardSize: resolvedSize, gameType: this.gameType, omokRuleset: this.omokRuleset, expiresAt: now + OFFER_TIMEOUT_MS };
      this.bus.timers.clearTimeout(this.offerTimeoutTimer);
      this.offerTimeoutTimer = this.bus.timers.setTimeout(() => {
        if (this.pendingOffer?.roomCode === code && this.opts.getPhase() === 'quick_matching') {
          this.pendingOffer = null;
          void this.transport.unsubscribe(roomTopic(code));
        }
      }, OFFER_TIMEOUT_MS);

      void this.transport.subscribe(roomTopic(code)).then(() => {
        if (this.disposed || seq !== this.opts.getSessionSeq() || this.opts.getPhase() !== 'quick_matching' || this.pendingOffer?.roomCode !== code) {
          void this.transport.unsubscribe(roomTopic(code));
          return;
        }
        this.bus.send(directTopic(peerId), 'qm_offer', {
          roomCode: code, hostId: myId, hostName: this.profile.getNickname(), guestId: peerId,
          boardSize: resolvedSize, gameType: this.gameType, omokRuleset: this.omokRuleset,
        });
      });
    } else {
      const now = Date.now();
      if (now - (this.seekReplyThrottle.get(peer.clientId) ?? 0) < SEEK_REPLY_COOLDOWN_MS) return;
      if (this.seekReplyThrottle.size >= MAX_SEEK_THROTTLE) {
        const oldest = this.seekReplyThrottle.keys().next().value;
        if (oldest) this.seekReplyThrottle.delete(oldest);
      }
      this.seekReplyThrottle.set(peer.clientId, now);
      this.broadcastSeek();
    }
  }

  public async handleOfferEnvelope(env: OnlineEnvelope): Promise<void> {
    if (this.disposed || this.opts.getPhase() !== 'quick_matching') return;
    const offer = env.payload as Partial<QuickMatchOfferPayload> | null;
    const myId = this.profile.getClientId();
    if (!offer?.roomCode || !offer.hostId || offer.guestId !== myId || offer.hostId !== env.senderId) return;
    if (this.acceptedRoomCode && this.acceptedRoomCode !== offer.roomCode) return;

    const seq = this.opts.getSessionSeq();
    const code = offer.roomCode;
    this.acceptedRoomCode = code;
    this.opts.setPendingRoomCode(code);
    await this.transport.subscribe(roomTopic(code));
    if (this.disposed || seq !== this.opts.getSessionSeq() || this.opts.getPhase() !== 'quick_matching' || this.acceptedRoomCode !== code) {
      void this.transport.unsubscribe(roomTopic(code));
      return;
    }

    this.bus.send(directTopic(offer.hostId), 'qm_accept', {
      roomCode: code, hostId: offer.hostId, guestId: myId, guestName: this.profile.getNickname(),
      boardSize: offer.boardSize ?? 19, gameType: offer.gameType ?? this.gameType, omokRuleset: offer.omokRuleset ?? this.omokRuleset,
    });

    this.bus.timers.clearTimeout(this.acceptTimeoutTimer);
    this.acceptTimeoutTimer = this.bus.timers.setTimeout(() => {
      if (this.opts.getPhase() === 'quick_matching' && this.acceptedRoomCode === code) {
        this.acceptedRoomCode = null;
        this.opts.setPendingRoomCode(null);
        void this.transport.unsubscribe(roomTopic(code));
      }
    }, ACCEPT_TIMEOUT_MS);
  }

  public async handleAcceptEnvelope(env: OnlineEnvelope): Promise<void> {
    if (this.disposed || this.opts.getPhase() !== 'quick_matching' || !this.pendingOffer) return;
    const accept = env.payload as Partial<QuickMatchAcceptPayload> | null;
    if (!accept || accept.roomCode !== this.pendingOffer.roomCode || accept.guestId !== this.pendingOffer.peerId || accept.guestId !== env.senderId) return;

    const offer = this.pendingOffer;
    const seq = this.opts.getSessionSeq();
    this.bus.timers.clearTimeout(this.offerTimeoutTimer); this.offerTimeoutTimer = null;
    const myId = this.profile.getClientId();
    const myName = this.profile.getNickname();
    const hostIsBlack = randomCoinFlip();
    const blackName = hostIsBlack ? myName : accept.guestName || '상대 기객';
    const whiteName = hostIsBlack ? accept.guestName || '상대 기객' : myName;
    const now = Date.now();
    const initBase: OnlineMatchInitPayload = {
      roomCode: offer.roomCode, hostId: myId, guestId: offer.peerId,
      blackId: hostIsBlack ? myId : offer.peerId, whiteId: hostIsBlack ? offer.peerId : myId,
      blackName, whiteName, boardSize: offer.boardSize, ruleset: 'korean',
      gameType: offer.gameType, omokRuleset: offer.omokRuleset, handicap: 0, komi: 6.5,
      mainTimeSeconds: offer.boardSize === 9 ? 300 : 600, byoyomiSeconds: 30, byoyomiPeriods: 3, startedAt: now,
    };
    const summary: RoomSummary = {
      roomCode: offer.roomCode, title: `빠른 매칭 (${blackName} vs ${whiteName})`, hostId: myId,
      accountId: typeof this.profile.getAccountId === 'function' ? this.profile.getAccountId() : myId,
      hostName: myName, isPublic: true, hasPassword: false, status: 'in_game', blackName, whiteName,
      moveCount: 0, spectatorCount: 0, gameType: initBase.gameType, omokRuleset: initBase.omokRuleset,
      boardSize: offer.boardSize, ruleset: initBase.ruleset, handicap: 0, komi: 6.5,
      mainTimeSeconds: initBase.mainTimeSeconds, byoyomiSeconds: 30, byoyomiPeriods: 3,
      hostColorPref: hostIsBlack ? 'black' : 'white', createdAt: now, updatedAt: now,
    };

    this.pendingOffer = null;
    this.opts.setPendingRoomCode(offer.roomCode);
    await this.roomDir.startAdvertisingHostedRoom(summary, true);
    if (this.disposed || seq !== this.opts.getSessionSeq()) { this.roomDir.clearHostedRoomListing(offer.roomCode); return; }

    const initForGuest: OnlineMatchInitPayload = { ...initBase, playerChatToken: generateChatToken() };
    this.bus.send(directTopic(offer.peerId), 'match_start', initForGuest);
    this.bus.send(roomTopic(offer.roomCode), 'match_start', initBase);
    await this.opts.onMatchStart(initForGuest, false);
  }

  public dispose(): void { this.disposed = true; this.cancel(null); }

  private broadcastSeek(): void {
    if (this.disposed || this.opts.getPhase() !== 'quick_matching') return;
    this.bus.send(quickMatchTopic(), 'qm_seek', {
      clientId: this.profile.getClientId(), nickname: this.profile.getNickname(),
      preferredSize: this.preferredSize, gameType: this.gameType, omokRuleset: this.omokRuleset, joinedAt: Date.now(),
    });
  }
}
