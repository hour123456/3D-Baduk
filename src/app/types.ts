import type {
  BoardSize,
  GameConfig,
  GamePhase,
  GameResult,
  GameType,
  OmokRulesetType,
  PlayerColor,
  ScoreBreakdown,
} from '../rules/types';
import type { UrgentCountdownState } from '../rules/clock';
import type { UserSettings } from '../settings/SettingsManager';
import type { ProfileManager } from '../profile/ProfileManager';
import type { SettingsManager } from '../settings/SettingsManager';
import type { CameraPreset } from '../scene/types';
import type { TutorialLesson, TutorialStep } from '../tutorial/TutorialCurriculum';
import type { OnlineMatchManager } from '../online/OnlineMatchManager';
import type {
  AdminBanEntry,
  CreateRoomOptions,
  OnlineAdminPort,
  OnlineMatchCallbacks,
  OnlineScoreAgreementState,
  OnlineSessionPhase,
  OnlineSessionRole,
  OnlineTransport,
  OnlineTransportStatus,
  PresenceStats,
  QuickMatchSizePref,
  RoomSummary,
} from '../online/types';
import type { AppStore } from './AppStore';
import type { EventBus } from './EventBus';

export const MAX_CHAT_MESSAGES = 200;

export interface ChatEntry {
  id: number;
  channel: 'player' | 'spectator';
  senderName: string;
  text: string;
  isSelf: boolean;
  colorLabel: string;
  timestamp: number;
}

export interface ChatBubblePayload {
  color: PlayerColor;
  senderName: string;
  text: string;
}

export interface OnlinePromptState {
  message: string;
  onAccept: () => void;
  onDecline: () => void;
}

export interface PasswordPromptState {
  action: 'join' | 'spectate';
  roomCode: string;
  title?: string;
  error?: string;
}

export interface EngineStatusState {
  nativeAvailable: boolean;
  modelName: string;
  loaded: boolean;
}

export interface GameSlice {
  config: GameConfig;
  phase: GamePhase;
  currentTurn: PlayerColor;
  captures: { black: number; white: number };
  moveCount: number;
  aiThinking: boolean;
  hintThinking: boolean;
  coordStatus: string;
  pendingMove: { label: string; subLabel: string } | null;
  scoring: {
    active: boolean;
    breakdown: ScoreBreakdown | null;
    onlineAgreement: OnlineScoreAgreementState | null;
    humanColor: PlayerColor | null;
  };
  review: {
    active: boolean;
    currentMove: number;
    totalMoves: number;
    blackWinrates: ReadonlyArray<number | undefined>;
  };
  lastResult: GameResult | null;
  showMoveNumbers: boolean;
  showTerritoryHint: boolean;
  clocks: {
    blackText: string;
    whiteText: string;
    blackUrgent: boolean;
    whiteUrgent: boolean;
  };
  urgentCountdown: UrgentCountdownState;
  activeCameraPreset: CameraPreset;
  engineStatus: EngineStatusState;
}

export interface ProfileSlice {
  nickname: string;
  clientId: string;
  accountId: string;
}

export interface OnlineSlice {
  transportStatus: OnlineTransportStatus;
  brokerLabel: string;
  phase: OnlineSessionPhase;
  sessionRole: OnlineSessionRole;
  roomCode: string | null;
  myColor: PlayerColor | null;
  opponentName: string | null;
  pingMs: number | null;
  spectatorCount: number;
  openRooms: ReadonlyArray<RoomSummary>;
  waitingRoom: { room: RoomSummary; isPublic: boolean } | null;
  presence: PresenceStats;
  isElectron: boolean;
  pendingUndo: boolean;
  rematchPending: boolean;
}

export interface ChatSlice {
  messages: ReadonlyArray<ChatEntry>;
  unreadCount: number;
  latestBubble: (ChatBubblePayload & { seq: number }) | null;
}

export interface TutorialSlice {
  active: boolean;
  lessons: ReadonlyArray<TutorialLesson>;
  completedIds: ReadonlyArray<string>;
  currentLesson: TutorialLesson | null;
  currentStep: TutorialStep | null;
  stepIndex: number;
  totalSteps: number;
  feedback: string | null;
  isErrorFeedback: boolean;
  hintVisible: boolean;
  awaitingNext: boolean;
  isFinalStep: boolean;
}

export interface UISlice {
  effectiveLayout: 'desktop' | 'mobile';
  hasGameStarted: boolean;
  onlinePrompt: OnlinePromptState | null;
  passwordPrompt: (PasswordPromptState & { seq: number }) | null;
  banNotice: AdminBanEntry | null;
}

export interface AppState {
  game: GameSlice;
  settings: UserSettings;
  profile: ProfileSlice;
  online: OnlineSlice;
  chat: ChatSlice;
  tutorial: TutorialSlice;
  ui: UISlice;
}

export interface AppEvents {
  toast: { message: string; isError?: boolean };
  openSetup: { onlineTab?: boolean; joinCode?: string };
  closeSetup: undefined;
  openTutorialModal: undefined;
  closeTutorialModal: undefined;
  showResultModal: { result: GameResult; config: GameConfig; sessionRole: OnlineSessionRole };
  closeResultModal: undefined;
  gameStartedCloseModals: undefined;
  resetRematchButton: undefined;
  setRematchPending: undefined;
  showBanNotice: AdminBanEntry;
  chatMessage: ChatEntry;
  chatBubble: ChatBubblePayload;
  onlinePrompt: OnlinePromptState | null;
  passwordPrompt: PasswordPromptState | null;
}

export interface UpdateSettingsOptions {
  persist?: boolean;
}

export interface AppActions {
  // Game actions
  startNewGame(cfg: GameConfig): void;
  pass(): void;
  undo(): void;
  resign(): void;
  confirmPendingMove(): void;
  cancelPendingMove(): void;
  nudgePendingMove(dx: number, dy: number): void;
  requestAIHint(): void;
  toggleMoveNumbers(): boolean;
  toggleTerritoryHint(): boolean;
  toggleCoordinates(): boolean;
  confirmScoring(): void;
  resumeFromScoring(): void;
  enterReview(): void;
  scrubReviewMove(moveIdx: number): void;
  saveSgf(): void;
  openSgf(): void;

  // Scene / audio / settings / window
  setCameraPreset(preset: CameraPreset): void;
  stirBowls(): void;
  setVolume(volume: number, persist?: boolean): void;
  toggleMute(): boolean;
  updateSettings(patch: Partial<UserSettings>, options?: UpdateSettingsOptions): UserSettings;
  resetSettings(): UserSettings;
  toggleFullscreen(): void;
  refreshEngineStatus(): void;

  // Profile
  saveNickname(raw: string): string;
  generateRandomNickname(): string;

  // Online
  enterOnlineTab(): void;
  refreshOpenRooms(): void;
  startQuickMatch(prefSize: QuickMatchSizePref, gameType: GameType, omokRuleset: OmokRulesetType): void;
  cancelOnlineWait(): void;
  createOnlineRoom(options: CreateRoomOptions): void;
  joinOnlineRoom(code: string, password?: string): void;
  spectateOnlineRoom(code: string, password?: string): void;
  getInviteUrl(): string;
  isOwnRoom(room: RoomSummary): boolean;
  closeOwnRoom(roomCode: string): void;
  leaveOnlineMatch(): void;
  sendOnlineChat(text: string): void;
  requestOnlineRematch(): void;
  clearOnlinePrompt(): void;
  clearPasswordPrompt(): void;
  clearUnreadChat(): void;

  // Tutorial
  openTutorialModal(): void;
  startTutorialLesson(lessonId: string): void;
  toggleTutorialHint(): void;
  retryTutorialStep(): void;
  tutorialNextStep(): void;
  exitTutorial(): void;
}

export interface UIShellPort {
  dispose(): void;
}

export interface UIShellOptions {
  root: HTMLElement;
  store: AppStore;
  events: EventBus<AppEvents>;
  actions: AppActions;
}

export interface AdminPluginHooks {
  onStatusChange?: OnlineMatchCallbacks['onStatusChange'];
  onPhaseChange?: OnlineMatchCallbacks['onPhaseChange'];
  onOpenRoomsUpdated?: OnlineMatchCallbacks['onOpenRoomsUpdated'];
  onPresenceUpdated?: OnlineMatchCallbacks['onPresenceUpdated'];
  onLiveUsersChanged?: OnlineMatchCallbacks['onLiveUsersChanged'];
  onBanRegistryChanged?: OnlineMatchCallbacks['onBanRegistryChanged'];
  onClosedRoomsChanged?: OnlineMatchCallbacks['onClosedRoomsChanged'];
  onAdminMonitorChat?: OnlineMatchCallbacks['onAdminMonitorChat'];
  onAdminStealthJoined?: OnlineMatchCallbacks['onAdminStealthJoined'];
  onSpectateStart?: OnlineMatchCallbacks['onSpectateStart'];
  onOpponentLeft?: OnlineMatchCallbacks['onOpponentLeft'];
  onError?: OnlineMatchCallbacks['onError'];
}

export interface AdminAppFacade {
  readonly store: AppStore;
  readonly events: EventBus<AppEvents>;
  getOnlineManager(): OnlineMatchManager | null;
  whenOnlineReady(): Promise<OnlineMatchManager>;
  showToast(message: string, isError?: boolean): void;
  clearOnlineInGameHUD(): void;
  getProfile(): ProfileManager;
  getSettingsManager(): SettingsManager;
  dispose(): void;
}

export interface AdminPortContext {
  readonly profile: ProfileManager;
  readonly transport: OnlineTransport;
  readonly callbacks: OnlineMatchCallbacks;
}

export interface AdminPlugin {
  readonly adminMode: boolean;
  createAdminPort?(ctx: AdminPortContext): OnlineAdminPort | undefined;
  onOnlineManagerReady?(manager: OnlineMatchManager): void;
  readonly callbacks?: AdminPluginHooks;
  onAttach?(app: AdminAppFacade): void;
  onDispose?(): void;
}

export interface CreateAppOptions {
  adminPlugin?: AdminPlugin;
  uiFactory?: (options: UIShellOptions) => UIShellPort;
  skipAutoPresence?: boolean;
  skipUrlInvite?: boolean;
}

export interface AppKernel extends AdminAppFacade {
  readonly actions: AppActions;
  isBoardSizeSupported(size: number): size is BoardSize;
}
