/**
 * 量价四象限纯领域判定引擎（纯 TypeScript，零 Electron/DOM/IO 依赖）
 *
 * 严格对齐 docs/specs/volume-price-quadrant.md：
 * - 量能：当前生效基线与放缩量阈值下的 volumeState（仅 EXPANDING / SHRINKING 进入象限）
 * - 价格：相对昨收的当日涨跌幅，严格按 > +0.1% 上涨、< -0.1% 下跌、[-0.1%, +0.1%]（含 ±0.1%）平盘
 * - 昨收（prevClose）：实盘优先采用 quote.prevClose（需有限且 > 0）；无实时快照时仅采信
 *   上一交易日收盘分钟（minuteIndex === 239）的收盘价，绝不以盘中残缺末点冒充昨收
 * - 任一信号不可用、平量、平盘、标的降级 degraded 或全局陈旧 stale 时一律返回 null
 */

import type { VolumeState } from './energyEngine';

/** 平盘涨跌幅绝对值边界（百分比数值，0.1 表示 ±0.1%） */
export const VOLUME_PRICE_FLAT_THRESHOLD_PCT = 0.1;

/**
 * IEEE 754 浮点边界容差（百分点）：
 * 消除真实价格如 (30.03 - 30) / 30 * 100 = 0.1000000000000038、
 * (0.999 - 1.0) / 1.0 * 100 = -0.10000000000000009 的舍入误差；
 * 远小于 A 股最小价格跳动产生的涨跌幅增量（>= 1e-4%），不影响真实超阈值判定。
 */
const FLAT_BOUNDARY_EPSILON = 1e-9;

/** 连续交易收盘分钟索引（15:00 归入最后一根 239） */
export const CLOSE_MINUTE_INDEX = 239;

export type VolumePriceQuadrant =
  | 'EXPANDING_UP'
  | 'EXPANDING_DOWN'
  | 'SHRINKING_UP'
  | 'SHRINKING_DOWN';

export type PriceDirection = 'UP' | 'DOWN' | 'FLAT' | 'UNAVAILABLE';

export interface MinutePricePoint {
  readonly minuteIndex: number;
  readonly price: number;
}

export interface VolumePriceQuadrantInput {
  /** 当前生效基线与阈值下的放缩量状态 */
  readonly volumeState: VolumeState | null | undefined;
  /**
   * 相对昨收的当日涨跌幅百分比（如 1.25 表示 +1.25%）。
   * 若省略或无法采信，则结合 price 与解析后的昨收计算。
   */
  readonly changePct?: number | null;
  /** 当日现价或该分钟收盘价（若显式传入但 <= 0 或非有限数，直接判定价格信号不可用） */
  readonly price?: number | null;
  /** 实盘快照昨收 quote.prevClose（需有限且 > 0） */
  readonly prevClose?: number | null;
  /** 上一交易日分时序列（仅当包含 minuteIndex === 239 且价格 > 0 时回退作为昨收） */
  readonly prevSeries?: readonly MinutePricePoint[] | null;
  /** 该标的数据是否降级（注意：纯日历推断降级 calendarDegraded 不应传入此处） */
  readonly degraded?: boolean;
  /** 全局行情是否陈旧 */
  readonly stale?: boolean;
}

function isValidPositivePrice(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

/**
 * 解析标的昨收（prevClose）：
 * 1. 优先采用有限且 > 0 的实时快照 quote.prevClose；
 * 2. 缺失或无效时，仅当 prevSeries 存在收盘分钟（minuteIndex === 239）且价格有限 > 0 时回退使用，
 *    绝不拿盘中残缺末点冒充昨收；
 * 3. 均不可用时返回 null。
 */
export function resolvePrevClose(params: {
  readonly quotePrevClose?: number | null;
  readonly prevSeries?: readonly MinutePricePoint[] | null;
}): number | null {
  if (isValidPositivePrice(params.quotePrevClose)) {
    return params.quotePrevClose;
  }
  const series = params.prevSeries;
  if (!series || series.length === 0) {
    return null;
  }
  for (let i = series.length - 1; i >= 0; i--) {
    const bar = series[i];
    if (bar.minuteIndex === CLOSE_MINUTE_INDEX && isValidPositivePrice(bar.price)) {
      return bar.price;
    }
  }
  return null;
}

/**
 * 基于现价与昨收计算涨跌幅百分比数值（如 +1.5 表示 +1.5%）；任一无效或 <= 0 返回 null。
 */
export function computeChangePct(
  price: number | null | undefined,
  prevClose: number | null | undefined
): number | null {
  if (!isValidPositivePrice(price) || !isValidPositivePrice(prevClose)) {
    return null;
  }
  return ((price - prevClose) / prevClose) * 100;
}

/**
 * 判定当日价格方向：
 * - changePct > +0.1% → UP
 * - changePct < -0.1% → DOWN
 * - -0.1% <= changePct <= +0.1%（含恰好 ±0.1%）→ FLAT
 * - 缺失或非有限数 → UNAVAILABLE
 */
export function classifyPriceDirection(changePct: number | null | undefined): PriceDirection {
  if (typeof changePct !== 'number' || !Number.isFinite(changePct)) {
    return 'UNAVAILABLE';
  }
  const upperBound = VOLUME_PRICE_FLAT_THRESHOLD_PCT + FLAT_BOUNDARY_EPSILON;
  if (changePct > upperBound) {
    return 'UP';
  }
  if (changePct < -upperBound) {
    return 'DOWN';
  }
  return 'FLAT';
}

/**
 * 组合量能状态与当日价格方向，输出量价四象限；不满足条件或受降级/陈旧抑制时返回 null。
 */
export function evaluateVolumePriceQuadrant(
  input: VolumePriceQuadrantInput
): VolumePriceQuadrant | null {
  if (input.degraded || input.stale) {
    return null;
  }
  if (input.volumeState !== 'EXPANDING' && input.volumeState !== 'SHRINKING') {
    return null;
  }
  if (input.price !== undefined && !isValidPositivePrice(input.price)) {
    return null;
  }

  let effectiveChangePct: number | null;
  const hasPrevCloseContext = input.prevClose !== undefined || input.prevSeries !== undefined;

  if (!hasPrevCloseContext) {
    effectiveChangePct =
      typeof input.changePct === 'number' && Number.isFinite(input.changePct)
        ? input.changePct
        : null;
  } else {
    const resolvedPrevClose = resolvePrevClose({
      quotePrevClose: input.prevClose,
      prevSeries: input.prevSeries,
    });
    if (resolvedPrevClose === null) {
      return null;
    }
    if (
      isValidPositivePrice(input.prevClose) &&
      typeof input.changePct === 'number' &&
      Number.isFinite(input.changePct)
    ) {
      effectiveChangePct = input.changePct;
    } else {
      effectiveChangePct = computeChangePct(input.price ?? null, resolvedPrevClose);
    }
  }

  const priceDirection = classifyPriceDirection(effectiveChangePct);
  if (priceDirection === 'UP') {
    return input.volumeState === 'EXPANDING' ? 'EXPANDING_UP' : 'SHRINKING_UP';
  }
  if (priceDirection === 'DOWN') {
    return input.volumeState === 'EXPANDING' ? 'EXPANDING_DOWN' : 'SHRINKING_DOWN';
  }
  return null;
}
