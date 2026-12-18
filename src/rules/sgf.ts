import {
  BLACK, WHITE, EMPTY, BoardEngine, BoardSize, Coord,
  GameType, OmokRulesetType, PlayerColor, RulesetType,
} from './types';

type SgfNode = Map<string, string[]>;

function coordToSgf(coord: Coord | null): string {
  return coord ? `${String.fromCharCode(97 + coord.x)}${String.fromCharCode(97 + coord.y)}` : '';
}

function sgfToCoord(token: string, size: BoardSize): Coord | null {
  const clean = token.trim();
  if (clean.length === 0 || (clean === 'tt' && size <= 19) || clean.length < 2) return null;
  const x = clean.charCodeAt(0) - 97;
  const y = clean.charCodeAt(1) - 97;
  return x >= 0 && x < size && y >= 0 && y < size ? { x, y } : null;
}

function expandSgfCoords(value: string, size: BoardSize): Coord[] {
  const clean = value.trim();
  const colonIdx = clean.indexOf(':');
  if (colonIdx === -1) {
    const pt = sgfToCoord(clean, size);
    return pt ? [pt] : [];
  }
  const a = sgfToCoord(clean.slice(0, colonIdx), size);
  const b = sgfToCoord(clean.slice(colonIdx + 1), size);
  if (!a || !b) return [];
  const res: Coord[] = [];
  for (let y = Math.min(a.y, b.y); y <= Math.max(a.y, b.y); y++) {
    for (let x = Math.min(a.x, b.x); x <= Math.max(a.x, b.x); x++) res.push({ x, y });
  }
  return res;
}

function escapeSgfText(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\]/g, '\\]');
}

function isUpperAscii(code: number): boolean {
  return code >= 65 && code <= 90;
}

function readBracketValue(sgf: string, startIdx: number): { value: string; nextIdx: number } {
  let i = startIdx + 1;
  let val = '';
  const len = sgf.length;
  while (i < len) {
    const c = sgf[i];
    if (c === '\\') {
      if (++i < len) {
        const next = sgf[i];
        if (next === '\r' && i + 1 < len && sgf[i + 1] === '\n') i++;
        else if (next !== '\r' && next !== '\n') val += next;
        i++;
      }
    } else if (c === ']') {
      return { value: val, nextIdx: i + 1 };
    } else {
      val += c;
      i++;
    }
  }
  return { value: val, nextIdx: i };
}

/** Single-pass bracket-aware SGF main-line parser handling nested variations and escapes. */
function extractMainLineNodes(sgf: string): SgfNode[] {
  const nodes: SgfNode[] = [];
  const stack: Array<{ isMain: boolean; childTaken: boolean }> = [];
  let rootClosed = false;
  let activeNode: SgfNode | null = null;
  let i = 0;
  const len = sgf.length;

  while (i < len) {
    const ch = sgf[i];
    if (ch === '(') {
      if (stack.length === 0) {
        if (rootClosed) break;
        stack.push({ isMain: true, childTaken: false });
      } else {
        const parent = stack[stack.length - 1];
        const isMain = parent.isMain && !parent.childTaken;
        parent.childTaken = true;
        stack.push({ isMain, childTaken: false });
      }
      activeNode = null;
      i++;
    } else if (ch === ')') {
      if (stack.length > 0) {
        stack.pop();
        if (stack.length === 0) rootClosed = true;
      }
      activeNode = null;
      i++;
    } else if (ch === ';') {
      const inMain = stack.length > 0 ? stack[stack.length - 1].isMain : !rootClosed;
      activeNode = inMain ? new Map<string, string[]>() : null;
      if (activeNode) nodes.push(activeNode);
      i++;
    } else if (activeNode && isUpperAscii(sgf.charCodeAt(i))) {
      let keyEnd = i;
      while (keyEnd < len && isUpperAscii(sgf.charCodeAt(keyEnd))) keyEnd++;
      const key = sgf.slice(i, keyEnd);
      i = keyEnd;
      const values: string[] = [];
      while (i < len) {
        while (i < len && sgf.charCodeAt(i) <= 32) i++;
        if (i >= len || sgf[i] !== '[') break;
        const parsed = readBracketValue(sgf, i);
        values.push(parsed.value);
        i = parsed.nextIdx;
      }
      if (values.length > 0) {
        const prev = activeNode.get(key);
        if (prev) prev.push(...values);
        else activeNode.set(key, values);
      }
    } else if (ch === '[') {
      i = readBracketValue(sgf, i).nextIdx;
    } else {
      i++;
    }
  }
  return nodes;
}

export function exportToSgf(engine: BoardEngine): string {
  const cfg = engine.config;
  const isOmok = cfg.gameType === 'omok';
  const dateStr = new Date().toISOString().slice(0, 10);
  const gm = isOmok ? 4 : 1;
  const ru = isOmok
    ? (cfg.omokRuleset ?? 'renju') === 'freestyle' ? 'Freestyle' : 'Renju'
    : cfg.ruleset === 'korean' ? 'Korean' : 'Chinese';
  const pb = escapeSgfText(
    cfg.blackName || (cfg.mode === 'ai' && cfg.humanColor === WHITE ? `AI (Lv.${cfg.aiDifficulty})` : '흑 대국자')
  );
  const pw = escapeSgfText(
    cfg.whiteName || (cfg.mode === 'ai' && cfg.humanColor === BLACK ? `AI (Lv.${cfg.aiDifficulty})` : '백 대국자')
  );

  let re = '';
  if (engine.result) {
    if (engine.result.winner === 'draw') re = 'RE[0]';
    else {
      const w = engine.result.winner === BLACK ? 'B' : 'W';
      re =
        engine.result.reason === 'resign' ? `RE[${w}+R]`
          : engine.result.reason === 'timeout' ? `RE[${w}+T]`
            : engine.result.reason === 'five_in_row' ? `RE[${w}+5]`
              : `RE[${w}+${engine.result.margin ?? 0}]`;
    }
  }

  let header = `(;FF[4]GM[${gm}]CA[UTF-8]AP[Sudam3DBaduk:6.0]SZ[${engine.size}]KM[${isOmok ? 0 : cfg.komi}]RU[${ru}]DT[${dateStr}]PB[${pb}]PW[${pw}]${re}`;
  const setupBlack: Coord[] = [];
  const setupWhite: Coord[] = [];
  const size = engine.size;
  for (let i = 0; i < size * size; i++) {
    const stone = engine.initialBoard[i];
    if (stone === BLACK) setupBlack.push({ x: i % size, y: Math.floor(i / size) });
    else if (stone === WHITE) setupWhite.push({ x: i % size, y: Math.floor(i / size) });
  }

  const handicapCount = !isOmok && cfg.handicap >= 2 ? cfg.handicap : 0;
  if (handicapCount >= 2) header += `HA[${handicapCount}]`;
  if (setupBlack.length > 0) header += `AB${setupBlack.map((pt) => `[${coordToSgf(pt)}]`).join('')}`;
  if (setupWhite.length > 0) header += `AW${setupWhite.map((pt) => `[${coordToSgf(pt)}]`).join('')}`;

  const firstTurn = engine.history.length > 0 ? engine.history[0].color : engine.currentTurn;
  if (handicapCount < 2 && (setupBlack.length > 0 || setupWhite.length > 0) && firstTurn === WHITE) {
    header += 'PL[W]';
  }

  let body = '';
  for (let i = 0; i < engine.history.length; i++) {
    const move = engine.history[i];
    body += `;${move.color === BLACK ? 'B' : 'W'}[${coordToSgf(move.coord)}]`;
  }
  return `${header}${body})\n`;
}

export interface ParsedSgfGame {
  gameType: GameType;
  omokRuleset: OmokRulesetType;
  boardSize: BoardSize;
  komi: number;
  ruleset: RulesetType;
  handicap: number;
  initialTurn?: PlayerColor;
  setupBlack: Coord[];
  setupWhite: Coord[];
  moves: Array<{ color: PlayerColor; coord: Coord | null }>;
  blackName?: string;
  whiteName?: string;
  resultText?: string;
}

export function parseSgf(sgfContent: string): ParsedSgfGame {
  let gameType: GameType = 'baduk';
  let explicitGm = false;
  let omokRuleset: OmokRulesetType = 'renju';
  let boardSize: BoardSize = 19;
  let komi = 6.5;
  let ruleset: RulesetType = 'korean';
  let handicap = 0;
  let initialTurn: PlayerColor | undefined;
  let blackName: string | undefined;
  let whiteName: string | undefined;
  let resultText: string | undefined;

  const nodes = extractMainLineNodes(sgfContent);
  const setupBlack: Coord[] = [];
  const setupWhite: Coord[] = [];
  const moves: Array<{ color: PlayerColor; coord: Coord | null }> = [];

  if (nodes.length > 0) {
    const root = nodes[0];
    // Pass 1: resolve metadata (GM/SZ/RU) before decoding setup coordinates
    const gmVal = root.get('GM')?.[0];
    if (gmVal) {
      const gm = parseInt(gmVal, 10);
      if (!Number.isNaN(gm)) {
        explicitGm = true;
        gameType = gm === 4 || gm === 5 ? 'omok' : 'baduk';
      }
    }
    const szVal = root.get('SZ')?.[0];
    if (szVal) {
      const sz = parseInt(szVal, 10);
      if (sz === 9 || sz === 13 || sz === 15 || sz === 19) {
        boardSize = sz;
        if (sz === 15 && !explicitGm) gameType = 'omok';
      }
    }
    const kmVal = root.get('KM')?.[0];
    if (kmVal) {
      const km = parseFloat(kmVal);
      if (!Number.isNaN(km)) komi = km;
    }
    const ruVal = root.get('RU')?.[0];
    if (ruVal) {
      if (/freestyle|gomoku/i.test(ruVal)) { omokRuleset = 'freestyle'; gameType = 'omok'; }
      else if (/renju/i.test(ruVal)) { omokRuleset = 'renju'; gameType = 'omok'; }
      else if (/chinese|area|aga/i.test(ruVal)) ruleset = 'chinese';
      else ruleset = 'korean';
    }
    const haVal = root.get('HA')?.[0];
    if (haVal) {
      const ha = parseInt(haVal, 10);
      if (!Number.isNaN(ha)) handicap = ha;
    }
    const plVal = root.get('PL')?.[0]?.trim().toUpperCase();
    if (plVal === 'B') initialTurn = BLACK;
    else if (plVal === 'W') initialTurn = WHITE;

    blackName = root.get('PB')?.[0] || undefined;
    whiteName = root.get('PW')?.[0] || undefined;
    resultText = root.get('RE')?.[0] || undefined;

    // Pass 2: root-only setup stones (AB/AW/AE) with compressed range support
    const setupGrid = new Uint8Array(boardSize * boardSize);
    const applySetup = (values: string[] | undefined, color: 0 | 1 | 2) => {
      if (!values) return;
      for (const v of values) for (const pt of expandSgfCoords(v, boardSize)) setupGrid[pt.y * boardSize + pt.x] = color;
    };
    applySetup(root.get('AB'), BLACK);
    applySetup(root.get('AW'), WHITE);
    applySetup(root.get('AE'), EMPTY);
    for (let i = 0; i < setupGrid.length; i++) {
      if (setupGrid[i] === BLACK) setupBlack.push({ x: i % boardSize, y: Math.floor(i / boardSize) });
      else if (setupGrid[i] === WHITE) setupWhite.push({ x: i % boardSize, y: Math.floor(i / boardSize) });
    }
  }

  for (const node of nodes) {
    const bVals = node.get('B');
    if (bVals && bVals.length > 0) moves.push({ color: BLACK, coord: sgfToCoord(bVals[0], boardSize) });
    const wVals = node.get('W');
    if (wVals && wVals.length > 0) moves.push({ color: WHITE, coord: sgfToCoord(wVals[0], boardSize) });
  }

  return {
    gameType, omokRuleset, boardSize, komi, ruleset, handicap, initialTurn,
    setupBlack, setupWhite, moves, blackName, whiteName, resultText,
  };
}
