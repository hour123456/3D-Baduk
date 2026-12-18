import { describe, expect, it } from 'vitest';
import { BLACK, GameConfig } from '../../rules/types';
import { SettingsManager } from '../../settings/SettingsManager';
import { BowlPhysicsParticle, StonePhysicsWorld } from '../../scene/StonePhysicsWorld';
import { OnlineMatchManager } from '../OnlineMatchManager';
import { OnlineRoleInfo, PresenceStats, RoomSummary, SyncSnapshotPayload } from '../types';
import {
  InMemoryBrokerHub,
  MockTransport,
  makeBaseCallbacks,
  makeFakeProfile,
} from './mockBroker';

describe('v3 Features: Touch-Only Bowl Physics, Settings, Private Rooms, Spectate, Chat Isolation & Presence', () => {
  it('keeps settled bowl stone particles motionless and settles perturbed bowl stones quickly', () => {
    const world = new StonePhysicsWorld();
    const stoneR = 0.085;
    const minSpacing = stoneR * 2.1;
    const particles: BowlPhysicsParticle[] = [
      {
        x: -minSpacing,
        y: 0.04,
        z: 0,
        restX: -minSpacing,
        restY: 0.04,
        restZ: 0,
        vx: 0,
        vy: 0,
        vz: 0,
        rotX: 0.1,
        rotY: 0,
        rotZ: -0.05,
        restRotX: 0.1,
        restRotZ: -0.05,
        angVx: 0,
        angVz: 0,
      },
      {
        x: minSpacing,
        y: 0.04,
        z: 0,
        restX: minSpacing,
        restY: 0.04,
        restZ: 0,
        vx: 0,
        vy: 0,
        vz: 0,
        rotX: -0.1,
        rotY: 0,
        rotZ: 0.08,
        restRotX: -0.1,
        restRotZ: 0.08,
        angVx: 0,
        angVz: 0,
      },
    ];

    // Resting well-spaced particles stay motionless and return inactive when stepped
    for (let i = 0; i < 10; i++) {
      expect(world.stepContainerStones(particles, 0.016, 0.56, stoneR, 0.06)).toBe(false);
    }
    expect(Math.hypot(particles[0].vx, particles[0].vy, particles[0].vz)).toBeLessThan(1e-6);

    // Perturbed particles rattle and damp smoothly toward rest pose
    particles[0].vx = 0.45;
    particles[0].vy = 0.35;
    particles[0].angVx = 4.2;
    for (let i = 0; i < 160; i++) {
      world.stepContainerStones(particles, 0.016, 0.56, stoneR, 0.06);
    }
    const residualSpeed = Math.hypot(particles[0].vx, particles[0].vy, particles[0].vz);
    expect(residualSpeed).toBeLessThan(0.015);
    expect(Math.abs(particles[0].rotX - particles[0].restRotX)).toBeLessThan(0.05);
  });

  it('nudges board stones directionally without recoil and settles within 0.02', () => {
    const world = new StonePhysicsWorld({}, 0x1234abcd);
    world.setMotionStyle('instant');
    const stone = world.spawnPlacementBody({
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
    expect(stone.angVz).toBe(0);
    expect(world.nudgeStone(stone, 1, 0, 1.0)).toBe(true);
    expect(stone.vx).toBeGreaterThan(0.2);
    expect(Math.abs(stone.vz)).toBeLessThan(1e-6);

    const prevX = stone.x;
    world.stepBoardStones([stone], 1 / 60);
    expect(stone.x).toBeGreaterThan(prevX);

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

  it('maintains 60Hz vs 120Hz frame-rate-independent damping and O(1) awakeCount===0 idle early-out', () => {
    const createScenario = () => {
      const world = new StonePhysicsWorld({}, 0x5d19b307);
      world.setMotionStyle('instant');
      const boardStone = world.spawnPlacementBody({
        key: '4,4',
        color: BLACK,
        targetX: 0,
        targetZ: 0,
        bowlX: 2,
        bowlY: 0.4,
        bowlZ: 1,
        radius: 0.2,
        halfHeight: 0.09,
        jitterX: 0,
        jitterZ: 0,
        boardSurfaceY: 0,
      });
      world.nudgeStone(boardStone, 0.8, -0.6, 1.0);
      const bowlStone: BowlPhysicsParticle = {
        x: 0.08,
        y: 0.06,
        z: -0.05,
        restX: 0,
        restY: 0.04,
        restZ: 0,
        vx: 0.42,
        vy: 0.25,
        vz: -0.28,
        rotX: 0.12,
        rotY: 0,
        rotZ: -0.09,
        restRotX: 0,
        restRotZ: 0,
        angVx: 2.5,
        angVz: -1.8,
      };
      return { world, boardStone, bowlStone };
    };

    const s60 = createScenario();
    const s120 = createScenario();

    // Step 0.25s mid-damping at 60Hz (15 frames) vs 120Hz (30 frames)
    for (let i = 0; i < 15; i++) {
      s60.world.stepBoardStones([s60.boardStone], 1 / 60);
      s60.world.stepContainerStones([s60.bowlStone], 1 / 60, 0.45, 0.09, 0.05);
    }
    for (let i = 0; i < 30; i++) {
      s120.world.stepBoardStones([s120.boardStone], 1 / 120);
      s120.world.stepContainerStones([s120.bowlStone], 1 / 120, 0.45, 0.09, 0.05);
    }

    // Both fixed-1/240s worlds track the exact same damped trajectory
    expect(Math.abs(s60.boardStone.x - s120.boardStone.x)).toBeLessThan(0.005);
    expect(Math.abs(s60.boardStone.z - s120.boardStone.z)).toBeLessThan(0.005);
    expect(Math.abs(s60.boardStone.vx - s120.boardStone.vx)).toBeLessThan(0.01);
    expect(Math.abs(s60.boardStone.vz - s120.boardStone.vz)).toBeLessThan(0.01);
    expect(Math.abs(s60.bowlStone.x - s120.bowlStone.x)).toBeLessThan(0.005);
    expect(Math.abs(s60.bowlStone.z - s120.bowlStone.z)).toBeLessThan(0.005);
    expect(Math.abs(s60.bowlStone.vx - s120.bowlStone.vx)).toBeLessThan(0.01);
    expect(Math.abs(s60.bowlStone.rotX - s120.bowlStone.rotX)).toBeLessThan(0.01);

    // Step until board stone sleeps completely (awakeCount === 0)
    for (let i = 0; i < 180; i++) {
      s60.world.stepBoardStones([s60.boardStone], 1 / 60);
    }
    expect(s60.world.getAwakeCount()).toBe(0);
    expect(s60.world.stepBoardStones([s60.boardStone], 1 / 60)).toBe(0);

    // Confirm O(1) idle early-out: direct un-flagged mutation is skipped while awakeCount === 0
    s60.boardStone.vx = 0.5;
    expect(s60.world.stepBoardStones([s60.boardStone], 1 / 60)).toBe(0);
    expect(s60.boardStone.x).toBe(s60.boardStone.restX);

    // nudgeStone() marks body moved + dirty, waking the solver and resuming integration
    s60.boardStone.vx = 0;
    expect(s60.world.nudgeStone(s60.boardStone, 1, 0, 1.0)).toBe(true);
    expect(s60.world.stepBoardStones([s60.boardStone], 1 / 60)).toBeGreaterThan(0);
    expect(s60.boardStone.x).toBeGreaterThan(s60.boardStone.restX);
  });

  it('persists and resets visualQuality, bloomEnabled and ornateFinishEnabled in SettingsManager', () => {
    const sm = new SettingsManager();
    const initial = sm.get();
    expect(['ultra', 'high', 'standard']).toContain(initial.visualQuality);
    expect(typeof initial.bloomEnabled).toBe('boolean');
    expect(typeof initial.ornateFinishEnabled).toBe('boolean');

    const updated = sm.update({
      visualQuality: 'standard',
      bloomEnabled: false,
      ornateFinishEnabled: false,
    });
    expect(updated.visualQuality).toBe('standard');
    expect(updated.bloomEnabled).toBe(false);
    expect(updated.ornateFinishEnabled).toBe(false);

    const reset = sm.resetDefaults();
    expect(reset.bloomEnabled).toBe(true);
    expect(reset.ornateFinishEnabled).toBe(true);
  });

  it('lists both public and password-protected private rooms, enforces private passwords, and streams live spectating', async () => {
    const hub = new InMemoryBrokerHub();
    let lobbyRooms: RoomSummary[] = [];
    let hostMatch: { cfg: GameConfig; role: OnlineRoleInfo } | null = null;
    let guestMatch: { cfg: GameConfig; role: OnlineRoleInfo } | null = null;
    let passwordRequiredAction: { action: 'join' | 'spectate'; roomCode: string } | null = null;
    let passwordRejectedReason = '';
    let spectateStarted: { cfg: GameConfig; snap: SyncSnapshotPayload | null; count: number } | null = null;
    let hostSpectatorCount = 0;
    const spectatorMoves: Array<{ x: number; y: number }> = [];

    const host: OnlineMatchManager = new OnlineMatchManager(
      makeFakeProfile('sd_host_priv', '비공개방장'),
      new MockTransport(hub),
      makeBaseCallbacks({
        onMatchStart: (cfg, role) => {
          hostMatch = { cfg, role };
        },
        onSpectatorCountUpdated: (c) => {
          hostSpectatorCount = c;
        },
        onSyncRequested: (): SyncSnapshotPayload | null => ({
          roomCode: host.getActiveRoomCode() || '',
          moves: [{ color: BLACK, coord: { x: 3, y: 3 } }],
          phase: 'playing',
          deadIndices: [],
          scoreAgreement: { blackAgreed: false, whiteAgreed: false },
          clock: {
            black: { mainTimeLeft: 600, byoyomiPeriodsLeft: 3, byoyomiTimeLeft: 30, inByoyomi: false },
            white: { mainTimeLeft: 600, byoyomiPeriodsLeft: 3, byoyomiTimeLeft: 30, inByoyomi: false },
          },
        }),
      })
    );

    const guest = new OnlineMatchManager(
      makeFakeProfile('sd_guest_priv', '도전자'),
      new MockTransport(hub),
      makeBaseCallbacks({
        onOpenRoomsUpdated: (rooms) => {
          lobbyRooms = rooms;
        },
        onMatchStart: (cfg, role) => {
          guestMatch = { cfg, role };
        },
        onRoomPasswordRequired: (action, roomCode) => {
          passwordRequiredAction = { action, roomCode };
        },
        onRoomPasswordRejected: (_action, _roomCode, reason) => {
          passwordRejectedReason = reason;
        },
      })
    );

    const spectator = new OnlineMatchManager(
      makeFakeProfile('sd_spec_priv', '관전명인'),
      new MockTransport(hub),
      makeBaseCallbacks({
        onSpectateStart: (cfg, _init, snapshot, count) => {
          spectateStarted = { cfg, snap: snapshot, count };
        },
        onRemoteMove: (p) => {
          spectatorMoves.push({ x: p.x, y: p.y });
        },
        onRoomPasswordRequired: (action, roomCode) => {
          passwordRequiredAction = { action, roomCode };
        },
        onRoomPasswordRejected: (_action, _roomCode, reason) => {
          passwordRejectedReason = reason;
        },
      })
    );

    // Private room creation without password must fail
    await expect(
      host.createRoom({
        title: '사설 수담실',
        isPublic: false,
        password: '   ',
        boardSize: 19,
        ruleset: 'korean',
        handicap: 0,
        komi: 6.5,
        mainTimeSeconds: 600,
        byoyomiSeconds: 30,
        byoyomiPeriods: 3,
        hostColorPref: 'black',
      })
    ).rejects.toThrow();

    const privateRoom = await host.createRoom({
      title: '고수 비공개방',
      isPublic: false,
      password: '7788',
      boardSize: 19,
      ruleset: 'korean',
      handicap: 0,
      komi: 6.5,
      mainTimeSeconds: 600,
      byoyomiSeconds: 30,
      byoyomiPeriods: 3,
      hostColorPref: 'black',
    });

    await guest.startWatchingLobby();
    await new Promise((r) => setTimeout(r, 20));
    expect(lobbyRooms.length).toBe(1);
    expect(lobbyRooms[0].roomCode).toBe(privateRoom.roomCode);
    expect(lobbyRooms[0].hasPassword).toBe(true);
    expect(lobbyRooms[0].isPublic).toBe(false);
    expect((lobbyRooms[0] as unknown as Record<string, unknown>).password).toBeUndefined();

    // Missing password prompts client instead of silent fail
    await guest.joinRoom(privateRoom.roomCode);
    await new Promise((r) => setTimeout(r, 20));
    expect(passwordRequiredAction).toEqual({ action: 'join', roomCode: privateRoom.roomCode });

    // Wrong password rejected
    await guest.joinRoom(privateRoom.roomCode, '0000');
    await new Promise((r) => setTimeout(r, 20));
    expect(passwordRejectedReason).toContain('비밀번호');
    expect(guestMatch).toBeNull();

    // Correct password enters room & keeps room listed as live in_game
    await guest.joinRoom(privateRoom.roomCode, '7788');
    await new Promise((r) => setTimeout(r, 30));
    expect(hostMatch).not.toBeNull();
    expect(guestMatch).not.toBeNull();
    expect(lobbyRooms.length).toBe(1);
    expect(lobbyRooms[0].status).toBe('in_game');

    // Spectator wrong password -> rejected, correct password -> spectate starts
    passwordRejectedReason = '';
    await spectator.spectateRoom(privateRoom.roomCode, 'wrong');
    await new Promise((r) => setTimeout(r, 20));
    expect(passwordRejectedReason).toContain('비밀번호');
    expect(spectateStarted).toBeNull();

    await spectator.spectateRoom(privateRoom.roomCode, '7788');
    await new Promise((r) => setTimeout(r, 30));
    expect(spectateStarted).not.toBeNull();
    expect(spectateStarted!.count).toBe(1);
    expect(spectateStarted!.snap?.moves.length).toBe(1);
    expect(hostSpectatorCount).toBe(1);

    // Live moves propagate to spectator, while spectator cannot send player moves or player chat
    host.sendMove(15, 3, BLACK, 2);
    expect(spectatorMoves).toEqual([{ x: 15, y: 3 }]);
    expect(spectator.sendPlayerChat('관전자가 대국자 방해')).toBe(false);

    await spectator.cancelMatchmakingOrRoom();
    await new Promise((r) => setTimeout(r, 20));
    expect(hostSpectatorCount).toBe(0);

    await host.cancelMatchmakingOrRoom();
    await guest.cancelMatchmakingOrRoom();
    spectator.dispose();
    host.dispose();
    guest.dispose();
  });

  it('strictly isolates player chat from spectators and spectator chat from match players', async () => {
    const hub = new InMemoryBrokerHub();
    const hostPlayerMsgs: string[] = [];
    const hostSpecMsgs: string[] = [];
    const guestPlayerMsgs: string[] = [];
    const guestSpecMsgs: string[] = [];
    const spec1PlayerMsgs: string[] = [];
    const spec1SpecMsgs: string[] = [];
    const spec2PlayerMsgs: string[] = [];
    const spec2SpecMsgs: string[] = [];

    const host = new OnlineMatchManager(
      makeFakeProfile('sd_p1', '흑기사'),
      new MockTransport(hub),
      makeBaseCallbacks({
        onRemotePlayerChat: (_n, _c, t) => hostPlayerMsgs.push(t),
        onRemoteChat: (_n, _c, t) => {
          void t;
        },
        onRemoteSpectatorChat: (_n, _id, t) => hostSpecMsgs.push(t),
      })
    );
    const guest = new OnlineMatchManager(
      makeFakeProfile('sd_p2', '백선생'),
      new MockTransport(hub),
      makeBaseCallbacks({
        onRemotePlayerChat: (_n, _c, t) => guestPlayerMsgs.push(t),
        onRemoteSpectatorChat: (_n, _id, t) => guestSpecMsgs.push(t),
      })
    );
    const spec1 = new OnlineMatchManager(
      makeFakeProfile('sd_s1', '관전1'),
      new MockTransport(hub),
      makeBaseCallbacks({
        onRemotePlayerChat: (_n, _c, t) => spec1PlayerMsgs.push(t),
        onRemoteSpectatorChat: (_n, _id, t) => spec1SpecMsgs.push(t),
      })
    );
    const spec2 = new OnlineMatchManager(
      makeFakeProfile('sd_s2', '관전2'),
      new MockTransport(hub),
      makeBaseCallbacks({
        onRemotePlayerChat: (_n, _c, t) => spec2PlayerMsgs.push(t),
        onRemoteSpectatorChat: (_n, _id, t) => spec2SpecMsgs.push(t),
      })
    );

    const room = await host.createRoom({
      title: '채팅 격리 테스트',
      isPublic: true,
      boardSize: 19,
      ruleset: 'korean',
      handicap: 0,
      komi: 6.5,
      mainTimeSeconds: 600,
      byoyomiSeconds: 30,
      byoyomiPeriods: 3,
      hostColorPref: 'black',
    });

    await guest.joinRoom(room.roomCode);
    await new Promise((r) => setTimeout(r, 25));

    await spec1.spectateRoom(room.roomCode);
    await spec2.spectateRoom(room.roomCode);
    await new Promise((r) => setTimeout(r, 30));

    // Player -> Player chat: delivered to opponent, NEVER to spectators
    expect(host.sendPlayerChat('잘 부탁합니다 (대국자 비밀)')).toBe(true);
    expect(guest.sendPlayerChat('화이팅입니다! (백 답장)')).toBe(true);
    expect(host.sendSpectatorChat('선수 사칭 관전채팅')).toBe(false);

    // Spectator -> Spectator chat: delivered to fellow spectators, NEVER to players
    expect(spec1.sendSpectatorChat('흑 포석이 좋네요 (관전)')).toBe(true);
    expect(spec2.sendSpectatorChat('동의합니다! (관전2)')).toBe(true);

    await new Promise((r) => setTimeout(r, 20));

    expect(guestPlayerMsgs).toEqual(['잘 부탁합니다 (대국자 비밀)']);
    expect(hostPlayerMsgs).toEqual(['화이팅입니다! (백 답장)']);
    expect(spec1PlayerMsgs).toEqual([]);
    expect(spec2PlayerMsgs).toEqual([]);

    expect(spec2SpecMsgs).toEqual(['흑 포석이 좋네요 (관전)']);
    expect(spec1SpecMsgs).toEqual(['동의합니다! (관전2)']);
    expect(hostSpecMsgs).toEqual([]);
    expect(guestSpecMsgs).toEqual([]);

    await spec1.cancelMatchmakingOrRoom();
    await spec2.cancelMatchmakingOrRoom();
    await host.cancelMatchmakingOrRoom();
    await guest.cancelMatchmakingOrRoom();
    spec1.dispose();
    spec2.dispose();
    host.dispose();
    guest.dispose();
  });

  it('tracks live web concurrent users accurately across multiple sessions', async () => {
    const hub = new InMemoryBrokerHub();
    let latestStatsA: PresenceStats = { onlineUsers: 0, inGameUsers: 0, spectatingUsers: 0 };

    const clientA = new OnlineMatchManager(
      makeFakeProfile('sd_web_a', '접속자A'),
      new MockTransport(hub),
      makeBaseCallbacks({
        onPresenceUpdated: (s) => {
          latestStatsA = s;
        },
      })
    );
    const clientB = new OnlineMatchManager(
      makeFakeProfile('sd_web_b', '접속자B'),
      new MockTransport(hub),
      makeBaseCallbacks()
    );
    const clientC = new OnlineMatchManager(
      makeFakeProfile('sd_web_c', '접속자C'),
      new MockTransport(hub),
      makeBaseCallbacks()
    );

    await clientA.startPresenceTracking();
    expect(latestStatsA.onlineUsers).toBe(1);

    await clientB.startPresenceTracking();
    await clientC.startPresenceTracking();
    await new Promise((r) => setTimeout(r, 25));

    expect(clientA.getPresenceStats().onlineUsers).toBe(3);
    expect(clientB.getPresenceStats().onlineUsers).toBe(3);

    clientC.stopPresenceTracking();
    await new Promise((r) => setTimeout(r, 20));
    expect(clientA.getPresenceStats().onlineUsers).toBe(2);

    clientA.stopPresenceTracking();
    clientB.stopPresenceTracking();
    clientA.dispose();
    clientB.dispose();
    clientC.dispose();
  });
});
