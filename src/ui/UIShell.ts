import type { UIShellOptions, UIShellPort } from '../app/types';
import { createDisposableGroup, el, ModalStackManager, onWindow } from './dom';
import { TopBarHUD } from './components/TopBarHUD';
import { PlayerCardsHUD } from './components/PlayerCardsHUD';
import { BottomDock } from './components/BottomDock';
import { MobileShell } from './components/MobileShell';
import { CountdownOverlay } from './components/CountdownOverlay';
import { LobbyPanel } from './components/LobbyPanel';
import { SetupModal } from './components/SetupModal';
import { ChatPanel } from './components/ChatPanel';
import { SettingsModal } from './components/SettingsModal';
import { TutorialOverlay } from './components/TutorialOverlay';
import { ResultAndDialogs } from './components/ResultAndDialogs';

/**
 * Root v6.0 UI shell mounting modular HUD, mobile layout, overlays, and dialogs.
 * Subscribes exclusively to AppStore slices and EventBus with full dispose() cleanup.
 */
export class UIShell implements UIShellPort {
  private readonly root: HTMLElement;
  private readonly modals = new ModalStackManager();
  private readonly disposables = createDisposableGroup();
  private readonly headerWrap: HTMLElement;
  private readonly bottomWrap: HTMLElement;

  private readonly topBar: TopBarHUD;
  private readonly playerCards: PlayerCardsHUD;
  private readonly bottomDock: BottomDock;
  private readonly mobileShell: MobileShell;
  private readonly countdown: CountdownOverlay;
  private readonly lobbyPanel: LobbyPanel;
  private readonly setupModal: SetupModal;
  private readonly chatPanel: ChatPanel;
  private readonly settingsModal: SettingsModal;
  private readonly tutorialOverlay: TutorialOverlay;
  private readonly dialogs: ResultAndDialogs;

  constructor(opts: UIShellOptions) {
    this.root = opts.root;
    const { store, events, actions } = opts;

    this.headerWrap = el('div', { className: 'top-section' });
    this.bottomWrap = el('div', { className: 'bottom-area' });
    this.root.replaceChildren();

    const showToast = (message: string, isError?: boolean) => this.dialogs.showToast(message, isError);

    const requestResign = () => {
      const cfg = store.select('game').config;
      if (cfg.mode === 'online') {
        this.dialogs.confirmResign();
      } else {
        actions.resign();
      }
    };

    const requestLeaveOnline = () => {
      const role = store.select('online').sessionRole;
      if (role === 'player') {
        this.dialogs.confirmLeaveOnline(role);
      } else if (role !== 'none') {
        actions.leaveOnlineMatch();
      }
    };

    // Header + Presence
    this.topBar = new TopBarHUD({
      presenceMount: this.root,
      headerMount: this.headerWrap,
      store,
      actions,
      onOpenSetup: () => this.setupModal.open(),
      onOpenOptions: () => this.settingsModal.open(),
      onOpenNickname: () => this.dialogs.openNicknameModal(),
      onRequestLeaveOnline: requestLeaveOnline,
    });

    this.mobileShell = new MobileShell({
      headerMount: this.headerWrap,
      bottomMount: this.bottomWrap,
      store,
      actions,
      modalStack: this.modals,
      onOpenSetup: () => this.setupModal.open(),
      onOpenOptions: () => this.settingsModal.open(),
      onOpenNickname: () => this.dialogs.openNicknameModal(),
      onRequestLeaveOnline: requestLeaveOnline,
      onRequestResign: requestResign,
      onToggleChat: () => this.chatPanel.toggle(),
      onBeforeOpenSheet: () => this.chatPanel.close(),
      onShowResult: () => this.dialogs.openLastResult(),
    });

    this.playerCards = new PlayerCardsHUD({
      mount: this.headerWrap,
      store,
      actions,
    });

    // Bottom area: Chat -> Pending Move -> Review -> Desktop Dock -> (Mobile strips already appended)
    this.chatPanel = new ChatPanel({
      store,
      events,
      actions,
      modals: this.modals,
      onOpenChange: (isOpen) => {
        if (isOpen) this.mobileShell.closeMoreSheet();
        this.bottomDock.setChatActive(isOpen);
        this.mobileShell.setChatActive(isOpen);
      },
    });
    this.bottomDock = new BottomDock({
      mount: this.bottomWrap,
      store,
      actions,
      onToggleChat: () => this.chatPanel.toggle(),
      onRequestResign: requestResign,
      onShowResult: () => this.dialogs.openLastResult(),
    });
    // Ensure DOM order matches CSS stacking: chat popover before pending/dock, mobile strips last
    this.bottomWrap.prepend(this.chatPanel.element);
    this.bottomWrap.append(
      this.mobileShell.selfStripEl,
      this.mobileShell.dockEl,
      this.mobileShell.moreSheetEl
    );

    this.root.append(this.headerWrap, this.bottomWrap);

    // Non-blocking countdown overlay
    this.countdown = new CountdownOverlay(this.root);

    // Modals, Lobby, Tutorial & Dialogs
    this.lobbyPanel = new LobbyPanel({
      store,
      events,
      actions,
      modals: this.modals,
      onToast: showToast,
      onBeforeOnlineAction: () => actions.enterOnlineTab(),
    });
    this.setupModal = new SetupModal({
      store,
      events,
      actions,
      modals: this.modals,
      lobbyPanel: this.lobbyPanel,
      onToast: showToast,
    });
    this.settingsModal = new SettingsModal({
      store,
      actions,
      modals: this.modals,
      onToast: showToast,
    });
    this.tutorialOverlay = new TutorialOverlay({
      store,
      events,
      actions,
      modals: this.modals,
    });
    this.dialogs = new ResultAndDialogs({
      store,
      events,
      actions,
      modals: this.modals,
      onToast: showToast,
    });

    this.root.append(
      this.tutorialOverlay.coachEl,
      this.dialogs.toastContainerEl,
      this.setupModal.element,
      this.lobbyPanel.passwordModalEl,
      this.settingsModal.element,
      this.tutorialOverlay.modalEl,
      this.dialogs.resultModalEl,
      this.dialogs.nicknameModalEl,
      this.dialogs.banModalEl,
      this.dialogs.confirmModalEl
    );

    // Root classes & body layout hook
    const syncLayoutAndRole = () => {
      const ui = store.select('ui');
      const role = store.select('online').sessionRole;
      const isSpectator = role === 'spectator' || role === 'admin_stealth';
      if (typeof document !== 'undefined' && document.body) {
        document.body.dataset.uiLayout = ui.effectiveLayout;
      }
      this.root.classList.toggle('mobile-ui-layout', ui.effectiveLayout === 'mobile');
      this.root.classList.toggle('spectator-mode', isSpectator);
    };

    const d = this.disposables;
    d.add(store.subscribe('ui', syncLayoutAndRole));
    d.add(store.subscribe('online', syncLayoutAndRole));
    d.add(store.subscribe('game', (g) => this.countdown.update(g.urgentCountdown)));
    syncLayoutAndRole();
    this.countdown.update(store.select('game').urgentCountdown);

    // Transient UI events
    d.add(events.on('toast', (p) => this.dialogs.showToast(p.message, p.isError)));
    d.add(events.on('openSetup', (p) => {
      if (p.joinCode) this.setupModal.openOnlineJoinWithCode(p.joinCode);
      else this.setupModal.open(Boolean(p.onlineTab));
    }));
    d.add(events.on('closeSetup', () => this.setupModal.close()));
    d.add(events.on('gameStartedCloseModals', () => {
      this.setupModal.markGameStarted();
      this.setupModal.close();
      this.dialogs.closeResult();
      this.tutorialOverlay.closeModal();
      this.chatPanel.close();
      this.mobileShell.closeMoreSheet();
    }));

    // Unified Escape / Tab focus trap + review keyboard navigation
    d.add(
      onWindow('keydown', (ev) => {
        if (this.modals.handleKeyDown(ev)) return;
        if (this.modals.hasOpenBlockingModal()) return;
        const target = ev.target;
        if (
          target instanceof HTMLElement &&
          (target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.tagName === 'SELECT' ||
            target.isContentEditable)
        ) {
          return;
        }
        const review = store.select('game').review;
        if (!review.active) return;
        if (ev.key === 'ArrowLeft') {
          ev.preventDefault();
          actions.scrubReviewMove(Math.max(0, review.currentMove - 1));
        } else if (ev.key === 'ArrowRight') {
          ev.preventDefault();
          actions.scrubReviewMove(Math.min(review.totalMoves, review.currentMove + 1));
        } else if (ev.key === 'Home') {
          ev.preventDefault();
          actions.scrubReviewMove(0);
        } else if (ev.key === 'End') {
          ev.preventDefault();
          actions.scrubReviewMove(review.totalMoves);
        }
      })
    );

    // Show initial setup modal on fresh mount when game hasn't started yet
    if (!store.select('ui').hasGameStarted) {
      this.setupModal.open();
    }
  }

  public dispose(): void {
    this.disposables.dispose();
    this.topBar.dispose();
    this.playerCards.dispose();
    this.bottomDock.dispose();
    this.mobileShell.dispose();
    this.countdown.dispose();
    this.chatPanel.dispose();
    this.lobbyPanel.dispose();
    this.setupModal.dispose();
    this.settingsModal.dispose();
    this.tutorialOverlay.dispose();
    this.dialogs.dispose();
    this.modals.dispose();
    this.headerWrap.remove();
    this.bottomWrap.remove();
  }
}
