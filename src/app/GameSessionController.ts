import { AIController } from '../ai/AIController';
import type { AISearchRequest } from '../ai/types';
import type { AcousticStoneAudioEngine } from '../audio/AcousticStoneAudioEngine';
import type { OnlineMatchManager } from '../online/OnlineMatchManager';
import type { SyncSnapshotPayload } from '../online/types';
import { GameClock, type ClockSnapshot } from '../rules/clock';
import { GoEngine, coordToLabel } from '../rules/GoEngine';
import { GomokuEngine } from '../rules/GomokuEngine';
import { buildScoreGameResult, calculateScore, estimateDeadStones, toggleDeadChainAt } from '../rules/scoring';
import type { ParsedSgfGame } from '../rules/sgf';
import { BLACK, EMPTY, WHITE, type AIDifficulty, type BoardEngine, type Coord, type GameConfig, type GameResult, type MoveRecord, type PlayerColor } from '../rules/types';
import type { SceneFacade } from '../scene/SceneFacade';
import { resolveEffectiveInputMode } from '../settings/SettingsManager';
import type { AppStore } from './AppStore';
import type { EventBus } from './EventBus';
import type { SettingsController } from './SettingsController';
import type { TutorialSessionController } from './TutorialSessionController';
import type { AppEvents } from './types';

export interface GameSessionDeps {
  store: AppStore; events: EventBus<AppEvents>; scene: SceneFacade; audio: AcousticStoneAudioEngine; settings: SettingsController;
  getOnline: () => OnlineMatchManager | null; isSpectating: () => boolean; requestOnlineUndo: (steps: number) => void;
  cancelOnlineForLocal: () => void; clearOnlineHUD: () => void; getTutorial: () => TutorialSessionController; getDefaultNickname: () => string;
}

const REASON_SHORT: Record<string, string> = {
  KO: '패 금지', SUICIDE: '자살수 금지', SUPERKO: '초패 금지',
  DOUBLE_THREE: '삼삼(3·3) 금수', DOUBLE_FOUR: '사사(4·4) 금수', OVERLINE: '장목(6목+) 금수',
};

/** Core game engine, clock, AI turns/hints, board input, scoring & review; monotonic generation guards. */
export class GameSessionController {
  private readonly ai = new AIController();
  private readonly clock: GameClock;
  private engine: BoardEngine;
  private deadStoneMask: Uint8Array = new Uint8Array(361);
  private pendingCoord: Coord | null = null;
  private doubleTapCoord: Coord | null = null;
  private doubleTapAt = 0;
  private moveBlackWinrates: Array<number | undefined> = [];
  private reviewMoveIndex = 0;
  private aiThinking = false;
  private hintThinking = false;
  private sessionGeneration = 0;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private disposed = false;

  constructor(initialConfig: GameConfig, private readonly deps: GameSessionDeps) {
    this.engine = this.createEngine(initialConfig);
    this.clock = new GameClock({
      onTick: ({ black, white, activeColor }) => deps.store.patchSlice('game', {
        clocks: {
          blackText: this.clock.formatClockText(BLACK), whiteText: this.clock.formatClockText(WHITE),
          blackUrgent: activeColor === BLACK && black.inByoyomi && black.byoyomiTimeLeft <= 10,
          whiteUrgent: activeColor === WHITE && white.inByoyomi && white.byoyomiTimeLeft <= 10,
        },
      }),
      onByoyomiWarning: (_c, sec) => deps.audio.playByoyomiTick(sec),
      onUrgentCountdown: (urgentCountdown) => deps.store.patchSlice('game', { urgentCountdown }),
      onTimeout: (c) => this.handleClockTimeout(c),
    });
  }

  private get isOnline(): boolean { return this.engine.config.mode === 'online'; }
  public getEngine(): BoardEngine { return this.engine; }
  public setEngine(engine: BoardEngine): void { this.engine = engine; }
  public createEngine(cfg: GameConfig): BoardEngine { return cfg.gameType === 'omok' ? new GomokuEngine(cfg) : new GoEngine(cfg); }
  public getDeadStoneMask(): Uint8Array { return this.deadStoneMask; }
  public setDeadStoneMask(mask: Uint8Array): void { this.deadStoneMask = mask; }
  public getClockSnapshot(): ClockSnapshot { return this.clock.getSnapshot(); }
  public stopClock(): void { this.clock.stop(); }
  public getLoupeSnapshot(): { board: Uint8Array; size: number; lastMove: Coord | null } {
    return { board: this.engine.board, size: this.engine.size, lastMove: this.engine.history[this.engine.history.length - 1]?.coord ?? null };
  }

  public startNewGame(cfg: GameConfig, fromOnline = false, stopClockImmediately = false): void {
    const { scene, store, audio, settings } = this.deps;
    if (!fromOnline) { this.deps.cancelOnlineForLocal(); this.deps.clearOnlineHUD(); }
    this.resetAsyncAndOverlays();
    store.patchSlice('online', { pendingUndo: false });
    store.patchSlice('game', { showTerritoryHint: false, lastResult: null, hintThinking: false, scoring: { active: false, breakdown: null, onlineAgreement: null, humanColor: null }, review: { active: false, currentMove: 0, totalMoves: 0, blackWinrates: [] } });
    this.engine = this.createEngine(cfg); this.deadStoneMask = new Uint8Array(cfg.boardSize * cfg.boardSize);
    scene.setBoardSize(cfg.boardSize); scene.stoneAnimator.syncBoardSnapshot(this.engine.board, cfg.boardSize, this.engine.captures);
    scene.updateMarkers(null, null, null); scene.clearTerritoryMarkers(); scene.clearMoveNumbers(); scene.renderOmokWinningLine(null);
    this.refreshForbiddenOverlay(); settings.applyCameraPreset(settings.pickPreferredCameraPreset(cfg));
    this.clock.configure(cfg.mainTimeSeconds, cfg.byoyomiSeconds, cfg.byoyomiPeriods);
    if (!stopClockImmediately) this.clock.startTurn(this.engine.currentTurn);
    audio.playCeremonialChime('start'); this.syncGameUI();
    if (!fromOnline) void this.maybeTriggerAITurn();
  }
  public startDefaultAIGame(): void {
    this.startNewGame({ ...this.engine.config, boardSize: 19, gameType: 'baduk', ruleset: 'korean', handicap: 0, komi: 6.5, superko: true, mode: 'ai', humanColor: BLACK, aiDifficulty: 3, mainTimeSeconds: 600, byoyomiSeconds: 30, byoyomiPeriods: 3, blackName: this.deps.getDefaultNickname(), whiteName: 'AI 중급 (Lv.3)' });
  }
  public clearTransientState(): void {
    this.resetAsyncAndOverlays();
    this.deps.store.patchSlice('game', { showTerritoryHint: false, lastResult: null, hintThinking: false, review: { active: false, currentMove: 0, totalMoves: 0, blackWinrates: [] } });
  }
  public isHumanTurn(): boolean {
    const tut = this.deps.getTutorial();
    return !(this.deps.isSpectating() || (tut.isActive() && tut.isAwaitingNextStep()) || this.engine.phase !== 'playing' || this.aiThinking)
      && (this.engine.config.mode === 'local2p' || this.engine.currentTurn === this.engine.config.humanColor);
  }

  public handleHover(x: number, y: number): { valid: boolean; reason?: string; showGhost: boolean; color: PlayerColor } {
    const label = coordToLabel(x, y, this.engine.size), color = this.engine.currentTurn;
    const setStatus = (coordStatus: string) => this.deps.store.patchSlice('game', { coordStatus });
    if (this.deps.isSpectating()) { setStatus(`${label} (실시간 관전 중)`); return { valid: false, showGhost: false, color }; }
    const tut = this.deps.getTutorial().isHoverValidAt(x, y);
    if (tut.handled) { setStatus(tut.status ? `${label} · ${tut.status}` : label); return { valid: tut.valid, showGhost: false, color }; }
    if (this.engine.phase === 'scoring') { const has = this.engine.getStone(x, y) !== EMPTY; setStatus(has ? `${label} · 클릭하여 사석 전환` : label); return { valid: has, showGhost: false, color }; }
    if (!this.isHumanTurn()) { setStatus(`${label}${this.isOnline ? ' (상대 착수 대기)' : ''}`); return { valid: false, showGhost: false, color }; }
    const check = this.engine.validateMove(x, y, color);
    if (check.valid) { setStatus(`착수 가능 · ${label}`); return { valid: true, showGhost: true, color }; }
    setStatus((check.reason && REASON_SHORT[check.reason]) || label);
    return { valid: false, reason: check.reason, showGhost: false, color };
  }
  public handleClick(x: number, y: number): void {
    this.deps.audio.ensureReady();
    if (this.deps.isSpectating()) return;
    if (this.deps.getTutorial().isActive()) { this.deps.getTutorial().handleBoardClick(x, y); return; }
    if (this.engine.phase === 'scoring') {
      if (this.engine.getStone(x, y) === EMPTY) return;
      this.deadStoneMask = toggleDeadChainAt(this.engine.board, this.engine.size, this.deadStoneMask, x, y);
      this.deps.audio.playStonePickup('right', true); this.refreshScoringPreview();
      if (this.isOnline) this.deps.getOnline()?.sendDeadToggle(x, y, this.deadStoneMask);
      return;
    }
    if (!this.isHumanTurn()) return;
    this.clearAIHints();
    const effMode = resolveEffectiveInputMode(this.deps.settings.get().inputMode);
    if (effMode === 'instant') { this.clearPendingMove(); this.commitHumanMove(x, y); return; }
    const check = this.engine.validateMove(x, y, this.engine.currentTurn);
    if (!check.valid) { if (check.reason && check.reason !== 'OCCUPIED') this.emitToast(this.engine.getIllegalReasonKorean(check.reason), true); return; }
    const label = coordToLabel(x, y, this.engine.size);
    if (effMode === 'double_tap') {
      const now = Date.now();
      if (this.doubleTapCoord?.x === x && this.doubleTapCoord.y === y && now - this.doubleTapAt < 2200) { this.clearPendingMove(); this.commitHumanMove(x, y); return; }
      this.doubleTapCoord = { x, y }; this.doubleTapAt = now; this.setPendingCoord({ x, y }, label, '한 번 더 탭 또는 확정'); return;
    }
    this.setPendingCoord({ x, y }, label, '착수 예정');
  }
  public nudgePendingMove(dx: number, dy: number): void {
    if (!this.pendingCoord || !this.isHumanTurn()) return;
    const max = this.engine.size - 1, nx = Math.max(0, Math.min(max, this.pendingCoord.x + dx)), ny = Math.max(0, Math.min(max, this.pendingCoord.y + dy));
    this.doubleTapCoord = { x: nx, y: ny }; this.doubleTapAt = Date.now();
    const label = coordToLabel(nx, ny, this.engine.size);
    this.setPendingCoord({ x: nx, y: ny }, this.engine.validateMove(nx, ny, this.engine.currentTurn).valid ? label : `${label} (착수 불가)`, '착수 예정');
  }
  public confirmPendingMove(): void {
    if (!this.pendingCoord || !this.isHumanTurn()) return;
    const { x, y } = this.pendingCoord, check = this.engine.validateMove(x, y, this.engine.currentTurn);
    if (!check.valid) { this.emitToast(this.engine.getIllegalReasonKorean(check.reason), true); return; }
    this.clearPendingMove(); this.commitHumanMove(x, y);
  }
  public clearPendingMove(): void { this.pendingCoord = null; this.doubleTapCoord = null; this.deps.scene.setPendingMove(null); this.deps.store.patchSlice('game', { pendingMove: null }); }
  public clearAIHints(): void { this.hintThinking = false; this.deps.scene.renderHintSuggestions([]); this.deps.store.patchSlice('game', { hintThinking: false }); }
  public refreshForbiddenOverlay(): void {
    const show = this.engine instanceof GomokuEngine && this.engine.phase === 'playing' && this.engine.currentTurn === BLACK && this.deps.settings.get().showForbiddenPoints;
    this.deps.scene.renderPersistentForbiddenPoints(show ? (this.engine as GomokuEngine).getForbiddenPoints() : []);
  }
  public syncMoveNumbersOverlay(visible: boolean): void {
    if (!visible) { this.deps.scene.clearMoveNumbers(); return; }
    const idx = this.engine.phase === 'review' ? this.reviewMoveIndex : this.engine.history.length;
    this.deps.scene.renderMoveNumbers(this.engine.history, idx, this.engine.getSnapshotAtMove(idx).board);
  }
  public toggleMoveNumbers(): boolean { const next = !this.deps.store.select('game').showMoveNumbers; this.deps.settings.setShowMoveNumbers(next, true); this.syncMoveNumbersOverlay(next); return next; }
  public toggleTerritoryHint(): boolean {
    const next = !this.deps.store.select('game').showTerritoryHint;
    this.deps.store.patchSlice('game', { showTerritoryHint: next });
    if (next) this.refreshTerritoryHintOverlay(); else if (this.engine.phase !== 'scoring') this.deps.scene.clearTerritoryMarkers();
    return next;
  }

  public handleHumanPass(): void {
    if (this.deps.getTutorial().isActive()) { this.deps.getTutorial().handlePass(); return; }
    if (!this.isHumanTurn()) return;
    const color = this.engine.currentTurn, rec = this.executePass(color, false, false);
    if (rec && this.isOnline) this.deps.getOnline()?.sendPass(color, rec.moveNumber, this.clock.getSnapshot());
    if (this.engine.phase === 'playing') void this.maybeTriggerAITurn();
  }
  public applyRemoteMove(x: number, y: number, clock?: ClockSnapshot): void {
    const res = this.engine.playMove(x, y); if (!res.valid || !res.record) return;
    this.deps.scene.clearHover(); this.clearAIHints();
    this.afterMovePlaced(res.record, res.capturedCoords ?? [], res.adjacentTotalCount ?? 0, clock, false);
  }
  public applyRemotePass(color: PlayerColor, clock?: ClockSnapshot): void { this.executePass(color, false, true, clock); }
  public applyRemoteDeadToggle(indices: number[]): void {
    if (!this.isOnline || this.engine.phase !== 'scoring') return;
    this.deadStoneMask = this.maskFromIndices(indices); this.deps.audio.playStonePickup('left', true); this.refreshScoringPreview();
  }
  public applyScoreAgreement(indices?: number[]): void {
    if (!this.isOnline) return;
    if (indices && this.engine.phase === 'scoring') { this.deadStoneMask = this.maskFromIndices(indices); this.refreshScoringPreview(); }
    this.deps.store.patchSlice('game', { scoring: { ...this.deps.store.select('game').scoring, active: this.engine.phase === 'scoring', onlineAgreement: this.deps.getOnline()?.getScoreAgreement() ?? null, humanColor: this.deps.isSpectating() ? null : this.engine.config.humanColor } });
  }
  public confirmScoring(): void {
    if (this.deps.getTutorial().isActive()) { this.deps.getTutorial().handleConfirmScore(); return; }
    if (this.engine.phase !== 'scoring' || this.deps.isSpectating()) return;
    if (this.isOnline) { this.deps.getOnline()?.sendScoreAgree(this.deadStoneMask); return; }
    this.finalizeScoringNow();
  }
  public finalizeScoringNow(): void {
    if (this.engine.phase !== 'scoring' || !(this.engine instanceof GoEngine)) return;
    const res = buildScoreGameResult(this.computeScore(this.deadStoneMask));
    this.engine.finalizeScoreResult(res); this.deps.audio.playCeremonialChime('finish'); this.syncGameUI(); this.emitResultModal(res);
  }
  public resumeFromScoring(fromRemote = false): void {
    if (this.engine.phase !== 'scoring' || !(this.engine instanceof GoEngine) || (!fromRemote && this.deps.isSpectating())) return;
    if (this.isOnline && !fromRemote) this.deps.getOnline()?.sendScoreResume();
    this.engine.resumePlayingFromScoring(); this.deadStoneMask.fill(0); this.deps.scene.stoneAnimator.updateDeadMaskVisuals(null);
    if (!this.deps.store.select('game').showTerritoryHint) this.deps.scene.clearTerritoryMarkers();
    this.deps.store.patchSlice('game', { scoring: { active: false, breakdown: null, onlineAgreement: null, humanColor: null } });
    this.clock.startTurn(this.engine.currentTurn); this.syncGameUI(); void this.maybeTriggerAITurn();
  }
  public handleUndo(): void {
    if (this.deps.isSpectating() || this.engine.phase !== 'playing' || this.aiThinking || this.engine.history.length === 0) return;
    if (this.isOnline) {
      if (this.deps.store.select('online').pendingUndo) { this.emitToast('이미 상대방의 무르기 응답을 기다리고 있습니다.'); return; }
      this.deps.requestOnlineUndo(this.engine.currentTurn === this.engine.config.humanColor && this.engine.history.length >= 2 ? 2 : 1); return;
    }
    const steps = this.engine.config.mode === 'ai' && this.engine.history.length >= 2 ? 2 : 1;
    if (this.performUndoSteps(steps)) { this.emitToast(`${steps}수 무르기 완료`); void this.maybeTriggerAITurn(); }
  }
  public performUndoSteps(steps: number, syncedClock?: ClockSnapshot): boolean {
    if (!this.engine.undo(steps)) return false;
    this.bumpGeneration(); this.clearPendingMove(); this.clearAIHints(); this.deps.scene.renderOmokWinningLine(null);
    this.deps.audio.playStonePickup('left', false); this.syncBoardAndOverlays();
    if (syncedClock) this.clock.applySnapshot(syncedClock, this.engine.currentTurn); else this.clock.startTurn(this.engine.currentTurn);
    if (this.isOnline) this.deps.getOnline()?.updateHostMoveCount(this.engine.history.length);
    this.syncGameUI(); return true;
  }
  public handleResign(): void {
    if (this.deps.isSpectating() || this.engine.phase !== 'playing' || this.aiThinking) return;
    const color = this.engine.config.mode === 'local2p' ? this.engine.currentTurn : this.engine.config.humanColor;
    if (this.isOnline) this.deps.getOnline()?.sendResign(color);
    this.finishImmediate(this.engine.resign(color));
  }
  public applyRemoteResign(color: PlayerColor, prefix: string): void {
    if (this.engine.phase === 'playing' || this.engine.phase === 'scoring') { const r = this.engine.resign(color); this.finishImmediate(r, `${prefix} ${r.summaryText}`); }
  }
  public applyRemoteTimeout(color: PlayerColor): void {
    if (this.engine.phase === 'playing') { const r = this.engine.timeout(color); this.finishImmediate(r, `${color === BLACK ? '흑' : '백'} 시간 초과! ${r.summaryText}`); }
  }
  public enterReviewMode(): void {
    this.bumpGeneration(); this.clock.stop(); this.clearPendingMove(); this.clearAIHints(); this.engine.phase = 'review';
    this.deps.scene.clearTerritoryMarkers(); this.deps.scene.renderPersistentForbiddenPoints([]); this.deps.scene.stoneAnimator.updateDeadMaskVisuals(null);
    this.deps.settings.setShowMoveNumbers(true, false); this.scrubReviewMove(this.engine.history.length); this.syncGameUI();
  }
  public scrubReviewMove(moveIdx: number): void {
    this.reviewMoveIndex = Math.max(0, Math.min(this.engine.history.length, moveIdx));
    const snap = this.engine.getSnapshotAtMove(this.reviewMoveIndex);
    this.deps.scene.stoneAnimator.syncBoardSnapshot(snap.board, this.engine.size, snap.captures);
    this.deps.scene.updateMarkers(snap.lastMove?.coord ?? null, snap.lastMove?.color ?? null, snap.lastMove?.koPointAfter ?? null);
    if (this.deps.store.select('game').showMoveNumbers) this.deps.scene.renderMoveNumbers(this.engine.history, this.reviewMoveIndex, snap.board);
    this.deps.store.patchSlice('game', { phase: this.engine.phase, currentTurn: snap.nextTurn, captures: { ...snap.captures }, moveCount: this.engine.history.length, review: { active: true, currentMove: this.reviewMoveIndex, totalMoves: this.engine.history.length, blackWinrates: this.moveBlackWinrates.slice() } });
  }
  public loadParsedSgf(parsed: ParsedSgfGame): void {
    this.deps.getTutorial().exit(true); this.deps.cancelOnlineForLocal(); this.deps.clearOnlineHUD(); this.clearTransientState();
    const cfg: GameConfig = { ...this.engine.config, boardSize: parsed.boardSize, komi: parsed.komi, ruleset: parsed.ruleset, gameType: parsed.gameType, omokRuleset: parsed.omokRuleset, handicap: 0, mode: 'local2p', mainTimeSeconds: 0, byoyomiSeconds: 0, byoyomiPeriods: 0, blackName: parsed.blackName || '흑 (기보)', whiteName: parsed.whiteName || '백 (기보)' };
    this.engine = this.createEngine(cfg);
    for (const pt of parsed.setupBlack) this.engine.setCustomSetupStone(pt.x, pt.y, BLACK);
    for (const pt of parsed.setupWhite) this.engine.setCustomSetupStone(pt.x, pt.y, WHITE);
    if (parsed.initialTurn) this.engine.currentTurn = parsed.initialTurn;
    for (const m of parsed.moves) { this.engine.currentTurn = m.color; if (m.coord === null) { this.engine.pass(); if (this.engine.phase === 'scoring') this.engine.phase = 'playing'; } else this.engine.playMove(m.coord.x, m.coord.y); }
    this.deps.scene.renderOmokWinningLine(null); this.deps.scene.setBoardSize(cfg.boardSize); this.enterReviewMode();
    this.emitToast(`기보 불러오기 완료 (${this.engine.history.length}수) — 복기 모드`);
  }
  public buildSyncSnapshot(roomCode: string, mgr: OnlineMatchManager): SyncSnapshotPayload | null {
    if (!this.isOnline) return null;
    const deadIndices: number[] = []; for (let i = 0; i < this.deadStoneMask.length; i++) if (this.deadStoneMask[i]) deadIndices.push(i);
    const phase = this.engine.phase === 'scoring' ? 'scoring' : this.engine.phase === 'finished' ? 'finished' : 'playing';
    return { roomCode, moves: this.engine.history.map((m) => ({ color: m.color, coord: m.coord ? { ...m.coord } : null })), phase, deadIndices, scoreAgreement: mgr.getScoreAgreement(), clock: this.clock.getSnapshot(), result: this.engine.result ?? null };
  }
  public applySyncSnapshot(snap: SyncSnapshotPayload, force = false): void {
    if (!this.isOnline || (!force && snap.moves.length <= this.engine.history.length)) return;
    this.engine = this.createEngine({ ...this.engine.config }); this.clearPendingMove(); this.clearAIHints(); this.deps.scene.renderOmokWinningLine(null);
    for (const m of snap.moves) { if (m.coord === null) this.engine.pass(); else this.engine.playMove(m.coord.x, m.coord.y); }
    this.syncBoardAndOverlays();
    if (snap.phase === 'scoring') {
      this.engine.phase = 'scoring'; this.deadStoneMask = this.maskFromIndices(snap.deadIndices); this.clock.applySnapshot(snap.clock, null); this.refreshScoringPreview();
      this.deps.store.patchSlice('game', { scoring: { ...this.deps.store.select('game').scoring, active: true, onlineAgreement: snap.scoreAgreement, humanColor: this.deps.isSpectating() ? null : this.engine.config.humanColor } });
    } else if (snap.phase === 'finished' && snap.result) {
      this.engine.phase = 'finished'; this.engine.result = snap.result; this.clock.applySnapshot(snap.clock, null); this.clock.stop();
      if (snap.result.winningLine && snap.result.winningLine.length >= 5) this.deps.scene.renderOmokWinningLine(snap.result.winningLine);
      this.emitResultModal(snap.result);
    } else this.clock.applySnapshot(snap.clock, this.engine.currentTurn);
    this.syncGameUI();
  }
  public applyMoveToScene(x: number, y: number, color: PlayerColor, captured: ReadonlyArray<Coord>, adjacentCount: number): void {
    const gen = this.sessionGeneration, expected = this.engine.history.length;
    this.deps.scene.updateMarkers(null, null, this.engine.koPoint);
    this.deps.scene.stoneAnimator.animateMovePlacement({ x, y, color, captured: captured.slice(), adjacentCount });
    this.schedule(205, () => {
      if (gen !== this.sessionGeneration || this.engine.history.length !== expected || (this.engine.phase !== 'playing' && this.engine.phase !== 'finished')) return;
      this.deps.scene.updateMarkers({ x, y }, color, this.engine.koPoint);
      if (this.deps.store.select('game').showMoveNumbers) this.deps.scene.renderMoveNumbers(this.engine.history, expected, this.engine.board);
    });
    this.refreshForbiddenOverlay();
    if (this.deps.store.select('game').showTerritoryHint && !(this.engine instanceof GomokuEngine)) this.refreshTerritoryHintOverlay();
  }
  public async handleRequestAIHint(): Promise<void> {
    if (!this.isHumanTurn() || this.hintThinking) return;
    if (this.isOnline) { this.emitToast('온라인 대국에서는 공정성을 위해 AI 추천수를 사용할 수 없습니다.', true); return; }
    const gen = this.sessionGeneration; this.hintThinking = true; this.deps.store.patchSlice('game', { hintThinking: true });
    const res = await this.ai.requestMove(this.buildSearchRequest(Math.max(4, this.engine.config.aiDifficulty) as AIDifficulty, true));
    if (this.disposed || gen !== this.sessionGeneration) return;
    this.hintThinking = false; this.deps.store.patchSlice('game', { hintThinking: false });
    if (!res || this.engine.phase !== 'playing' || !this.isHumanTurn()) return;
    const list = res.topSuggestions?.length ? res.topSuggestions : res.coord ? [{ coord: res.coord, winrate: res.winrate, visits: res.simulations }] : [];
    if (!list.length) { this.emitToast('AI가 한수쉼(Pass)을 권장합니다.'); return; }
    this.deps.scene.renderHintSuggestions(list);
    this.emitToast(`AI 추천수 Top ${list.length}: 1순위 ${coordToLabel(list[0].coord.x, list[0].coord.y, this.engine.size)} (승률 ${(list[0].winrate * 100).toFixed(1)}%)`);
  }
  public refreshScoringPreview(): void {
    this.deps.scene.stoneAnimator.updateDeadMaskVisuals(this.deadStoneMask);
    const breakdown = this.computeScore(this.deadStoneMask);
    this.deps.scene.renderTerritoryMap(breakdown.territoryMap);
    this.deps.store.patchSlice('game', { scoring: { ...this.deps.store.select('game').scoring, active: true, breakdown } });
  }
  public syncGameUI(): void {
    this.deps.store.patchSlice('game', { config: { ...this.engine.config }, phase: this.engine.phase, currentTurn: this.engine.currentTurn, captures: { ...this.engine.captures }, moveCount: this.engine.history.length, aiThinking: this.aiThinking, lastResult: this.engine.result });
  }

  private commitHumanMove(x: number, y: number): void {
    const res = this.engine.playMove(x, y);
    if (!res.valid || !res.record) { if (res.reason && res.reason !== 'OCCUPIED') this.emitToast(this.engine.getIllegalReasonKorean(res.reason), true); return; }
    this.deps.scene.clearHover(); this.afterMovePlaced(res.record, res.capturedCoords ?? [], res.adjacentTotalCount ?? 0, undefined, true);
    void this.maybeTriggerAITurn();
  }
  private async maybeTriggerAITurn(): Promise<void> {
    if (this.engine.phase !== 'playing' || this.engine.config.mode !== 'ai' || this.engine.currentTurn === this.engine.config.humanColor) return;
    const gen = this.sessionGeneration, aiColor = this.engine.currentTurn; this.aiThinking = true; this.syncGameUI();
    const [res] = await Promise.all([this.ai.requestMove(this.buildSearchRequest(this.engine.config.aiDifficulty, false)), new Promise<void>((r) => this.schedule(340, r))]);
    if (this.disposed || gen !== this.sessionGeneration) return;
    this.aiThinking = false;
    if (!res || this.engine.phase !== 'playing') { this.syncGameUI(); return; }
    const mv = res.coord ? this.engine.playMove(res.coord.x, res.coord.y) : null;
    if (!mv?.valid || !mv.record || !res.coord) { this.executePass(aiColor, true, false); return; }
    const wr = aiColor === BLACK ? res.winrate : 1 - res.winrate;
    mv.record.winrateAfter = wr; this.moveBlackWinrates[mv.record.moveNumber] = wr;
    this.afterMovePlaced(mv.record, mv.capturedCoords ?? [], mv.adjacentTotalCount ?? 0, undefined, false);
  }
  private afterMovePlaced(rec: MoveRecord, captured: ReadonlyArray<Coord>, adj: number, remoteClock: ClockSnapshot | undefined, sendLocal: boolean): void {
    if (rec.coord) this.applyMoveToScene(rec.coord.x, rec.coord.y, rec.color, captured, adj);
    const finished = Boolean(this.engine.result && (this.engine.phase as string) === 'finished');
    if (finished) this.clock.stop(); else if (remoteClock) this.clock.applySnapshot(remoteClock, this.engine.currentTurn); else this.clock.startTurn(this.engine.currentTurn);
    if (this.isOnline) {
      if (sendLocal && rec.coord) this.deps.getOnline()?.sendMove(rec.coord.x, rec.coord.y, rec.color, rec.moveNumber, this.clock.getSnapshot());
      this.deps.getOnline()?.updateHostMoveCount(this.engine.history.length);
    }
    if (finished && this.engine.result) this.handleGameResultIfFinished(this.engine.result);
    this.syncGameUI();
  }
  private executePass(color: PlayerColor, byAI: boolean, fromRemote: boolean, remoteClock?: ClockSnapshot) {
    const rec = this.engine.pass(); if (!rec) return null;
    if (this.isOnline) this.deps.getOnline()?.updateHostMoveCount(this.engine.history.length);
    this.emitToast(`${color === BLACK ? '흑' : '백'}${byAI ? ' (AI)' : fromRemote ? ' (상대)' : ''}이(가) 한수쉼(Pass) 하였습니다.`);
    this.deps.scene.updateMarkers(null, null, null);
    if (this.engine.phase === 'scoring') { this.enterScoringPhase(); return rec; }
    if (remoteClock) this.clock.applySnapshot(remoteClock, this.engine.currentTurn); else this.clock.startTurn(this.engine.currentTurn);
    this.syncGameUI(); return rec;
  }
  private enterScoringPhase(): void {
    this.clock.pause(); this.deps.scene.clearHover(); this.deps.scene.stoneAnimator.snapAllToRest();
    if (this.deps.store.select('game').showMoveNumbers) this.syncMoveNumbersOverlay(true);
    this.deadStoneMask = estimateDeadStones(this.engine.board, this.engine.size);
    if (this.isOnline) this.deps.getOnline()?.resetScoreAgreement();
    this.deps.store.patchSlice('game', { scoring: { active: true, breakdown: null, onlineAgreement: this.isOnline ? this.deps.getOnline()?.getScoreAgreement() ?? null : null, humanColor: this.isOnline && !this.deps.isSpectating() ? this.engine.config.humanColor : null } });
    this.refreshScoringPreview(); this.syncGameUI(); this.emitToast('연속 한수쉼으로 사석 지정 및 계가 단계에 진입했습니다.');
  }
  private handleClockTimeout(c: PlayerColor): void {
    if (this.engine.phase !== 'playing' || this.deps.isSpectating()) return;
    this.bumpGeneration(); this.ai.cancelPending(); this.aiThinking = false;
    if (this.isOnline) this.deps.getOnline()?.sendTimeout(c);
    const res = this.engine.timeout(c); this.finishImmediate(res, `${c === BLACK ? '흑' : '백'} 초읽기 시간 초과! ${res.summaryText}`);
  }
  private handleGameResultIfFinished(result: GameResult): void {
    const gen = this.sessionGeneration; this.clock.stop(); this.clearPendingMove(); this.refreshForbiddenOverlay();
    if (result.winningLine && result.winningLine.length >= 5) { this.deps.scene.renderOmokWinningLine(result.winningLine); this.deps.audio.playWinCelebrationChime(); }
    else this.deps.audio.playCeremonialChime('finish');
    this.emitToast(result.summaryText);
    this.schedule(520, () => { if (gen === this.sessionGeneration && this.engine.phase === 'finished') this.emitResultModal(result); });
  }
  private finishImmediate(res: GameResult, msg?: string): void { this.bumpGeneration(); this.clock.stop(); this.deps.audio.playCeremonialChime('finish'); this.syncGameUI(); if (msg) this.emitToast(msg); this.emitResultModal(res); }
  private syncBoardAndOverlays(): void {
    this.deps.scene.stoneAnimator.syncBoardSnapshot(this.engine.board, this.engine.size, this.engine.captures);
    const last = this.engine.history[this.engine.history.length - 1] ?? null;
    this.deps.scene.updateMarkers(last?.coord ?? null, last?.color ?? null, this.engine.koPoint); this.refreshForbiddenOverlay();
    if (this.deps.store.select('game').showMoveNumbers) this.syncMoveNumbersOverlay(true);
    if (this.deps.store.select('game').showTerritoryHint && !(this.engine instanceof GomokuEngine)) this.refreshTerritoryHintOverlay();
  }
  private buildSearchRequest(difficulty: AIDifficulty, includeHints: boolean): AISearchRequest {
    const last = this.engine.history[this.engine.history.length - 1] ?? null, isOmok = this.engine.config.gameType === 'omok';
    const initialStones: Array<{ color: PlayerColor; coord: Coord }> = [];
    if (!isOmok) for (let i = 0, sz = this.engine.size; i < sz * sz; i++) { const s = this.engine.initialBoard[i]; if (s === BLACK || s === WHITE) initialStones.push({ color: s, coord: { x: i % sz, y: Math.floor(i / sz) } }); }
    return { board: new Uint8Array(this.engine.board), size: this.engine.size, color: this.engine.currentTurn, ruleset: this.engine.config.ruleset, komi: this.engine.config.komi, koPoint: this.engine.koPoint ? { ...this.engine.koPoint } : null, captures: { ...this.engine.captures }, lastMove: last?.coord ?? null, opponentPassed: last !== null && last.coord === null, moveCount: this.engine.history.length, positionHashes: this.engine instanceof GoEngine ? Array.from(this.engine.positionHashes).map(String) : [], difficulty, gameType: this.engine.config.gameType ?? 'baduk', omokRuleset: this.engine.config.omokRuleset ?? 'renju', includeHints, ...(isOmok ? {} : { initialStones, moveHistory: this.engine.history.map((r) => ({ color: r.color, coord: r.coord ? { ...r.coord } : null })) }) };
  }
  private refreshTerritoryHintOverlay(): void { const s = this.computeScore(estimateDeadStones(this.engine.board, this.engine.size)); this.deps.scene.renderTerritoryMap(s.territoryMap); this.emitToast(s.winner === BLACK ? `형세 추산: 흑 약 ${s.margin}집 우세` : s.winner === WHITE ? `형세 추산: 백 약 ${s.margin}집 우세` : '형세 추산: 팽팽한 균형'); }
  private computeScore(deadStoneMask: Uint8Array) { return calculateScore({ board: this.engine.board, size: this.engine.size, ruleset: this.engine.config.ruleset, komi: this.engine.config.komi, captures: this.engine.captures, deadStoneMask }); }
  private maskFromIndices(indices: number[]): Uint8Array { const m = new Uint8Array(this.engine.size * this.engine.size); for (const i of indices) if (i >= 0 && i < m.length) m[i] = 1; return m; }
  private setPendingCoord(c: Coord, label: string, subLabel: string): void { this.pendingCoord = c; this.deps.scene.setPendingMove(c, this.engine.currentTurn); this.deps.store.patchSlice('game', { pendingMove: { label, subLabel } }); }
  private emitToast(message: string, isError = false): void { this.deps.events.emit('toast', { message, isError }); }
  private emitResultModal(result: GameResult): void { this.deps.events.emit('showResultModal', { result, config: this.engine.config, sessionRole: this.deps.store.select('online').sessionRole }); }
  private resetAsyncAndOverlays(): void { this.bumpGeneration(); this.ai.cancelPending(); this.clock.stop(); this.deps.scene.clearTutorialTargets(); this.aiThinking = false; this.hintThinking = false; this.moveBlackWinrates = []; this.clearPendingMove(); this.clearAIHints(); }
  private bumpGeneration(): void { this.sessionGeneration += 1; for (const id of this.timers) clearTimeout(id); this.timers.clear(); }
  private schedule(ms: number, fn: () => void): void { const id = setTimeout(() => { this.timers.delete(id); if (!this.disposed) fn(); }, ms); this.timers.add(id); }
  public dispose(): void { if (!this.disposed) { this.disposed = true; this.bumpGeneration(); this.clock.stop(); this.ai.cancelPending(); this.ai.dispose(); } }
}
