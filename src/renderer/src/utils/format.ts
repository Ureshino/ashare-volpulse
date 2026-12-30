import {
  extractAlertBaselineTag,
  formatBaselineCopy,
  type BaselineCopyLabels,
} from '../../../core/baselineEngine';
import { evaluateVolumePriceQuadrant } from '../../../core/volumePriceQuadrant';
import { isExchangeFundSymbol } from '../../../shared/constants';
import { resolveSymbolPrice } from '../../../shared/snapshotView';
import type {
  MarketPhaseType,
  ProviderId,
  SymbolEnergySnapshot,
  VolumePriceQuadrantType,
  VolumeStateType,
} from '../../../shared/types';
export { extractAlertBaselineTag, formatBaselineCopy, type BaselineCopyLabels };
export {
  resolveSymbolChangePct,
  resolveSymbolPrevClose,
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

export function formatVolumeState(state: VolumeStateType | undefined): {
  label: string;
  tone: 'up' | 'down' | 'flat' | 'muted';
} {
  switch (state) {
    case 'EXPANDING':
      return { label: '放量', tone: 'up' };
    case 'SHRINKING':
      return { label: '缩量', tone: 'down' };
    case 'FLAT':
      return { label: '平量', tone: 'flat' };
    default:
      return { label: '待比对', tone: 'muted' };
  }
}

export interface VolumePriceQuadrantDisplay {
  readonly label: '放量上涨' | '放量下跌' | '缩量上涨' | '缩量下跌';
  readonly badgeClass:
    | 'badge-vp-expanding-up'
    | 'badge-vp-expanding-down'
    | 'badge-vp-shrinking-up'
    | 'badge-vp-shrinking-down';
  readonly bgColor: string;
  readonly textColor: string;
  readonly borderColor: string;
}

/**
 * 量价四象限展示语义映射：
 * - 颜色严格红涨绿跌并跟随价格方向（上涨红系、下跌绿系）
 * - 放量采用实底强调，缩量采用浅底描边区分
 */
export function formatVolumePriceQuadrant(
  quadrant: VolumePriceQuadrantType
): VolumePriceQuadrantDisplay {
  switch (quadrant) {
    case 'EXPANDING_UP':
      return {
        label: '放量上涨',
        badgeClass: 'badge-vp-expanding-up',
        bgColor: 'rgba(218, 54, 51, 0.88)',
        textColor: '#ffffff',
        borderColor: 'rgba(255, 123, 114, 0.72)',
      };
    case 'EXPANDING_DOWN':
      return {
        label: '放量下跌',
        badgeClass: 'badge-vp-expanding-down',
        bgColor: 'rgba(35, 134, 54, 0.88)',
        textColor: '#ffffff',
        borderColor: 'rgba(86, 211, 100, 0.72)',
      };
    case 'SHRINKING_UP':
      return {
        label: '缩量上涨',
        badgeClass: 'badge-vp-shrinking-up',
        bgColor: 'rgba(248, 81, 73, 0.08)',
        textColor: '#ff948d',
        borderColor: 'rgba(248, 81, 73, 0.58)',
      };
    case 'SHRINKING_DOWN':
      return {
        label: '缩量下跌',
        badgeClass: 'badge-vp-shrinking-down',
        bgColor: 'rgba(46, 160, 67, 0.08)',
        textColor: '#6ee27e',
        borderColor: 'rgba(46, 160, 67, 0.58)',
      };
  }
}

export interface SymbolStatusBadgeView {
  readonly label: string;
  readonly badgeClass: string;
  readonly quadrant: VolumePriceQuadrantType | null;
  readonly title?: string;
}

/**
 * 统一解析单只指数/自选股的状态徽章（用于标准模式 HUD、详情标的头部、复盘控制台标的头部）：
 * 1. 全局行情陈旧 → 显式展示「陈旧」告警徽章，抑制四象限；
 * 2. 标的降级（不含纯日历推断降级 calendarDegraded）→ 显式展示「降级」告警徽章，抑制四象限；
 * 3. 非降级且满足量价四象限 → 展示四字量价象限徽章；
 * 4. 其余平量/平盘/缺信号场景 → 回退至既有两字量能徽章（放量/缩量/平量/待比对）。
 */
export function resolveSymbolStatusBadge(
  item: SymbolEnergySnapshot | null | undefined,
  options?: { stale?: boolean }
): SymbolStatusBadgeView {
  if (options?.stale) {
    return {
      label: '陈旧',
      badgeClass: 'badge-warn',
      quadrant: null,
      title: '全局行情数据陈旧，暂不判定量价状态',
    };
  }
  if (item?.degraded) {
    return {
      label: '降级',
      badgeClass: 'badge-warn',
      quadrant: null,
      title: item.degradedReason ?? '该标的数据降级，暂不判定量价状态',
    };
  }
  if (item) {
    const quadrant = evaluateVolumePriceQuadrant({
      volumeState: item.metrics?.volumeState,
      changePct: item.quote?.changePct,
      price: item.quote ? item.quote.price : resolveSymbolPrice(item),
      prevClose: item.quote ? item.quote.prevClose : null,
      prevSeries: item.prevSeries,
      degraded: item.degraded,
      stale: options?.stale,
    });
    if (quadrant) {
      const meta = formatVolumePriceQuadrant(quadrant);
      return {
        label: meta.label,
        badgeClass: meta.badgeClass,
        quadrant,
      };
    }
  }
  const vol = formatVolumeState(item?.metrics?.volumeState);
  return {
    label: vol.label,
    badgeClass: `badge-${vol.tone}`,
    quadrant: null,
  };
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
export function formatProviderLabel(
  providerId: ProviderId | null | undefined,
  customDisplayName?: string | null
): string {
  if (!providerId) return '—';
  if (providerId === 'custom') {
    const trimmed = customDisplayName?.trim();
    return trimmed || '自定义源';
  }
  return providerId;
}

export function formatClockTime(timestampMs: number | null | undefined): string {
  if (!timestampMs || !Number.isFinite(timestampMs)) return '—';
  const shifted = new Date(timestampMs + SHANGHAI_OFFSET_MS);
  const hh = String(shifted.getUTCHours()).padStart(2, '0');
  const mm = String(shifted.getUTCMinutes()).padStart(2, '0');
  const ss = String(shifted.getUTCSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

export function formatDirectVolumePriceQuadrant(state: string | null | undefined, changePct: number | null | undefined, degraded = false) {
  if (degraded || typeof changePct !== 'number' || !Number.isFinite(changePct) || Math.abs(changePct) <= 0.1) return null;
  if (state === 'EXPANDING') return { label: changePct > 0 ? '放量上涨' : '放量下跌', tone: changePct > 0 ? 'strong-up' as const : 'strong-down' as const };
  if (state === 'SHRINKING') return { label: changePct > 0 ? '缩量上涨' : '缩量下跌', tone: changePct > 0 ? 'up' as const : 'down' as const };
  return null;
}
