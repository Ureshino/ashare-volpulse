import { isExchangeFundSymbol } from '../../../shared/constants';
import type { MarketPhaseType, VolumeStateType } from '../../../shared/types';
export {
  resolveSymbolChangePct,
  resolveSymbolPrice,
  resolveSymbolTurnover,
} from '../../../shared/snapshotView';

export function formatPrice(
  price: number | null | undefined,
  symbol?: string | null
): string {
  if (price === null || price === undefined || !Number.isFinite(price) || price <= 0) {
    return '—';
  }
  if (isExchangeFundSymbol(symbol)) {
    return price.toFixed(3);
  }
  return price >= 1000 ? price.toFixed(1) : price.toFixed(2);
}

export function formatSlopeTrend(
  slope: number | null | undefined,
  windowMultiple: number | null | undefined,
  surgeSlopeThreshold = 3.0,
  shrinkSlopeThreshold = -3.0,
  options?: { postCloseReview?: boolean }
): {
  arrow: string;
  label: string;
  tone: 'surge' | 'shrink' | 'up' | 'down' | 'flat';
} {
  if (slope === null || slope === undefined || !Number.isFinite(slope)) {
    return { arrow: '·', label: '斜率待计算', tone: 'flat' };
  }
  const slopeStr = `${slope > 0 ? '+' : ''}${slope.toFixed(2)}%/分`;
  const multStr =
    windowMultiple !== null && windowMultiple !== undefined && Number.isFinite(windowMultiple)
      ? ` · ${windowMultiple.toFixed(2)}x`
      : '';

  // 盘后/休市静态复盘态：保留尾盘斜率数值，但去掉「急放/急缩」动态告警标签与红绿高亮
  if (options?.postCloseReview) {
    return { arrow: '', label: `尾盘 ${slopeStr}${multStr}`, tone: 'flat' };
  }

  if (slope >= surgeSlopeThreshold) {
    return { arrow: '▲', label: `急放 ${slopeStr}${multStr}`, tone: 'surge' };
  }
  if (slope <= shrinkSlopeThreshold) {
    return { arrow: '▼', label: `急缩 ${slopeStr}${multStr}`, tone: 'shrink' };
  }
  if (slope >= 0.8) {
    return { arrow: '↗', label: `${slopeStr}${multStr}`, tone: 'up' };
  }
  if (slope <= -0.8) {
    return { arrow: '↘', label: `${slopeStr}${multStr}`, tone: 'down' };
  }
  return { arrow: '→', label: `${slopeStr}${multStr}`, tone: 'flat' };
}

export function formatTurnover(amountYuan: number | null | undefined): string {
  if (amountYuan === null || amountYuan === undefined || !Number.isFinite(amountYuan)) {
    return '—';
  }
  const abs = Math.abs(amountYuan);
  const sign = amountYuan < 0 ? '-' : '';
  if (abs >= 1e12) {
    return `${sign}${(abs / 1e12).toFixed(2)} 万亿`;
  }
  if (abs >= 1e8) {
    return `${sign}${(abs / 1e8).toFixed(1)} 亿`;
  }
  if (abs >= 1e4) {
    return `${sign}${Math.round(abs / 1e4).toLocaleString('zh-CN')} 万`;
  }
  return `${sign}${Math.round(abs)} 元`;
}

export function formatSignedTurnover(amountYuan: number | null | undefined): string {
  if (amountYuan === null || amountYuan === undefined || !Number.isFinite(amountYuan)) {
    return '—';
  }
  const formatted = formatTurnover(Math.abs(amountYuan));
  if (amountYuan > 0) return `+${formatted}`;
  if (amountYuan < 0) return `-${formatted}`;
  return formatted;
}

export function formatSignedPct(pct: number | null | undefined, digits = 1): string {
  if (pct === null || pct === undefined || !Number.isFinite(pct)) {
    return '—';
  }
  const sign = pct > 0 ? '+' : '';
  return `${sign}${pct.toFixed(digits)}%`;
}

/** A 股红涨绿跌语义类：严格 >0 为红，严格 <0 为绿，平盘 0 或缺失保持中性色 */
export function getSignedToneClass(value: number | null | undefined): '' | 'tone-up' | 'tone-down' {
  if (value === null || value === undefined || !Number.isFinite(value) || value === 0) {
    return '';
  }
  return value > 0 ? 'tone-up' : 'tone-down';
}

/** A 股红涨绿跌十六进制色值（供 ECharts Tooltip 等内联样式使用） */
export function getSignedToneColor(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value) || value === 0) {
    return '#e6edf3';
  }
  return value > 0 ? '#ff7b72' : '#56d364';
}

export function formatVolumeState(state: VolumeStateType | undefined, changePct?: number | null): {
  label: string;
  tone: 'up' | 'down' | 'flat' | 'muted' | 'strong-up' | 'strong-down';
} {
  const directional = typeof changePct === 'number' && Number.isFinite(changePct) && Math.abs(changePct) > 0.1;
  switch (state) {
    case 'EXPANDING':
      if (directional) return { label: changePct! > 0 ? '放量上涨' : '放量下跌', tone: changePct! > 0 ? 'strong-up' : 'strong-down' };
      return { label: '放量', tone: 'up' };
    case 'SHRINKING':
      if (directional) return { label: changePct! > 0 ? '缩量上涨' : '缩量下跌', tone: changePct! > 0 ? 'up' : 'down' };
      return { label: '缩量', tone: 'down' };
    case 'FLAT':
      return { label: '平量', tone: 'flat' };
    default:
      return { label: '待比对', tone: 'muted' };
  }
}

export function formatPhaseLabel(phase: MarketPhaseType | undefined): string {
  switch (phase) {
    case 'PRE_MARKET':
      return '盘前';
    case 'OPEN_AUCTION':
      return '集合竞价';
    case 'AUCTION_GAP':
      return '竞价间隙';
    case 'MORNING_SESSION':
      return '早盘交易';
    case 'LUNCH_BREAK':
      return '午休折叠';
    case 'AFTERNOON_SESSION':
      return '午盘交易';
    case 'POST_MARKET':
      return '盘后复盘';
    case 'CLOSED_DAY':
      return '休市复盘';
    default:
      return '初始化';
  }
}

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;

/** 严格按北京时间（Asia/Shanghai, UTC+8）格式化时钟，独立于宿主机时区 */
export function formatClockTime(timestampMs: number | null | undefined): string {
  if (!timestampMs || !Number.isFinite(timestampMs)) return '—';
  const shifted = new Date(timestampMs + SHANGHAI_OFFSET_MS);
  const hh = String(shifted.getUTCHours()).padStart(2, '0');
  const mm = String(shifted.getUTCMinutes()).padStart(2, '0');
  const ss = String(shifted.getUTCSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

export function formatVolumePriceQuadrant(quadrant: string | null | undefined): { label: string; tone: 'up' | 'down' | 'strong-up' | 'strong-down' } | null {
  switch (quadrant) {
    case 'EXPANDING_UP': return { label: '放量上涨', tone: 'strong-up' };
    case 'EXPANDING_DOWN': return { label: '放量下跌', tone: 'strong-down' };
    case 'SHRINKING_UP': return { label: '缩量上涨', tone: 'up' };
    case 'SHRINKING_DOWN': return { label: '缩量下跌', tone: 'down' };
    default: return null;
  }
}

export function formatDirectVolumePriceQuadrant(state: string | null | undefined, changePct: number | null | undefined, degraded = false) {
  if (degraded || typeof changePct !== 'number' || !Number.isFinite(changePct) || Math.abs(changePct) <= 0.1) return null;
  if (state === 'EXPANDING') {
    return changePct > 0
      ? { label: '放量上涨', tone: 'strong-up' as const }
      : { label: '放量下跌', tone: 'strong-down' as const };
  }
  if (state === 'SHRINKING') {
    return changePct > 0
      ? { label: '缩量上涨', tone: 'up' as const }
      : { label: '缩量下跌', tone: 'down' as const };
  }
  return null;
}
