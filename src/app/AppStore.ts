import type { GameConfig } from '../rules/types';
import {
  DEFAULT_USER_SETTINGS,
  type UserSettings,
} from '../settings/SettingsManager';
import { MAX_CHAT_MESSAGES, type AppState, type ChatEntry } from './types';

export type SliceListener<K extends keyof AppState> = (
  value: Readonly<AppState[K]>,
  prev: Readonly<AppState[K]>
) => void;

export type AnySliceListener = (
  state: Readonly<AppState>,
  changedSlice: keyof AppState
) => void;

function shallowEqualObject<T extends object>(a: T, b: T): boolean {
  if (a === b) return true;
  const aKeys = Object.keys(a) as Array<keyof T>;
  const bKeys = Object.keys(b) as Array<keyof T>;
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.is(a[key], b[key])) return false;
  }
  return true;
}

export interface InitialAppStateParams {
  config: GameConfig;
  settings?: UserSettings;
  nickname: string;
  clientId: string;
  accountId: string;
  effectiveLayout: 'desktop' | 'mobile';
  isElectron: boolean;
}

export function createInitialAppState(params: InitialAppStateParams): AppState {
  const settings = params.settings ? { ...params.settings } : { ...DEFAULT_USER_SETTINGS };
  return {
    game: {
      config: { ...params.config },
      phase: 'playing',
      currentTurn: 1,
      captures: { black: 0, white: 0 },
      moveCount: 0,
      aiThinking: false,
      hintThinking: false,
      coordStatus: '대기 중',
      pendingMove: null,
      scoring: {
        active: false,
        breakdown: null,
        onlineAgreement: null,
        humanColor: null,
      },
      review: {
        active: false,
        currentMove: 0,
        totalMoves: 0,
        blackWinrates: [],
      },
      lastResult: null,
      showMoveNumbers: settings.showMoveNumbers,
      showTerritoryHint: false,
      clocks: {
        blackText: '10:00',
        whiteText: '10:00',
        blackUrgent: false,
        whiteUrgent: false,
      },
      urgentCountdown: {
        active: false,
        color: null,
        secondsLeft: 0,
        periodsLeft: 0,
        totalWindowSeconds: 10,
        isByoyomi: false,
      },
      activeCameraPreset: 'default',
      engineStatus: {
        nativeAvailable: false,
        modelName: 'KataGo Web (b6c96)',
        loaded: false,
      },
    },
    settings,
    profile: {
      nickname: params.nickname,
      clientId: params.clientId,
      accountId: params.accountId,
    },
    online: {
      transportStatus: 'disconnected',
      brokerLabel: '대기 중',
      phase: 'idle',
      sessionRole: 'none',
      roomCode: null,
      myColor: null,
      opponentName: null,
      pingMs: null,
      spectatorCount: 0,
      openRooms: [],
      waitingRoom: null,
      presence: { onlineUsers: 1, inGameUsers: 0, spectatingUsers: 0 },
      isElectron: params.isElectron,
      pendingUndo: false,
      rematchPending: false,
    },
    chat: {
      messages: [],
      unreadCount: 0,
      latestBubble: null,
    },
    tutorial: {
      active: false,
      lessons: [],
      completedIds: [],
      currentLesson: null,
      currentStep: null,
      stepIndex: 0,
      totalSteps: 0,
      feedback: null,
      isErrorFeedback: false,
      hintVisible: false,
      awaitingNext: false,
      isFinalStep: false,
    },
    ui: {
      effectiveLayout: params.effectiveLayout,
      hasGameStarted: false,
      onlinePrompt: null,
      passwordPrompt: null,
      banNotice: null,
    },
  };
}

/**
 * Slice-based reactive state container with shallow-equality skip and isolated listeners.
 */
export class AppStore {
  private state: AppState;
  private readonly sliceListeners = new Map<keyof AppState, Set<(next: unknown, prev: unknown) => void>>();
  private readonly anyListeners = new Set<AnySliceListener>();
  private nextChatId = 1;
  private bubbleSeq = 1;
  private passwordSeq = 1;

  constructor(initialState: AppState) {
    this.state = initialState;
  }

  public getState(): Readonly<AppState> {
    return this.state;
  }

  public select<K extends keyof AppState>(slice: K): Readonly<AppState[K]> {
    return this.state[slice];
  }

  public setSlice<K extends keyof AppState>(slice: K, next: AppState[K]): void {
    const prev = this.state[slice];
    if (Object.is(prev, next)) return;
    if (
      prev !== null &&
      next !== null &&
      typeof prev === 'object' &&
      typeof next === 'object' &&
      shallowEqualObject(prev as object, next as object)
    ) {
      return;
    }
    this.state = { ...this.state, [slice]: next };
    this.notify(slice, next, prev);
  }

  public patchSlice<K extends keyof AppState>(slice: K, patch: Partial<AppState[K]>): void {
    const prev = this.state[slice];
    const next = { ...prev, ...patch } as AppState[K];
    this.setSlice(slice, next);
  }

  public appendChatMessage(entry: Omit<ChatEntry, 'id' | 'timestamp'>): ChatEntry {
    const created: ChatEntry = {
      ...entry,
      id: this.nextChatId++,
      timestamp: Date.now(),
    };
    const prev = this.state.chat.messages;
    const nextMessages =
      prev.length >= MAX_CHAT_MESSAGES
        ? [...prev.slice(prev.length - MAX_CHAT_MESSAGES + 1), created]
        : [...prev, created];
    this.patchSlice('chat', {
      messages: nextMessages,
      unreadCount: entry.isSelf ? this.state.chat.unreadCount : this.state.chat.unreadCount + 1,
    });
    return created;
  }

  public clearChatMessages(): void {
    this.patchSlice('chat', { messages: [], unreadCount: 0, latestBubble: null });
  }

  public nextBubbleSeq(): number {
    return this.bubbleSeq++;
  }

  public nextPasswordPromptSeq(): number {
    return this.passwordSeq++;
  }

  public subscribe<K extends keyof AppState>(slice: K, listener: SliceListener<K>): () => void {
    let set = this.sliceListeners.get(slice);
    if (!set) {
      set = new Set();
      this.sliceListeners.set(slice, set);
    }
    const wrapped = listener as (next: unknown, prev: unknown) => void;
    set.add(wrapped);
    return () => {
      const current = this.sliceListeners.get(slice);
      if (!current) return;
      current.delete(wrapped);
      if (current.size === 0) this.sliceListeners.delete(slice);
    };
  }

  public subscribeAny(listener: AnySliceListener): () => void {
    this.anyListeners.add(listener);
    return () => {
      this.anyListeners.delete(listener);
    };
  }

  public subscribeSelector<T>(
    selector: (state: Readonly<AppState>) => T,
    listener: (value: T, prev: T) => void,
    equals: (a: T, b: T) => boolean = Object.is
  ): () => void {
    let last = selector(this.state);
    return this.subscribeAny((nextState) => {
      const next = selector(nextState);
      if (equals(last, next)) return;
      const prev = last;
      last = next;
      listener(next, prev);
    });
  }

  private notify<K extends keyof AppState>(
    slice: K,
    next: Readonly<AppState[K]>,
    prev: Readonly<AppState[K]>
  ): void {
    const set = this.sliceListeners.get(slice);
    if (set && set.size > 0) {
      for (const listener of Array.from(set)) {
        try {
          listener(next, prev);
        } catch (err) {
          console.error(`[AppStore] slice listener failed for "${String(slice)}"`, err);
        }
      }
    }
    if (this.anyListeners.size > 0) {
      for (const listener of Array.from(this.anyListeners)) {
        try {
          listener(this.state, slice);
        } catch (err) {
          console.error('[AppStore] any listener failed', err);
        }
      }
    }
  }

  public dispose(): void {
    this.sliceListeners.clear();
    this.anyListeners.clear();
  }
}
