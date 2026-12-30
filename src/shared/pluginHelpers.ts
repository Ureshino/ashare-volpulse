import {
  LAST_MINUTE_INDEX,
  minuteIndexToLabel as coreMinuteIndexToLabel,
} from '../core/tradingClock';
import { evaluateVolumePriceQuadrant } from '../core/volumePriceQuadrant';
import { PLUGIN_SERIES_LENGTH } from './constants';
import type {
  PluginHelpers,
  PluginSymbolView,
  PluginVolumePriceQuadrant,
} from './pluginTypes';

/**
 * 计算长度固定 241 的分时均价线（VWAP = cumTurnoverCny / cumVolumeShares）：
 * - 槽位 0（09:25）固定为 null；槽位 1..240 对应 minuteIndex 0..239
 * - 严格基于输入 symbolView.todaySeries 计算（回放模式下已防前视截断）
 * - 成交量 <= 0 或缺失槽位恒返回 null，绝不补零
 */
export function calcPluginVwapSeries(symbolView: PluginSymbolView | null | undefined): Array<number | null> {
  const result = new Array<number | null>(PLUGIN_SERIES_LENGTH).fill(null);
  if (!symbolView || !Array.isArray(symbolView.todaySeries)) {
    return result;
  }
  for (const bar of symbolView.todaySeries) {
    if (!bar) continue;
    const m = bar.minuteIndex;
    if (!Number.isInteger(m) || m < 0 || m > LAST_MINUTE_INDEX) continue;
    if (
      typeof bar.cumVolumeShares === 'number' &&
      Number.isFinite(bar.cumVolumeShares) &&
      bar.cumVolumeShares > 0 &&
      typeof bar.cumTurnoverCny === 'number' &&
      Number.isFinite(bar.cumTurnoverCny) &&
      bar.cumTurnoverCny >= 0
    ) {
      result[m + 1] = bar.cumTurnoverCny / bar.cumVolumeShares;
    }
  }
  return result;
}

/**
 * 计算滚动简单均值（跳过槽位 0 集合竞价；窗口内存在 null 或非有限数时返回 null）
 */
export function calcPluginMa(
  values: ReadonlyArray<number | null>,
  window: number
): Array<number | null> {
  const len = Array.isArray(values) ? values.length : 0;
  const result = new Array<number | null>(len).fill(null);
  if (len <= 1 || !Number.isInteger(window) || window < 1) {
    return result;
  }

  for (let i = 1; i < len; i++) {
    if (i < window) {
      result[i] = null;
      continue;
    }
    let sum = 0;
    let valid = true;
    for (let j = i - window + 1; j <= i; j++) {
      const v = values[j];
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        valid = false;
        break;
      }
      sum += v;
    }
    result[i] = valid ? sum / window : null;
  }
  return result;
}

/**
 * 将 minuteIndex 映射为 HH:mm：
 * - -1 → "09:25"（集合竞价）
 * - 0..239 → "09:30".."14:59"（严格对齐 src/core/tradingClock.ts）
 * - 越界值安全返回 ""（绝不抛异常）
 */
export function pluginMinuteIndexToLabel(minuteIndex: number): string {
  if (minuteIndex === -1) return '09:25';
  if (!Number.isInteger(minuteIndex) || minuteIndex < 0 || minuteIndex > LAST_MINUTE_INDEX) {
    return '';
  }
  return coreMinuteIndexToLabel(minuteIndex);
}

/**
 * 将图表槽位 slotIndex ∈ [0, 240] 映射为时间标签（0 → "09:25"，1 → "09:30"，240 → "15:00"；越界返回 ""）
 */
export function pluginSlotIndexToLabel(slotIndex: number): string {
  if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= PLUGIN_SERIES_LENGTH) {
    return '';
  }
  if (slotIndex === 0) return '09:25';
  if (slotIndex === PLUGIN_SERIES_LENGTH - 1) return '15:00';
  return coreMinuteIndexToLabel(slotIndex - 1);
}

/**
 * 按量级格式化人民币成交额（如 "1.28万亿"、"864.5亿"、"3.4亿"、"5,820万"）
 */
export function pluginFormatTurnover(cny: number | null | undefined): string {
  if (cny === null || cny === undefined || !Number.isFinite(cny)) {
    return '—';
  }
  const abs = Math.abs(cny);
  const sign = cny < 0 ? '-' : '';
  if (abs >= 1e12) {
    return `${sign}${(abs / 1e12).toFixed(2)}万亿`;
  }
  if (abs >= 1e8) {
    return `${sign}${(abs / 1e8).toFixed(1)}亿`;
  }
  if (abs >= 1e4) {
    return `${sign}${Math.round(abs / 1e4).toLocaleString('en-US')}万`;
  }
  return `${sign}${Math.round(abs)}元`;
}

/**
 * 计算单标的当前量价四象限（复用 src/core/volumePriceQuadrant.ts，大盘/降级/平量/平盘返回 null）
 */
export function calcPluginVolumePriceQuadrant(
  symbolView: PluginSymbolView | null | undefined
): PluginVolumePriceQuadrant | null {
  if (!symbolView || symbolView.degraded || !symbolView.metrics) {
    return null;
  }
  return evaluateVolumePriceQuadrant({
    volumeState: symbolView.metrics.volumeState,
    changePct: symbolView.quote?.changePct ?? null,
    price: symbolView.quote?.price ?? null,
    prevClose: symbolView.quote?.prevClose ?? null,
    prevSeries: symbolView.prevSeries,
    degraded: symbolView.degraded,
  });
}

/** 创建冻结的 PluginHelpers 实例供插件上下文复用 */
export function createPluginHelpers(): PluginHelpers {
  return Object.freeze({
    calcVwapSeries: calcPluginVwapSeries,
    calcMa: calcPluginMa,
    minuteIndexToLabel: pluginMinuteIndexToLabel,
    slotIndexToLabel: pluginSlotIndexToLabel,
    formatTurnover: pluginFormatTurnover,
    calcVolumePriceQuadrant: calcPluginVolumePriceQuadrant,
  });
}
