import type { KlineBarRow, MinuteKlinePeriod } from '../shared/kline';
import { computeKlineMa } from '../shared/kline';

/**
 * 「当日回踩到位」判定（纯函数，零 Electron / DOM / 网络依赖）。
 *
 * 规则（由用户确认的口径）：
 * 1. 分别看 15 分钟与 30 分钟级别，MA55 用**该周期自身的** 55 根均线（不是日线 MA55）；
 * 2. 触及：该周期 K 线的**最低价**触及 MA55 上方 0.3% 以内（`low <= MA55 * 1.003`）；
 *    允许短暂假跌破，但跌破幅度不得超过 2%（`low >= MA55 * 0.98`），
 *    否则暴跌穿透支撑（如跌 8% 后拉回）会被误当成「回踩到位」。
 * 3. 没有继续下跌：**触及后的下一根**收盘价重新站上 MA55（`nextClose >= MA55`）；
 * 4. 只考察**当日**的 K 线（回踩必须是今天发生的）；
 * 5. 附加前提：当日 5 分钟级别已经有一次收在自身 MA55 上方（即今天先涨过这条线，之后才回踩），
 *    否则「回落至 MA55」没有意义。
 *
 * 任何一条数据缺失都返回「未触发」并给出原因，绝不用模拟值或补零凑结果。
 */

/** 触及 MA55 的容差：最低价与 MA55 的距离在 0.3% 以内即视为触及（含极小幅假跌破） */
export const PULLBACK_TOUCH_TOLERANCE = 0.003;

/**
 * 假跌破容差：允许最低价短暂跌到 MA55 下方（假跌破），但跌破幅度不得超过 2%。
 * 没有这层保护时，「暴跌 8% 后在下一根收回去」也会被当成回踩到位。
 */
export const PULLBACK_MAX_BREAKDOWN_TOLERANCE = 0.02;

/** 参与判定的分钟周期 */
export const PULLBACK_PERIODS: readonly MinuteKlinePeriod[] = ['m15', 'm30'];

export interface PullbackTouch {
  /** 触发判定的周期 */
  period: MinuteKlinePeriod;
  /** 触及 MA55 的那根 K 线时间（YYYY-MM-DD HH:mm） */
  barTime: string;
  /** 该根 K 线对应的 MA55 */
  ma55: number;
  /** 该根 K 线的最低价 */
  low: number;
  /** 下一根 K 线的收盘价（确认止跌） */
  confirmClose: number;
}

export interface PullbackEvaluationResult {
  triggered: boolean;
  /** 命中的周期明细（15 分钟 / 30 分钟可能同时命中） */
  touches: PullbackTouch[];
  /** 未触发时的原因，触发时为 null */
  reason: string | null;
}

export interface PullbackEvaluationInput {
  /** 15 分钟 K 线（需包含足够历史以计算 MA55） */
  bars15: readonly KlineBarRow[];
  /** 30 分钟 K 线（需包含足够历史以计算 MA55） */
  bars30: readonly KlineBarRow[];
  /** 5 分钟 K 线（需包含足够历史以计算 MA55，内部只考察当日部分） */
  bars5: readonly KlineBarRow[];
  /** 当前交易日（YYYY-MM-DD） */
  tradeDate: string;
}

function isValidNumber(value: number | null | undefined): value is number {
  return value !== null && value !== undefined && Number.isFinite(value);
}

/** K 线时间是否属于指定交易日（兼容 `YYYY-MM-DD HH:mm` 与 `YYYY-MM-DD`） */
function isBarOfDate(bar: KlineBarRow, tradeDate: string): boolean {
  return typeof bar.time === 'string' && bar.time.startsWith(tradeDate);
}

/**
 * 找出指定周期上「当日触及 MA55 且随后止跌」的最后一根 K 线。
 *
 * 从倒数第二根往前扫（必须有下一根才能确认止跌），返回第一个命中的。
 */
export function findPullbackTouch(
  bars: readonly KlineBarRow[],
  period: MinuteKlinePeriod,
  tradeDate: string
): PullbackTouch | null {
  if (bars.length < 2) return null;
  const maSeries = computeKlineMa(bars, 55);
  for (let index = bars.length - 2; index >= 0; index -= 1) {
    const bar = bars[index];
    if (!bar || !isBarOfDate(bar, tradeDate)) continue;
    const ma55 = maSeries[index];
    if (!isValidNumber(ma55) || ma55 <= 0) continue;
    if (!isValidNumber(bar.low)) continue;
    // 触及：最低价落在 MA55 上方 0.3% 以内，或短暂假跌破（低于 MA55 但不超过 2%）
    if (bar.low > ma55 * (1 + PULLBACK_TOUCH_TOLERANCE)) continue;
    if (bar.low < ma55 * (1 - PULLBACK_MAX_BREAKDOWN_TOLERANCE)) continue;
    const nextBar = bars[index + 1];
    if (!nextBar || !isValidNumber(nextBar.close)) continue;
    // 没有继续下跌：下一根收盘重新站上 MA55
    if (nextBar.close < ma55) continue;
    return {
      period,
      barTime: bar.time,
      ma55,
      low: bar.low,
      confirmClose: nextBar.close,
    };
  }
  return null;
}

/**
 * 当日 5 分钟级别是否已经有过一次「收在自身 MA55 上方」。
 *
 * 用完整序列（含历史）算 MA55，只考察当日那几根，保证 55 根窗口是真实样本。
 */
export function hasCrossedAboveMa55Today(
  bars5: readonly KlineBarRow[],
  tradeDate: string
): boolean {
  if (bars5.length === 0) return false;
  const maSeries = computeKlineMa(bars5, 55);
  for (let index = 0; index < bars5.length; index += 1) {
    const bar = bars5[index];
    if (!bar || !isBarOfDate(bar, tradeDate)) continue;
    const ma55 = maSeries[index];
    if (!isValidNumber(ma55) || ma55 <= 0) continue;
    if (!isValidNumber(bar.close)) continue;
    if (bar.close > ma55) return true;
  }
  return false;
}

/** 综合判定「当日回踩到位」是否成立 */
export function evaluatePullback(
  input: PullbackEvaluationInput
): PullbackEvaluationResult {
  const { bars15, bars30, bars5, tradeDate } = input;

  if (!tradeDate) {
    return { triggered: false, touches: [], reason: '缺少当前交易日' };
  }
  if (bars15.length === 0 && bars30.length === 0) {
    return { triggered: false, touches: [], reason: '15/30 分钟 K 线均无数据' };
  }
  if (bars5.length === 0) {
    return { triggered: false, touches: [], reason: '当日 5 分钟 K 线无数据' };
  }

  // 前提：今天已经涨过 5 分钟级别的 MA55，回踩才有意义
  if (!hasCrossedAboveMa55Today(bars5, tradeDate)) {
    return { triggered: false, touches: [], reason: '当日尚未上穿过 5 分钟 MA55' };
  }

  const touches: PullbackTouch[] = [];
  for (const period of PULLBACK_PERIODS) {
    const bars = period === 'm15' ? bars15 : bars30;
    const touch = findPullbackTouch(bars, period, tradeDate);
    if (touch) touches.push(touch);
  }

  if (touches.length === 0) {
    return { triggered: false, touches: [], reason: '当日未出现回落至 MA55 且止跌的形态' };
  }
  return { triggered: true, touches, reason: null };
}

/** 周期中文标签（告警文案用） */
export function pullbackPeriodLabel(period: MinuteKlinePeriod): string {
  return period === 'm15' ? '15 分钟' : '30 分钟';
}

/** 构造「当日回踩到位」告警文案 */
export function formatPullbackMessage(name: string, touches: readonly PullbackTouch[]): string {
  if (touches.length === 0) return name;
  const parts = touches.map((touch) => {
    const deviationPct = ((touch.low - touch.ma55) / touch.ma55) * 100;
    return `${pullbackPeriodLabel(touch.period)}回踩 MA55（${touch.ma55.toFixed(2)}，最低偏差 ${deviationPct.toFixed(2)}%）`;
  });
  return `${name}当日回踩到位：${parts.join('；')}`;
}
