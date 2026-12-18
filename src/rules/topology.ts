import { BoardSize, Coord } from './types';

const GO_LETTERS = 'ABCDEFGHJKLMNOPQRST';

export interface BoardTopology {
  readonly size: BoardSize;
  readonly total: number;
  /** Packed orthogonal neighbors; cell i spans [neighborOffsets[i], neighborOffsets[i + 1]). */
  readonly neighbors: Int16Array;
  readonly neighborOffsets: Uint16Array;
  /** Orthogonal neighbor count per cell (2, 3, or 4). */
  readonly neighborCounts: Uint8Array;
  /** Packed diagonal neighbors; cell i spans [diagonalOffsets[i], diagonalOffsets[i + 1]). */
  readonly diagonals: Int16Array;
  readonly diagonalOffsets: Uint16Array;
}

const TOPOLOGY_CACHE = new Map<BoardSize, BoardTopology>();

function buildTopology(size: BoardSize): BoardTopology {
  const total = size * size;
  const neighborOffsets = new Uint16Array(total + 1);
  const neighborCounts = new Uint8Array(total);
  const diagonalOffsets = new Uint16Array(total + 1);

  const nbrList: number[] = [];
  const diagList: number[] = [];

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = y * size + x;
      neighborOffsets[idx] = nbrList.length;
      if (x > 0) nbrList.push(idx - 1);
      if (x < size - 1) nbrList.push(idx + 1);
      if (y > 0) nbrList.push(idx - size);
      if (y < size - 1) nbrList.push(idx + size);
      neighborCounts[idx] = nbrList.length - neighborOffsets[idx];

      diagonalOffsets[idx] = diagList.length;
      if (x > 0 && y > 0) diagList.push(idx - size - 1);
      if (x < size - 1 && y > 0) diagList.push(idx - size + 1);
      if (x > 0 && y < size - 1) diagList.push(idx + size - 1);
      if (x < size - 1 && y < size - 1) diagList.push(idx + size + 1);
    }
  }
  neighborOffsets[total] = nbrList.length;
  diagonalOffsets[total] = diagList.length;

  return {
    size,
    total,
    neighbors: Int16Array.from(nbrList),
    neighborOffsets,
    neighborCounts,
    diagonals: Int16Array.from(diagList),
    diagonalOffsets,
  };
}

export function getBoardTopology(size: BoardSize): BoardTopology {
  let cached = TOPOLOGY_CACHE.get(size);
  if (!cached) {
    cached = buildTopology(size);
    TOPOLOGY_CACHE.set(size, cached);
  }
  return cached;
}

export function coordToLabel(x: number, y: number, size: BoardSize): string {
  const col = GO_LETTERS[x] ?? '?';
  const row = size - y;
  return `${col}${row}`;
}

export function getStarPoints(size: BoardSize): Coord[] {
  if (size === 19) {
    const pts = [3, 9, 15];
    const res: Coord[] = [];
    for (const y of pts) for (const x of pts) res.push({ x, y });
    return res;
  }
  if (size === 15) {
    return [
      { x: 3, y: 3 },
      { x: 11, y: 3 },
      { x: 7, y: 7 },
      { x: 3, y: 11 },
      { x: 11, y: 11 },
    ];
  }
  if (size === 13) {
    const pts = [3, 6, 9];
    const res: Coord[] = [];
    for (const y of pts) for (const x of pts) res.push({ x, y });
    return res;
  }
  return [
    { x: 2, y: 2 },
    { x: 6, y: 2 },
    { x: 4, y: 4 },
    { x: 2, y: 6 },
    { x: 6, y: 6 },
  ];
}

export function getHandicapCoordinates(size: BoardSize, handicap: number): Coord[] {
  if (handicap < 2) return [];
  const clamped = Math.min(9, Math.max(2, Math.floor(handicap)));
  const low = size === 9 ? 2 : 3;
  const mid = Math.floor(size / 2);
  const high = size - 1 - low;

  const upperRight: Coord = { x: high, y: low };
  const lowerLeft: Coord = { x: low, y: high };
  const lowerRight: Coord = { x: high, y: high };
  const upperLeft: Coord = { x: low, y: low };
  const center: Coord = { x: mid, y: mid };
  const leftSide: Coord = { x: low, y: mid };
  const rightSide: Coord = { x: high, y: mid };
  const topSide: Coord = { x: mid, y: low };
  const bottomSide: Coord = { x: mid, y: high };

  switch (clamped) {
    case 2:
      return [upperRight, lowerLeft];
    case 3:
      return [upperRight, lowerLeft, lowerRight];
    case 4:
      return [upperRight, lowerLeft, lowerRight, upperLeft];
    case 5:
      return [upperRight, lowerLeft, lowerRight, upperLeft, center];
    case 6:
      return [upperRight, lowerLeft, lowerRight, upperLeft, leftSide, rightSide];
    case 7:
      return [upperRight, lowerLeft, lowerRight, upperLeft, leftSide, rightSide, center];
    case 8:
      return [upperRight, lowerLeft, lowerRight, upperLeft, leftSide, rightSide, topSide, bottomSide];
    case 9:
    default:
      return [upperRight, lowerLeft, lowerRight, upperLeft, leftSide, rightSide, topSide, bottomSide, center];
  }
}
