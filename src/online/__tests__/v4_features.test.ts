import fs from 'node:fs';
import path from 'node:path';
import { webcrypto } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BLACK, WHITE } from '../../rules/types';
import { GameClock, UrgentCountdownState } from '../../rules/clock';
import { SettingsManager, resolveEffectiveUiLayout } from '../../settings/SettingsManager';
import { BowlPhysicsParticle, StonePhysicsWorld } from '../../scene/StonePhysicsWorld';
import { TUTORIAL_LESSONS } from '../../tutorial/TutorialCurriculum';
import { TutorialController } from '../../tutorial/TutorialController';
import { OnlineMatchCallbacks, OnlineMatchManager } from '../OnlineMatchManager';
import {
  canonicalizePayload,
  encryptIpForAdmin,
  hashIpAddress,
  verifyAdminSignature,
} from '../crypto/adminVerifier';
import { decryptIpWithPrivateJwk, signPayloadWithPrivateJwk } from '../crypto/adminSigner';
import {
  AdminBanEntry,
  AdminInterceptedChatMessage,
  AdminStealthWelcomePayload,
  LiveConnectedUserRecord,
  OnlineAdminPort,
  OnlineEnvelope,
  PresenceStats,
  RoomSummary,
  SyncSnapshotPayload,
} from '../types';
import {
  InMemoryBrokerHub,
  MockTransport,
  makeBaseCallbacks,
  makeFakeProfile,
  makeMemoryStorage,
} from './mockBroker';

interface LocalAdminKeys {
  signPrivateJwk: JsonWebKey;
  decryptPrivateJwk: JsonWebKey;
}

interface AdminClientLike extends OnlineAdminPort {
  bindManager(manager: OnlineMatchManager): void;
  decryptIp(encryptedB64: string): Promise<string>;
}

interface AdminClientCtor {
  new (opts: {
    profile: ReturnType<typeof makeFakeProfile>;
    transport: MockTransport;
    callbacks: OnlineMatchCallbacks;
    crypto: {
      signPayload: (canonicalJson: string) => Promise<string>;
      decryptIp?: (encryptedB64: string) => Promise<string>;
    };
  }): AdminClientLike;
}

function loadLocalAdminKeys(): LocalAdminKeys | null {
  const keysFile = path.resolve(process.cwd(), 'electron/admin-keys.local.json');
  const clientFile = path.resolve(process.cwd(), 'src/admin/services/AdminOnlineClient.ts');
  if (!fs.existsSync(keysFile) || !fs.existsSync(clientFile)) return null;
  return JSON.parse(fs.readFileSync(keysFile, 'utf8')) as LocalAdminKeys;
}

async function createAdminHarness(
  hub: InMemoryBrokerHub,
  clientId: string,
  accountId: string,
  nickname: string,
  keys: LocalAdminKeys,
  callbackOverrides: Partial<OnlineMatchCallbacks> = {}
) {
  const modPath = ['..', '..', 'admin', 'services', 'AdminOnlineClient'].join('/');
  const mod = (await import(/* @vite-ignore */ modPath)) as { AdminOnlineClient: AdminClientCtor };
  const signFn = (canonicalJson: string) =>
    signPayloadWithPrivateJwk(JSON.parse(canonicalJson), keys.signPrivateJwk);
  const profile = makeFakeProfile(clientId, nickname, accountId);
  const transport = new MockTransport(hub);
  const callbacks = makeBaseCallbacks(callbackOverrides);
  const adminClient = new mod.AdminOnlineClient({
    profile,
    transport,
    callbacks,
    crypto: {
      signPayload: signFn,
      decryptIp: keys.decryptPrivateJwk
        ? (b64) => decryptIpWithPrivateJwk(b64, keys.decryptPrivateJwk)
        : undefined,
    },
  });
  const admin = new OnlineMatchManager(profile, transport, callbacks, {
    adminMode: true,
    adminPort: adminClient,
  });
  adminClient.bindManager(admin);
  return { admin, adminClient, signFn };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('v4 Features: Settings, Clock 10s Alert, Directional Physics, Tutorial, Crypto & Admin Mode', () => {
  it('clamps brightness (0.5~1.5) and resolves mobile/desktop UI & board grain settings', () => {
    const storage = makeMemoryStorage();
    vi.stubGlobal('window', {
      localStorage: storage,
      innerWidth: 390,
      innerHeight: 844,
      matchMedia: () => ({ matches: true }),
    });
    vi.stubGlobal('navigator', { maxTouchPoints: 5 });

    const sm = new SettingsManager();
    const initial = sm.get();
    // On mobile touch viewport, defaults promote clear lines & soft wood grain
    expect(initial.boardGrainIntensity).toBe('soft');
    expect(initial.gridLineContrast).toBe('high');
    expect(resolveEffectiveUiLayout(initial.uiLayoutMode)).toBe('mobile');

    expect(sm.update({ lightingBrightness: 9.0 }).lightingBrightness).toBe(1.5);
    expect(sm.update({ lightingBrightness: 0.1 }).lightingBrightness).toBe(0.5);
    expect(
      sm.update({ boardGrainIntensity: 'plain', gridLineContrast: 'high', uiLayoutMode: 'desktop' })
    ).toMatchObject({
      boardGrainIntensity: 'plain',
      gridLineContrast: 'high',
      uiLayoutMode: 'desktop',
    });
    expect(resolveEffectiveUiLayout('desktop')).toBe('desktop');
    expect(resolveEffectiveUiLayout('mobile')).toBe('mobile');
  });

  it('emits onUrgentCountdown when <=10s remain in byoyomi or main time and clears on stop/turn switch', () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
    });
    vi.stubGlobal('window', {
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
    });

    const urgentEvents: UrgentCountdownState[] = [];
    const warnings: number[] = [];
    const clock = new GameClock({
      onTick: () => {},
      onByoyomiWarning: (_c, sec) => warnings.push(sec),
      onTimeout: () => {},
      onUrgentCountdown: (state) => urgentEvents.push(state),
    });

    clock.configure(0, 12, 2);
    clock.startTurn(BLACK);
    expect(urgentEvents[urgentEvents.length - 1]?.active).toBe(false);

    vi.advanceTimersByTime(2200); // ~9.8s left -> ceil 10
    const tenEvent = urgentEvents.find((e) => e.active && e.secondsLeft === 10);
    expect(tenEvent).toBeDefined();
    expect(tenEvent?.color).toBe(BLACK);
    expect(tenEvent?.isByoyomi).toBe(true);
    expect(warnings).toContain(10);

    // Switching turn resets countdown back to 12s -> urgent banner deactivates
    clock.startTurn(WHITE);
    expect(urgentEvents[urgentEvents.length - 1]?.active).toBe(false);

    clock.stop();
    expect(urgentEvents[urgentEvents.length - 1]?.active).toBe(false);
  });

  it('nudges board stones along exact touch direction without unintended reverse recoil', () => {
    const world = new StonePhysicsWorld();
    world.setMotionStyle('instant');
    const placed = world.spawnPlacementBody({
      key: '9,9',
      color: BLACK,
      targetX: 0,
      targetZ: 0,
      bowlX: 3,
      bowlY: 0.4,
      bowlZ: 1,
      radius: 0.2,
      halfHeight: 0.09,
      jitterX: 0,
      jitterZ: 0,
      boardSurfaceY: 0,
    });
    // Settled realistic body has zero sideways roll spin
    expect(placed.angVz).toBe(0);

    // Push along +X (1, 0)
    const okX = world.nudgeStone(placed, 1, 0, 1.0);
    expect(okX).toBe(true);
    expect(placed.vx).toBeGreaterThan(0.2);
    expect(Math.abs(placed.vz)).toBeLessThan(1e-6);

    const prevX = placed.x;
    world.stepBoardStones([placed], 0.016);
    expect(placed.x).toBeGreaterThan(prevX);

    // Push a second stone diagonally toward (+1, -1)
    const diag = world.spawnPlacementBody({
      key: '10,10',
      color: WHITE,
      targetX: 0.5,
      targetZ: 0.5,
      bowlX: -3,
      bowlY: 0.4,
      bowlZ: -1,
      radius: 0.2,
      halfHeight: 0.09,
      jitterX: 0,
      jitterZ: 0,
      boardSurfaceY: 0,
    });
    world.nudgeStone(diag, 1, -1, 1.0);
    expect(diag.vx).toBeGreaterThan(0.15);
    expect(diag.vz).toBeLessThan(-0.15);

    // Container step settles bowl particles cleanly
    const bowlStone: BowlPhysicsParticle = {
      x: 0.1,
      y: 0.05,
      z: -0.05,
      restX: 0,
      restY: 0.04,
      restZ: 0,
      vx: 0.4,
      vy: 0.2,
      vz: -0.3,
      rotX: 0,
      rotY: 0,
      rotZ: 0,
      restRotX: 0,
      restRotZ: 0,
      angVx: 0,
      angVz: 0,
    };
    for (let i = 0; i < 60; i++) {
      world.stepContainerStones([bowlStone], 0.02, 0.36, 0.104, 0.045);
    }
    expect(Math.hypot(bowlStone.x - bowlStone.restX, bowlStone.z - bowlStone.restZ)).toBeLessThan(0.02);
  });

  it('completes all 9 tutorial curriculum lessons, handles wrong attempts, Lesson 7 snapback, Lesson 8 scoring, and persists completion', () => {
    const storage = makeMemoryStorage();
    vi.stubGlobal('window', { localStorage: storage });

    const tut = new TutorialController();
    expect(tut.getLessons().length).toBe(9);
    expect(TUTORIAL_LESSONS.length).toBe(9);

    // Lesson 1: wrong point vs star point
    const l1 = tut.startLesson('lesson-1-liberties');
    expect(l1?.boardSize).toBe(9);
    const badAttempt = tut.evaluateMoveAttempt(0, 0);
    expect(badAttempt.accepted).toBe(false);
    const goodAttempt = tut.evaluateMoveAttempt(4, 4);
    expect(goodAttempt.accepted).toBe(true);
    expect(tut.isAwaitingNextStep()).toBe(true);

    // Lesson 7 snapback triggers opponentReply on step 1, then final capture completes lesson
    tut.startLesson('lesson-7-tesuji');
    const s1 = tut.evaluateMoveAttempt(8, 0);
    expect(s1.accepted).toBe(true);
    expect(s1.needsOpponentReply).toEqual({ x: 7, y: 0, color: WHITE });
    const next7 = tut.advanceToNextStep();
    expect(next7.hasNextStep).toBe(true);
    const s2 = tut.evaluateMoveAttempt(8, 0);
    expect(s2.accepted).toBe(true);
    expect(s2.lessonCompleted).toBe(true);
    expect(tut.getCompletedLessonIds().has('lesson-7-tesuji')).toBe(true);

    // Lesson 8 pass -> mark_dead (1,4) -> confirm_score
    tut.startLesson('lesson-8-scoring');
    expect(tut.evaluateMoveAttempt(1, 1).accepted).toBe(false);
    expect(tut.evaluatePassAttempt().accepted).toBe(true);
    tut.advanceToNextStep();
    expect(tut.evaluateDeadStoneAttempt(3, 3).accepted).toBe(false);
    expect(tut.evaluateDeadStoneAttempt(1, 4).accepted).toBe(true);
    tut.advanceToNextStep();
    const scoreDone = tut.evaluateConfirmScoreAttempt();
    expect(scoreDone.accepted).toBe(true);
    expect(scoreDone.lessonCompleted).toBe(true);

    // Lesson 9 Omok Renju 4-3 point
    tut.startLesson('lesson-9-omok-renju');
    expect(tut.evaluateMoveAttempt(2, 10).accepted).toBe(false); // 3-3 forbidden point
    expect(tut.evaluateMoveAttempt(7, 7).accepted).toBe(true);

    // Persistence across fresh controller instance
    const tutReloaded = new TutorialController();
    expect(tutReloaded.getCompletedLessonIds().has('lesson-7-tesuji')).toBe(true);
    expect(tutReloaded.getCompletedLessonIds().has('lesson-8-scoring')).toBe(true);
    expect(tutReloaded.getCompletedLessonIds().has('lesson-9-omok-renju')).toBe(true);
  });

  it('verifies ECDSA P-256 signatures from Node webcrypto.subtle + local keys and RSA-OAEP IP encryption', async () => {
    const keysJson = loadLocalAdminKeys();
    if (!keysJson) return;

    const payload = { action: 'admin_force_close', roomCode: 'ABCD12', reason: 'test', issuedAt: 123456789 };
    const canonical = canonicalizePayload(payload);
    const nodeSignKey = await webcrypto.subtle.importKey(
      'jwk',
      keysJson.signPrivateJwk,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['sign']
    );
    const rawSig = await webcrypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      nodeSignKey,
      new TextEncoder().encode(canonical)
    );
    const sigB64 = Buffer.from(rawSig).toString('base64');

    expect(await verifyAdminSignature(payload, sigB64)).toBe(true);
    expect(await verifyAdminSignature({ ...payload, roomCode: 'HACKED' }, sigB64)).toBe(false);
    expect(await verifyAdminSignature(payload, 'invalid-base64-sig')).toBe(false);

    // Test browser sign helper + RSA-OAEP IP encrypt/decrypt roundtrip
    const sig2 = await signPayloadWithPrivateJwk(payload, keysJson.signPrivateJwk);
    expect(await verifyAdminSignature(payload, sig2)).toBe(true);

    const encIp = await encryptIpForAdmin('203.0.113.42');
    expect(encIp).not.toContain('203.0.113.42');
    const decIp = await decryptIpWithPrivateJwk(encIp, keysJson.decryptPrivateJwk);
    expect(decIp).toBe('203.0.113.42');
  });

  it('supports invisible Admin monitoring, IP/Account bans, passwordless zero-notice stealth dual chat monitor, and force close', async () => {
    const keysJson = loadLocalAdminKeys();
    if (!keysJson) return;

    const hub = new InMemoryBrokerHub();

    let latestPresenceForPlayer: PresenceStats = { onlineUsers: 0, inGameUsers: 0, spectatingUsers: 0 };
    let altBanned: AdminBanEntry | null = null;
    let guestBanned: AdminBanEntry | null = null;
    let hostForceClosedReason = '';
    let guestForceClosedReason = '';
    let specNotifiedJoin = false;
    let hostRoomCreated: RoomSummary | null = null;
    let adminLiveUsers: LiveConnectedUserRecord[] = [];
    let adminStealthWelcome: AdminStealthWelcomePayload | null = null;
    const adminChats: AdminInterceptedChatMessage[] = [];

    const host = new OnlineMatchManager(
      makeFakeProfile('sd_host', '방장기사', 'acc_host_001'),
      new MockTransport(hub),
      makeBaseCallbacks({
        onWaitingRoomReady: (r) => {
          hostRoomCreated = r;
        },
        onPresenceUpdated: (s) => {
          latestPresenceForPlayer = s;
        },
        onRoomForceClosed: (reason) => {
          hostForceClosedReason = reason;
        },
      }),
      { simulatedPublicIp: '198.51.100.10' }
    );

    const guest = new OnlineMatchManager(
      makeFakeProfile('sd_guest', '도전자', 'acc_guest_002'),
      new MockTransport(hub),
      makeBaseCallbacks({
        onSelfBanned: (ban) => {
          guestBanned = ban;
        },
        onRoomForceClosed: (reason) => {
          guestForceClosedReason = reason;
        },
      }),
      { simulatedPublicIp: '198.51.100.77' }
    );

    const spectator = new OnlineMatchManager(
      makeFakeProfile('sd_spec', '관전객', 'acc_spec_003'),
      new MockTransport(hub),
      makeBaseCallbacks({
        onSpectatorCountUpdated: () => {
          specNotifiedJoin = true;
        },
      }),
      { simulatedPublicIp: '198.51.100.99' }
    );

    const { admin, adminClient, signFn } = await createAdminHarness(
      hub,
      'sd_admin',
      'acc_admin_root',
      '수담관리자',
      keysJson,
      {
        onLiveUsersChanged: (users) => {
          adminLiveUsers = users;
        },
        onAdminStealthJoined: (w) => {
          adminStealthWelcome = w;
        },
        onAdminMonitorChat: (m) => {
          adminChats.push(m);
        },
      }
    );

    await adminClient.initializeMonitoring();
    await host.startPresenceTracking();
    await guest.startPresenceTracking();
    await spectator.startPresenceTracking();
    await new Promise((r) => setTimeout(r, 30));

    // Admin is completely hidden from regular players' live count (3 players, not 4)
    expect(latestPresenceForPlayer.onlineUsers).toBe(3);
    expect(adminLiveUsers.length).toBe(3);
    const guestRecord = adminLiveUsers.find((u) => u.accountId === 'acc_guest_002');
    expect(guestRecord?.encryptedIp).toBeTruthy();
    expect(await adminClient.decryptIp(guestRecord!.encryptedIp!)).toBe('198.51.100.77');

    // Host opens a PRIVATE password-protected room
    await host.createRoom({
      title: '비밀 고수 대국',
      isPublic: false,
      password: 'secret-pass',
      gameType: 'baduk',
      boardSize: 19,
      ruleset: 'korean',
      handicap: 0,
      komi: 6.5,
      mainTimeSeconds: 600,
      byoyomiSeconds: 30,
      byoyomiPeriods: 3,
      hostColorPref: 'black',
    });
    expect(hostRoomCreated).not.toBeNull();
    const roomCode = hostRoomCreated!.roomCode;

    await guest.joinRoom(roomCode, 'secret-pass');
    await spectator.spectateRoom(roomCode, 'secret-pass');
    await new Promise((r) => setTimeout(r, 30));

    // Reset flag to confirm Admin stealth join triggers ZERO spectator count update or notice
    specNotifiedJoin = false;
    const roomSummary = admin.getOpenRooms().find((r) => r.roomCode === roomCode) || hostRoomCreated!;
    await adminClient.stealthJoinRoom(roomSummary, signFn);
    await new Promise((r) => setTimeout(r, 40));

    expect(adminStealthWelcome).not.toBeNull();
    expect(adminStealthWelcome!.roomCode).toBe(roomCode);
    expect(specNotifiedJoin).toBe(false);
    expect(host.getRoleInfo()?.spectatorCount ?? 1).toBe(1);

    // Both isolated Player Chat AND Spectator Chat arrive at Admin monitor simultaneously
    expect(host.sendPlayerChat('대국자 흑의 비밀 인사')).toBe(true);
    expect(guest.sendPlayerChat('대국자 백의 응답')).toBe(true);
    expect(spectator.sendSpectatorChat('관전방 중계 잡담')).toBe(true);
    await new Promise((r) => setTimeout(r, 30));

    expect(adminChats.some((c) => c.channel === 'player' && c.text === '대국자 흑의 비밀 인사')).toBe(true);
    expect(adminChats.some((c) => c.channel === 'player' && c.text === '대국자 백의 응답')).toBe(true);
    expect(adminChats.some((c) => c.channel === 'spectator' && c.text === '관전방 중계 잡담')).toBe(true);

    // Force close room -> host & guest receive onRoomForceClosed
    await adminClient.forceCloseRoom(roomCode, '비정상 대국 강제 종료', signFn);
    await new Promise((r) => setTimeout(r, 30));
    expect(hostForceClosedReason).toBe('비정상 대국 강제 종료');
    expect(guestForceClosedReason).toBe('비정상 대국 강제 종료');

    // IP Ban on guest -> kicks active banned user and blocks alt account sharing the same IP!
    const guestIpHash = await hashIpAddress('198.51.100.77');
    const ipBan: AdminBanEntry = {
      banId: 'ban-ip-1',
      targetType: 'ip',
      ipHash: guestIpHash,
      maskedIpLabel: '198.51.*.*',
      targetNickname: '도전자',
      reason: 'IP 차단 테스트',
      createdAt: Date.now(),
      expiresAt: Date.now() + 3600_000,
    };
    await adminClient.publishBanRegistry([ipBan], signFn);
    await new Promise((r) => setTimeout(r, 30));
    const receivedGuestBan = guestBanned as AdminBanEntry | null;
    expect(receivedGuestBan?.banId).toBe('ban-ip-1');

    // Alt account sharing banned IP cannot join or create rooms!
    const altSameIp = new OnlineMatchManager(
      makeFakeProfile('sd_alt', '부캐유저', 'acc_alt_999'),
      new MockTransport(hub),
      makeBaseCallbacks({
        onSelfBanned: (b) => {
          altBanned = b;
        },
      }),
      { simulatedPublicIp: '198.51.100.77' }
    );
    await expect(
      altSameIp.createRoom({
        title: '우회 시도',
        isPublic: true,
        boardSize: 19,
        ruleset: 'korean',
        handicap: 0,
        komi: 6.5,
        mainTimeSeconds: 0,
        byoyomiSeconds: 0,
        byoyomiPeriods: 0,
        hostColorPref: 'black',
      })
    ).rejects.toThrow();
    expect((altBanned as AdminBanEntry | null)?.banId).toBe('ban-ip-1');

    // Account ban check + unban lifts restriction cleanly
    await adminClient.publishBanRegistry([], signFn);
    await new Promise((r) => setTimeout(r, 25));
    expect(admin.getBanRegistry().length).toBe(0);
    expect(guest.getActiveBanForSelf()).toBeNull();
    expect(altSameIp.getActiveBanForSelf()).toBeNull();

    host.stopPresenceTracking();
    guest.stopPresenceTracking();
    spectator.stopPresenceTracking();
    await host.cancelMatchmakingOrRoom();
    await guest.cancelMatchmakingOrRoom();
    await spectator.cancelMatchmakingOrRoom();
    await admin.cancelMatchmakingOrRoom();
    await altSameIp.cancelMatchmakingOrRoom();
    host.dispose();
    guest.dispose();
    spectator.dispose();
    admin.dispose();
    altSameIp.dispose();
  });

  it('supports instant stealth join into waiting rooms and legacy/unresponsive in_game private rooms with sync_request fallback', async () => {
    const keysJson = loadLocalAdminKeys();
    if (!keysJson) return;

    const hub = new InMemoryBrokerHub();
    let waitingSpecNotified = false;
    let hostWaitingRoom: RoomSummary | null = null;
    let adminSpectateStarts = 0;
    let adminSyncedMoves = -1;
    let adminStealthWelcome: AdminStealthWelcomePayload | null = null;
    const adminChats: AdminInterceptedChatMessage[] = [];

    const host = new OnlineMatchManager(
      makeFakeProfile('sd_wait_host', '대기방장', 'acc_wait_host'),
      new MockTransport(hub),
      makeBaseCallbacks({
        onWaitingRoomReady: (r) => {
          hostWaitingRoom = r;
        },
        onSpectatorCountUpdated: () => {
          waitingSpecNotified = true;
        },
      }),
      { simulatedPublicIp: '203.0.113.10' }
    );

    const { admin, adminClient, signFn } = await createAdminHarness(
      hub,
      'sd_admin_stealth',
      'acc_admin_root',
      '수담관리자',
      keysJson,
      {
        onAdminStealthJoined: (w) => {
          adminStealthWelcome = w;
        },
        onSpectateStart: (_cfg, _init, snap) => {
          adminSpectateStarts += 1;
          if (snap) adminSyncedMoves = snap.moves.length;
        },
        onSyncSnapshotReceived: (snap) => {
          adminSyncedMoves = snap.moves.length;
        },
        onAdminMonitorChat: (m) => {
          adminChats.push(m);
        },
      }
    );

    await adminClient.initializeMonitoring();
    await host.createRoom({
      title: '비밀 대기방',
      isPublic: false,
      password: 'pw123',
      gameType: 'baduk',
      boardSize: 19,
      ruleset: 'korean',
      handicap: 0,
      komi: 6.5,
      mainTimeSeconds: 600,
      byoyomiSeconds: 30,
      byoyomiPeriods: 3,
      hostColorPref: 'black',
    });
    expect(hostWaitingRoom).not.toBeNull();

    // Waiting private room: instant 0ms transition to board + stealth HUD without waiting for guest
    await adminClient.stealthJoinRoom(hostWaitingRoom!, signFn);
    await new Promise((r) => setTimeout(r, 30));
    expect(adminSpectateStarts).toBe(1);
    expect((adminStealthWelcome as AdminStealthWelcomePayload | null)?.roomStatus).toBe('waiting');
    expect(waitingSpecNotified).toBe(false);
    expect(host.getRoleInfo()?.spectatorCount ?? 0).toBe(0);

    admin.leaveCurrentSession(false);

    // Legacy / unresponsive private in_game room: ignores admin_stealth_inspect, answers sync_request
    const legacyTransport = new MockTransport(hub);
    await legacyTransport.connect();
    await legacyTransport.subscribe('sudam-3d-baduk-v1/room/LEGACY9');

    const legacySummary: RoomSummary = {
      roomCode: 'LEGACY9',
      title: '구버전 비밀 대국실',
      hostId: 'legacy_host_1',
      hostName: '구버전흑',
      isPublic: false,
      hasPassword: true,
      status: 'in_game',
      blackName: '구버전흑',
      whiteName: '구버전백',
      moveCount: 2,
      spectatorCount: 0,
      gameType: 'baduk',
      boardSize: 19,
      ruleset: 'korean',
      handicap: 0,
      komi: 6.5,
      mainTimeSeconds: 600,
      byoyomiSeconds: 30,
      byoyomiPeriods: 3,
      hostColorPref: 'black',
      createdAt: Date.now() - 5000,
      updatedAt: Date.now(),
    };
    legacyTransport.publish('sudam-3d-baduk-v1/lobby/rooms/LEGACY9', legacySummary, { retain: true });

    let legacySawSyncReq = false;
    legacyTransport.onMessage((topic, raw) => {
      if (topic !== 'sudam-3d-baduk-v1/room/LEGACY9') return;
      const env = raw as OnlineEnvelope<unknown>;
      if (env?.type === 'sync_request') {
        legacySawSyncReq = true;
        const snap: SyncSnapshotPayload = {
          roomCode: 'LEGACY9',
          moves: [
            { color: BLACK, coord: { x: 15, y: 3 } },
            { color: WHITE, coord: { x: 3, y: 15 } },
          ],
          phase: 'playing',
          deadIndices: [],
          scoreAgreement: { blackAgreed: false, whiteAgreed: false },
          clock: {
            black: { mainTimeLeft: 590, byoyomiPeriodsLeft: 3, byoyomiTimeLeft: 30, inByoyomi: false },
            white: { mainTimeLeft: 595, byoyomiPeriodsLeft: 3, byoyomiTimeLeft: 30, inByoyomi: false },
          },
          result: null,
        };
        legacyTransport.publish('sudam-3d-baduk-v1/room/LEGACY9', {
          msgId: 'legacy_sync_1',
          senderId: 'legacy_host_1',
          sentAt: Date.now(),
          type: 'sync_snapshot',
          payload: snap,
        });
      }
    });

    await new Promise((r) => setTimeout(r, 30));
    // Stealth join using raw room code string (instant onSpectateStart, then 900ms sync_request fallback)
    await adminClient.stealthJoinRoom('LEGACY9', signFn);
    expect(adminSpectateStarts).toBe(2);
    expect((adminStealthWelcome as AdminStealthWelcomePayload | null)?.roomCode).toBe('LEGACY9');

    await new Promise((r) => setTimeout(r, 1050));
    expect(legacySawSyncReq).toBe(true);
    expect(adminSyncedMoves).toBe(2);

    // Intercept legacy room-topic player chat ('chat') AND spectator_chat topic
    legacyTransport.publish('sudam-3d-baduk-v1/room/LEGACY9', {
      msgId: 'legacy_pc_1',
      senderId: 'legacy_host_1',
      sentAt: Date.now(),
      type: 'chat',
      payload: {
        senderName: '구버전흑',
        senderColor: BLACK,
        text: '구버전 대국자 채팅',
      },
    });
    legacyTransport.publish('sudam-3d-baduk-v1/room/LEGACY9/spectator_chat', {
      msgId: 'legacy_sc_1',
      senderId: 'legacy_spec_1',
      sentAt: Date.now(),
      type: 'spectator_chat',
      payload: {
        roomCode: 'LEGACY9',
        senderId: 'legacy_spec_1',
        senderName: '구버전관전',
        text: '구버전 관전자 채팅',
        sentAt: Date.now(),
      },
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(adminChats.some((c) => c.channel === 'player' && c.text === '구버전 대국자 채팅')).toBe(true);
    expect(adminChats.some((c) => c.channel === 'spectator' && c.text === '구버전 관전자 채팅')).toBe(true);

    legacyTransport.disconnect();
    await host.cancelMatchmakingOrRoom();
    await admin.cancelMatchmakingOrRoom();
    host.dispose();
    admin.dispose();
  });

  it('permanently closes zombie rooms via signed closed_rooms registry, blocks re-publishing across fresh clients, and supports reopen', async () => {
    const keysJson = loadLocalAdminKeys();
    if (!keysJson) return;

    const hub = new InMemoryBrokerHub();
    const zombieTransport = new MockTransport(hub);
    await zombieTransport.connect();

    const zombieRoom: RoomSummary = {
      roomCode: 'ZOMB99',
      title: '좀비 잔존 대국실',
      hostId: 'sd_zombie_host',
      hostName: '좀비방장',
      isPublic: false,
      hasPassword: true,
      status: 'in_game',
      blackName: '좀비방장',
      whiteName: '좀비손님',
      moveCount: 1,
      spectatorCount: 0,
      gameType: 'baduk',
      boardSize: 19,
      ruleset: 'korean',
      handicap: 0,
      komi: 6.5,
      mainTimeSeconds: 600,
      byoyomiSeconds: 30,
      byoyomiPeriods: 3,
      hostColorPref: 'black',
      createdAt: Date.now() - 10_000,
      updatedAt: Date.now(),
    };
    zombieTransport.publish('sudam-3d-baduk-v1/lobby/rooms/ZOMB99', zombieRoom, { retain: true });

    const viewer = new OnlineMatchManager(
      makeFakeProfile('sd_viewer', '대기유저', 'acc_viewer'),
      new MockTransport(hub),
      makeBaseCallbacks(),
      { simulatedPublicIp: '203.0.113.20' }
    );
    const { admin, adminClient, signFn } = await createAdminHarness(
      hub,
      'sd_admin_kill',
      'acc_admin_root',
      '수담관리자',
      keysJson
    );

    await adminClient.initializeMonitoring();
    await viewer.startPresenceTracking();
    await viewer.startWatchingLobby();
    await new Promise((r) => setTimeout(r, 30));

    expect(viewer.getOpenRooms().some((r) => r.roomCode === 'ZOMB99')).toBe(true);
    expect(admin.getOpenRooms().some((r) => r.roomCode === 'ZOMB99')).toBe(true);

    // Admin force closes ZOMB99 -> retained listing purged & signed closed_rooms updated
    await adminClient.forceCloseRoom('ZOMB99', '좀비 방 영구 정리', signFn);
    await new Promise((r) => setTimeout(r, 30));

    expect(hub.retained.has('sudam-3d-baduk-v1/lobby/rooms/ZOMB99')).toBe(false);
    expect(viewer.getOpenRooms().some((r) => r.roomCode === 'ZOMB99')).toBe(false);
    expect(admin.getOpenRooms().some((r) => r.roomCode === 'ZOMB99')).toBe(false);
    expect(admin.getClosedRooms().some((c) => c.roomCode === 'ZOMB99')).toBe(true);

    // Zombie heartbeat re-publishes retained ZOMB99 -> blocked for viewer, admin, and brand-new clients!
    zombieTransport.publish(
      'sudam-3d-baduk-v1/lobby/rooms/ZOMB99',
      { ...zombieRoom, updatedAt: Date.now() },
      { retain: true }
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(viewer.getOpenRooms().some((r) => r.roomCode === 'ZOMB99')).toBe(false);
    expect(admin.getOpenRooms().some((r) => r.roomCode === 'ZOMB99')).toBe(false);

    const freshClient = new OnlineMatchManager(
      makeFakeProfile('sd_fresh', '신규유저', 'acc_fresh'),
      new MockTransport(hub),
      makeBaseCallbacks(),
      { simulatedPublicIp: '203.0.113.30' }
    );
    await freshClient.startPresenceTracking();
    await freshClient.startWatchingLobby();
    await new Promise((r) => setTimeout(r, 30));
    expect(freshClient.getOpenRooms().some((r) => r.roomCode === 'ZOMB99')).toBe(false);

    // Admin reopens ZOMB99 -> fresh publish becomes visible again
    await adminClient.reopenClosedRoom('ZOMB99', signFn);
    await new Promise((r) => setTimeout(r, 30));
    expect(admin.getClosedRooms().some((c) => c.roomCode === 'ZOMB99')).toBe(false);

    zombieTransport.publish(
      'sudam-3d-baduk-v1/lobby/rooms/ZOMB99',
      { ...zombieRoom, updatedAt: Date.now() },
      { retain: true }
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(viewer.getOpenRooms().some((r) => r.roomCode === 'ZOMB99')).toBe(true);

    await viewer.stopWatchingLobby();
    await freshClient.stopWatchingLobby();
    viewer.stopPresenceTracking();
    freshClient.stopPresenceTracking();
    zombieTransport.disconnect();
    await viewer.cancelMatchmakingOrRoom();
    await freshClient.cancelMatchmakingOrRoom();
    await admin.cancelMatchmakingOrRoom();
    viewer.dispose();
    freshClient.dispose();
    admin.dispose();
  });

  it('clears host retained room listing immediately when opponent sends leave', async () => {
    const hub = new InMemoryBrokerHub();
    let createdRoom: RoomSummary | null = null;
    const host = new OnlineMatchManager(
      makeFakeProfile('sd_h_leave', '방장A', 'acc_h_leave'),
      new MockTransport(hub),
      makeBaseCallbacks({
        onWaitingRoomReady: (r) => {
          createdRoom = r;
        },
      }),
      { simulatedPublicIp: '203.0.113.40' }
    );
    const guest = new OnlineMatchManager(
      makeFakeProfile('sd_g_leave', '상대B', 'acc_g_leave'),
      new MockTransport(hub),
      makeBaseCallbacks(),
      { simulatedPublicIp: '203.0.113.41' }
    );

    await host.createRoom({
      title: '나가기 테스트 방',
      isPublic: true,
      gameType: 'baduk',
      boardSize: 19,
      ruleset: 'korean',
      handicap: 0,
      komi: 6.5,
      mainTimeSeconds: 600,
      byoyomiSeconds: 30,
      byoyomiPeriods: 3,
      hostColorPref: 'black',
    });
    const code = createdRoom!.roomCode;
    await guest.joinRoom(code);
    await new Promise((r) => setTimeout(r, 30));
    expect(hub.retained.has(`sudam-3d-baduk-v1/lobby/rooms/${code}`)).toBe(true);

    await guest.cancelMatchmakingOrRoom();
    await new Promise((r) => setTimeout(r, 40));
    expect(hub.retained.has(`sudam-3d-baduk-v1/lobby/rooms/${code}`)).toBe(false);

    await host.cancelMatchmakingOrRoom();
    host.dispose();
    guest.dispose();
  });
});
