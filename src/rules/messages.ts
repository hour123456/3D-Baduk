import { BLACK, GameType, PlayerColor } from './types';

export const DRAW_FULL_BOARD_TEXT = '무승부 (만판)';
export const DRAW_AGREED_TEXT = '합의 무승부';
export const DRAW_SCORE_TEXT = '빅 (무승부)';

export function getIllegalReasonKorean(reason?: string): string {
  switch (reason) {
    case 'KO':
      return '패(Ko) 자리입니다. 딴 곳에 패감을 쓴 뒤 따낼 수 있습니다.';
    case 'SUPERKO':
      return '동형반복(초패) 금지 자리입니다.';
    case 'SUICIDE':
      return '활로가 없는 자살수 자리에는 착수할 수 없습니다.';
    case 'OCCUPIED':
      return '이미 돌이 놓여 있는 자리입니다.';
    case 'DOUBLE_THREE':
      return '렌주룰 흑 금수(삼삼 · 3·3) 자리에는 착수할 수 없습니다.';
    case 'DOUBLE_FOUR':
      return '렌주룰 흑 금수(사사 · 4·4) 자리에는 착수할 수 없습니다.';
    case 'OVERLINE':
      return '렌주룰 흑 금수(장목 · 6목 이상) 자리에는 착수할 수 없습니다.';
    default:
      return '착수할 수 없는 자리입니다.';
  }
}

export function formatScoreResultText(winner: PlayerColor | 'draw', margin: number): string {
  if (winner === 'draw') return DRAW_SCORE_TEXT;
  const label = winner === BLACK ? '흑' : '백';
  return `${label} ${margin}집 승`;
}

export function formatEndResultText(
  winner: PlayerColor,
  reason: 'resign' | 'timeout' | 'five_in_row',
  gameType: GameType,
  winLength = 5
): string {
  const label = winner === BLACK ? '흑' : '백';
  if (reason === 'timeout') {
    return `${label} 시간승`;
  }
  if (reason === 'five_in_row') {
    return `${label} 오목 승 (${winLength}목 완성)`;
  }
  return gameType === 'omok' ? `${label} 기권승` : `${label} 불계승`;
}
