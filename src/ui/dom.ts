/**
 * Safe DOM builders, delegated event helpers, and accessible modal stack management.
 * TextContent-first and never emits inline style="..." attributes.
 */

export type ElChild = Node | string | number | false | null | undefined;

export interface ElOptions {
  id?: string;
  className?: string;
  text?: string;
  title?: string;
  type?: string;
  value?: string;
  placeholder?: string;
  role?: string;
  tabIndex?: number;
  disabled?: boolean;
  checked?: boolean;
  maxLength?: number;
  min?: string;
  max?: string;
  step?: string;
  width?: number;
  height?: number;
  htmlFor?: string;
  name?: string;
  dataset?: Record<string, string | undefined>;
  attrs?: Record<string, string | number | boolean | undefined>;
  on?: Partial<{ [K in keyof HTMLElementEventMap]: (ev: HTMLElementEventMap[K]) => void }>;
}

const ATTR_KEYS: ReadonlyArray<readonly [keyof ElOptions, string]> = [
  ['role', 'role'], ['type', 'type'], ['name', 'name'], ['placeholder', 'placeholder'],
  ['maxLength', 'maxlength'], ['min', 'min'], ['max', 'max'], ['step', 'step'],
];

export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  options?: ElOptions,
  ...children: ElChild[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (options) {
    if (options.id) node.id = options.id;
    if (options.className) node.className = options.className;
    if (options.text !== undefined) node.textContent = options.text;
    if (options.title !== undefined) node.title = options.title;
    if (options.tabIndex !== undefined) node.tabIndex = options.tabIndex;
    for (const [optKey, attr] of ATTR_KEYS) {
      const val = options[optKey];
      if (val !== undefined) node.setAttribute(attr, String(val));
    }
    if (options.htmlFor !== undefined && node instanceof HTMLLabelElement) node.htmlFor = options.htmlFor;
    if (options.width !== undefined && node instanceof HTMLCanvasElement) node.width = options.width;
    if (options.height !== undefined && node instanceof HTMLCanvasElement) node.height = options.height;
    if (options.value !== undefined && 'value' in node) (node as HTMLInputElement).value = options.value;
    if (options.checked !== undefined && node instanceof HTMLInputElement) node.checked = options.checked;
    if (options.disabled !== undefined && 'disabled' in node) (node as HTMLButtonElement).disabled = options.disabled;
    if (options.dataset) {
      for (const [k, v] of Object.entries(options.dataset)) {
        if (v !== undefined) node.dataset[k] = v;
      }
    }
    if (options.attrs) {
      for (const [k, v] of Object.entries(options.attrs)) {
        if (v !== undefined && v !== false) node.setAttribute(k, v === true ? '' : String(v));
      }
    }
    if (options.on) {
      for (const [evName, fn] of Object.entries(options.on)) {
        if (fn) node.addEventListener(evName, fn as EventListener);
      }
    }
  }
  appendChildren(node, children);
  return node;
}

export function appendChildren(parent: Node, children: ElChild[]): void {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    parent.appendChild(
      typeof child === 'string' || typeof child === 'number'
        ? document.createTextNode(String(child))
        : child
    );
  }
}

export function qs<T extends Element = HTMLElement>(root: ParentNode, selector: string): T {
  const found = root.querySelector<T>(selector);
  if (!found) throw new Error(`[ui/dom] Missing: ${selector}`);
  return found;
}
export function qsOpt<T extends Element = HTMLElement>(root: ParentNode, selector: string): T | null {
  return root.querySelector<T>(selector);
}
export function setHidden(node: Element | null | undefined, hidden: boolean): void {
  node?.classList.toggle('hidden', hidden);
}
export function clearNode(node: Element): void { node.replaceChildren(); }
export function on<K extends keyof HTMLElementEventMap>(
  target: HTMLElement, event: K, handler: (ev: HTMLElementEventMap[K]) => void, opts?: boolean | AddEventListenerOptions
): () => void {
  target.addEventListener(event, handler as EventListener, opts);
  return () => target.removeEventListener(event, handler as EventListener, opts);
}
export function onWindow<K extends keyof WindowEventMap>(
  event: K, handler: (ev: WindowEventMap[K]) => void, opts?: boolean | AddEventListenerOptions
): () => void {
  window.addEventListener(event, handler as EventListener, opts);
  return () => window.removeEventListener(event, handler as EventListener, opts);
}
export function delegate<T extends HTMLElement = HTMLElement>(
  root: HTMLElement, event: string, selector: string, handler: (matched: T, ev: Event) => void
): () => void {
  const listener = (ev: Event) => {
    const matched = ev.target instanceof Element ? ev.target.closest<T>(selector) : null;
    if (matched && root.contains(matched)) handler(matched, ev);
  };
  root.addEventListener(event, listener);
  return () => root.removeEventListener(event, listener);
}
export function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}
export interface DisposableGroup { add: (disposer: () => void) => void; dispose: () => void; }
export function createDisposableGroup(): DisposableGroup {
  const disposers: Array<() => void> = [];
  return {
    add: (d: () => void) => { disposers.push(d); },
    dispose: () => { while (disposers.length > 0) disposers.pop()?.(); },
  };
}

export interface ModalEntryOptions {
  dialogEl?: HTMLElement;
  ariaLabel?: string;
  isPopover?: boolean;
  dismissOnEscape?: boolean;
  dismissOnBackdrop?: boolean;
  onClose?: () => void;
  initialFocusEl?: () => HTMLElement | null;
}

interface RegisteredModal {
  id: string;
  backdrop: HTMLElement;
  dialogEl: HTMLElement;
  isPopover: boolean;
  dismissOnEscape: boolean;
  onClose?: () => void;
  initialFocusEl?: () => HTMLElement | null;
  previousFocus: HTMLElement | null;
  removeBackdropListener?: () => void;
}

const FOCUSABLE_SEL =
  'button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),a[href],[tabindex]:not([tabindex="-1"])';

export class ModalStackManager {
  private entries = new Map<string, RegisteredModal>();
  private stack: string[] = [];

  public register(id: string, backdrop: HTMLElement, options: ModalEntryOptions = {}): () => void {
    this.entries.get(id)?.removeBackdropListener?.();
    const isPopover = Boolean(options.isPopover);
    const dialogEl = options.dialogEl ?? backdrop;
    dialogEl.setAttribute('role', 'dialog');
    dialogEl.setAttribute('aria-modal', isPopover ? 'false' : 'true');
    if (options.ariaLabel) dialogEl.setAttribute('aria-label', options.ariaLabel);

    const dismissOnBackdrop = options.dismissOnBackdrop ?? !isPopover;
    const entry: RegisteredModal = {
      id, backdrop, dialogEl, isPopover,
      dismissOnEscape: options.dismissOnEscape ?? true,
      onClose: options.onClose,
      initialFocusEl: options.initialFocusEl,
      previousFocus: null,
      removeBackdropListener: dismissOnBackdrop
        ? on(backdrop, 'click', (ev) => { if (ev.target === backdrop) this.close(id); })
        : undefined,
    };
    this.entries.set(id, entry);
    return () => {
      this.stack = this.stack.filter((item) => item !== id);
      entry.removeBackdropListener?.();
      this.entries.delete(id);
    };
  }

  public open(id: string, focusTarget?: HTMLElement | null): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    if (!this.stack.includes(id)) {
      entry.previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
    entry.backdrop.classList.remove('hidden');
    entry.backdrop.removeAttribute('aria-hidden');
    this.stack = this.stack.filter((item) => item !== id);
    this.stack.push(id);
    if (!entry.isPopover) {
      const target = focusTarget ?? entry.initialFocusEl?.() ?? this.getFocusable(entry.dialogEl)[0] ?? null;
      if (target) queueMicrotask(() => { if (this.isOpen(id)) target.focus(); });
    }
  }

  public close(id: string, silent = false): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    const wasOpen = this.stack.includes(id) || !entry.backdrop.classList.contains('hidden');
    this.stack = this.stack.filter((item) => item !== id);
    entry.backdrop.classList.add('hidden');
    entry.backdrop.setAttribute('aria-hidden', 'true');
    if (wasOpen && !silent) entry.onClose?.();
    const prev = entry.previousFocus;
    entry.previousFocus = null;
    if (wasOpen && !entry.isPopover && prev && document.contains(prev)) queueMicrotask(() => prev.focus());
  }

  public isOpen(id: string): boolean { return this.stack.includes(id); }
  public hasOpenBlockingModal(): boolean {
    return this.stack.some((id) => { const e = this.entries.get(id); return Boolean(e && !e.isPopover); });
  }
  public getTopId(): string | null { return this.stack.length > 0 ? this.stack[this.stack.length - 1] : null; }

  public closeTop(): boolean {
    const entry = this.entries.get(this.getTopId() ?? '');
    if (!entry) return false;
    if (!entry.dismissOnEscape) return true;
    this.close(entry.id);
    return true;
  }

  public handleKeyDown(ev: KeyboardEvent): boolean {
    if (this.stack.length === 0) return false;
    if (ev.key === 'Escape') {
      const entry = this.entries.get(this.getTopId() ?? '');
      if (!entry) return false;
      ev.preventDefault();
      if (entry.dismissOnEscape) this.close(entry.id);
      return true;
    }
    if (ev.key === 'Tab') {
      const top = this.findTopBlocking();
      if (!top) return false;
      const focusable = this.getFocusable(top.dialogEl);
      if (focusable.length === 0) { ev.preventDefault(); return true; }
      const first = focusable[0], last = focusable[focusable.length - 1], active = document.activeElement;
      const outside = !(active instanceof Node) || !top.dialogEl.contains(active);
      if (ev.shiftKey && (active === first || outside)) { ev.preventDefault(); last.focus(); }
      else if (!ev.shiftKey && (active === last || outside)) { ev.preventDefault(); first.focus(); }
      return true;
    }
    return false;
  }

  public dispose(): void {
    for (const entry of this.entries.values()) entry.removeBackdropListener?.();
    this.entries.clear();
    this.stack = [];
  }

  private findTopBlocking(): RegisteredModal | null {
    for (let i = this.stack.length - 1; i >= 0; i--) {
      const e = this.entries.get(this.stack[i]);
      if (e && !e.isPopover) return e;
    }
    return null;
  }

  private getFocusable(container: HTMLElement): HTMLElement[] {
    return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SEL)).filter(
      (n) => n.offsetParent !== null || n.getClientRects().length > 0
    );
  }
}
