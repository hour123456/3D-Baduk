import {
  BoardGrainIntensity, GridLineContrast, LightingTheme, PhysicsIntensity,
  PlacementInputMode, StoneMotionStyle, UILayoutMode, UserSettings, VisualQuality,
} from '../../settings/SettingsManager';
import { AppStore } from '../../app/AppStore';
import { AppActions } from '../../app/types';
import { createDisposableGroup, el, ModalStackManager, on } from '../dom';
import { createField, createSegGroup, SegGroupHandle, SegItem } from './SetupModal';

const PERSIST_DEBOUNCE_MS = 180;

export interface SettingsModalOptions {
  store: AppStore;
  actions: AppActions;
  modals: ModalStackManager;
  onToast: (msg: string, isError?: boolean) => void;
}

export class SettingsModal {
  public readonly element: HTMLElement;
  private readonly store: AppStore;
  private readonly actions: AppActions;
  private readonly modals: ModalStackManager;
  private readonly onToast: (msg: string, isError?: boolean) => void;
  private readonly disposables = createDisposableGroup();

  private readonly segs: Record<string, SegGroupHandle> = {};
  private readonly checks: Record<string, HTMLInputElement> = {};
  private readonly brightnessSliderEl: HTMLInputElement;
  private readonly brightnessLabelEl: HTMLElement;
  private readonly volumeSliderEl: HTMLInputElement;
  private readonly volumeLabelEl: HTMLElement;
  private readonly muteBtnEl: HTMLButtonElement;

  private brightnessRaf: number | null = null;
  private pendingBrightness: number | null = null;
  private brightnessSaveTimer: number | null = null;
  private volumeRaf: number | null = null;
  private pendingVolume: number | null = null;
  private volumeSaveTimer: number | null = null;

  constructor(options: SettingsModalOptions) {
    this.store = options.store; this.actions = options.actions;
    this.modals = options.modals; this.onToast = options.onToast;
    const s = this.store.select('settings');

    const seg = (key: string, id: string, items: ReadonlyArray<SegItem>, val: string, cb: (v: string) => void) =>
      (this.segs[key] = createSegGroup(id, items, val, cb)).element;
    const check = (id: string, title: string, desc: string, key: keyof UserSettings) => {
      const input = el('input', { id, type: 'checkbox', checked: Boolean(s[key]) });
      this.disposables.add(on(input, 'change', () => this.syncDOM(this.actions.updateSettings({ [key]: input.checked } as Partial<UserSettings>))));
      this.checks[key] = input;
      return el('label', { className: 'toggle-row' },
        el('div', { className: 'toggle-row-text' }, el('span', { className: 'toggle-row-title', text: title }), el('span', { className: 'toggle-row-desc', text: desc })), input);
    };
    const section = (title: string, ...children: HTMLElement[]) =>
      el('div', { className: 'options-section' }, el('div', { className: 'options-section-title', text: title }), ...children);

    const bPct = Math.round((s.lightingBrightness ?? 1) * 100);
    this.brightnessLabelEl = el('strong', { id: 'lbl-opt-brightness', className: 'slider-val-badge', text: `${bPct}%` });
    this.brightnessSliderEl = el('input', { id: 'slider-opt-brightness', type: 'range', className: 'opt-range-slider', min: '50', max: '150', step: '5', value: String(bPct) });
    const vPct = Math.round((s.soundVolume ?? 0.78) * 100);
    this.volumeLabelEl = el('strong', { id: 'lbl-opt-volume', className: 'slider-val-badge', text: `${vPct}%` });
    this.volumeSliderEl = el('input', { id: 'slider-opt-volume', type: 'range', className: 'opt-range-slider', min: '0', max: '100', step: '1', value: String(vPct) });
    this.muteBtnEl = el('button', {
      id: 'btn-opt-mute', type: 'button', className: `btn btn-sm${s.soundMuted ? ' btn-danger' : ''}`,
      text: s.soundMuted ? '음소거됨 (해제)' : '음향 켜짐 (음소거)', on: { click: () => this.actions.toggleMute() },
    });

    const card = el('div', { className: 'modal-card modal-options-card' },
      el('div', { className: 'modal-header' }, el('h2', { text: '대국 환경 · 모션 · 시점 옵션' }), el('button', { id: 'btn-close-options', type: 'button', className: 'btn btn-sm', text: '닫기', on: { click: () => this.close() } })),
      section('그래픽 마감 및 퀄리티 (Visual Quality & Finish)',
        seg('quality', 'seg-opt-quality', [['ultra', '극상 장인 마감 (Ultra)'], ['high', '고급 마감 (High)'], ['standard', '표준 성능 (Standard)']], s.visualQuality, (v) => {
          const q = v as VisualQuality;
          this.syncDOM(this.actions.updateSettings({ visualQuality: q, bloomEnabled: q !== 'standard', ornateFinishEnabled: q !== 'standard' }));
        }),
        el('div', { className: 'toggle-list' },
          check('opt-bloom', 'HDR 블룸 및 부드러운 안티에일리어싱 (Bloom · SMAA)', '따뜻한 호롱불 잔광과 바둑돌·황동 장식의 고급 광택 및 계단 현상 억제를 적용합니다.', 'bloomEnabled'),
          check('opt-ornate-finish', '화려한 전통 나전칠기 · 비단 방석 · 한옥 등불 마감', '반상 옆 다탁의 자개 문양, 청홍 비단 방석, 황동 장식과 공기 중 부유 먼지를 표현합니다.', 'ornateFinishEnabled'))),
      section('착수 모션 (Placement Motion)',
        seg('motion', 'seg-opt-motion', [['realistic', '실사 손가락 착수 (기본)'], ['classic_bowl', '기존 바둑통 포물선'], ['instant', '즉시 착수']], s.stoneMotionStyle, (v) => this.syncDOM(this.actions.updateSettings({ stoneMotionStyle: v as StoneMotionStyle }))),
        el('div', { className: 'option-hint', text: '실사 손가락 착수는 바둑알이 판 위 근거리에서 테두리로 닿았다가 딱! 눕는 탄성 감쇠 모션을 적용합니다.' })),
      section('진짜 90° 수직뷰 & 모바일 시점',
        el('div', { className: 'toggle-list' },
          check('opt-true-vertical', '원근 왜곡 없는 90° 정밀 수직뷰 기본 적용', '대국 시작 시 평면 직교(Orthographic) 90° 수직 시점을 기본으로 사용합니다.', 'trueVerticalView'),
          check('opt-auto-mobile-vertical', '모바일 세로 화면 자동 맞춤 수직뷰', '스마트폰 세로 화면에서 여백 없이 반상이 꽉 차는 수직뷰를 자동 적용합니다.', 'autoMobileVerticalView'),
          check('opt-lock-vertical-rot', '수직뷰 회전 잠금 (실수 시점 틀어짐 방지)', '수직뷰 상태에서 손가락 드래그로 카메라가 회전하지 않도록 고정합니다.', 'lockVerticalRotation'))),
      section('모바일 & 착수 실수 방지',
        seg('input', 'seg-opt-input', [['auto', '자동 (PC 즉시/모바일 확인)'], ['confirm', '2단계 확인 착수'], ['double_tap', '두 번 탭'], ['instant', '원터치 즉시']], s.inputMode, (v) => this.syncDOM(this.actions.updateSettings({ inputMode: v as PlacementInputMode }))),
        el('div', { className: 'toggle-list' },
          check('opt-touch-loupe', '터치 드래그 2.6× 정밀 확대경 사용', '모바일 터치 시 손가락 위 오프셋 원형 루페로 정확한 교차점을 미리 확인합니다.', 'touchLoupeEnabled'))),
      section('UI 레이아웃 & 반상 격자선 가시성 (모바일 선명도)',
        createField('화면 인터페이스 (UI) 모드', seg('uiLayout', 'seg-opt-ui-layout', [['auto', '자동 (PC / 모바일 맞춤)'], ['mobile', '모바일 전용 컴팩트 UI'], ['desktop', 'PC 와이드 UI']], s.uiLayoutMode, (v) => this.syncDOM(this.actions.updateSettings({ uiLayoutMode: v as UILayoutMode }))), 'form-section compact'),
        createField('반상 나무결 농도 (배경 무늬 진하기)', seg('grain', 'seg-opt-grain', [['classic', '전통 나뭇결'], ['soft', '부드러운 은은결'], ['plain', '단색 무지 (최고 시인성)']], s.boardGrainIntensity, (v) => this.syncDOM(this.actions.updateSettings({ boardGrainIntensity: v as BoardGrainIntensity }))), 'form-section compact'),
        createField('바둑판 가로·세로 선 대비 (선명도)', seg('contrast', 'seg-opt-line-contrast', [['normal', '기본 먹선'], ['bold', '진한 먹선'], ['high', '고대비 선명+밝은 외곽선']], s.gridLineContrast, (v) => this.syncDOM(this.actions.updateSettings({ gridLineContrast: v as GridLineContrast }))), 'form-section compact'),
        el('button', { id: 'btn-opt-mobile-visibility', type: 'button', className: 'btn btn-sm btn-gold btn-full-width', text: '📱 모바일 추천: 은은결 + 고대비 격자선 즉시 적용', on: { click: () => { this.syncDOM(this.actions.updateSettings({ boardGrainIntensity: 'soft', gridLineContrast: 'high' })); this.onToast('모바일 선명 격자선 프리셋(은은결 + 고대비)이 적용되었습니다.'); } } })),
      section('물리 엔진 · 반상 조명 테마 및 밝기',
        createField('강체 물리 충돌 시뮬레이션', seg('physics', 'seg-opt-physics', [['realistic', '실감 물리 (미세 밀림·탄성·접지)'], ['subtle', '표준 물리'], ['minimal', '경량 (저전력)']], s.physicsIntensity, (v) => this.syncDOM(this.actions.updateSettings({ physicsIntensity: v as PhysicsIntensity }))), 'form-section compact'),
        createField('조명 분위기', seg('lighting', 'seg-opt-lighting', [['hanok_warm', '전통 한옥'], ['studio_bright', '밝은 대국실'], ['night_lantern', '야간 호롱불']], s.lightingTheme, (v) => this.syncDOM(this.actions.updateSettings({ lightingTheme: v as LightingTheme }))), 'form-section compact'),
        el('div', {}, el('div', { className: 'slider-label-row' }, el('span', { className: 'form-label', text: '반상 조명 밝기 (눈부심 조절)' }), this.brightnessLabelEl), this.brightnessSliderEl)),
      section('기타 보조 및 음향',
        el('div', { className: 'options-audio-row' }, this.muteBtnEl, el('span', { className: 'form-label', text: '볼륨' }), this.volumeSliderEl, this.volumeLabelEl),
        el('div', { className: 'toggle-list' },
          check('opt-show-forbidden', '오목 렌주룰 흑 금수 자리(✕) 표시', '흑 차례일 때 3·3 / 4·4 / 장목 금수 교차점을 보드에 표기합니다.', 'showForbiddenPoints'),
          check('opt-show-coords', '반상 좌표 눈금 표시', '비자나무 반상 가장자리의 영문/숫자 좌표를 표시합니다.', 'showCoordinates'))),
      el('div', { className: 'options-footer' },
        el('button', { id: 'btn-options-reset', type: 'button', className: 'btn', text: '기본값 복원', on: { click: () => { this.syncDOM(this.actions.resetSettings()); this.onToast('옵션이 기본값으로 복원되었습니다.'); } } }),
        el('button', { id: 'btn-options-close-footer', type: 'button', className: 'btn btn-gold', text: '설정 저장 후 닫기', on: { click: () => this.close() } }))
    );

    this.element = el('div', { id: 'modal-options', className: 'modal-backdrop hidden' }, card);
    this.disposables.add(on(this.brightnessSliderEl, 'input', () => this.scheduleBrightness(Number(this.brightnessSliderEl.value))));
    this.disposables.add(on(this.brightnessSliderEl, 'change', () => this.flushBrightness()));
    this.disposables.add(on(this.volumeSliderEl, 'input', () => this.scheduleVolume(Number(this.volumeSliderEl.value))));
    this.disposables.add(on(this.volumeSliderEl, 'change', () => this.flushVolume()));
    this.disposables.add(this.modals.register('options', this.element, {
      dialogEl: card, ariaLabel: '대국 환경 옵션', dismissOnBackdrop: true, dismissOnEscape: true,
      onClose: () => { this.flushBrightness(); this.flushVolume(); },
    }));
    this.disposables.add(this.store.subscribe('settings', (next) => this.syncDOM(next)));
    this.disposables.add(() => this.cancelPendingTimers());
    this.syncDOM(s);
  }

  private scheduleBrightness(pct: number): void {
    this.brightnessLabelEl.textContent = `${pct}%`; this.pendingBrightness = pct / 100;
    if (this.brightnessRaf === null) {
      this.brightnessRaf = window.requestAnimationFrame(() => {
        this.brightnessRaf = null;
        if (this.pendingBrightness !== null) this.actions.updateSettings({ lightingBrightness: this.pendingBrightness }, { persist: false });
      });
    }
    if (this.brightnessSaveTimer !== null) window.clearTimeout(this.brightnessSaveTimer);
    this.brightnessSaveTimer = window.setTimeout(() => this.flushBrightness(), PERSIST_DEBOUNCE_MS);
  }
  private flushBrightness(): void {
    if (this.brightnessSaveTimer !== null) { window.clearTimeout(this.brightnessSaveTimer); this.brightnessSaveTimer = null; }
    if (this.pendingBrightness === null) return;
    const val = this.pendingBrightness; this.pendingBrightness = null;
    this.actions.updateSettings({ lightingBrightness: val }, { persist: true });
  }
  private scheduleVolume(pct: number): void {
    this.volumeLabelEl.textContent = `${pct}%`; this.pendingVolume = pct / 100;
    if (this.volumeRaf === null) {
      this.volumeRaf = window.requestAnimationFrame(() => {
        this.volumeRaf = null;
        if (this.pendingVolume !== null) this.actions.setVolume(this.pendingVolume, false);
      });
    }
    if (this.volumeSaveTimer !== null) window.clearTimeout(this.volumeSaveTimer);
    this.volumeSaveTimer = window.setTimeout(() => this.flushVolume(), PERSIST_DEBOUNCE_MS);
  }
  private flushVolume(): void {
    if (this.volumeSaveTimer !== null) { window.clearTimeout(this.volumeSaveTimer); this.volumeSaveTimer = null; }
    if (this.pendingVolume === null) return;
    const val = this.pendingVolume; this.pendingVolume = null;
    this.actions.setVolume(val, true);
  }
  private cancelPendingTimers(): void {
    if (this.brightnessRaf !== null) { window.cancelAnimationFrame(this.brightnessRaf); this.brightnessRaf = null; }
    if (this.brightnessSaveTimer !== null) { window.clearTimeout(this.brightnessSaveTimer); this.brightnessSaveTimer = null; }
    if (this.volumeRaf !== null) { window.cancelAnimationFrame(this.volumeRaf); this.volumeRaf = null; }
    if (this.volumeSaveTimer !== null) { window.clearTimeout(this.volumeSaveTimer); this.volumeSaveTimer = null; }
  }
  public syncDOM(s: UserSettings): void {
    this.segs.quality.setValue(s.visualQuality); this.segs.motion.setValue(s.stoneMotionStyle);
    this.segs.input.setValue(s.inputMode); this.segs.uiLayout.setValue(s.uiLayoutMode);
    this.segs.grain.setValue(s.boardGrainIntensity); this.segs.contrast.setValue(s.gridLineContrast);
    this.segs.physics.setValue(s.physicsIntensity); this.segs.lighting.setValue(s.lightingTheme);
    if (this.pendingBrightness === null) {
      const pct = Math.round((s.lightingBrightness ?? 1) * 100);
      this.brightnessSliderEl.value = String(pct); this.brightnessLabelEl.textContent = `${pct}%`;
    }
    if (this.pendingVolume === null) {
      const pct = Math.round((s.soundVolume ?? 0.78) * 100);
      this.volumeSliderEl.value = String(pct); this.volumeLabelEl.textContent = `${pct}%`;
    }
    this.muteBtnEl.textContent = s.soundMuted ? '음소거됨 (해제)' : '음향 켜짐 (음소거)';
    this.muteBtnEl.classList.toggle('btn-danger', s.soundMuted);
    for (const [key, input] of Object.entries(this.checks)) input.checked = Boolean(s[key as keyof UserSettings]);
  }
  public open(): void { this.syncDOM(this.store.select('settings')); this.modals.open('options'); }
  public close(): void { this.modals.close('options'); }
  public dispose(): void { this.flushBrightness(); this.flushVolume(); this.disposables.dispose(); }
}
