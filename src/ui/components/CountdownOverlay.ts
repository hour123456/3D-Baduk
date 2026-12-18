import { BLACK } from '../../rules/types';
import { UrgentCountdownState } from '../../rules/clock';
import { el, prefersReducedMotion, setHidden } from '../dom';

/**
 * Non-blocking <=10s byoyomi / main-time countdown overlay.
 * Uses Web Animations API instead of forcing synchronous reflow (offsetWidth).
 */
export class CountdownOverlay {
  public readonly pulseEl: HTMLElement;
  public readonly bannerEl: HTMLElement;
  private readonly numEl: HTMLElement;
  private readonly titleEl: HTMLElement;
  private readonly subEl: HTMLElement;
  private lastBannerCount: number | null = null;
  private activeAnim: Animation | null = null;

  constructor(mountParent: HTMLElement) {
    this.pulseEl = el('div', {
      id: 'byoyomi-edge-pulse',
      className: 'byoyomi-edge-pulse hidden',
      attrs: { 'aria-hidden': 'true' },
    });

    this.numEl = el('div', {
      id: 'byoyomi-count-num',
      className: 'byoyomi-count-num',
      text: '10',
    });
    this.titleEl = el('div', {
      id: 'byoyomi-count-title',
      className: 'byoyomi-count-title',
      text: '초읽기 카운트다운',
    });
    this.subEl = el('div', {
      id: 'byoyomi-count-sub',
      className: 'byoyomi-count-sub',
      text: '남은 초읽기 3회',
    });

    this.bannerEl = el(
      'div',
      {
        id: 'byoyomi-countdown-banner',
        className: 'byoyomi-countdown-banner hidden',
        attrs: { 'aria-live': 'polite' },
      },
      this.numEl,
      el('div', { className: 'byoyomi-count-copy' }, this.titleEl, this.subEl)
    );

    mountParent.appendChild(this.pulseEl);
    mountParent.appendChild(this.bannerEl);
  }

  public update(state: UrgentCountdownState): void {
    if (!state.active || state.secondsLeft <= 0) {
      this.lastBannerCount = null;
      this.cancelAnimation();
      setHidden(this.pulseEl, true);
      setHidden(this.bannerEl, true);
      this.pulseEl.classList.remove('critical');
      this.bannerEl.classList.remove('critical', 'pop-tick');
      return;
    }

    const isCritical = state.secondsLeft <= 5;
    const playerTxt = state.color === BLACK ? '흑(Black)' : '백(White)';
    setHidden(this.pulseEl, false);
    setHidden(this.bannerEl, false);
    this.pulseEl.classList.toggle('critical', isCritical);
    this.bannerEl.classList.toggle('critical', isCritical);

    this.numEl.textContent = String(state.secondsLeft);
    this.titleEl.textContent = state.isByoyomi
      ? `${playerTxt} 초읽기 ${state.secondsLeft}초`
      : `${playerTxt} 제한시간 ${state.secondsLeft}초`;
    this.subEl.textContent = state.isByoyomi
      ? state.periodsLeft <= 1
        ? '마지막 초읽기입니다! 시간 초과 시 패배'
        : `남은 초읽기 ${state.periodsLeft}회`
      : '제한시간이 곧 만료됩니다!';

    if (this.lastBannerCount !== state.secondsLeft) {
      this.lastBannerCount = state.secondsLeft;
      this.triggerPopTick(isCritical);
    }
  }

  private triggerPopTick(isCritical: boolean): void {
    if (prefersReducedMotion()) return;
    if (typeof this.bannerEl.animate !== 'function') return;
    this.cancelAnimation();
    const peakScale = isCritical ? 1.075 : 1.045;
    this.activeAnim = this.bannerEl.animate(
      [
        { transform: 'translateX(-50%) scale(0.96)' },
        { transform: `translateX(-50%) scale(${peakScale})`, offset: 0.45 },
        { transform: 'translateX(-50%) scale(1)' },
      ],
      { duration: 220, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
    );
  }

  private cancelAnimation(): void {
    if (this.activeAnim) {
      this.activeAnim.cancel();
      this.activeAnim = null;
    }
  }

  public dispose(): void {
    this.cancelAnimation();
    this.pulseEl.remove();
    this.bannerEl.remove();
  }
}
