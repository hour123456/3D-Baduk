import type { BoardSize, Coord, MoveRecord, PlayerColor } from '../rules/types';
import type {
  BoardGrainIntensity,
  GridLineContrast,
  LightingTheme,
  PhysicsIntensity,
  StoneMotionStyle,
  UserSettings,
  VisualQuality,
} from '../settings/SettingsManager';

export type {
  BoardGrainIntensity,
  GridLineContrast,
  LightingTheme,
  PhysicsIntensity,
  StoneMotionStyle,
  VisualQuality,
};

/** Alias for placement animation style used by v6 scene modules. */
export type PlacementMotionStyle = StoneMotionStyle;

export type CameraPreset = 'default' | 'white' | 'top' | 'true_top' | 'cinema';

export interface BoardGridMetrics {
  size: BoardSize;
  boardWidth: number;
  boardDepth: number;
  slabThickness: number;
  gridSpanX: number;
  gridSpanZ: number;
  cellX: number;
  cellZ: number;
  stoneRadius: number;
  stoneHeight: number;
}

export interface GobanVisualOptions {
  grainIntensity?: BoardGrainIntensity;
  lineContrast?: GridLineContrast;
}

export interface BoardWorldPoint {
  x: number;
  y: number;
  z: number;
}

export interface HoverStatus {
  coord: Coord | null;
  valid: boolean;
  reason?: string;
}

export interface HoverFeedback {
  valid: boolean;
  reason?: string;
  showGhost: boolean;
  color: PlayerColor;
}

export type OverlayHighlightKind =
  | 'target'
  | 'warning'
  | 'info'
  | 'hint'
  | 'last_move'
  | 'ko'
  | 'forbidden'
  | 'pending';

export interface OverlayHighlight {
  x: number;
  y: number;
  kind: OverlayHighlightKind;
  rank?: number;
  color?: PlayerColor;
  label?: string;
}

export interface TutorialTargetHighlight {
  x: number;
  y: number;
  kind: 'target' | 'warning' | 'info';
}

export interface SceneSuggestion {
  coord: Coord;
  winrate: number;
  visits: number;
}

export interface SceneFacadeCallbacks {
  onIntersectionHover: (x: number, y: number) => HoverFeedback;
  onIntersectionClick: (x: number, y: number, pointerType?: string) => void;
  onHoverLeave: () => void;
  isPointOccupied?: (x: number, y: number) => boolean;
  isScoringPhase?: () => boolean;
  onHoverStatusChange?: (status: HoverStatus) => void;
}

export interface SceneAudioPort {
  ensureReady?: () => void;
  playBowlRattle?: (side: 'left' | 'right', intensity?: number, isBlackBowl?: boolean) => void;
  playStonePickup?: (side: 'left' | 'right', isBlack?: boolean) => void;
  playStonePlace?: (params: {
    normX: number;
    normY: number;
    force?: number;
    isBlack: boolean;
    adjacentStones?: number;
  }) => void;
  playCaptureToLid?: (
    capturedCount: number,
    existingPrisoners: number,
    side: 'left' | 'right',
    capturedAreBlack?: boolean
  ) => void;
  playStoneCollisionClink?: (impulse: number, isBlack: boolean, pan?: number) => void;
}

export interface SceneInitOptions {
  boardSize?: BoardSize;
  initialSettings?: Partial<UserSettings>;
  audio?: SceneAudioPort;
  maxDpr?: number;
}

export interface RenderStats {
  fps: number;
  frameTimeMs: number;
  drawCalls: number;
  triangles: number;
  activeStoneCount: number;
  awakePhysicsCount: number;
  shadowMapUpdates: number;
  isIdle: boolean;
  pixelRatio: number;
  quality: VisualQuality;
  contextLost: boolean;
}

export interface TextureTierConfig {
  quality: VisualQuality;
  boardMapSize: number;
  sideMapSize: number;
  propMapSize: number;
  shadowMapSize: number;
  maxDpr: number;
  anisotropy: number;
  enablePostProcessing: boolean;
}

export interface LightingThemePreset {
  theme: LightingTheme;
  backgroundHex: number;
  fogHex: number;
  fogDensity: number;
  environmentIntensity: number;
  exposure: number;
  hemiSkyHex: number;
  hemiGroundHex: number;
  hemiIntensity: number;
  keyColorHex: number;
  keyIntensity: number;
  fillColorHex: number;
  fillIntensity: number;
  lanternIntensity: number;
}

export interface SceneOverlaySnapshot {
  lastMove: Coord | null;
  lastColor: PlayerColor | null;
  koPoint: Coord | null;
  pendingMove: { coord: Coord; color: PlayerColor } | null;
  forbiddenPoints: ReadonlyArray<Coord>;
  hints: ReadonlyArray<SceneSuggestion>;
  winningLine: ReadonlyArray<Coord> | null;
  territoryMap: Int8Array | null;
  tutorialTargets: ReadonlyArray<TutorialTargetHighlight>;
  moveHistory?: ReadonlyArray<MoveRecord>;
  upToMoveCount?: number;
}

export interface StonePlacementRequest {
  x: number;
  y: number;
  color: PlayerColor;
  captured?: ReadonlyArray<Coord>;
  adjacentCount?: number;
  instant?: boolean;
}

export type TextureWorkerKind =
  | 'goban_top_wood'
  | 'goban_side_wood'
  | 'goban_end_wood'
  | 'jujube_wood'
  | 'tatami'
  | 'maru_floor'
  | 'silk_brocade'
  | 'mother_of_pearl';

export interface TextureWorkerRequest {
  id: number;
  kind: TextureWorkerKind;
  width: number;
  height: number;
  seed: number;
  variant?: number;
}

export interface TextureWorkerResponse {
  id: number;
  kind: TextureWorkerKind;
  width: number;
  height: number;
  pixels: Uint8ClampedArray;
}
