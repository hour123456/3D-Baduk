/**
 * RoomReverbEngine
 *
 * Dual-tier wooden Hanok room ambience engine:
 * - Desktop: Short (0.34s) ConvolverNode Impulse Response with automatic idle bypass
 *   when silent (disconnects convolver output after the tail decays to zero).
 * - Mobile: Lightweight 4-tap stereo early-reflection delay network (zero FFT cost).
 */

import { buildTraditionalRoomIR } from './AcousticSynthDSP';

export type RoomReverbMode = 'desktop' | 'mobile';

interface EarlyTapSpec {
  delaySec: number;
  gainL: number;
  gainR: number;
}

const MOBILE_EARLY_TAPS: ReadonlyArray<EarlyTapSpec> = [
  { delaySec: 0.0042, gainL: 0.42, gainR: 0.31 },
  { delaySec: 0.0087, gainL: 0.26, gainR: 0.34 },
  { delaySec: 0.0135, gainL: 0.22, gainR: 0.18 },
  { delaySec: 0.0198, gainL: 0.16, gainR: 0.19 },
];

const DESKTOP_TAIL_SEC = 0.42;

function detectIsMobile(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  if (/Android|iPhone|iPad|iPod|Mobile/i.test(ua)) return true;
  return navigator.maxTouchPoints > 0 && window.innerWidth < 1024;
}

export class RoomReverbEngine {
  public readonly mode: RoomReverbMode;
  private readonly ctx: AudioContext;
  private readonly inputGain: GainNode;
  private readonly outputGain: GainNode;

  // Desktop convolution nodes
  private convolver: ConvolverNode | null = null;
  private convolverConnected = false;
  private activeUntilCtxTime = 0;
  private idleCheckTimer: ReturnType<typeof setTimeout> | null = null;

  // Mobile 4-tap delay network nodes
  private mobileNodes: AudioNode[] = [];
  private disposed = false;

  constructor(ctx: AudioContext, destination: AudioNode, forcedMode?: RoomReverbMode) {
    this.ctx = ctx;
    this.mode = forcedMode ?? (detectIsMobile() ? 'mobile' : 'desktop');

    this.inputGain = ctx.createGain();
    this.inputGain.gain.value = 1;
    this.outputGain = ctx.createGain();
    this.outputGain.gain.value = 1;
    this.outputGain.connect(destination);

    if (this.mode === 'desktop') {
      this.setupDesktopConvolver();
    } else {
      this.setupMobileEarlyReflections();
    }
  }

  public getInput(): GainNode {
    return this.inputGain;
  }

  public isBypassed(): boolean {
    if (this.mode === 'mobile') return false;
    return !this.convolverConnected;
  }

  /**
   * Ensures desktop convolver is engaged for the duration of the active voice + tail,
   * and schedules automatic idle bypass once silence resumes.
   */
  public notifyActivity(durationSec = 0.25): void {
    if (this.disposed || this.mode !== 'desktop' || !this.convolver) return;

    const targetEnd = this.ctx.currentTime + Math.max(0.05, durationSec) + DESKTOP_TAIL_SEC;
    if (targetEnd > this.activeUntilCtxTime) {
      this.activeUntilCtxTime = targetEnd;
    }

    if (!this.convolverConnected) {
      this.inputGain.connect(this.convolver);
      this.convolver.connect(this.outputGain);
      this.convolverConnected = true;
    }

    this.scheduleIdleCheck();
  }

  private setupDesktopConvolver(): void {
    this.convolver = this.ctx.createConvolver();
    this.convolver.buffer = buildTraditionalRoomIR(this.ctx);
    // Starts bypassed until first wet sound arrives
    this.convolverConnected = false;
  }

  private setupMobileEarlyReflections(): void {
    const lp = this.ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 2600;
    lp.Q.value = 0.7;

    const merger = this.ctx.createChannelMerger(2);
    this.inputGain.connect(lp);
    this.mobileNodes.push(lp, merger);

    for (const tap of MOBILE_EARLY_TAPS) {
      const delay = this.ctx.createDelay(0.05);
      delay.delayTime.value = tap.delaySec;

      const gainL = this.ctx.createGain();
      gainL.gain.value = tap.gainL * 0.52;

      const gainR = this.ctx.createGain();
      gainR.gain.value = tap.gainR * 0.52;

      lp.connect(delay);
      delay.connect(gainL);
      delay.connect(gainR);
      gainL.connect(merger, 0, 0);
      gainR.connect(merger, 0, 1);

      this.mobileNodes.push(delay, gainL, gainR);
    }

    merger.connect(this.outputGain);
  }

  private scheduleIdleCheck(): void {
    if (this.idleCheckTimer || this.disposed) return;
    const remainingMs = Math.max(120, Math.ceil((this.activeUntilCtxTime - this.ctx.currentTime) * 1000) + 40);

    this.idleCheckTimer = setTimeout(() => {
      this.idleCheckTimer = null;
      if (this.disposed || this.mode !== 'desktop' || !this.convolver) return;
      if (this.ctx.currentTime + 0.02 >= this.activeUntilCtxTime) {
        if (this.convolverConnected) {
          try {
            this.inputGain.disconnect(this.convolver);
            this.convolver.disconnect(this.outputGain);
          } catch {
            // Safe disconnect guard
          }
          this.convolverConnected = false;
        }
      } else {
        this.scheduleIdleCheck();
      }
    }, remainingMs);
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.idleCheckTimer) {
      clearTimeout(this.idleCheckTimer);
      this.idleCheckTimer = null;
    }
    try {
      this.inputGain.disconnect();
    } catch {
      // ignore
    }
    if (this.convolver) {
      try {
        this.convolver.disconnect();
      } catch {
        // ignore
      }
      this.convolver.buffer = null;
      this.convolver = null;
    }
    for (const node of this.mobileNodes) {
      try {
        node.disconnect();
      } catch {
        // ignore
      }
    }
    this.mobileNodes = [];
    try {
      this.outputGain.disconnect();
    } catch {
      // ignore
    }
    this.convolverConnected = false;
  }
}
