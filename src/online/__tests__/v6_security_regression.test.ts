import fs from 'node:fs';
import path from 'node:path';
import type { MqttClient } from 'mqtt';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WHITE } from '../../rules/types';
import { canonicalizePayload, hashIpAddress } from '../crypto/adminVerifier';
import { signPayloadWithPrivateJwk } from '../crypto/adminSigner';
import { MultiBrokerTransport, type MultiBrokerTransportOptions } from '../transport/MultiBrokerTransport';
import { OnlineMatchManager } from '../OnlineMatchManager';
import {
  adminBansTopic,
  adminClosedRoomsTopic,
  adminEventsTopic,
  directTopic,
  generateMessageId,
  lobbyRoomTopic,
  roomTopic,
  spectatorChatTopic,
} from '../topics';
import {
  AdminBanEntry,
  AdminClosedRoomEntry,
  OnlineMatchInitPayload,
  SignedBanRegistryPayload,
  SignedClosedRoomsPayload,
  SyncSnapshotPayload,
} from '../types';
import {
  InMemoryBrokerHub,
  MockTransport,
  makeBaseCallbacks,
  makeFakeProfile,
} from './mockBroker';

interface LocalAdminKeys {
  signPrivateJwk: JsonWebKey;
}

function loadLocalAdminKeys(): LocalAdminKeys | null {
  const keysFile = path.resolve(process.cwd(), 'electron/admin-keys.local.json');
  if (!fs.existsSync(keysFile)) return null;
  return JSON.parse(fs.readFileSync(keysFile, 'utf8')) as LocalAdminKeys;
}

class FakeMqttClient {
  public connected = false;
  public removedAllListeners = false;
  public ended = false;
  public subscribedTopics: string[] = [];
  public published: Array<{ topic: string; payload: string; retain: boolean }> = [];
  private listeners = new Map<string, Set<(...args: unknown[]) => void>>();

  constructor(public readonly url: string) {}

  public on(event: string, fn: (...args: unknown[]) => void): this {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(fn);
    return this;
  }

  public once(event: string, fn: (...args: unknown[]) => void): this {
    const wrapper = (...args: unknown[]) => {
      this.listeners.get(event)?.delete(wrapper);
      fn(...args);
    };
    return this.on(event, wrapper);
  }

  public emit(event: string, ...args: unknown[]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const fn of Array.from(set)) fn(...args);
  }

  public removeAllListeners(): this {
    this.removedAllListeners = true;
    this.listeners.clear();
    return this;
  }

  public subscribe(topic: string, _opts?: unknown, cb?: () => void): void {
    this.subscribedTopics.push(topic);
    cb?.();
  }

  public unsubscribe(_topic: string, cb?: () => void): void {
    cb?.();
  }

  public publish(topic: string, payload: string, opts?: { retain?: boolean }): void {
    this.published.push({ topic, payload, retain: Boolean(opts?.retain) });
  }

  public end(_force?: boolean): void {
    this.connected = false;
    this.ended = true;
  }
}

class FakeBroadcastChannel {
  public static channels = new Map<string, Set<FakeBroadcastChannel>>();
  public closed = false;
  public postedCount = 0;
  public onmessage: ((ev: MessageEvent) => void) | null = null;

  constructor(public readonly name: string) {
    let set = FakeBroadcastChannel.channels.get(name);
    if (!set) {
      set = new Set();
      FakeBroadcastChannel.channels.set(name, set);
    }
    set.add(this);
  }

  public postMessage(data: unknown): void {
    if (this.closed) return;
    this.postedCount += 1;
    const set = FakeBroadcastChannel.channels.get(this.name);
    if (!set) return;
    for (const peer of set) {
      if (peer === this || peer.closed) continue;
      peer.onmessage?.({ data } as MessageEvent);
    }
  }

  public close(): void {
    this.closed = true;
    FakeBroadcastChannel.channels.get(this.name)?.delete(this);
  }

  public static reset(): void {
    FakeBroadcastChannel.channels.clear();
  }
}

function collectTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) results.push(...collectTsFiles(full));
    else if (entry.name.endsWith('.ts')) results.push(full);
  }
  return results;
}

afterEach(() => {
  FakeBroadcastChannel.reset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('v6 Security & Race Regression Suite', () => {
  it('rejects unsigned null clears on admin/bans and admin/closed_rooms; only signed empty arrays clear', async () => {
    const keys = loadLocalAdminKeys();
    expect(keys).not.toBeNull();

    const hub = new InMemoryBrokerHub();
    const attacker = new MockTransport(hub);
    await attacker.connect();

    const player = new OnlineMatchManager(
      makeFakeProfile('sd_sec_p1', '보안유저', 'acc_sec_p1'),
      new MockTransport(hub),
      makeBaseCallbacks(),
      { simulatedPublicIp: '203.0.113.55' }
    );
    await player.ensureConnected();

    const now = Date.now();
    const ban: AdminBanEntry = {
      banId: 'ban-null-guard',
      targetType: 'account',
      accountId: 'acc_sec_p1',
      reason: '보안 테스트 차단',
      createdAt: now,
      expiresAt: now + 3600_000,
    };
    const banUnsigned = { version: 1000, updatedAt: now, bans: [ban] };
    const signedBans: SignedBanRegistryPayload = {
      ...banUnsigned,
      signature: await signPayloadWithPrivateJwk(banUnsigned, keys!.signPrivateJwk),
    };

    const closed: AdminClosedRoomEntry = {
      roomCode: 'LOCKED',
      reason: '영구 폐쇄',
      closedAt: now,
      expiresAt: now + 3600_000,
    };
    const closedUnsigned = { version: 1000, updatedAt: now, closedRooms: [closed] };
    const signedClosed: SignedClosedRoomsPayload = {
      ...closedUnsigned,
      signature: await signPayloadWithPrivateJwk(closedUnsigned, keys!.signPrivateJwk),
    };

    expect(await player.applySignedBanRegistry(signedBans)).toBe(true);
    expect(await player.applySignedClosedRooms(signedClosed)).toBe(true);
    expect(player.getBanRegistry().length).toBe(1);
    expect(player.getClosedRooms(now).length).toBe(1);

    // Unsigned null clear via broker AND direct API MUST be rejected
    attacker.publish(adminBansTopic(), null, { retain: true });
    attacker.publish(adminClosedRoomsTopic(), null, { retain: true });
    attacker.publish(adminBansTopic(), { version: 9999, updatedAt: now, bans: [] }, { retain: true });
    attacker.publish(adminClosedRoomsTopic(), { version: 9999, updatedAt: now, closedRooms: [] }, { retain: true });
    await new Promise((r) => setTimeout(r, 25));

    expect(await player.applySignedBanRegistry(null as unknown as SignedBanRegistryPayload)).toBe(false);
    expect(await player.applySignedClosedRooms(null as unknown as SignedClosedRoomsPayload)).toBe(false);
    expect(player.getBanRegistry().map((b) => b.banId)).toEqual(['ban-null-guard']);
    expect(player.getClosedRooms(now).map((c) => c.roomCode)).toEqual(['LOCKED']);

    // Validly signed empty arrays with strictly higher version DO clear
    const clearBanUnsigned = { version: 2000, updatedAt: now + 10, bans: [] as AdminBanEntry[] };
    const clearClosedUnsigned = { version: 2000, updatedAt: now + 10, closedRooms: [] as AdminClosedRoomEntry[] };
    expect(
      await player.applySignedBanRegistry({
        ...clearBanUnsigned,
        signature: await signPayloadWithPrivateJwk(clearBanUnsigned, keys!.signPrivateJwk),
      })
    ).toBe(true);
    expect(
      await player.applySignedClosedRooms({
        ...clearClosedUnsigned,
        signature: await signPayloadWithPrivateJwk(clearClosedUnsigned, keys!.signPrivateJwk),
      })
    ).toBe(true);
    expect(player.getBanRegistry()).toEqual([]);
    expect(player.getClosedRooms(now)).toEqual([]);

    attacker.disconnect();
    player.dispose();
  });

  it('rejects rollback versions (<= current), out-of-order async overwrites, and replayed/expired force-close directives', async () => {
    const keys = loadLocalAdminKeys();
    expect(keys).not.toBeNull();

    const hub = new InMemoryBrokerHub();
    const sender = new MockTransport(hub);
    await sender.connect();

    let forceCloseCount = 0;
    const player = new OnlineMatchManager(
      makeFakeProfile('sd_sec_rb', '롤백방어', 'acc_sec_rb'),
      new MockTransport(hub),
      makeBaseCallbacks({
        onRoomForceClosed: () => {
          forceCloseCount += 1;
        },
      }),
      { simulatedPublicIp: '203.0.113.56' }
    );
    await player.ensureConnected();

    const now = Date.now();
    const mkBan = (id: string): AdminBanEntry => ({
      banId: id,
      targetType: 'account',
      accountId: 'acc_other',
      reason: 'test',
      createdAt: now,
      expiresAt: now + 600_000,
    });
    const signBans = async (version: number, bans: AdminBanEntry[]): Promise<SignedBanRegistryPayload> => {
      const u = { version, updatedAt: now, bans };
      return { ...u, signature: await signPayloadWithPrivateJwk(u, keys!.signPrivateJwk) };
    };
    const signClosed = async (
      version: number,
      closedRooms: AdminClosedRoomEntry[]
    ): Promise<SignedClosedRoomsPayload> => {
      const u = { version, updatedAt: now, closedRooms };
      return { ...u, signature: await signPayloadWithPrivateJwk(u, keys!.signPrivateJwk) };
    };

    const bans5000 = await signBans(5000, [mkBan('ban-5000')]);
    const bans4999 = await signBans(4999, []);
    const bans5000Replay = await signBans(5000, []);
    expect(await player.applySignedBanRegistry(bans5000)).toBe(true);
    expect(await player.applySignedBanRegistry(bans4999)).toBe(false);
    expect(await player.applySignedBanRegistry(bans5000Replay)).toBe(false);
    expect(player.getBanRegistry().map((b) => b.banId)).toEqual(['ban-5000']);

    // Concurrent out-of-order queue: higher version queued first must NOT be overwritten by lower version
    const bans6000 = await signBans(6000, [mkBan('ban-6000')]);
    const bans5500 = await signBans(5500, [mkBan('ban-5500')]);
    const [r6000, r5500] = await Promise.all([
      player.applySignedBanRegistry(bans6000),
      player.applySignedBanRegistry(bans5500),
    ]);
    expect(r6000).toBe(true);
    expect(r5500).toBe(false);
    expect(player.getBanRegistry().map((b) => b.banId)).toEqual(['ban-6000']);

    // Closed rooms rollback (<= current)
    const closed5000 = await signClosed(5000, [
      { roomCode: 'RM5000', reason: 'closed', closedAt: now, expiresAt: now + 600_000 },
    ]);
    expect(await player.applySignedClosedRooms(closed5000)).toBe(true);
    expect(await player.applySignedClosedRooms(await signClosed(4999, []))).toBe(false);
    expect(await player.applySignedClosedRooms(await signClosed(5000, []))).toBe(false);
    expect(player.getClosedRooms(now).map((c) => c.roomCode)).toEqual(['RM5000']);

    // Enter a room so onRoomForceClosed fires only for valid, fresh, non-replayed directives
    const created = await player.createRoom({
      title: '만료 검증방',
      isPublic: true,
      boardSize: 9,
      ruleset: 'korean',
      handicap: 0,
      komi: 6.5,
      mainTimeSeconds: 0,
      byoyomiSeconds: 0,
      byoyomiPeriods: 0,
      hostColorPref: 'black',
    });

    const sendForceClose = async (issuedAt: number, reason: string, fixedSig?: string) => {
      const unsigned = { action: 'admin_force_close' as const, roomCode: created.roomCode, reason, issuedAt };
      const signature = fixedSig ?? (await signPayloadWithPrivateJwk(unsigned, keys!.signPrivateJwk));
      sender.publish(adminEventsTopic(), {
        msgId: generateMessageId(),
        senderId: 'sd_admin_attacker',
        sentAt: Date.now(),
        type: 'admin_force_close',
        payload: { ...unsigned, signature },
      });
      return signature;
    };

    // Expired past (-125s) & future (+125s) MUST be rejected
    await sendForceClose(Date.now() - 125_000, 'expired-past');
    await sendForceClose(Date.now() + 125_000, 'expired-future');
    await new Promise((r) => setTimeout(r, 30));
    expect(forceCloseCount).toBe(0);
    expect(player.getPhase()).toBe('waiting_room');

    // Fresh directive succeeds once; replaying identical signature with new msgId is rejected
    const freshTs = Date.now();
    const validSig = await sendForceClose(freshTs, 'fresh-close');
    await new Promise((r) => setTimeout(r, 35));
    expect(forceCloseCount).toBe(1);

    // Re-enter same room code isn't possible; instead send replay directly while checking count
    await sendForceClose(freshTs, 'fresh-close', validSig);
    await new Promise((r) => setTimeout(r, 35));
    expect(forceCloseCount).toBe(1);

    sender.disconnect();
    player.dispose();
  });

  it('rejects forged gameplay packets from spectators and outsiders while allowing legitimate player packets', async () => {
    const hub = new InMemoryBrokerHub();
    const hostEvents: string[] = [];
    const guestEvents: string[] = [];
    const specEvents: string[] = [];

    const host = new OnlineMatchManager(
      makeFakeProfile('sd_fg_host', '흑방장', 'acc_fg_h'),
      new MockTransport(hub),
      makeBaseCallbacks({
        onRemoteMove: () => hostEvents.push('move'),
        onRemotePass: () => hostEvents.push('pass'),
        onRemoteDeadToggle: () => hostEvents.push('dead_toggle'),
        onScoreBothAgreed: () => hostEvents.push('both_agreed'),
        onRemoteScoreResume: () => hostEvents.push('score_resume'),
        onRemoteResign: () => hostEvents.push('resign'),
        onRemoteTimeout: () => hostEvents.push('timeout'),
        onOpponentLeft: () => hostEvents.push('leave'),
        onUndoRequested: () => hostEvents.push('undo_req'),
        onRematchRequested: () => hostEvents.push('rematch_req'),
        onSpectatorCountUpdated: () => {},
      }),
      { simulatedPublicIp: '203.0.113.61' }
    );
    const guest = new OnlineMatchManager(
      makeFakeProfile('sd_fg_guest', '백손님', 'acc_fg_g'),
      new MockTransport(hub),
      makeBaseCallbacks({
        onRemoteMove: () => guestEvents.push('move'),
        onRemoteResign: () => guestEvents.push('resign'),
        onRemoteTimeout: () => guestEvents.push('timeout'),
        onOpponentLeft: () => guestEvents.push('leave'),
        onScoreBothAgreed: () => guestEvents.push('both_agreed'),
      }),
      { simulatedPublicIp: '203.0.113.62' }
    );
    const spectator = new OnlineMatchManager(
      makeFakeProfile('sd_fg_spec', '관전객', 'acc_fg_s'),
      new MockTransport(hub),
      makeBaseCallbacks({
        onRemoteMove: () => specEvents.push('move'),
        onRemoteResign: () => specEvents.push('resign'),
      }),
      { simulatedPublicIp: '203.0.113.63' }
    );
    const outsider = new MockTransport(hub);
    await outsider.connect();

    const room = await host.createRoom({
      title: '위조 패킷 방어방',
      isPublic: true,
      boardSize: 9,
      ruleset: 'korean',
      handicap: 0,
      komi: 6.5,
      mainTimeSeconds: 0,
      byoyomiSeconds: 0,
      byoyomiPeriods: 0,
      hostColorPref: 'black',
    });
    await guest.joinRoom(room.roomCode);
    await new Promise((r) => setTimeout(r, 25));
    await spectator.spectateRoom(room.roomCode);
    await new Promise((r) => setTimeout(r, 25));

    // Host agrees first so any forged score_agree from spectator/outsider would falsely trigger both_agreed
    host.sendScoreAgree(new Uint8Array(81));

    const sendSpoof = (senderId: string, type: string, payload: unknown) => {
      outsider.publish(roomTopic(room.roomCode), {
        msgId: generateMessageId(),
        senderId,
        sentAt: Date.now(),
        type,
        payload,
      });
    };

    for (const badSender of ['sd_fg_spec', 'sd_outsider_999']) {
      sendSpoof(badSender, 'move', { roomCode: room.roomCode, x: 2, y: 2, color: WHITE, moveNumber: 9 });
      sendSpoof(badSender, 'pass', { roomCode: room.roomCode, color: WHITE, moveNumber: 10 });
      sendSpoof(badSender, 'dead_toggle', { roomCode: room.roomCode, x: 1, y: 1, deadIndices: [1] });
      sendSpoof(badSender, 'score_agree', { roomCode: room.roomCode, color: WHITE, deadIndices: [] });
      sendSpoof(badSender, 'score_resume', { color: WHITE });
      sendSpoof(badSender, 'resign', { color: WHITE });
      sendSpoof(badSender, 'timeout', { timedOutColor: WHITE });
      sendSpoof(badSender, 'leave', { roomCode: room.roomCode, senderName: '위조범' });
      sendSpoof(badSender, 'undo_request', { requesterColor: WHITE, steps: 1 });
      sendSpoof(badSender, 'rematch_request', { requesterColor: WHITE });
    }
    await new Promise((r) => setTimeout(r, 25));

    expect(hostEvents).toEqual([]);
    expect(guestEvents).toEqual([]);
    expect(specEvents).toEqual([]);
    expect(host.getScoreAgreement()).toEqual({ blackAgreed: true, whiteAgreed: false });
    expect(hub.retained.has(lobbyRoomTopic(room.roomCode))).toBe(true);

    // Legitimate guest move DOES pass through to host and spectator
    guest.sendMove(4, 4, WHITE, 1);
    expect(hostEvents).toEqual(['move']);
    expect(specEvents).toEqual(['move']);

    outsider.disconnect();
    await spectator.cancelMatchmakingOrRoom();
    await guest.cancelMatchmakingOrRoom();
    await host.cancelMatchmakingOrRoom();
    spectator.dispose();
    guest.dispose();
    host.dispose();
  });

  it('rejects unadmitted spectator_hb and spoofed spectator_leave on password-protected rooms', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    });

    const hub = new InMemoryBrokerHub();
    let hostSpecCount = 0;
    const host = new OnlineMatchManager(
      makeFakeProfile('sd_pw_host', '비공개방장'),
      new MockTransport(hub),
      makeBaseCallbacks({
        onSpectatorCountUpdated: (c) => {
          hostSpecCount = c;
        },
      }),
      { simulatedPublicIp: '203.0.113.71' }
    );
    const guest = new OnlineMatchManager(
      makeFakeProfile('sd_pw_guest', '비공개손님'),
      new MockTransport(hub),
      makeBaseCallbacks(),
      { simulatedPublicIp: '203.0.113.72' }
    );
    const legitSpec = new OnlineMatchManager(
      makeFakeProfile('sd_pw_spec', '정당관전자'),
      new MockTransport(hub),
      makeBaseCallbacks(),
      { simulatedPublicIp: '203.0.113.73' }
    );
    const attacker = new MockTransport(hub);
    await attacker.connect();

    const room = await host.createRoom({
      title: '비밀 관전 방어',
      isPublic: false,
      password: '9988',
      boardSize: 9,
      ruleset: 'korean',
      handicap: 0,
      komi: 6.5,
      mainTimeSeconds: 0,
      byoyomiSeconds: 0,
      byoyomiPeriods: 0,
      hostColorPref: 'black',
    });

    await guest.joinRoom(room.roomCode, '9988');
    await vi.advanceTimersByTimeAsync(20);
    await legitSpec.spectateRoom(room.roomCode, '9988');
    await vi.advanceTimersByTimeAsync(20);
    expect(hostSpecCount).toBe(1);

    // Unadmitted attacker sends spectator_hb (own id & spoofed legit id) and forged spectator_leave
    attacker.publish(roomTopic(room.roomCode), {
      msgId: generateMessageId(),
      senderId: 'sd_unadmitted',
      sentAt: Date.now(),
      type: 'spectator_hb',
      payload: { roomCode: room.roomCode, spectatorId: 'sd_unadmitted' },
    });
    attacker.publish(roomTopic(room.roomCode), {
      msgId: generateMessageId(),
      senderId: 'sd_unadmitted',
      sentAt: Date.now(),
      type: 'spectator_leave',
      payload: { roomCode: room.roomCode, spectatorId: 'sd_pw_spec' },
    });
    await vi.advanceTimersByTimeAsync(20);
    expect(hostSpecCount).toBe(1);

    // Stop legitimate spectator heartbeat silently (simulate dropped client), while attacker spoofs legit spectator_hb
    const legitTransport = legitSpec;
    legitTransport.dispose(); // kills spectatorHbTimer without sending spectator_leave

    for (let i = 0; i < 6; i++) {
      attacker.publish(roomTopic(room.roomCode), {
        msgId: generateMessageId(),
        senderId: 'sd_unadmitted',
        sentAt: Date.now(),
        type: 'spectator_hb',
        payload: { roomCode: room.roomCode, spectatorId: 'sd_pw_spec' },
      });
      await vi.advanceTimersByTimeAsync(7000);
    }

    // Spoofed heartbeats did NOT refresh legit spectator TTL, so count pruned cleanly to 0
    expect(hostSpecCount).toBe(0);

    attacker.disconnect();
    await guest.cancelMatchmakingOrRoom();
    await host.cancelMatchmakingOrRoom();
    guest.dispose();
    host.dispose();
  });

  it('resets score agreement on empty [] vs [12] dead-stone mask mismatch and never fires false onScoreBothAgreed', async () => {
    const hub = new InMemoryBrokerHub();
    let hostBothAgreed = 0;
    let guestBothAgreed = 0;

    const host = new OnlineMatchManager(
      makeFakeProfile('sd_mask_h', '흑계산'),
      new MockTransport(hub),
      makeBaseCallbacks({
        onScoreBothAgreed: () => {
          hostBothAgreed += 1;
        },
      }),
      { simulatedPublicIp: '203.0.113.81' }
    );
    const guest = new OnlineMatchManager(
      makeFakeProfile('sd_mask_g', '백계산'),
      new MockTransport(hub),
      makeBaseCallbacks({
        onScoreBothAgreed: () => {
          guestBothAgreed += 1;
        },
      }),
      { simulatedPublicIp: '203.0.113.82' }
    );

    const room = await host.createRoom({
      title: '빈 사석 합의 검증',
      isPublic: true,
      boardSize: 9,
      ruleset: 'korean',
      handicap: 0,
      komi: 6.5,
      mainTimeSeconds: 0,
      byoyomiSeconds: 0,
      byoyomiPeriods: 0,
      hostColorPref: 'black',
    });
    await guest.joinRoom(room.roomCode);
    await new Promise((r) => setTimeout(r, 25));

    const emptyMask = new Uint8Array(81);
    const mask12 = new Uint8Array(81);
    mask12[12] = 1;

    // Order A: Black agrees on [] -> White agrees on [12] -> MUST reset, never both agree!
    host.sendScoreAgree(emptyMask);
    guest.sendScoreAgree(mask12);
    expect(hostBothAgreed).toBe(0);
    expect(guestBothAgreed).toBe(0);
    expect(host.getScoreAgreement()).toEqual({ blackAgreed: false, whiteAgreed: true });
    expect(guest.getScoreAgreement()).toEqual({ blackAgreed: false, whiteAgreed: true });

    // Order B: White already on [12] -> Black agrees on [] -> MUST reset again, never both agree!
    host.sendScoreAgree(emptyMask);
    expect(hostBothAgreed).toBe(0);
    expect(guestBothAgreed).toBe(0);
    expect(host.getScoreAgreement()).toEqual({ blackAgreed: true, whiteAgreed: false });
    expect(guest.getScoreAgreement()).toEqual({ blackAgreed: true, whiteAgreed: false });

    // Both agree on [] -> fires exactly once
    guest.sendScoreAgree(emptyMask);
    expect(hostBothAgreed).toBe(1);
    expect(guestBothAgreed).toBe(1);

    await host.cancelMatchmakingOrRoom();
    await guest.cancelMatchmakingOrRoom();
    host.dispose();
    guest.dispose();
  });

  it('prevents cancelMatchmakingOrRoom() mid-await from resurrecting in_game/spectating or leaking timers/subs/listeners', async () => {
    const hub = new InMemoryBrokerHub();

    // 6a: joinRoom cancelled mid-await subscribe
    let releaseJoinSub!: () => void;
    const joinTransport = new MockTransport(hub);
    const joiner = new OnlineMatchManager(
      makeFakeProfile('sd_c_join', '취소손님'),
      joinTransport,
      makeBaseCallbacks(),
      { simulatedPublicIp: '203.0.113.91' }
    );
    await joiner.ensureConnected();
    joinTransport.subscribeHook = (topic) => {
      if (topic === roomTopic('RACE11')) {
        return new Promise<void>((resolve) => {
          releaseJoinSub = resolve;
        });
      }
      return undefined;
    };
    const joinPromise = joiner.joinRoom('RACE11');
    await new Promise((r) => setTimeout(r, 10));
    await joiner.cancelMatchmakingOrRoom();
    releaseJoinSub();
    await joinPromise;
    expect(joiner.getPhase()).toBe('idle');
    expect(joiner.getActiveRoomCode()).toBeNull();
    expect(joinTransport.getSubscriptions()).not.toContain(roomTopic('RACE11'));

    // 6b: createRoom cancelled mid-await connect -> rejects cleanly, no retained lobby leak
    let releaseCreateConnect!: () => void;
    const createTransport = new MockTransport(hub);
    createTransport.connectHook = () =>
      new Promise<void>((resolve) => {
        releaseCreateConnect = resolve;
      });
    const creator = new OnlineMatchManager(
      makeFakeProfile('sd_c_host', '취소방장'),
      createTransport,
      makeBaseCallbacks(),
      { simulatedPublicIp: '203.0.113.92' }
    );
    const createPromise = creator.createRoom({
      title: '취소 방',
      isPublic: true,
      boardSize: 9,
      ruleset: 'korean',
      handicap: 0,
      komi: 6.5,
      mainTimeSeconds: 0,
      byoyomiSeconds: 0,
      byoyomiPeriods: 0,
      hostColorPref: 'black',
    });
    await new Promise((r) => setTimeout(r, 10));
    await creator.cancelMatchmakingOrRoom();
    releaseCreateConnect();
    await expect(createPromise).rejects.toThrow();
    expect(creator.getPhase()).toBe('idle');
    expect(hub.retained.size).toBe(0);

    // 6c: match_start cancelled mid-await subscribe -> never resurrects in_game
    let releaseMatchSub!: () => void;
    let resurrectedMatch = false;
    const matchTransport = new MockTransport(hub);
    const matchPeer = new OnlineMatchManager(
      makeFakeProfile('sd_c_match', '대국취소'),
      matchTransport,
      makeBaseCallbacks({
        onMatchStart: () => {
          resurrectedMatch = true;
        },
      }),
      { simulatedPublicIp: '203.0.113.93' }
    );
    await matchPeer.ensureConnected();
    matchTransport.subscribeHook = (topic) => {
      if (topic === roomTopic('RACE22')) {
        return new Promise<void>((resolve) => {
          releaseMatchSub = resolve;
        });
      }
      return undefined;
    };
    const fakeInit: OnlineMatchInitPayload = {
      roomCode: 'RACE22',
      hostId: 'sd_other_h',
      guestId: 'sd_c_match',
      blackId: 'sd_other_h',
      whiteId: 'sd_c_match',
      blackName: '상대',
      whiteName: '대국취소',
      boardSize: 9,
      ruleset: 'korean',
      handicap: 0,
      komi: 6.5,
      mainTimeSeconds: 0,
      byoyomiSeconds: 0,
      byoyomiPeriods: 0,
      startedAt: Date.now(),
    };
    matchTransport.deliverIfSubscribed(directTopic('sd_c_match'), {
      msgId: generateMessageId(),
      senderId: 'sd_other_h',
      sentAt: Date.now(),
      type: 'match_start',
      payload: fakeInit,
    });
    await new Promise((r) => setTimeout(r, 10));
    await matchPeer.cancelMatchmakingOrRoom();
    releaseMatchSub();
    await new Promise((r) => setTimeout(r, 15));
    expect(resurrectedMatch).toBe(false);
    expect(matchPeer.getPhase()).toBe('idle');
    expect(matchTransport.getSubscriptions()).not.toContain(roomTopic('RACE22'));

    // 6d: spectate_welcome cancelled mid-await subscribe(roomTopic) -> never resurrects spectating or leaks spectator_chat sub
    let releaseSpecRoomSub!: () => void;
    let resurrectedSpectate = false;
    const specTransport = new MockTransport(hub);
    const specPeer = new OnlineMatchManager(
      makeFakeProfile('sd_c_spec', '관전취소'),
      specTransport,
      makeBaseCallbacks({
        onSpectateStart: () => {
          resurrectedSpectate = true;
        },
      }),
      { simulatedPublicIp: '203.0.113.94' }
    );
    await specPeer.ensureConnected();
    const specJoinPromise = specPeer.spectateRoom('RACE33');
    await specJoinPromise;
    let blockNextRoomSub = true;
    specTransport.subscribeHook = (topic) => {
      if (blockNextRoomSub && topic === roomTopic('RACE33')) {
        blockNextRoomSub = false;
        return new Promise<void>((resolve) => {
          releaseSpecRoomSub = resolve;
        });
      }
      return undefined;
    };
    const fakeSnap: SyncSnapshotPayload = {
      roomCode: 'RACE33',
      moves: [],
      phase: 'playing',
      deadIndices: [],
      scoreAgreement: { blackAgreed: false, whiteAgreed: false },
      clock: {
        black: { mainTimeLeft: 0, byoyomiPeriodsLeft: 0, byoyomiTimeLeft: 0, inByoyomi: false },
        white: { mainTimeLeft: 0, byoyomiPeriodsLeft: 0, byoyomiTimeLeft: 0, inByoyomi: false },
      },
    };
    specTransport.deliverIfSubscribed(directTopic('sd_c_spec'), {
      msgId: generateMessageId(),
      senderId: 'sd_other_h3',
      sentAt: Date.now(),
      type: 'spectate_welcome',
      payload: {
        roomCode: 'RACE33',
        matchInit: { ...fakeInit, roomCode: 'RACE33', hostId: 'sd_other_h3', guestId: 'sd_other_g3' },
        snapshot: fakeSnap,
        spectatorCount: 1,
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    await specPeer.cancelMatchmakingOrRoom();
    releaseSpecRoomSub();
    await new Promise((r) => setTimeout(r, 15));
    expect(resurrectedSpectate).toBe(false);
    expect(specPeer.getPhase()).toBe('idle');
    expect(specTransport.getSubscriptions()).not.toContain(roomTopic('RACE33'));
    expect(specTransport.getSubscriptions()).not.toContain(spectatorChatTopic('RACE33'));

    // 6e: dispose() removes window unload listeners and all transport listeners
    const addedEvents: string[] = [];
    const removedEvents: string[] = [];
    vi.stubGlobal('window', {
      addEventListener: (ev: string) => addedEvents.push(ev),
      removeEventListener: (ev: string) => removedEvents.push(ev),
    });
    const listenerTransport = new MockTransport(hub);
    const disposable = new OnlineMatchManager(
      makeFakeProfile('sd_c_disp', '해제테스트'),
      listenerTransport,
      makeBaseCallbacks(),
      { simulatedPublicIp: '203.0.113.95' }
    );
    expect(addedEvents.sort()).toEqual(['beforeunload', 'pagehide']);
    expect(listenerTransport.getListenerCounts()).toEqual({ message: 1, status: 1 });
    disposable.dispose();
    expect(removedEvents.sort()).toEqual(['beforeunload', 'pagehide']);
    expect(listenerTransport.getListenerCounts()).toEqual({ message: 0, status: 0 });

    joiner.dispose();
    creator.dispose();
    matchPeer.dispose();
    specPeer.dispose();
  });

  it('supports MultiBrokerTransport local-bus fallback, suppresses duplicate relay, rotates brokers post-connect, and cleans up on disconnect', async () => {
    vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);

    // 7a: All MQTT brokers fail -> local BroadcastChannel fallback reports isConnected() === true and relays messages
    const failingConnect = (url: string) => {
      const c = new FakeMqttClient(url);
      queueMicrotask(() => c.emit('error', new Error('offline')));
      return c as unknown as MqttClient;
    };
    const localA = new MultiBrokerTransport('client_a', {
      endpoints: [{ url: 'wss://bad-1.invalid', label: 'Bad1' }],
      connectFn: failingConnect as unknown as MultiBrokerTransportOptions['connectFn'],
      localBusChannelName: 'test_sudam_bus',
      failTimerMs: 200,
    });
    const localB = new MultiBrokerTransport('client_b', {
      endpoints: [{ url: 'wss://bad-1.invalid', label: 'Bad1' }],
      connectFn: failingConnect as unknown as MultiBrokerTransportOptions['connectFn'],
      localBusChannelName: 'test_sudam_bus',
      failTimerMs: 200,
    });
    await localA.connect();
    await localB.connect();
    expect(localA.isConnected()).toBe(true);
    expect(localA.getBrokerLabel()).toContain('로컬');

    const localReceived: unknown[] = [];
    const unsubLocalMsg = localB.onMessage((_t, d) => localReceived.push(d));
    await localB.subscribe('sudam-3d-baduk-v1/room/LOC1');
    localA.publish('sudam-3d-baduk-v1/room/LOC1', { hello: 'local' });
    expect(localReceived).toEqual([{ hello: 'local' }]);

    unsubLocalMsg();
    localA.disconnect();
    localB.disconnect();
    expect(localA.isConnected()).toBe(false);
    expect(FakeBroadcastChannel.channels.get('test_sudam_bus')?.size ?? 0).toBe(0);

    // 7b & 7c: MQTT connected suppresses duplicate local relay; post-connect failures rotate to broker #2 and resubscribe
    const createdClients: FakeMqttClient[] = [];
    const rotatingConnect = (url: string) => {
      const c = new FakeMqttClient(url);
      createdClients.push(c);
      queueMicrotask(() => {
        c.connected = true;
        c.emit('connect');
      });
      return c as unknown as MqttClient;
    };
    const statusHistory: string[] = [];
    const transport = new MultiBrokerTransport('client_rot', {
      endpoints: [
        { url: 'wss://broker-1.invalid', label: 'Broker1' },
        { url: 'wss://broker-2.invalid', label: 'Broker2' },
      ],
      connectFn: rotatingConnect as unknown as MultiBrokerTransportOptions['connectFn'],
      localBusChannelName: 'test_rot_bus',
      maxConsecutiveFailures: 2,
    });
    const unsubStatus = transport.onStatusChange((s, l) => statusHistory.push(`${s}:${l}`));
    await transport.connect();
    await transport.subscribe('sudam-3d-baduk-v1/room/ROT1');
    expect(createdClients.length).toBe(1);
    expect(createdClients[0].url).toBe('wss://broker-1.invalid');

    // Duplicate local bus relay MUST stay suppressed while MQTT is connected
    const localObserver = new FakeBroadcastChannel('test_rot_bus');
    let observedViaLocal = false;
    localObserver.onmessage = () => {
      observedViaLocal = true;
    };
    const mqttMsgs: unknown[] = [];
    const unsubMqttMsg = transport.onMessage((_t, d) => mqttMsgs.push(d));
    transport.publish('sudam-3d-baduk-v1/room/ROT1', { via: 'mqtt' });
    expect(observedViaLocal).toBe(false);
    expect(createdClients[0].published.length).toBe(1);
    localObserver.postMessage({ topic: 'sudam-3d-baduk-v1/room/ROT1', data: { dup: true } });
    expect(mqttMsgs).toEqual([]);

    // Trigger post-connect rotation (2 consecutive failures)
    createdClients[0].connected = false;
    createdClients[0].emit('reconnect');
    createdClients[0].emit('reconnect');
    await new Promise((r) => setTimeout(r, 20));

    expect(createdClients.length).toBe(2);
    expect(createdClients[0].removedAllListeners).toBe(true);
    expect(createdClients[0].ended).toBe(true);
    expect(createdClients[1].url).toBe('wss://broker-2.invalid');
    expect(createdClients[1].subscribedTopics).toContain('sudam-3d-baduk-v1/room/ROT1');
    expect(statusHistory.some((entry) => entry === 'connected:Broker2')).toBe(true);

    // 7d: Clean disconnect leaves zero active client/listeners
    const statusCountBefore = statusHistory.length;
    unsubStatus();
    unsubMqttMsg();
    transport.disconnect();
    expect(createdClients[1].removedAllListeners).toBe(true);
    expect(createdClients[1].ended).toBe(true);
    expect(transport.isConnected()).toBe(false);
    expect(statusHistory.length).toBe(statusCountBefore);
    localObserver.close();
  });

  it('keeps public src/online/ completely free of adminSigner imports, private keys, and admin command publishers', () => {
    const onlineRoot = path.resolve(process.cwd(), 'src/online');
    const signerFile = path.resolve(onlineRoot, 'crypto/adminSigner.ts');
    const publicFiles = collectTsFiles(onlineRoot).filter((f) => path.resolve(f) !== signerFile);
    expect(publicFiles.length).toBeGreaterThan(8);

    const forbiddenPatterns = [
      /adminSigner/,
      /signPrivateJwk/,
      /decryptPrivateJwk/,
      /signPayloadWithPrivateJwk/,
      /decryptIpWithPrivateJwk/,
      /adminInitializeMonitoring/,
      /adminPublishBanRegistry/,
      /adminPublishClosedRooms/,
      /adminForceCloseRoom/,
      /adminReopenClosedRoom/,
      /adminStealthJoinRoom/,
      /AdminOnlineClient/,
      /AdminControlClient/,
    ];

    for (const filePath of publicFiles) {
      const content = fs.readFileSync(filePath, 'utf8');
      for (const pattern of forbiddenPatterns) {
        expect(content, `Forbidden pattern ${pattern} found in ${filePath}`).not.toMatch(pattern);
      }
    }

    const pubKeysContent = fs.readFileSync(path.resolve(onlineRoot, 'crypto/adminPublicKeys.ts'), 'utf8');
    expect(pubKeysContent).not.toMatch(/"(?:d|p|q|dp|dq|qi)"\s*:/);

    // Sanity check canonicalizePayload & hashIpAddress remain available in public adminVerifier
    expect(canonicalizePayload({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
    return hashIpAddress('127.0.0.1').then((h) => expect(h.length).toBeGreaterThan(16));
  });
});
