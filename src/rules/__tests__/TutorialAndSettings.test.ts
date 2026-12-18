import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ProfileManager,
  isValidAccountId,
  isValidClientId,
  sanitizeNickname,
} from '../../profile/ProfileManager';
import {
  SettingsManager,
  resolveEffectiveInputMode,
  resolveEffectiveUiLayout,
  type UserSettings,
} from '../../settings/SettingsManager';
import { TutorialController } from '../../tutorial/TutorialController';
import { TUTORIAL_LESSONS } from '../../tutorial/TutorialCurriculum';
import { GoEngine } from '../GoEngine';
import { GomokuEngine } from '../GomokuEngine';
import { BLACK, WHITE } from '../types';

function createMemoryStorage() {
  const map = new Map<string, string>();
  const setItemSpy = vi.fn((k: string, v: string) => {
    map.set(k, v);
  });
  const storage: Storage = {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (idx: number) => Array.from(map.keys())[idx] ?? null,
    removeItem: (k: string) => {
      map.delete(k);
    },
    setItem: setItemSpy,
  };
  return { storage, map, setItemSpy };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ProfileManager', () => {
  it('enforces strict ID regex accepting legacy hex/ts_rand while rejecting empty suffixes and MQTT wildcards', () => {
    expect(isValidAccountId('acc_0123456789abcdef')).toBe(true);
    expect(isValidAccountId('acc_m1abc2_xyz789')).toBe(true);
    expect(isValidClientId('sd_abcdef0123456789')).toBe(true);
    expect(isValidClientId('sd_m1abc2_xyz789')).toBe(true);

    for (const bad of ['', 'acc_', 'acc_1234', 'acc_abcd+1234', 'acc_abcd#1234', 'acc_abcd/1234', 'sd_abcd1234']) {
      expect(isValidAccountId(bad)).toBe(false);
    }
    for (const bad of ['', 'sd_', 'sd_1234', 'sd_abcd+1234', 'sd_abcd#1234', 'sd_abcd/1234', 'acc_abcd1234']) {
      expect(isValidClientId(bad)).toBe(false);
    }
  });

  it('sanitizes nicknames and preserves valid legacy IDs while replacing invalid stored IDs', () => {
    expect(sanitizeNickname('  <script>\u0007수담   명인>  ')).toBe('script수담 명인');
    expect(Array.from(sanitizeNickname('가나다라마바사아자차카타파하거너더')).length).toBe(14);

    const local = createMemoryStorage();
    const session = createMemoryStorage();
    local.map.set('sudam_account_id_v1', 'acc_0123456789abcdef');
    session.map.set('sudam_tab_client_id_v1', 'sd_bad+wildcard');
    vi.stubGlobal('window', { localStorage: local.storage, sessionStorage: session.storage });

    const pm = new ProfileManager();
    expect(pm.getAccountId()).toBe('acc_0123456789abcdef');
    expect(pm.getClientId()).not.toBe('sd_bad+wildcard');
    expect(isValidClientId(pm.getClientId())).toBe(true);

    const callsBefore = local.setItemSpy.mock.calls.length;
    pm.setNickname(pm.getNickname()); // no-op
    expect(local.setItemSpy.mock.calls.length).toBe(callsBefore);
  });
});

describe('SettingsManager', () => {
  it('applies mobile defaults, clamps brightness/volume, handles corrupted JSON, and diffs changedKeys', () => {
    const local = createMemoryStorage();
    local.map.set('sudam_user_settings_v1', '{invalid-json');
    vi.stubGlobal('window', {
      localStorage: local.storage,
      innerWidth: 390,
      matchMedia: () => ({ matches: true }),
    });
    vi.stubGlobal('navigator', { maxTouchPoints: 5 });

    const sm = new SettingsManager();
    const initial = sm.get();
    expect(initial.boardGrainIntensity).toBe('soft');
    expect(initial.gridLineContrast).toBe('high');
    expect(initial.visualQuality).toBe('high');
    expect(resolveEffectiveInputMode(initial.inputMode)).toBe('confirm');
    expect(resolveEffectiveUiLayout(initial.uiLayoutMode)).toBe('mobile');

    expect(sm.update({ lightingBrightness: 9.0 }).lightingBrightness).toBe(1.5);
    expect(sm.update({ lightingBrightness: 0.1 }).lightingBrightness).toBe(0.5);
    expect(sm.update({ soundVolume: 3.0 }).soundVolume).toBe(1);
    expect(sm.update({ soundVolume: -1.0 }).soundVolume).toBe(0);

    const receivedDiffs: Array<ReadonlyArray<keyof UserSettings>> = [];
    const throwingListener = () => {
      throw new Error('listener boom');
    };
    sm.subscribe(throwingListener);
    sm.subscribe((_s, changedKeys) => {
      receivedDiffs.push(changedKeys);
    });

    const writesBeforeNoop = local.setItemSpy.mock.calls.length;
    sm.update({ lightingBrightness: 0.5, soundVolume: 0 }); // exact same values -> no-op
    expect(local.setItemSpy.mock.calls.length).toBe(writesBeforeNoop);
    expect(receivedDiffs.length).toBe(0);

    sm.update({ soundMuted: true, soundVolume: 0.4, lightingBrightness: 0.5 });
    expect(receivedDiffs).toEqual([['soundVolume', 'soundMuted']]);
    expect(local.setItemSpy.mock.calls.length).toBe(writesBeforeNoop + 1);
  });
});

describe('TutorialController', () => {
  it('guards all 4 evaluators with awaitNextStep (double-click Lesson 8 safe) and supports resetProgress', () => {
    const local = createMemoryStorage();
    local.map.set('sudam_tutorial_progress_v1', JSON.stringify(['lesson-1-liberties', 'unknown-fake-id']));
    vi.stubGlobal('window', { localStorage: local.storage });

    expect(TUTORIAL_LESSONS.length).toBe(9);
    const ctrl = new TutorialController();
    expect(ctrl.getCompletedLessonIds().has('lesson-1-liberties')).toBe(true);
    expect(ctrl.getCompletedLessonIds().has('unknown-fake-id')).toBe(false);

    // 1) move evaluator double-click guard (Lesson 5 step 1 has opponentReply)
    ctrl.startLesson('lesson-5-ko');
    const moveOk = ctrl.evaluateMoveAttempt(3, 4);
    expect(moveOk.accepted).toBe(true);
    expect(ctrl.getPendingOpponentReply()).toEqual({ x: 7, y: 1, color: WHITE });
    const moveDup = ctrl.evaluateMoveAttempt(3, 4);
    expect(moveDup.accepted).toBe(false);
    expect(ctrl.consumePendingOpponentReply()).toEqual({ x: 7, y: 1, color: WHITE });
    expect(ctrl.getPendingOpponentReply()).toBeNull();

    // 2) pass, mark_dead, confirm_score evaluators double-click guard (Lesson 8)
    ctrl.startLesson('lesson-8-scoring');
    expect(ctrl.evaluatePassAttempt().accepted).toBe(true);
    expect(ctrl.evaluatePassAttempt().accepted).toBe(false); // double-click blocked

    expect(ctrl.advanceToNextStep().hasNextStep).toBe(true);
    // Hint overlaps initialHighlights at (1,4,'target') -> deduplicated
    ctrl.setShowingHint(true);
    const highlights = ctrl.getActiveHighlights();
    const targetHits = highlights.filter((h) => h.x === 1 && h.y === 4 && h.kind === 'target');
    expect(targetHits.length).toBe(1);

    expect(ctrl.evaluateDeadStoneAttempt(1, 4).accepted).toBe(true);
    expect(ctrl.evaluateDeadStoneAttempt(1, 4).accepted).toBe(false); // double-click blocked

    expect(ctrl.advanceToNextStep().hasNextStep).toBe(true);
    expect(ctrl.evaluateConfirmScoreAttempt().accepted).toBe(true);
    expect(ctrl.evaluateConfirmScoreAttempt().accepted).toBe(false); // double-click blocked
    expect(ctrl.getCompletedLessonIds().has('lesson-8-scoring')).toBe(true);

    ctrl.resetProgress();
    expect(ctrl.getCompletedLessonIds().size).toBe(0);
    expect(local.map.get('sudam_tutorial_progress_v1')).toBeUndefined();
  });

  it('applyStepToEngine sets up Lesson 8 scoring deadStoneMask and Lesson 9 Omok Renju board accurately', () => {
    const local = createMemoryStorage();
    vi.stubGlobal('window', { localStorage: local.storage });
    const ctrl = new TutorialController();

    // Lesson 8 step 2 -> scoring phase, dead stone at (1,4) ready to toggle
    const l8 = ctrl.startLesson('lesson-8-scoring')!;
    const goEngine = new GoEngine(ctrl.buildGameConfigForLesson(l8));
    const appliedL8S3 = ctrl.applyStepToEngine(goEngine, 2);
    expect(appliedL8S3.applied).toBe(true);
    expect(goEngine.phase).toBe('scoring');
    expect(appliedL8S3.deadStoneMask[4 * 9 + 1]).toBe(1);

    // Lesson 9 -> Omok Renju setup with (2,10) forbidden 3-3 and (7,7) legal 4-3
    const l9 = ctrl.startLesson('lesson-9-omok-renju')!;
    const omokEngine = new GomokuEngine(ctrl.buildGameConfigForLesson(l9));
    const appliedL9 = ctrl.applyStepToEngine(omokEngine, 0);
    expect(appliedL9.applied).toBe(true);
    expect(omokEngine.currentTurn).toBe(BLACK);
    expect(omokEngine.canPlay(2, 10, BLACK)).toBe(false);
    expect(omokEngine.canPlay(7, 7, BLACK)).toBe(true);
  });
});
