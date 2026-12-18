/**
 * AcousticStoneAudioEngine
 * Synchronous <8ms critical 2-buffer boot, idle synthesis of remaining 40 buffers,
 * 7 persistent stereo pan-bucket sub-buses, 24-voice cap, and .disconnect() on ended.
 */

import { buildDeferredSynthesisTasks, createEmptyBanks, synthesizeCriticalBuffers, SynthBufferBanks } from './AcousticSynthDSP';
import { RoomReverbEngine } from './RoomReverbEngine';

const PAN_BUCKETS = [-0.75, -0.5, -0.25, 0, 0.25, 0.5, 0.75] as const;
const MAX_POLYPHONY = 24;

interface PanBucketBus { directInput: GainNode; warmInput: BiquadFilterNode; panner: AudioNode; }
interface ActiveVoice { priority: number; startedAt: number; stopAndDisconnect: () => void; }
type ReqIdle = (cb: (d: { timeRemaining: () => number }) => void) => number;
type CancelIdle = (h: number) => void;

export class AcousticStoneAudioEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private dryBus: GainNode | null = null;
  private wetBus: GainNode | null = null;
  private compressor: DynamicsCompressorNode | null = null;
  private reverb: RoomReverbEngine | null = null;
  private panBuckets: PanBucketBus[] = [];
  private volume = 0.85;
  private muted = false;
  private initialized = false;
  private disposed = false;
  private banks: SynthBufferBanks = createEmptyBanks();
  private pendingTasks: Array<() => void> = [];
  private idleHandle: number | null = null;
  private idleTimeoutHandle: ReturnType<typeof setTimeout> | null = null;
  private activeVoices: ActiveVoice[] = [];
  private lastBowlRattleTime = 0;
  private lastCollisionClinkTime = 0;

  public ensureReady(): void {
    if (this.disposed || typeof window === 'undefined') return;
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx({ latencyHint: 'interactive' });
      this.ctx = ctx;

      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -10; comp.knee.value = 12; comp.ratio.value = 4; comp.attack.value = 0.001; comp.release.value = 0.09;
      this.compressor = comp;

      this.masterGain = ctx.createGain(); this.masterGain.gain.value = this.muted ? 0 : this.volume;
      this.dryBus = ctx.createGain(); this.dryBus.gain.value = 0.86;
      this.wetBus = ctx.createGain(); this.wetBus.gain.value = 0.22;
      this.reverb = new RoomReverbEngine(ctx, comp);

      this.dryBus.connect(comp);
      this.wetBus.connect(this.reverb.getInput());
      comp.connect(this.masterGain);
      this.masterGain.connect(ctx.destination);

      this.buildPanBuckets(ctx);
      synthesizeCriticalBuffers(ctx, this.banks);
      this.pendingTasks = buildDeferredSynthesisTasks(ctx, this.banks);
      this.scheduleNextIdleSlice();
      this.initialized = true;
    }
    if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
  }

  public setVolume(vol: number): void {
    this.volume = Math.max(0, Math.min(1, vol));
    if (this.masterGain && this.ctx) this.masterGain.gain.setTargetAtTime(this.muted ? 0 : this.volume, this.ctx.currentTime, 0.015);
  }
  public getVolume(): number { return this.volume; }
  public setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.masterGain && this.ctx) this.masterGain.gain.setTargetAtTime(this.muted ? 0 : this.volume, this.ctx.currentTime, 0.015);
  }
  public isMuted(): boolean { return this.muted; }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelIdleWork();
    this.pendingTasks = [];
    for (const v of this.activeVoices.splice(0)) v.stopAndDisconnect();
    for (const b of this.panBuckets) { this.safeDisconnect(b.directInput); this.safeDisconnect(b.warmInput); this.safeDisconnect(b.panner); }
    this.panBuckets = [];
    this.reverb?.dispose(); this.reverb = null;
    this.safeDisconnect(this.dryBus); this.safeDisconnect(this.wetBus); this.safeDisconnect(this.compressor); this.safeDisconnect(this.masterGain);
    this.banks = createEmptyBanks();
    const ctx = this.ctx;
    this.ctx = null; this.dryBus = null; this.wetBus = null; this.compressor = null; this.masterGain = null; this.initialized = false;
    ctx?.close().catch(() => {});
  }

  public playBowlRattle(side: 'left' | 'right', intensity = 0.75, isBlackBowl = side === 'right'): void {
    this.ensureReady();
    if (!this.ctx || !this.initialized || this.muted) return;
    const nowPerf = performance.now();
    if (nowPerf - this.lastBowlRattleTime < 110) return;
    this.lastBowlRattleTime = nowPerf;
    const now = this.ctx.currentTime + 0.004;
    const basePan = side === 'left' ? -0.48 : 0.48;
    const clamped = Math.max(0.25, Math.min(1.2, intensity));
    const bank = isBlackBowl ? this.banks.slateClack : this.banks.shellClack;
    const count = Math.floor(6 + clamped * 8);
    let cursor = 0;

    this.scheduleBuffer(this.pick(this.banks.slideGrain, bank), now + 0.008, 0.24 * clamped, 0.92 + Math.random() * 0.18, basePan, false, 1);
    for (let i = 0; i < count; i++) {
      const p = i / count;
      cursor += (0.005 + Math.random() * 0.022) * (0.7 + p * 1.45);
      const vel = (0.16 + Math.random() * 0.28) * clamped * Math.pow(1 - p * 0.72, 1.35);
      const panJ = basePan + (Math.random() - 0.5) * 0.14;
      this.scheduleBuffer(this.pick(bank, this.banks.slateClack), now + cursor, vel, 0.91 + Math.random() * 0.2, panJ, Math.random() < 0.45, 1);
      if (i % 3 === 1) this.scheduleBuffer(this.pick(this.banks.bowlWoodTap, bank), now + cursor + 0.0015, vel * 0.52, 0.94 + Math.random() * 0.12, panJ, false, 1);
    }
  }

  public playStonePickup(side: 'left' | 'right', isBlack = side === 'right'): void {
    this.ensureReady();
    if (!this.ctx || !this.initialized || this.muted) return;
    const now = this.ctx.currentTime + 0.003;
    const pan = side === 'left' ? -0.45 : 0.45;
    const bank = isBlack ? this.banks.slateClack : this.banks.shellClack;
    this.scheduleBuffer(this.pick(this.banks.slideGrain, bank), now, 0.16, 1.08, pan, false, 2);
    [0.006, 0.024 + Math.random() * 0.012, 0.052 + Math.random() * 0.018].forEach((dt, idx) => {
      this.scheduleBuffer(this.pick(bank, this.banks.slateClack), now + dt, (0.2 - idx * 0.045) * (0.85 + Math.random() * 0.3), 0.96 + Math.random() * 0.14, pan, true, 2);
    });
  }

  public playStonePlace(params: { normX: number; normY: number; force?: number; isBlack: boolean; adjacentStones?: number }): void {
    this.ensureReady();
    if (!this.ctx || !this.initialized || this.muted) return;
    const now = this.ctx.currentTime + 0.002;
    const force = Math.max(0.55, Math.min(1.25, params.force ?? 0.92));
    const pan = params.normX * 0.36;
    const radial = Math.min(1, Math.hypot(params.normX, params.normY) / 1.25);
    const centerW = 1 - radial * 0.8;
    const edgeW = radial * 0.85;
    const bank = params.isBlack ? this.banks.slateClack : this.banks.shellClack;
    const rate = (params.isBlack ? 0.985 : 1.015) * (0.97 + Math.random() * 0.06);

    const nSnaps = Math.min(this.banks.boardCenterSnap.length, this.banks.boardEdgeSnap.length);
    if (nSnaps > 0) {
      const idx = Math.floor(Math.random() * nSnaps);
      if (centerW > 0.12) this.scheduleBuffer(this.banks.boardCenterSnap[idx], now, 0.72 * force * centerW, rate, pan, false, 3);
      if (edgeW > 0.12) this.scheduleBuffer(this.banks.boardEdgeSnap[idx], now, 0.72 * force * edgeW, rate * 1.02, pan, false, 3);
    } else {
      this.scheduleBuffer(this.pick(bank, this.banks.slateClack), now, 0.68 * force, rate * 0.9, pan, false, 3);
    }
    this.scheduleBuffer(this.pick(bank, this.banks.slateClack), now + 0.0018, 0.18 * force, rate, pan, true, 3);

    const clinks = Math.min(3, params.adjacentStones ?? 0);
    for (let i = 0; i < clinks; i++) {
      this.scheduleBuffer(this.pick(bank, this.banks.slateClack), now + 0.0055 + i * 0.0085 + Math.random() * 0.005, (0.14 + Math.random() * 0.1) * force * (1 - i * 0.22), 0.98 + Math.random() * 0.12, pan + (Math.random() - 0.5) * 0.06, false, 2);
    }
  }

  public playCaptureToLid(capturedCount: number, existingPrisoners: number, side: 'left' | 'right', capturedAreBlack = false): void {
    this.ensureReady();
    if (!this.ctx || !this.initialized || this.muted || capturedCount <= 0) return;
    const now = this.ctx.currentTime + 0.005;
    const pan = side === 'left' ? -0.52 : 0.52;
    const bank = capturedAreBlack ? this.banks.slateClack : this.banks.shellClack;
    const drops = Math.min(8, capturedCount);
    for (let k = 0; k < drops; k++) {
      const base = now + k * (0.042 + Math.random() * 0.022);
      const lid = this.pick(this.banks.lidWoodDrop, bank);
      const density = Math.min(1, (existingPrisoners + k) / 6);
      this.scheduleBuffer(lid, base, 0.38 * (1 - density * 0.35), 0.96 + Math.random() * 0.1, pan, false, 2);
      this.scheduleBuffer(lid, base + 0.032 + Math.random() * 0.012, 0.13, 1.08 + Math.random() * 0.08, pan, true, 2);
      if (existingPrisoners + k > 0) {
        this.scheduleBuffer(this.pick(bank, this.banks.slateClack), base + 0.002, 0.26 + density * 0.16, 0.95 + Math.random() * 0.15, pan + (Math.random() - 0.5) * 0.08, false, 2);
        this.scheduleBuffer(this.pick(bank, this.banks.slateClack), base + 0.024 + Math.random() * 0.014, 0.14 + density * 0.08, 1.03 + Math.random() * 0.12, pan, false, 1);
      }
    }
  }

  public playByoyomiTick(secondsLeft: number): void {
    this.ensureReady();
    if (!this.ctx || !this.dryBus || this.muted) return;
    const urgent = secondsLeft <= 3;
    this.playTone(urgent ? 880 : 660, 'sine', this.ctx.currentTime + 0.002, urgent ? 0.16 : 0.09, 0.004, urgent ? 0.18 : 0.11, false, 0.12);
  }

  public playStoneCollisionClink(impulse: number, isBlack: boolean, pan = 0): void {
    this.ensureReady();
    if (!this.ctx || !this.initialized || this.muted) return;
    const now = this.ctx.currentTime;
    if (now - this.lastCollisionClinkTime < 0.032) return;
    this.lastCollisionClinkTime = now;
    const bank = isBlack ? this.banks.slateClack : this.banks.shellClack;
    this.scheduleBuffer(this.pick(bank, this.banks.slateClack), now + 0.002, Math.max(0.06, Math.min(0.45, 0.09 + impulse * 0.34)), 0.94 + Math.random() * 0.16, pan, impulse < 0.45, 1);
  }

  public playWinCelebrationChime(): void { this.playChime([523.25, 659.25, 783.99, 1046.5], 'triangle', 0.085, 0.09, 0.012, 0.65); }
  public playCeremonialChime(type: 'start' | 'finish'): void { this.playChime(type === 'start' ? [528, 792] : [660, 528, 792], 'sine', 0.11, 0.11, 0.006, 0.45); }

  private playChime(notes: number[], type: OscillatorType, gap: number, peak: number, attack: number, dur: number): void {
    this.ensureReady();
    if (!this.ctx || !this.dryBus || !this.wetBus || this.muted) return;
    const now = this.ctx.currentTime + 0.01;
    notes.forEach((f, i) => this.playTone(f, type, now + i * gap, peak, attack, dur, true, 0));
  }

  private buildPanBuckets(ctx: AudioContext): void {
    if (!this.dryBus || !this.wetBus) return;
    const hasPanner = typeof ctx.createStereoPanner === 'function';
    for (const pan of PAN_BUCKETS) {
      const panner: AudioNode = hasPanner ? ctx.createStereoPanner() : ctx.createGain();
      if (hasPanner) (panner as StereoPannerNode).pan.value = pan;
      const directInput = ctx.createGain();
      const warmInput = ctx.createBiquadFilter();
      warmInput.type = 'lowpass'; warmInput.frequency.value = 5400; warmInput.Q.value = 0.7;
      directInput.connect(panner); warmInput.connect(panner);
      panner.connect(this.dryBus); panner.connect(this.wetBus);
      this.panBuckets.push({ directInput, warmInput, panner });
    }
  }

  private scheduleBuffer(buf: AudioBuffer | null, when: number, gain: number, rate: number, pan: number, warm: boolean, priority: number): void {
    if (!buf || !this.ctx || this.muted || this.disposed || this.panBuckets.length === 0) return;
    const norm = (Math.max(-0.85, Math.min(0.85, pan)) + 0.75) / 1.5;
    const bucket = this.panBuckets[Math.max(0, Math.min(this.panBuckets.length - 1, Math.round(norm * (this.panBuckets.length - 1))))];
    const src = this.ctx.createBufferSource();
    src.buffer = buf; src.playbackRate.value = rate;
    const g = this.ctx.createGain(); g.gain.value = gain;
    src.connect(g); g.connect(warm ? bucket.warmInput : bucket.directInput);

    let done = false;
    const cleanup = (stop: boolean) => {
      if (done) return;
      done = true;
      if (stop) try { src.stop(); } catch { /* ignore */ }
      this.safeDisconnect(src); this.safeDisconnect(g); this.releaseVoice(voice);
    };
    const voice = this.registerVoice(priority, () => cleanup(true));
    src.onended = () => cleanup(false);
    this.reverb?.notifyActivity(buf.duration / Math.max(0.25, rate));
    src.start(Math.max(this.ctx.currentTime, when));
  }

  private playTone(freq: number, type: OscillatorType, t0: number, peak: number, atk: number, dur: number, wet: boolean, harmGain: number): void {
    if (!this.ctx || !this.dryBus || !this.wetBus || this.muted || this.disposed) return;
    const osc = this.ctx.createOscillator(); osc.type = type; osc.frequency.value = freq;
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.0001, t0); g.gain.linearRampToValueAtTime(peak, t0 + atk); g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    let harm: OscillatorNode | null = null;
    let hGain: GainNode | null = null;
    if (harmGain > 0) {
      harm = this.ctx.createOscillator(); harm.type = 'triangle'; harm.frequency.value = freq * 2;
      hGain = this.ctx.createGain(); hGain.gain.value = harmGain;
      harm.connect(hGain); hGain.connect(g);
    }
    osc.connect(g); g.connect(this.dryBus);
    if (wet) { g.connect(this.wetBus); this.reverb?.notifyActivity(dur); }

    let done = false;
    const cleanup = (stop: boolean) => {
      if (done) return;
      done = true;
      if (stop) { try { osc.stop(); } catch { /* ignore */ } try { harm?.stop(); } catch { /* ignore */ } }
      this.safeDisconnect(osc); this.safeDisconnect(harm); this.safeDisconnect(hGain); this.safeDisconnect(g); this.releaseVoice(voice);
    };
    const voice = this.registerVoice(4, () => cleanup(true));
    osc.onended = () => cleanup(false);
    osc.start(t0); harm?.start(t0);
    osc.stop(t0 + dur + 0.03); harm?.stop(t0 + dur + 0.03);
  }

  private registerVoice(priority: number, stopAndDisconnect: () => void): ActiveVoice {
    if (this.activeVoices.length >= MAX_POLYPHONY) {
      let victim = 0;
      for (let i = 1; i < this.activeVoices.length; i++) {
        const a = this.activeVoices[i]; const b = this.activeVoices[victim];
        if (a.priority < b.priority || (a.priority === b.priority && a.startedAt < b.startedAt)) victim = i;
      }
      this.activeVoices.splice(victim, 1)[0]?.stopAndDisconnect();
    }
    const v: ActiveVoice = { priority, startedAt: this.ctx?.currentTime ?? 0, stopAndDisconnect };
    this.activeVoices.push(v);
    return v;
  }

  private releaseVoice(v: ActiveVoice): void { const idx = this.activeVoices.indexOf(v); if (idx !== -1) this.activeVoices.splice(idx, 1); }
  private pick(bank: AudioBuffer[], fallback: AudioBuffer[]): AudioBuffer | null { const b = bank.length > 0 ? bank : fallback; return b.length ? b[Math.floor(Math.random() * b.length)] : null; }
  private safeDisconnect(n: AudioNode | null | undefined): void { if (n) try { n.disconnect(); } catch { /* ignore */ } }

  private scheduleNextIdleSlice(): void {
    if (this.disposed || this.pendingTasks.length === 0) return;
    const reqIdle = (window as unknown as { requestIdleCallback?: ReqIdle }).requestIdleCallback;
    if (typeof reqIdle === 'function') {
      this.idleHandle = reqIdle((d) => {
        this.idleHandle = null;
        if (this.disposed) return;
        let ran = 0;
        while (this.pendingTasks.length > 0 && (ran === 0 || d.timeRemaining() > 2)) { this.pendingTasks.shift()?.(); ran++; }
        this.scheduleNextIdleSlice();
      });
    } else {
      this.idleTimeoutHandle = setTimeout(() => {
        this.idleTimeoutHandle = null;
        if (this.disposed) return;
        for (let i = Math.min(4, this.pendingTasks.length); i > 0; i--) this.pendingTasks.shift()?.();
        this.scheduleNextIdleSlice();
      }, 16);
    }
  }

  private cancelIdleWork(): void {
    if (this.idleHandle !== null && typeof window !== 'undefined') {
      (window as unknown as { cancelIdleCallback?: CancelIdle }).cancelIdleCallback?.(this.idleHandle);
      this.idleHandle = null;
    }
    if (this.idleTimeoutHandle !== null) { clearTimeout(this.idleTimeoutHandle); this.idleTimeoutHandle = null; }
  }
}
