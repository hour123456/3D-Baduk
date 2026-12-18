import { OnlineSessionRole } from '../../online/types';
import { AppStore } from '../../app/AppStore';
import { EventBus } from '../../app/EventBus';
import { AppActions, AppEvents, ChatEntry, MAX_CHAT_MESSAGES } from '../../app/types';
import {
  clearNode,
  createDisposableGroup,
  delegate,
  el,
  ModalStackManager,
  on,
  setHidden,
} from '../dom';

const QUICK_EMOTES: ReadonlyArray<string> = [
  '반갑습니다. 잘 부탁드립니다!',
  '좋은 수네요!',
  '잠시 장고하겠습니다.',
  '아차, 실수했네요!',
  '수고하셨습니다. 좋은 대국이었습니다!',
];

const SPECTATOR_QUICK_EMOTES: ReadonlyArray<string> = [
  '명국 기대됩니다!',
  '좋은 수네요!',
  '형세가 팽팽합니다.',
  '멋진 맥점입니다!',
  '긴장감 넘치네요!',
];

export interface ChatPanelOptions {
  store: AppStore;
  events: EventBus<AppEvents>;
  actions: AppActions;
  modals?: ModalStackManager;
  onOpenChange?: (isOpen: boolean) => void;
}

export class ChatPanel {
  public readonly element: HTMLElement;
  private readonly store: AppStore;
  private readonly actions: AppActions;
  private readonly modals?: ModalStackManager;
  private readonly onOpenChange?: (isOpen: boolean) => void;
  private readonly disposables = createDisposableGroup();

  private readonly roleBannerEl: HTMLElement;
  private readonly listEl: HTMLElement;
  private readonly emotesGridEl: HTMLElement;
  private readonly inputEl: HTMLInputElement;
  private readonly renderedIds = new Set<number>();
  private lastRole: OnlineSessionRole = 'none';
  private openState = false;

  constructor(options: ChatPanelOptions) {
    this.store = options.store;
    this.actions = options.actions;
    this.modals = options.modals;
    this.onOpenChange = options.onOpenChange;

    this.roleBannerEl = el('span', {
      id: 'chat-role-banner',
      className: 'chat-role-banner',
      text: '🔒 대국자 전용 채팅 (관전자에게는 보이지 않습니다)',
    });
    const closeBtn = el('button', {
      id: 'btn-close-chat',
      type: 'button',
      className: 'btn btn-sm',
      text: '닫기',
    });
    this.listEl = el('div', { id: 'chat-messages-list', className: 'chat-messages-list' });
    this.emotesGridEl = el('div', { id: 'quick-emotes-grid', className: 'quick-emotes-grid' });
    this.inputEl = el('input', {
      id: 'inp-online-chat',
      type: 'text',
      className: 'text-input',
      maxLength: 120,
      placeholder: '수담 메시지 입력 (Enter 전송)',
    });
    const sendBtn = el('button', {
      id: 'btn-send-chat',
      type: 'button',
      className: 'btn btn-gold',
      text: '전송',
    });

    this.element = el(
      'div',
      { id: 'chat-popover', className: 'chat-popover interactive hidden' },
      el('div', { className: 'chat-popover-header' }, this.roleBannerEl, closeBtn),
      this.listEl,
      this.emotesGridEl,
      el('div', { className: 'chat-input-row' }, this.inputEl, sendBtn)
    );

    this.renderEmptyHint();
    this.syncRoleUI(this.store.select('online').sessionRole);
    this.syncMessages(this.store.select('chat').messages, this.store.select('online').sessionRole);

    if (this.modals) {
      this.disposables.add(
        this.modals.register('chat-popover', this.element, {
          dialogEl: this.element,
          ariaLabel: '온라인 채팅',
          isPopover: true,
          dismissOnBackdrop: false,
          dismissOnEscape: true,
          onClose: () => {
            if (!this.openState) return;
            this.openState = false;
            this.onOpenChange?.(false);
          },
        })
      );
    }

    this.disposables.add(on(closeBtn, 'click', () => this.close()));
    this.disposables.add(on(sendBtn, 'click', () => this.submitInput()));
    this.disposables.add(
      on(this.inputEl, 'keydown', (ev) => {
        if (ev.key === 'Enter') this.submitInput();
      })
    );
    this.disposables.add(
      delegate<HTMLButtonElement>(this.emotesGridEl, 'click', '[data-emote]', (chip) => {
        const text = chip.dataset.emote;
        if (text) this.actions.sendOnlineChat(text);
      })
    );
    this.disposables.add(
      this.store.subscribe('online', (online) => {
        const role = online.sessionRole;
        if (role !== this.lastRole) {
          this.syncRoleUI(role);
          this.resetAndRender(this.store.select('chat').messages, role);
        }
        if (role === 'none' || role === 'admin_stealth') this.close();
      })
    );
    this.disposables.add(
      this.store.subscribe('chat', (chat) => {
        this.syncMessages(chat.messages, this.store.select('online').sessionRole);
        if (this.openState && chat.unreadCount > 0) this.actions.clearUnreadChat();
      })
    );
    this.disposables.add(
      options.events.on('chatMessage', () => {
        if (this.openState && this.store.select('chat').unreadCount > 0) {
          this.actions.clearUnreadChat();
        }
      })
    );
  }

  private syncRoleUI(role: OnlineSessionRole): void {
    this.lastRole = role;
    const isSpectator = role === 'spectator';
    this.roleBannerEl.textContent = isSpectator
      ? '👁 관전자 중계 채팅 (경기 당사자에게는 보이지 않습니다)'
      : '🔒 대국자 전용 채팅 (관전자에게는 보이지 않습니다)';
    this.roleBannerEl.classList.toggle('spectator-banner', isSpectator);

    const chips = isSpectator ? SPECTATOR_QUICK_EMOTES : QUICK_EMOTES;
    const frag = document.createDocumentFragment();
    for (const txt of chips) {
      frag.appendChild(
        el('button', { type: 'button', className: 'emote-chip', text: txt, dataset: { emote: txt } })
      );
    }
    this.emotesGridEl.replaceChildren(frag);
  }

  private submitInput(): void {
    const val = this.inputEl.value.trim();
    if (!val) return;
    this.actions.sendOnlineChat(val);
    this.inputEl.value = '';
    this.inputEl.focus();
  }

  private renderEmptyHint(): void {
    clearNode(this.listEl);
    this.listEl.appendChild(el('div', { className: 'chat-empty-hint', text: '대화 내용이 여기에 표시됩니다.' }));
  }

  private resetAndRender(messages: ReadonlyArray<ChatEntry>, role: OnlineSessionRole): void {
    this.renderedIds.clear();
    if (messages.length === 0) {
      this.renderEmptyHint();
      return;
    }
    clearNode(this.listEl);
    this.syncMessages(messages, role);
  }

  private syncMessages(messages: ReadonlyArray<ChatEntry>, role: OnlineSessionRole): void {
    if (messages.length === 0) {
      if (this.renderedIds.size > 0 || this.listEl.children.length === 0) {
        this.renderedIds.clear();
        this.renderEmptyHint();
      }
      return;
    }

    const activeChannel = role === 'spectator' ? 'spectator' : role === 'player' ? 'player' : null;
    if (!activeChannel) return;

    const filtered = messages.filter((m) => m.channel === activeChannel);
    if (filtered.length === 0) {
      if (this.renderedIds.size > 0 || this.listEl.children.length === 0) {
        this.renderedIds.clear();
        this.renderEmptyHint();
      }
      return;
    }

    const emptyHint = this.listEl.querySelector('.chat-empty-hint');
    if (emptyHint) emptyHint.remove();

    let appended = false;
    for (const msg of filtered) {
      if (this.renderedIds.has(msg.id)) continue;
      this.renderedIds.add(msg.id);
      this.listEl.appendChild(this.createMessageNode(msg));
      appended = true;
    }

    while (this.listEl.children.length > MAX_CHAT_MESSAGES) {
      const first = this.listEl.firstElementChild;
      if (!first) break;
      const oldId = Number(first.getAttribute('data-msg-id'));
      if (Number.isFinite(oldId)) this.renderedIds.delete(oldId);
      first.remove();
    }

    if (appended) this.listEl.scrollTop = this.listEl.scrollHeight;
  }

  private createMessageNode(msg: ChatEntry): HTMLElement {
    const senderRow = el('div', { className: 'chat-msg-sender' });
    if (msg.colorLabel) {
      senderRow.appendChild(el('span', { className: 'chat-sender-tag', text: `[${msg.colorLabel}]` }));
      senderRow.appendChild(document.createTextNode(' '));
    }
    senderRow.appendChild(document.createTextNode(msg.senderName));

    return el(
      'div',
      {
        className: `chat-msg-item${msg.isSelf ? ' self' : ''}`,
        dataset: { msgId: String(msg.id) },
      },
      senderRow,
      el('div', { className: 'chat-msg-text', text: msg.text })
    );
  }

  public isOpen(): boolean {
    return this.openState;
  }

  public open(): void {
    const role = this.store.select('online').sessionRole;
    if (role !== 'player' && role !== 'spectator') return;
    if (this.openState) return;
    this.openState = true;
    if (this.modals) this.modals.open('chat-popover');
    else setHidden(this.element, false);
    this.actions.clearUnreadChat();
    this.onOpenChange?.(true);
    this.inputEl.focus();
  }

  public close(): void {
    if (!this.openState) {
      setHidden(this.element, true);
      return;
    }
    this.openState = false;
    if (this.modals) this.modals.close('chat-popover', true);
    else setHidden(this.element, true);
    this.onOpenChange?.(false);
  }

  public toggle(): boolean {
    if (this.openState) this.close();
    else this.open();
    return this.openState;
  }

  public dispose(): void {
    this.disposables.dispose();
  }
}
