import { AcousticStoneAudioEngine } from '../audio/AcousticStoneAudioEngine';
import { ProfileManager, generateDefaultNickname } from '../profile/ProfileManager';
import { exportToSgf, parseSgf } from '../rules/sgf';
import { BLACK, type BoardSize, type GameConfig } from '../rules/types';
import { SceneFacade } from '../scene/SceneFacade';
import { SettingsManager, resolveEffectiveUiLayout } from '../settings/SettingsManager';
import { UIShell } from '../ui/UIShell';
import '../types/electronApi';
import { AppStore, createInitialAppState } from './AppStore';
import { EventBus } from './EventBus';
import { GameSessionController } from './GameSessionController';
import { OnlineSessionController } from './OnlineSessionController';
import { SettingsController } from './SettingsController';
import { TutorialSessionController } from './TutorialSessionController';
import type { AppActions, AppEvents, AppKernel, CreateAppOptions } from './types';

function isValidBoardSize(size: number): size is BoardSize {
  return size === 9 || size === 13 || size === 15 || size === 19;
}

async function saveSgfDocument(
  game: GameSessionController,
  events: EventBus<AppEvents>
): Promise<void> {
  const engine = game.getEngine();
  const sgf = exportToSgf(engine);
  const name = `sudam-${engine.size}x${engine.size}-${new Date().toISOString().slice(0, 10)}.sgf`;
  if (window.electronAPI?.isElectron) {
    const res = await window.electronAPI.saveSgf(sgf, name);
    if (!res.canceled) events.emit('toast', { message: 'SGF 기보 파일이 저장되었습니다.' });
    return;
  }
  const blob = new Blob([sgf], { type: 'application/x-go-sgf;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
  events.emit('toast', { message: 'SGF 기보 파일 다운로드가 시작되었습니다.' });
}

async function openSgfDocument(
  game: GameSessionController,
  events: EventBus<AppEvents>
): Promise<void> {
  const loadText = (text: string) => {
    try {
      game.loadParsedSgf(parseSgf(text));
    } catch {
      events.emit('toast', { message: 'SGF 기보 파일을 해석할 수 없습니다.', isError: true });
    }
  };
  if (window.electronAPI?.isElectron) {
    const res = await window.electronAPI.openSgf();
    if (!res.canceled && res.content) loadText(res.content);
    return;
  }
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.sgf';
  input.onchange = async () => {
    const file = input.files?.[0];
    if (file) loadText(await file.text());
  };
  input.click();
}

async function toggleFullscreenMode(): Promise<void> {
  if (window.electronAPI?.isElectron) {
    await window.electronAPI.toggleFullscreen();
    return;
  }
  if (!document.fullscreenElement) await document.documentElement.requestFullscreen().catch(() => {});
  else await document.exitFullscreen().catch(() => {});
}

async function probeEngineStatus(store: AppStore): Promise<void> {
  const statusFn = typeof window !== 'undefined' ? window.electronAPI?.katagoStatus : undefined;
  if (!statusFn) {
    store.patchSlice('game', {
      engineStatus: { nativeAvailable: false, modelName: 'KataGo Web (b6c96)', loaded: true },
    });
    return;
  }
  try {
    const st = await statusFn();
    store.patchSlice('game', {
      engineStatus: {
        nativeAvailable: Boolean(st?.nativeAvailable),
        modelName: st?.modelName || 'KataGo Neural',
        loaded: true,
      },
    });
  } catch {
    store.patchSlice('game', {
      engineStatus: { nativeAvailable: false, modelName: 'KataGo Web (b6c96)', loaded: true },
    });
  }
}

/**
 * Pure v6.0 application composition root with ZERO import-time side effects
 * and ZERO admin imports or environment checks.
 */
export function createApp(options: CreateAppOptions = {}): AppKernel {
  const profile = new ProfileManager();
  const settingsMgr = new SettingsManager();
  const initialSettings = settingsMgr.get();
  const isElectron = typeof window !== 'undefined' && Boolean(window.electronAPI?.isElectron);

  const defaultConfig: GameConfig = {
    boardSize: 19, ruleset: 'korean', gameType: 'baduk', omokRuleset: 'renju',
    handicap: 0, komi: 6.5, superko: true, mode: 'ai', humanColor: BLACK,
    aiDifficulty: 3, mainTimeSeconds: 600, byoyomiSeconds: 30, byoyomiPeriods: 3,
    blackName: profile.getNickname(), whiteName: 'AI 중급 (Lv.3)',
  };

  const store = new AppStore(
    createInitialAppState({
      config: defaultConfig,
      settings: initialSettings,
      nickname: profile.getNickname(),
      clientId: profile.getClientId(),
      accountId: profile.getAccountId(),
      effectiveLayout: resolveEffectiveUiLayout(initialSettings.uiLayoutMode),
      isElectron,
    })
  );
  const events = new EventBus<AppEvents>();

  const audio = new AcousticStoneAudioEngine();
  audio.setVolume(initialSettings.soundVolume);
  audio.setMuted(initialSettings.soundMuted);

  const canvasRoot = document.getElementById('canvas-container');
  const uiRoot = document.getElementById('ui-root');
  if (!canvasRoot || !uiRoot) {
    throw new Error('Required root containers (#canvas-container, #ui-root) not found.');
  }

  let game!: GameSessionController;
  let online!: OnlineSessionController;
  let tutorial!: TutorialSessionController;

  const scene = new SceneFacade(
    canvasRoot,
    {
      onIntersectionHover: (x, y) => game.handleHover(x, y),
      onIntersectionClick: (x, y) => game.handleClick(x, y),
      onHoverLeave: () =>
        store.patchSlice('game', {
          coordStatus: game.getEngine().phase === 'scoring' ? '사석 클릭 지정' : '대기 중',
        }),
      isPointOccupied: (x, y) => game.getEngine().getStone(x, y) !== 0,
      isScoringPhase: () => game.getEngine().phase === 'scoring',
    },
    { boardSize: defaultConfig.boardSize, initialSettings, audio }
  );

  const settings = new SettingsController(settingsMgr, scene, audio, store, {
    onShowForbiddenChanged: () => game.refreshForbiddenOverlay(),
    onInputModeChanged: () => game.clearPendingMove(),
    onMoveNumbersChanged: (visible) => game.syncMoveNumbersOverlay(visible),
    getGameConfig: () => game.getEngine().config,
    isSpectating: () => online.isSpectating(),
  });

  game = new GameSessionController(defaultConfig, {
    store, events, scene, audio, settings,
    getOnline: () => online.getManager(),
    isSpectating: () => online.isSpectating(),
    requestOnlineUndo: (steps) => online.requestUndo(steps),
    cancelOnlineForLocal: () => online.cancelQuietly(),
    clearOnlineHUD: () => online.clearInGameHUD(),
    getTutorial: () => tutorial,
    getDefaultNickname: () => profile.getNickname(),
  });

  tutorial = new TutorialSessionController(store, events, scene, audio, {
    getEngine: () => game.getEngine(),
    setEngine: (eng) => game.setEngine(eng),
    createEngine: (cfg) => game.createEngine(cfg),
    getDeadStoneMask: () => game.getDeadStoneMask(),
    setDeadStoneMask: (m) => game.setDeadStoneMask(m),
    clearTransientGameState: () => game.clearTransientState(),
    applyMoveToScene: (x, y, c, cap, adj) => game.applyMoveToScene(x, y, c, cap, adj),
    refreshForbiddenOverlay: () => game.refreshForbiddenOverlay(),
    refreshScoringPreview: () => game.refreshScoringPreview(),
    pickPreferredCameraPreset: (cfg) => settings.applyCameraPreset(settings.pickPreferredCameraPreset(cfg)),
    syncGameUI: () => game.syncGameUI(),
    cancelOnlineForLocal: () => online.cancelQuietly(),
    startDefaultAIGame: () => game.startDefaultAIGame(),
  });

  online = new OnlineSessionController(profile, audio, store, events, {
    getGameConfig: () => game.getEngine().config,
    getGamePhase: () => game.getEngine().phase,
    getMoveCount: () => game.getEngine().history.length,
    startOnlineMatch: (cfg, _isSpec, stopClock) => game.startNewGame(cfg, true, stopClock),
    exitTutorialSilent: () => tutorial.exit(true),
    applyRemoteMove: (x, y, clk) => game.applyRemoteMove(x, y, clk),
    applyRemotePass: (c, clk) => game.applyRemotePass(c, clk),
    applyRemoteDeadToggle: (indices) => game.applyRemoteDeadToggle(indices),
    applyScoreAgreement: (indices) => game.applyScoreAgreement(indices),
    finalizeScoringFromRemote: () => game.finalizeScoringNow(),
    resumeFromScoringRemote: (c) => {
      game.resumeFromScoring(true);
      events.emit('toast', { message: `${c === BLACK ? '흑' : '백'} 대국자가 대국 재개를 요청하여 실전으로 복귀합니다.` });
    },
    applyRemoteResign: (c, msg) => game.applyRemoteResign(c, msg),
    applyRemoteTimeout: (c) => game.applyRemoteTimeout(c),
    performUndoSteps: (steps, clk) => { game.performUndoSteps(steps, clk); },
    getClockSnapshot: () => game.getClockSnapshot(),
    stopClock: () => game.stopClock(),
    buildSyncSnapshot: (code, mgr) => game.buildSyncSnapshot(code, mgr),
    applySyncSnapshot: (snap, force) => game.applySyncSnapshot(snap, force),
  }, options.adminPlugin);

  scene.setBoardSnapshotProvider(() => game.getLoupeSnapshot());

  const actions: AppActions = {
    startNewGame: (cfg) => { tutorial.exit(true); events.emit('gameStartedCloseModals'); store.patchSlice('ui', { hasGameStarted: true }); game.startNewGame(cfg, false); },
    pass: () => game.handleHumanPass(),
    undo: () => game.handleUndo(),
    resign: () => game.handleResign(),
    confirmPendingMove: () => game.confirmPendingMove(),
    cancelPendingMove: () => game.clearPendingMove(),
    nudgePendingMove: (dx, dy) => game.nudgePendingMove(dx, dy),
    requestAIHint: () => void game.handleRequestAIHint(),
    toggleMoveNumbers: () => game.toggleMoveNumbers(),
    toggleTerritoryHint: () => game.toggleTerritoryHint(),
    toggleCoordinates: () => settings.toggleCoordinates(),
    confirmScoring: () => game.confirmScoring(),
    resumeFromScoring: () => game.resumeFromScoring(false),
    enterReview: () => game.enterReviewMode(),
    scrubReviewMove: (idx) => game.scrubReviewMove(idx),
    saveSgf: () => void saveSgfDocument(game, events),
    openSgf: () => void openSgfDocument(game, events),
    setCameraPreset: (p) => settings.applyCameraPreset(p),
    stirBowls: () => { scene.stoneAnimator.stirBowl('black', 0.95, true); setTimeout(() => { if (!disposed) scene.stoneAnimator.stirBowl('white', 0.82, true); }, 190); },
    setVolume: (v, persist = true) => settings.setVolume(v, persist),
    toggleMute: () => settings.toggleMute(),
    updateSettings: (patch, opts) => settings.update(patch, opts),
    resetSettings: () => settings.resetDefaults(),
    toggleFullscreen: () => void toggleFullscreenMode(),
    refreshEngineStatus: () => void probeEngineStatus(store),
    saveNickname: (raw) => {
      const saved = profile.setNickname(raw);
      store.patchSlice('profile', { nickname: saved });
      const eng = game.getEngine();
      if (eng.config.mode === 'ai') {
        if (eng.config.humanColor === BLACK) eng.config.blackName = saved;
        else eng.config.whiteName = saved;
        game.syncGameUI();
      }
      return saved;
    },
    generateRandomNickname: () => generateDefaultNickname(),
    enterOnlineTab: () => online.enterOnlineTab(),
    refreshOpenRooms: () => online.refreshOpenRooms(),
    startQuickMatch: (pref, gt, omok) => online.startQuickMatch(pref, gt, omok),
    cancelOnlineWait: () => online.cancelWait(),
    createOnlineRoom: (opts) => online.createRoom(opts),
    joinOnlineRoom: (code, pw) => online.joinRoom(code, pw),
    spectateOnlineRoom: (code, pw) => online.spectateRoom(code, pw),
    getInviteUrl: () => online.getInviteUrl(),
    isOwnRoom: (room) => online.isOwnRoom(room),
    closeOwnRoom: (code) => online.closeOwnRoom(code),
    leaveOnlineMatch: () => online.leaveMatch(),
    sendOnlineChat: (text) => online.sendChat(text),
    requestOnlineRematch: () => online.requestRematch(),
    clearOnlinePrompt: () => online.clearOnlinePrompt(),
    clearPasswordPrompt: () => online.clearPasswordPrompt(),
    clearUnreadChat: () => store.patchSlice('chat', { unreadCount: 0 }),
    openTutorialModal: () => void tutorial.openModal(),
    startTutorialLesson: (id) => void tutorial.startLesson(id),
    toggleTutorialHint: () => tutorial.toggleHint(),
    retryTutorialStep: () => tutorial.loadCurrentStep(),
    tutorialNextStep: () => tutorial.advanceStep(),
    exitTutorial: () => tutorial.exit(false),
  };

  const ui = (options.uiFactory ?? ((opts) => new UIShell(opts)))({ root: uiRoot, store, events, actions });
  settings.applyCameraPreset(settings.pickPreferredCameraPreset(defaultConfig));
  game.syncGameUI();
  void probeEngineStatus(store);

  let disposed = false;
  const kernel: AppKernel = {
    store, events, actions,
    getOnlineManager: () => online.getManager(),
    whenOnlineReady: () => online.ensureManager(),
    showToast: (message, isError = false) => events.emit('toast', { message, isError }),
    clearOnlineInGameHUD: () => online.clearInGameHUD(),
    getProfile: () => profile,
    getSettingsManager: () => settingsMgr,
    isBoardSizeSupported: isValidBoardSize,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      options.adminPlugin?.onDispose?.();
      ui.dispose();
      online.dispose();
      tutorial.dispose();
      game.dispose();
      settings.dispose();
      scene.dispose();
      audio.dispose();
      store.dispose();
      events.clear();
    },
  };

  if (options.adminPlugin) {
    events.emit('closeSetup');
    void online.ensureManager();
    options.adminPlugin.onAttach?.(kernel);
  } else {
    if (!options.skipUrlInvite) online.checkUrlRoomInvite();
    if (!options.skipAutoPresence) online.schedulePresenceTracking();
  }

  return kernel;
}
