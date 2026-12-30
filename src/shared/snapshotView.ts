import { computeChangePct, resolvePrevClose } from '../core/volumePriceQuadrant';
import type { SymbolEnergySnapshot } from './types';

/**
 * 读取单标的当前累计成交额：
 * 优先实时快照，复盘/盘前无快照时回退至能量指标或分时序列末点；
 * 全部缺失时返回 null，绝不补零。
 */
export function resolveSymbolTurnover(item: SymbolEnergySnapshot | null | undefined): number | null {
  if (!item) return null;
  if (item.quote && Number.isFinite(item.quote.turnover)) {
    return item.quote.turnover;
  }
  if (
    item.metrics &&
    item.metrics.todayCumTurnover !== null &&
    Number.isFinite(item.metrics.todayCumTurnover)
  ) {
    return item.metrics.todayCumTurnover;
  }
  const lastBar = item.todaySeries.length > 0 ? item.todaySeries[item.todaySeries.length - 1] : null;
  if (lastBar && Number.isFinite(lastBar.cumTurnover)) {
    return lastBar.cumTurnover;
  }
  return null;
}

/**
 * 解析单标的昨收（prevClose）：
 * 实盘优先采用 quote.prevClose（有限且 > 0）；无实时快照时仅当 prevSeries 含收盘分钟
 * （minuteIndex === 239）时回退该收盘价，绝不拿盘中残缺末点冒充昨收。
 */
export function resolveSymbolPrevClose(
  item: SymbolEnergySnapshot | null | undefined
): number | null {
  if (!item) return null;
  return resolvePrevClose({
    quotePrevClose: item.quote?.prevClose,
    prevSeries: item.prevSeries,
  });
}

/**
 * 读取单标的涨跌幅百分比：
 * 优先采用现价与昨收均有效的实时快照 quote.changePct；无有效快照时基于现价与严格昨收推算；缺失返回 null。
 */
export function resolveSymbolChangePct(item: SymbolEnergySnapshot | null | undefined): number | null {
  if (!item) return null;
  if (
    item.quote &&
    Number.isFinite(item.quote.price) &&
    item.quote.price > 0 &&
    Number.isFinite(item.quote.prevClose) &&
    item.quote.prevClose > 0 &&
    Number.isFinite(item.quote.changePct)
  ) {
    return item.quote.changePct;
  }
  const price = resolveSymbolPrice(item);
  const prevClose = resolveSymbolPrevClose(item);
  return computeChangePct(price, prevClose);
}

/**
 * 读取单标的最新价格/点位：优先实时快照，复盘无快照时回退至分时序列末点价格。
 */
export function resolveSymbolPrice(item: SymbolEnergySnapshot | null | undefined): number | null {
  if (!item) return null;
  if (item.quote && Number.isFinite(item.quote.price) && item.quote.price > 0) {
    return item.quote.price;
  }
  const lastToday =
    item.todaySeries.length > 0 ? item.todaySeries[item.todaySeries.length - 1] : null;
  if (lastToday && Number.isFinite(lastToday.price) && lastToday.price > 0) {
    return lastToday.price;
  }
  return null;
}
