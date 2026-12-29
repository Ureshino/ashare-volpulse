/**
 * Fusion 做 T 实时策略纯领域引擎（零 Electron、零 DOM、零 IO、零系统时钟依赖）
 *
 * 严格对齐仓库 docs/fusion-high-avg-ref-strategy.md 与 scripts/fusion_high_avg_ref.py：
 * - 冠军配置 fusion_high_avg_ref（及可选低回撤 preset: fusion_same_freq）
 * - 因果 1 分钟序列（240 分钟，午休已折叠）：
 *   * 入场（14 <= t < 210，09:45–14:30）：标的自有 5m 滚动量比缩转放（0.95 → 1.35，跃升 >=0.25，<=3.5）
 *     + 两市预测增量 5m 斜率 >= 0（10日模板 λ=0.12 贝叶斯收缩；冷启动回退昨日权重）
 *     + 股价站上 VWAP、近 3 分钟曾回踩 <= 1.002*VWAP 且偏离 <= 1.5%
 *     + 5m 动量 > 0（不接飞刀）+ RL2 黄白交织缩量拦截 + 未涨停 + 每日限 1 笔
 *   * 出场优先级：硬止损(-2%，不受宽限期屏蔽、分钟内即时触发)
 *     → T2 破 0.998*VWAP 连续 5 分钟（首日 d1Grace=15 免疫 + seenAboveVwap；次日 d2Grace=10 免疫）
 *     → T1 回撤 >=0.5% 后二次冲高 60 分钟未破 refHigh*1.001 且均量比 <=1.0
 *     → T3 午后（t > 119）逼近上午高点 99.9% 且大盘 5 日同期量能斜率 <= -0.01
 *     → 次日 14:54（t >= 234）强平（≤ 隔日 T+1）
 * - 同一分钟内多次轮询（3 秒级）绝不重复累加分钟计数器；仅 -2% 硬止损允许分钟内即时触发。
 */

import { isExchangeFundSymbol } from '../shared/constants';
import type {
  AlertEventInput,
  AlertEventType,
  CollectorMode,
  FusionAlertMeta,
  FusionExitReason,
  FusionMarketFilterMode,
  FusionOvernightGate,
  FusionPositionRow,
  FusionStrategyConfig,
  FusionStrategyPreset,
  FusionSymbolLiveState,
} from '../shared/types';
import {
  DEFAULT_PREDICTION_PRIOR_STRENGTH,
  type IntradayPredictionProfile,
  type MinuteTurnoverPoint,
} from './energyEngine';
import type { MarketPhase } from './tradingClock';

/** 冠军默认配置（fusion_high_avg_ref） */
export const DEFAULT_FUSION_STRATEGY_CONFIG: FusionStrategyConfig = {
  enabled: true,
  popupWindowEnabled: true,
  preset: 'high_avg_ref',
  etfW: 5,
  etfShrinkL: 10,
  etfShrinkTh: 0.95,
  etfExpandTh: 1.35,
  etfTurnDelta: 0.25,
  etfSpikeCap: 3.5,
  mktFilterMode: 'proj_rising',
  mktFilterTh: 0,
  vwapProx: 0.002,
  maxVwapDist: 0.015,
  antiKnife: true,
  sessionStartBar: 14,
  sessionEndBar: 210,
  rl2: true,
  rl2Band: 0.25,
  rl2Shrink: -0.1,
  maxEntriesPerDay: 1,
  d1Grace: 15,
  d2Grace: 10,
  vwapBuf: 0.002,
  vwapConfirm: 5,
  tWait: 60,
  pbPct: 0.005,
  nearHighPct: 0.002,
  brkEps: 0.001,
  shrinkExitThresh: 1.0,
  enableR1D2: true,
  r1D2Slope: -0.01,
  stopLoss: -0.02,
  maxHoldDays: 1,
  overnightGate: 'always',
  enforceLimits: true,
};

/** 低回撤备选配置（fusion_same_freq） */
export const FUSION_SAME_FREQ_CONFIG: FusionStrategyConfig = {
  ...DEFAULT_FUSION_STRATEGY_CONFIG,
  preset: 'same_freq',
  d1Grace: 15,
  d2Grace: 10,
  vwapBuf: 0.001,
  vwapConfirm: 5,
  tWait: 45,
  overnightGate: 'always',
};

export interface FusionBarPoint {
  readonly minuteIndex: number;
  readonly price: number;
  readonly cumVolume: number;
  readonly cumTurnover: number;
  readonly barTurnover: number | null;
}

export interface FusionMarketContextInput {
  readonly todayBars: readonly MinuteTurnoverPoint[];
  readonly prevBars: readonly MinuteTurnoverPoint[];
  readonly prevFullDayTurnover: number | null;
  readonly predictionProfile: IntradayPredictionProfile | null;
  readonly baseline5dBars: readonly MinuteTurnoverPoint[] | null;
  readonly csi1000ChangePct: number | null;
  readonly sse50ChangePct: number | null;
  readonly minuteIndex: number | null;
  readonly currentTodayCumTurnover: number | null;
  readonly config: FusionStrategyConfig;
}

export interface FusionMarketContext {
  readonly source: '10d_profile' | 'prev_day_fallback' | 'unavailable';
  readonly spreadPct: number | null;
  readonly rl2Blocked: boolean;
  readonly mktCumPctPrev: number | null;
  readonly mktProjJumpYi5: number | null;
  readonly mktCumSlope5d: number | null;
}

export interface FusionSymbolEvaluationInput {
  readonly symbol: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly snapshotValid: boolean;
  readonly price: number | null;
  readonly prevClose: number | null;
  readonly minuteIndex: number | null;
  readonly cumVolume: number | null;
  readonly cumTurnover: number | null;
  readonly todayBars: readonly FusionBarPoint[];
}

export interface FusionEvaluationBatchInput {
  readonly mode: CollectorMode;
  readonly phase: MarketPhase;
  readonly tradeDate: string | null;
  readonly timestampMs: number;
  readonly globalStale: boolean;
  readonly marketContext: FusionMarketContext;
  readonly symbols: readonly FusionSymbolEvaluationInput[];
}

export interface FusionEvaluationBatchResult {
  readonly triggeredEvents: AlertEventInput[];
  readonly changedPositions: FusionPositionRow[];
  readonly symbolStates: Record<string, FusionSymbolLiveState>;
}

/** 精确判断是否为 Fusion 做 T 告警事件 */
export function isFusionAlertEventType(
  eventType: AlertEventType | null | undefined
): eventType is 'FUSION_BUY' | 'FUSION_SELL' {
  return eventType === 'FUSION_BUY' || eventType === 'FUSION_SELL';
}

/** 获取 Fusion 出场原因的简体中文可读标签 */
export function getFusionExitReasonLabel(reason: FusionExitReason | null | undefined): string {
  switch (reason) {
    case 'STOP_LOSS':
      return '硬止损(-2%)';
    case 'ACT15_T2_VWAP_BREAK':
      return 'T2·破均价线';
    case 'ACT15_T1_NO_NEW_HIGH':
      return 'T1·二次冲高缩量未新高';
    case 'ACT15_T3_VOL_STALL':
      return 'T3·午后量能失速';
    case 'NEXT_DAY_FORCE_T1':
      return '次日14:54强平(T+1)';
    case 'EOD_FORCE_T0':
      return '尾盘强平(T0)';
    case 'EOD_GATE_EXIT':
      return '尾盘未站上均价线';
    default:
      return '做T卖出';
  }
}

function clampNum(raw: unknown, min: number, max: number, fallback: number, digits = 4): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  const clamped = Math.max(min, Math.min(max, raw));
  const factor = 10 ** digits;
  return Math.round(clamped * factor) / factor;
}

/** 根据预设名生成基础策略配置 */
export function getFusionPresetConfig(preset: FusionStrategyPreset): FusionStrategyConfig {
  return preset === 'same_freq'
    ? { ...FUSION_SAME_FREQ_CONFIG }
    : { ...DEFAULT_FUSION_STRATEGY_CONFIG };
}

/** 校验并规范化 FusionStrategyConfig */
export function sanitizeFusionStrategyConfig(
  raw: Partial<FusionStrategyConfig> | null | undefined,
  base: FusionStrategyConfig = DEFAULT_FUSION_STRATEGY_CONFIG
): FusionStrategyConfig {
  const src = raw ?? {};
  const preset: FusionStrategyPreset =
    src.preset === 'same_freq' || src.preset === 'high_avg_ref' ? src.preset : base.preset;
  const mktFilterMode: FusionMarketFilterMode =
    src.mktFilterMode === 'proj_rising' ||
    src.mktFilterMode === 'not_shrinking_hard' ||
    src.mktFilterMode === 'none'
      ? src.mktFilterMode
      : base.mktFilterMode;
  const overnightGate: FusionOvernightGate =
    src.overnightGate === 'always' || src.overnightGate === 'above_vwap'
      ? src.overnightGate
      : base.overnightGate;

  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : base.enabled,
    popupWindowEnabled:
      typeof src.popupWindowEnabled === 'boolean'
        ? src.popupWindowEnabled
        : base.popupWindowEnabled,
    preset,
    etfW: Math.round(clampNum(src.etfW, 2, 15, base.etfW, 0)),
    etfShrinkL: Math.round(clampNum(src.etfShrinkL, 3, 30, base.etfShrinkL, 0)),
    etfShrinkTh: clampNum(src.etfShrinkTh, 0.3, 1.5, base.etfShrinkTh, 3),
    etfExpandTh: clampNum(src.etfExpandTh, 1.0, 5.0, base.etfExpandTh, 3),
    etfTurnDelta: clampNum(src.etfTurnDelta, 0.05, 2.0, base.etfTurnDelta, 3),
    etfSpikeCap: clampNum(src.etfSpikeCap, 1.5, 10.0, base.etfSpikeCap, 2),
    mktFilterMode,
    mktFilterTh: clampNum(src.mktFilterTh, -5000, 5000, base.mktFilterTh, 2),
    vwapProx: clampNum(src.vwapProx, 0, 0.03, base.vwapProx, 4),
    maxVwapDist: clampNum(src.maxVwapDist, 0.002, 0.08, base.maxVwapDist, 4),
    antiKnife: typeof src.antiKnife === 'boolean' ? src.antiKnife : base.antiKnife,
    sessionStartBar: Math.round(clampNum(src.sessionStartBar, 0, 200, base.sessionStartBar, 0)),
    sessionEndBar: Math.round(clampNum(src.sessionEndBar, 30, 239, base.sessionEndBar, 0)),
    rl2: typeof src.rl2 === 'boolean' ? src.rl2 : base.rl2,
    rl2Band: clampNum(src.rl2Band, 0.05, 2.0, base.rl2Band, 3),
    rl2Shrink: clampNum(src.rl2Shrink, -0.8, 0.2, base.rl2Shrink, 3),
    maxEntriesPerDay: Math.round(clampNum(src.maxEntriesPerDay, 1, 5, base.maxEntriesPerDay, 0)),
    d1Grace: Math.round(clampNum(src.d1Grace, 0, 60, base.d1Grace, 0)),
    d2Grace: Math.round(clampNum(src.d2Grace, 0, 60, base.d2Grace, 0)),
    vwapBuf: clampNum(src.vwapBuf, 0, 0.02, base.vwapBuf, 4),
    vwapConfirm: Math.round(clampNum(src.vwapConfirm, 1, 30, base.vwapConfirm, 0)),
    tWait: Math.round(clampNum(src.tWait, 5, 180, base.tWait, 0)),
    pbPct: clampNum(src.pbPct, 0.001, 0.05, base.pbPct, 4),
    nearHighPct: clampNum(src.nearHighPct, 0, 0.02, base.nearHighPct, 4),
    brkEps: clampNum(src.brkEps, 0, 0.02, base.brkEps, 4),
    shrinkExitThresh: clampNum(src.shrinkExitThresh, 0.3, 2.0, base.shrinkExitThresh, 3),
    enableR1D2: typeof src.enableR1D2 === 'boolean' ? src.enableR1D2 : base.enableR1D2,
    r1D2Slope: clampNum(src.r1D2Slope, -0.5, 0.1, base.r1D2Slope, 4),
    stopLoss: clampNum(src.stopLoss, -0.15, -0.005, base.stopLoss, 4),
    maxHoldDays: Math.round(clampNum(src.maxHoldDays, 0, 5, base.maxHoldDays, 0)),
    overnightGate,
    enforceLimits: typeof src.enforceLimits === 'boolean' ? src.enforceLimits : base.enforceLimits,
  };
}

/**
 * 纯 JS 十进制 ROUND_HALF_UP 四舍五入（规避 JS 浮点 1.005.toFixed(2) === "1.00" 陷阱）
 */
export function roundHalfUp(value: number, decimals: number): number {
  if (!Number.isFinite(value)) return Number.NaN;
  const negative = value < 0;
  const absStr = Math.abs(value).toFixed(Math.max(decimals + 8, 12));
  const [intPart, fracPart = ''] = absStr.split('.');
  const scale = Math.max(0, Math.floor(decimals));
  const paddedFrac = fracPart.padEnd(scale + 1, '0');
  const keepDigits = intPart + paddedFrac.slice(0, scale);
  const nextDigit = Number(paddedFrac[scale] ?? '0');
  let scaled = BigInt(keepDigits);
  if (nextDigit >= 5) {
    scaled += 1n;
  }
  const factor = 10 ** scale;
  const result = Number(scaled) / factor;
  return negative ? -result : result;
}

const TWENTY_PCT_PREFIX_RE = /^(300|301|688|689|588|589|159915|159949|159952|159977)/;

/**
 * 计算单日涨跌停价（ROUND_HALF_UP）：
 * - ETF 保留 3 位小数，股票保留 2 位小数
 * - 创业板/科创板股票与科创/创业板 ETF 用 ±20%，其余主板与常规 ETF 用 ±10%
 */
export function computeAshareLimitPrices(
  symbol: string,
  prevClose: number | null | undefined
): { limitUp: number | null; limitDown: number | null; decimals: number; pct: number } {
  const normalized = symbol.trim().toUpperCase();
  const isEtf = isExchangeFundSymbol(normalized);
  const decimals = isEtf ? 3 : 2;
  const ticker = normalized.slice(0, 6);
  const pct = TWENTY_PCT_PREFIX_RE.test(ticker) ? 0.2 : 0.1;

  if (typeof prevClose !== 'number' || !Number.isFinite(prevClose) || prevClose <= 0) {
    return { limitUp: null, limitDown: null, decimals, pct };
  }

  const pc = roundHalfUp(prevClose, decimals);
  return {
    limitUp: roundHalfUp(pc * (1 + pct), decimals),
    limitDown: roundHalfUp(pc * (1 - pct), decimals),
    decimals,
    pct,
  };
}

/**
 * 计算分时累计均价线 VWAP = 累计成交额(元) / 累计成交量(股)。
 * 对异常源数据加 [0.7 * price, 1.3 * price] 保护，防止脏数据伪造信号。
 */
export function computeBarVwap(
  price: number | null | undefined,
  cumTurnover: number | null | undefined,
  cumVolumeShares: number | null | undefined
): number | null {
  if (
    typeof price !== 'number' ||
    !Number.isFinite(price) ||
    price <= 0 ||
    typeof cumTurnover !== 'number' ||
    !Number.isFinite(cumTurnover) ||
    cumTurnover <= 0 ||
    typeof cumVolumeShares !== 'number' ||
    !Number.isFinite(cumVolumeShares) ||
    cumVolumeShares <= 0
  ) {
    return null;
  }
  const vwap = cumTurnover / cumVolumeShares;
  if (!Number.isFinite(vwap) || vwap < price * 0.7 || vwap > price * 1.3) {
    return null;
  }
  return vwap;
}

/** 格式化标的价格（ETF 保留 3 位，股票保留 2 位） */
export function formatFusionPrice(price: number | null | undefined, symbol: string): string {
  if (typeof price !== 'number' || !Number.isFinite(price)) return '—';
  const digits = isExchangeFundSymbol(symbol.trim().toUpperCase()) ? 3 : 2;
  return price.toFixed(digits);
}

/**
 * 计算标的自有 w 分钟滚动量比序列（严格对齐 scripts/fusion_high_avg_ref.py）：
 * e_mean[t] = mean(barTurnover[t-w+1..t])
 * e_base[t] = mean(barTurnover[t-4*w+1..t-w])  (即之前 3*w 分钟均值)
 * roll[t] = e_mean[t] / e_base[t]
 * 若窗口内任一分钟缺失或 barTurnover 为 null，该点严格置 null，绝不补零。
 */
export function computeEtfRoll5Series(
  bars: readonly FusionBarPoint[],
  w = 5
): Map<number, number> {
  const result = new Map<number, number>();
  const win = Math.max(2, Math.floor(w));
  const baseWin = 3 * win;
  const totalNeed = 4 * win;
  const byMinute = new Map<number, number>();

  for (const b of bars) {
    if (
      b.minuteIndex >= 0 &&
      b.minuteIndex < 240 &&
      typeof b.barTurnover === 'number' &&
      Number.isFinite(b.barTurnover) &&
      b.barTurnover >= 0
    ) {
      byMinute.set(b.minuteIndex, b.barTurnover);
    }
  }

  for (let t = totalNeed - 1; t < 240; t++) {
    let recentSum = 0;
    let valid = true;
    for (let k = t - win + 1; k <= t; k++) {
      const val = byMinute.get(k);
      if (val === undefined) {
        valid = false;
        break;
      }
      recentSum += val;
    }
    if (!valid) continue;

    let baseSum = 0;
    for (let k = t - totalNeed + 1; k <= t - win; k++) {
      const val = byMinute.get(k);
      if (val === undefined) {
        valid = false;
        break;
      }
      baseSum += val;
    }
    if (!valid) continue;

    const eMean = recentSum / win;
    const eBase = baseSum / baseWin;
    if (eBase > 1e-9) {
      result.set(t, eMean / eBase);
    }
  }

  return result;
}

function buildMinuteTurnoverMap(series: readonly MinuteTurnoverPoint[]): Map<number, number> {
  const map = new Map<number, number>();
  for (const pt of series) {
    if (
      pt.minuteIndex >= 0 &&
      pt.minuteIndex < 240 &&
      Number.isFinite(pt.cumTurnover) &&
      pt.cumTurnover >= 0
    ) {
      map.set(pt.minuteIndex, pt.cumTurnover);
    }
  }
  return map;
}

/**
 * 计算两市大盘因果过滤上下文（000001.SH + 399106.SZ + 中证1000-上证50）。
 */
export function computeMarketFusionContext(input: FusionMarketContextInput): FusionMarketContext {
  const {
    todayBars,
    prevBars,
    prevFullDayTurnover,
    predictionProfile,
    baseline5dBars,
    csi1000ChangePct,
    sse50ChangePct,
    minuteIndex,
    currentTodayCumTurnover,
    config,
  } = input;

  const spreadPct =
    typeof csi1000ChangePct === 'number' &&
    Number.isFinite(csi1000ChangePct) &&
    typeof sse50ChangePct === 'number' &&
    Number.isFinite(sse50ChangePct)
      ? Math.round((csi1000ChangePct - sse50ChangePct) * 100) / 100
      : null;

  if (minuteIndex === null || minuteIndex < 0 || minuteIndex >= 240) {
    return {
      source: 'unavailable',
      spreadPct,
      rl2Blocked: false,
      mktCumPctPrev: null,
      mktProjJumpYi5: null,
      mktCumSlope5d: null,
    };
  }

  const todayMap = buildMinuteTurnoverMap(todayBars);
  if (
    typeof currentTodayCumTurnover === 'number' &&
    Number.isFinite(currentTodayCumTurnover) &&
    currentTodayCumTurnover >= 0
  ) {
    todayMap.set(minuteIndex, currentTodayCumTurnover);
  }
  const prevMap = buildMinuteTurnoverMap(prevBars);
  const base5dMap = baseline5dBars ? buildMinuteTurnoverMap(baseline5dBars) : null;

  const resolvedPrevFull =
    typeof prevFullDayTurnover === 'number' && Number.isFinite(prevFullDayTurnover) && prevFullDayTurnover > 0
      ? prevFullDayTurnover
      : (prevMap.get(239) ?? null);

  const curCum = todayMap.get(minuteIndex);
  const prevCum = prevMap.get(minuteIndex);
  const mktCumPctPrev =
    curCum !== undefined && prevCum !== undefined && prevCum > 1e-9
      ? (curCum - prevCum) / prevCum
      : null;

  const w = Math.max(2, Math.floor(config.etfW));
  const lam = DEFAULT_PREDICTION_PRIOR_STRENGTH;

  let source: FusionMarketContext['source'] = 'unavailable';
  const computeProjDeltaYi = (t: number): number | null => {
    const todayT = todayMap.get(t);
    if (todayT === undefined || resolvedPrevFull === null || resolvedPrevFull <= 0) return null;

    let wBar: number | null = null;
    let aFullBar: number | null = null;
    if (
      predictionProfile &&
      predictionProfile.sampleDays >= 2 &&
      predictionProfile.avgFullDayTurnover > 0
    ) {
      const share = predictionProfile.minuteShares.get(t);
      if (share !== undefined && share > 0 && share <= 1) {
        wBar = share;
        aFullBar = predictionProfile.avgFullDayTurnover;
        source = '10d_profile';
      }
    }
    if (wBar === null || aFullBar === null) {
      const prevT = prevMap.get(t);
      if (prevT !== undefined && prevT > 0 && resolvedPrevFull > 0) {
        wBar = Math.min(1, prevT / resolvedPrevFull);
        aFullBar = resolvedPrevFull;
        if (source === 'unavailable') {
          source = 'prev_day_fallback';
        }
      }
    }
    if (wBar === null || aFullBar === null || wBar <= 0) return null;

    const rT = todayT / (aFullBar * wBar);
    const alpha = wBar / (wBar + lam);
    const projFull = todayT + (alpha * rT + (1 - alpha)) * aFullBar * (1 - wBar);
    return (projFull - resolvedPrevFull) / 1e8;
  };

  let mktProjJumpYi5: number | null = null;
  if (minuteIndex >= w) {
    const dCur = computeProjDeltaYi(minuteIndex);
    const dPrev = computeProjDeltaYi(minuteIndex - w);
    if (dCur !== null && dPrev !== null) {
      mktProjJumpYi5 = Math.round((dCur - dPrev) * 100) / 100;
    }
  }

  let mktCumSlope5d: number | null = null;
  if (base5dMap && minuteIndex >= w) {
    const cur5 = base5dMap.get(minuteIndex);
    const prev5 = base5dMap.get(minuteIndex - w);
    const todayPrev = todayMap.get(minuteIndex - w);
    if (
      curCum !== undefined &&
      todayPrev !== undefined &&
      cur5 !== undefined &&
      prev5 !== undefined &&
      cur5 > 1e-9 &&
      prev5 > 1e-9
    ) {
      mktCumSlope5d = curCum / cur5 - todayPrev / prev5;
    }
  }

  const rl2Blocked = Boolean(
    config.rl2 &&
      spreadPct !== null &&
      Math.abs(spreadPct) <= config.rl2Band &&
      mktCumPctPrev !== null &&
      mktCumPctPrev <= config.rl2Shrink
  );

  return {
    source,
    spreadPct,
    rl2Blocked,
    mktCumPctPrev,
    mktProjJumpYi5,
    mktCumSlope5d,
  };
}

function createEmptyPosition(symbol: string, name: string, nowMs: number): FusionPositionRow {
  return {
    symbol,
    name,
    status: 'CLOSED',
    entryDate: null,
    entryMinuteIndex: null,
    entryPrice: null,
    entryDayMaxPrice: null,
    holdTradingDays: 0,
    lastEvalDate: null,
    lastEvalMinuteIndex: null,
    refHigh: null,
    seenPullback: false,
    troughSinceHigh: null,
    inSurge: false,
    surgeStartMinuteIndex: null,
    surgeMaxPrice: null,
    surgeVolSum: 0,
    surgeVolCount: 0,
    seenAboveVwap: false,
    belowVwapCount: 0,
    pendingExitReason: null,
    entriesTodayDate: null,
    entriesTodayCount: 0,
    updatedAt: nowMs,
  };
}

function formatPct(val: number, digits = 2): string {
  const sign = val >= 0 ? '+' : '';
  return `${sign}${val.toFixed(digits)}%`;
}

/**
 * Fusion 做 T 实时状态机引擎（管理单标的开仓/持仓/隔夜 T+1 推进与分钟级防抖）。
 */
export class FusionStrategyEngine {
  private config: FusionStrategyConfig;
  private readonly positions = new Map<string, FusionPositionRow>();
  private readonly triggeredRuleKeys = new Set<string>();
  private hydratedTradeDate: string | null = null;
  private readonly lastSignalBySymbol = new Map<
    string,
    { action: 'BUY' | 'SELL'; reason: string }
  >();

  constructor(config?: Partial<FusionStrategyConfig>) {
    this.config = sanitizeFusionStrategyConfig(config, DEFAULT_FUSION_STRATEGY_CONFIG);
  }

  getConfig(): FusionStrategyConfig {
    return { ...this.config };
  }

  updateConfig(next: Partial<FusionStrategyConfig> | null | undefined): void {
    const base =
      next?.preset && next.preset !== this.config.preset
        ? getFusionPresetConfig(next.preset)
        : this.config;
    this.config = sanitizeFusionStrategyConfig(next, base);
  }

  /** 启动或切日水合持久化持仓与当日已发 ruleKey（防止重启重复触发） */
  hydrate(
    tradeDate: string | null,
    rows: readonly FusionPositionRow[],
    triggeredKeys: readonly string[]
  ): void {
    this.hydratedTradeDate = tradeDate;
    this.positions.clear();
    this.triggeredRuleKeys.clear();
    this.lastSignalBySymbol.clear();

    for (const k of triggeredKeys) {
      if (k && k.startsWith('FUSION:')) {
        this.triggeredRuleKeys.add(k);
      }
    }

    for (const row of rows) {
      const sym = row.symbol.trim().toUpperCase();
      this.positions.set(sym, { ...row, symbol: sym });
    }
  }

  getHydratedTradeDate(): string | null {
    return this.hydratedTradeDate;
  }

  getPositions(): FusionPositionRow[] {
    return [...this.positions.values()].map((p) => ({ ...p }));
  }

  /** 用户手动清除/忽略某只标的的跟踪状态（标记已平仓/未买） */
  clearPosition(symbol: string, nowMs: number): FusionPositionRow {
    const sym = symbol.trim().toUpperCase();
    const existing = this.positions.get(sym);
    const next: FusionPositionRow = {
      ...createEmptyPosition(sym, existing?.name ?? sym, nowMs),
      entriesTodayDate: existing?.entriesTodayDate ?? null,
      entriesTodayCount: existing?.entriesTodayCount ?? 0,
      updatedAt: nowMs,
    };
    this.positions.set(sym, next);
    return { ...next };
  }

  /** 用户手动登记或修正真实买入价 */
  recordManualEntry(params: {
    symbol: string;
    name: string;
    tradeDate: string;
    minuteIndex: number | null;
    price: number;
    nowMs: number;
  }): FusionPositionRow {
    const sym = params.symbol.trim().toUpperCase();
    const existing = this.positions.get(sym);
    const entryCount =
      existing && existing.entriesTodayDate === params.tradeDate
        ? Math.max(1, existing.entriesTodayCount)
        : 1;
    const next: FusionPositionRow = {
      symbol: sym,
      name: params.name,
      status: 'OPEN',
      entryDate: params.tradeDate,
      entryMinuteIndex: params.minuteIndex ?? 0,
      entryPrice: params.price,
      entryDayMaxPrice: params.price,
      holdTradingDays: 0,
      lastEvalDate: params.tradeDate,
      lastEvalMinuteIndex: params.minuteIndex,
      refHigh: params.price,
      seenPullback: false,
      troughSinceHigh: params.price,
      inSurge: false,
      surgeStartMinuteIndex: null,
      surgeMaxPrice: null,
      surgeVolSum: 0,
      surgeVolCount: 0,
      seenAboveVwap: true,
      belowVwapCount: 0,
      pendingExitReason: null,
      entriesTodayDate: params.tradeDate,
      entriesTodayCount: entryCount,
      updatedAt: params.nowMs,
    };
    this.positions.set(sym, next);
    this.lastSignalBySymbol.set(sym, { action: 'BUY', reason: '手动登记入场' });
    return { ...next };
  }

  private rollOverPositionIfNewDay(pos: FusionPositionRow, tradeDate: string, nowMs: number): boolean {
    if (pos.status !== 'OPEN' || !pos.entryDate) return false;
    if (pos.lastEvalDate === tradeDate || pos.entryDate >= tradeDate) return false;
    // 跨交易日推进为隔夜持仓（holdTradingDays += 1），重置日内二次冲高与均价线破位计数器
    pos.holdTradingDays = Math.max(1, pos.holdTradingDays + 1);
    pos.refHigh = pos.entryDayMaxPrice ?? pos.refHigh ?? pos.entryPrice;
    pos.seenPullback = false;
    pos.troughSinceHigh = Number.POSITIVE_INFINITY;
    pos.inSurge = false;
    pos.surgeStartMinuteIndex = null;
    pos.surgeMaxPrice = null;
    pos.surgeVolSum = 0;
    pos.surgeVolCount = 0;
    pos.seenAboveVwap = false;
    pos.belowVwapCount = 0;
    pos.lastEvalDate = tradeDate;
    pos.lastEvalMinuteIndex = null;
    pos.updatedAt = nowMs;
    return true;
  }

  evaluate(input: FusionEvaluationBatchInput): FusionEvaluationBatchResult {
    const cfg = this.config;
    const triggeredEvents: AlertEventInput[] = [];
    const changedPositions: FusionPositionRow[] = [];
    const symbolStates: Record<string, FusionSymbolLiveState> = {};

    const canEvaluateSignals =
      cfg.enabled &&
      input.mode === 'LIVE' &&
      (input.phase === 'MORNING_SESSION' || input.phase === 'AFTERNOON_SESSION') &&
      !input.globalStale &&
      Boolean(input.tradeDate);

    for (const symInput of input.symbols) {
      const sym = symInput.symbol.trim().toUpperCase();
      let pos = this.positions.get(sym);
      let posChanged = false;

      if (pos && input.tradeDate) {
        if (this.rollOverPositionIfNewDay(pos, input.tradeDate, input.timestampMs)) {
          posChanged = true;
        }
      }

      const closedBar =
        symInput.todayBars.length > 0 ? symInput.todayBars[symInput.todayBars.length - 1] : null;
      const liveVwap = computeBarVwap(symInput.price, symInput.cumTurnover, symInput.cumVolume);
      const closedVwap = closedBar
        ? computeBarVwap(closedBar.price, closedBar.cumTurnover, closedBar.cumVolume)
        : null;
      const displayVwap = liveVwap ?? closedVwap;
      const roll5Map = computeEtfRoll5Series(symInput.todayBars, cfg.etfW);
      const curRoll5 = closedBar ? (roll5Map.get(closedBar.minuteIndex) ?? null) : null;

      const isOpen = pos?.status === 'OPEN' && pos.entryPrice !== null && pos.entryPrice > 0;
      const entriesToday =
        pos && input.tradeDate && pos.entriesTodayDate === input.tradeDate
          ? pos.entriesTodayCount
          : 0;
      const entryPrice = isOpen ? pos!.entryPrice! : null;
      const unrealizedPct =
        entryPrice !== null && symInput.price !== null
          ? (symInput.price / entryPrice - 1) * 100
          : null;
      const stopLossPrice =
        entryPrice !== null
          ? roundHalfUp(entryPrice * (1 + cfg.stopLoss), isExchangeFundSymbol(sym) ? 3 : 2)
          : null;

      let statusHint = !cfg.enabled
        ? '全局已关'
        : !symInput.enabled
          ? '单股已关'
          : isOpen
            ? pos!.pendingExitReason
              ? '跌停顺延待卖'
              : `持仓 D${pos!.holdTradingDays} 盯卖出`
            : entriesToday >= cfg.maxEntriesPerDay
              ? '今日已触发1次'
              : input.marketContext.rl2Blocked
                ? 'RL2缩量交织避险'
                : '监控买入信号';

      if (
        canEvaluateSignals &&
        symInput.enabled &&
        symInput.snapshotValid &&
        symInput.price !== null &&
        symInput.price > 0 &&
        input.tradeDate
      ) {
        const tradeDate = input.tradeDate;
        const livePrice = symInput.price;
        const liveMinute = symInput.minuteIndex ?? closedBar?.minuteIndex ?? 0;
        const limits = computeAshareLimitPrices(sym, symInput.prevClose);
        const atLimitUp =
          cfg.enforceLimits && limits.limitUp !== null && livePrice >= limits.limitUp - 1e-6;
        const atLimitDown =
          cfg.enforceLimits && limits.limitDown !== null && livePrice <= limits.limitDown + 1e-6;

        if (!pos) {
          pos = createEmptyPosition(sym, symInput.name, input.timestampMs);
          this.positions.set(sym, pos);
        }
        pos.name = symInput.name;

        const isNewClosedMinute =
          closedBar !== null &&
          (pos.lastEvalDate !== tradeDate || pos.lastEvalMinuteIndex !== closedBar.minuteIndex);

        if (!isOpen) {
          // 入场严格基于最新完整已闭合分钟 closedBar 判定（零半分钟残缺成交额失真），
          // 触发后以实时快照价 livePrice 作为成交参考价（等价于 t 闭合出信号、t+1 即时成交）
          if (
            isNewClosedMinute &&
            closedBar !== null &&
            closedBar.minuteIndex >= cfg.sessionStartBar &&
            closedBar.minuteIndex < cfg.sessionEndBar &&
            entriesToday < cfg.maxEntriesPerDay &&
            closedVwap !== null &&
            curRoll5 !== null &&
            !input.marketContext.rl2Blocked &&
            !atLimitUp
          ) {
            const tClosed = closedBar.minuteIndex;
            const entryCheck = this.checkEntryConditions({
              bars: symInput.todayBars,
              roll5Map,
              t: tClosed,
              price: closedBar.price,
              vwap: closedVwap,
              curRoll5,
              marketContext: input.marketContext,
              cfg,
              symbol: sym,
            });
            if (entryCheck.matched) {
              const nextEntryCount = entriesToday + 1;
              const ruleKey = `FUSION:${sym}:BUY:${tradeDate}:E${nextEntryCount}`;
              if (!this.triggeredRuleKeys.has(ruleKey)) {
                this.triggeredRuleKeys.add(ruleKey);
                const slPrice = roundHalfUp(
                  livePrice * (1 + cfg.stopLoss),
                  isExchangeFundSymbol(sym) ? 3 : 2
                );
                const dayMax = symInput.todayBars.reduce(
                  (mx, b) => (b.minuteIndex <= tClosed ? Math.max(mx, b.price) : mx),
                  livePrice
                );
                pos.status = 'OPEN';
                pos.entryDate = tradeDate;
                pos.entryMinuteIndex = tClosed;
                pos.entryPrice = livePrice;
                pos.entryDayMaxPrice = Math.max(dayMax, livePrice);
                pos.holdTradingDays = 0;
                pos.refHigh = Math.max(dayMax, livePrice);
                pos.seenPullback = false;
                pos.troughSinceHigh = livePrice;
                pos.inSurge = false;
                pos.surgeStartMinuteIndex = null;
                pos.surgeMaxPrice = null;
                pos.surgeVolSum = 0;
                pos.surgeVolCount = 0;
                pos.seenAboveVwap = closedBar.price >= closedVwap;
                pos.belowVwapCount = 0;
                pos.pendingExitReason = null;
                pos.entriesTodayDate = tradeDate;
                pos.entriesTodayCount = nextEntryCount;
                pos.lastEvalDate = tradeDate;
                pos.lastEvalMinuteIndex = tClosed;
                pos.updatedAt = input.timestampMs;
                posChanged = true;

                const meta: FusionAlertMeta = {
                  action: 'BUY',
                  preset: cfg.preset,
                  triggerPrice: livePrice,
                  vwap: displayVwap,
                  etfRoll5: Math.round(curRoll5 * 100) / 100,
                  mktProjJumpYi5: input.marketContext.mktProjJumpYi5,
                  spreadPct: input.marketContext.spreadPct,
                  exitReason: null,
                  entryPrice: livePrice,
                  unrealizedPct: 0,
                  stopLossPrice: slPrice,
                  limitBlocked: false,
                  ruleSummary: entryCheck.summary,
                  invalidation: `跌破 ${formatFusionPrice(slPrice, sym)}（-2%）硬止损；首日${cfg.d1Grace}分钟后跌破均价线连续${cfg.vwapConfirm}分钟离场`,
                };
                triggeredEvents.push({
                  symbol: sym,
                  name: symInput.name,
                  tradeDate,
                  minuteIndex: liveMinute,
                  eventType: 'FUSION_BUY',
                  direction: 'SURGE',
                  slope: 0,
                  windowMultiple: 0,
                  cumRatio: 0,
                  ruleKey,
                  fusionMeta: meta,
                  message: `买入触发 ${formatFusionPrice(livePrice, sym)}（均价 ${formatFusionPrice(displayVwap, sym)} · 量比 ${curRoll5.toFixed(2)}x · 止损 ${formatFusionPrice(slPrice, sym)}）`,
                  createdAt: input.timestampMs,
                });
                this.lastSignalBySymbol.set(sym, { action: 'BUY', reason: entryCheck.summary });
                statusHint = '刚触发买入';
              }
            }
          }
          if (isNewClosedMinute && closedBar !== null && pos.status !== 'OPEN') {
            pos.lastEvalDate = tradeDate;
            pos.lastEvalMinuteIndex = closedBar.minuteIndex;
          }
        } else {
          // 持仓中更新日内最高价（逐 tick）
          if (pos.entryDate === tradeDate) {
            pos.entryDayMaxPrice = Math.max(pos.entryDayMaxPrice ?? livePrice, livePrice);
          }

          // 1. 逐 tick 即时风控：跌停开板顺延卖出 + -2% 硬止损（不受 d1Grace / d2Grace 或分钟闭合延迟屏蔽）
          const entryP = pos.entryPrice!;
          const liveRet = livePrice / entryP - 1;
          let exitReason: FusionExitReason | null = null;
          let exitMinuteIdx = liveMinute;

          if (pos.pendingExitReason !== null) {
            exitReason = pos.pendingExitReason;
          } else if (liveRet <= cfg.stopLoss) {
            exitReason = 'STOP_LOSS';
          }

          // 2. 完整闭合分钟推进 T2 / T1 / T3 / T+1 状态机
          if (isNewClosedMinute && closedBar !== null) {
            const tClosed = closedBar.minuteIndex;
            const inEntryBar = pos.entryDate === tradeDate && tClosed <= (pos.entryMinuteIndex ?? -1);
            if (!inEntryBar) {
              if (closedVwap !== null) {
                if (closedBar.price >= closedVwap) {
                  pos.seenAboveVwap = true;
                }
                pos.belowVwapCount =
                  closedBar.price < closedVwap * (1 - cfg.vwapBuf) ? pos.belowVwapCount + 1 : 0;
              }
              this.advanceSurgeState(pos, closedBar.price, closedVwap, tClosed, curRoll5, cfg);
              pos.lastEvalDate = tradeDate;
              pos.lastEvalMinuteIndex = tClosed;
              pos.updatedAt = input.timestampMs;
              posChanged = true;

              if (exitReason === null) {
                exitReason = this.pickExitReason({
                  pos,
                  tradeDate,
                  t: tClosed,
                  price: closedBar.price,
                  vwap: closedVwap,
                  bars: symInput.todayBars,
                  mktCumSlope5d: input.marketContext.mktCumSlope5d,
                  cfg,
                });
                if (exitReason !== null) {
                  exitMinuteIdx = liveMinute;
                }
              }
            }
          }

          if (exitReason !== null) {
            const retPct = liveRet * 100;
            const reasonLabel = getFusionExitReasonLabel(exitReason);

            if (atLimitDown) {
              const blockedKey = `FUSION:${sym}:SELL_LOCK:${tradeDate}:${exitReason}:${pos.entryDate ?? tradeDate}`;
              if (pos.pendingExitReason !== exitReason) {
                pos.pendingExitReason = exitReason;
                pos.updatedAt = input.timestampMs;
                posChanged = true;
              }
              if (!this.triggeredRuleKeys.has(blockedKey)) {
                this.triggeredRuleKeys.add(blockedKey);
                const meta: FusionAlertMeta = {
                  action: 'SELL',
                  preset: cfg.preset,
                  triggerPrice: livePrice,
                  vwap: displayVwap,
                  etfRoll5: curRoll5 !== null ? Math.round(curRoll5 * 100) / 100 : null,
                  mktProjJumpYi5: input.marketContext.mktProjJumpYi5,
                  spreadPct: input.marketContext.spreadPct,
                  exitReason,
                  entryPrice: entryP,
                  unrealizedPct: Math.round(retPct * 100) / 100,
                  stopLossPrice,
                  limitBlocked: true,
                  ruleSummary: `${reasonLabel}（当前跌停封板，开板顺延卖出）`,
                  invalidation: '开板脱离跌停后将立即补发卖出提醒',
                };
                triggeredEvents.push({
                  symbol: sym,
                  name: symInput.name,
                  tradeDate,
                  minuteIndex: exitMinuteIdx,
                  eventType: 'FUSION_SELL',
                  direction: 'SURGE',
                  slope: 0,
                  windowMultiple: 0,
                  cumRatio: 0,
                  ruleKey: blockedKey,
                  fusionMeta: meta,
                  message: `${reasonLabel} 触发（跌停封板暂难成交，开板顺延）· 浮盈 ${formatPct(retPct)}`,
                  createdAt: input.timestampMs,
                });
                this.lastSignalBySymbol.set(sym, {
                  action: 'SELL',
                  reason: `${reasonLabel}（跌停顺延）`,
                });
                statusHint = '跌停顺延待卖';
              }
            } else {
              const wasBlocked = pos.pendingExitReason !== null;
              const keySuffix = wasBlocked ? 'SELL_UNBLOCK' : 'SELL';
              const ruleKey = `FUSION:${sym}:${keySuffix}:${tradeDate}:${exitReason}:${pos.entryDate ?? tradeDate}`;
              if (!this.triggeredRuleKeys.has(ruleKey)) {
                this.triggeredRuleKeys.add(ruleKey);
                const keepEntriesDate = pos.entriesTodayDate;
                const keepEntriesCount = pos.entriesTodayCount;
                const meta: FusionAlertMeta = {
                  action: 'SELL',
                  preset: cfg.preset,
                  triggerPrice: livePrice,
                  vwap: displayVwap,
                  etfRoll5: curRoll5 !== null ? Math.round(curRoll5 * 100) / 100 : null,
                  mktProjJumpYi5: input.marketContext.mktProjJumpYi5,
                  spreadPct: input.marketContext.spreadPct,
                  exitReason,
                  entryPrice: entryP,
                  unrealizedPct: Math.round(retPct * 100) / 100,
                  stopLossPrice,
                  limitBlocked: false,
                  ruleSummary: wasBlocked ? `${reasonLabel}（已开板补发）` : reasonLabel,
                  invalidation: 'T 出来的利润不存在卖飞，平仓后等待下次合格信号',
                };
                triggeredEvents.push({
                  symbol: sym,
                  name: symInput.name,
                  tradeDate,
                  minuteIndex: exitMinuteIdx,
                  eventType: 'FUSION_SELL',
                  direction: 'SURGE',
                  slope: 0,
                  windowMultiple: 0,
                  cumRatio: 0,
                  ruleKey,
                  fusionMeta: meta,
                  message: `${reasonLabel} 触发 ${formatFusionPrice(livePrice, sym)}（入场 ${formatFusionPrice(entryP, sym)} · 浮盈 ${formatPct(retPct)}）`,
                  createdAt: input.timestampMs,
                });
                this.lastSignalBySymbol.set(sym, { action: 'SELL', reason: reasonLabel });
                const closed = createEmptyPosition(sym, symInput.name, input.timestampMs);
                closed.entriesTodayDate = keepEntriesDate;
                closed.entriesTodayCount = keepEntriesCount;
                this.positions.set(sym, closed);
                pos = closed;
                posChanged = true;
                statusHint = `已触发${reasonLabel}`;
              }
            }
          }
        }
      }

      const vwap = displayVwap;

      if (posChanged && pos) {
        changedPositions.push({ ...pos });
      }

      const lastSig = this.lastSignalBySymbol.get(sym) ?? null;
      symbolStates[sym] = {
        enabled: cfg.enabled && symInput.enabled,
        inPosition: pos?.status === 'OPEN',
        entryDate: pos?.status === 'OPEN' ? pos.entryDate : null,
        entryPrice: pos?.status === 'OPEN' ? pos.entryPrice : null,
        holdTradingDays: pos?.status === 'OPEN' ? pos.holdTradingDays : 0,
        unrealizedPct:
          pos?.status === 'OPEN' && unrealizedPct !== null
            ? Math.round(unrealizedPct * 100) / 100
            : null,
        stopLossPrice: pos?.status === 'OPEN' ? stopLossPrice : null,
        vwap: vwap !== null ? roundHalfUp(vwap, isExchangeFundSymbol(sym) ? 3 : 2) : null,
        etfRoll5: curRoll5 !== null ? Math.round(curRoll5 * 100) / 100 : null,
        entriesToday,
        lastSignalAction: lastSig?.action ?? null,
        lastSignalReason: lastSig?.reason ?? null,
        pendingExitReason: pos?.pendingExitReason ?? null,
        statusHint,
      };
    }

    return {
      triggeredEvents,
      changedPositions,
      symbolStates,
    };
  }

  private checkEntryConditions(params: {
    bars: readonly FusionBarPoint[];
    roll5Map: ReadonlyMap<number, number>;
    t: number;
    price: number;
    vwap: number;
    curRoll5: number;
    marketContext: FusionMarketContext;
    cfg: FusionStrategyConfig;
    symbol?: string;
  }): { matched: boolean; summary: string } {
    const { bars, roll5Map, t, price, vwap, curRoll5, marketContext, cfg } = params;

    // 1. 标的自有 5m 滚动量比缩转放
    const prevW = roll5Map.get(t - cfg.etfW);
    if (prevW === undefined) return { matched: false, summary: '' };
    let minPrior = Number.POSITIVE_INFINITY;
    for (let k = t - cfg.etfShrinkL; k <= t - 1; k++) {
      const val = roll5Map.get(k);
      if (val !== undefined && val < minPrior) {
        minPrior = val;
      }
    }
    const etfS2e =
      minPrior <= cfg.etfShrinkTh &&
      curRoll5 >= cfg.etfExpandTh &&
      curRoll5 - prevW >= cfg.etfTurnDelta &&
      curRoll5 <= cfg.etfSpikeCap;
    if (!etfS2e) return { matched: false, summary: '' };

    // 2. 大盘量能过滤
    if (cfg.mktFilterMode === 'proj_rising') {
      if (
        marketContext.mktProjJumpYi5 === null ||
        marketContext.mktProjJumpYi5 < cfg.mktFilterTh
      ) {
        return { matched: false, summary: '' };
      }
    } else if (cfg.mktFilterMode === 'not_shrinking_hard') {
      if (
        marketContext.mktCumPctPrev === null ||
        marketContext.mktCumPctPrev < cfg.mktFilterTh
      ) {
        return { matched: false, summary: '' };
      }
    }

    // 3. 均价线回踩确认
    const barByMin = new Map<number, FusionBarPoint>();
    for (const b of bars) barByMin.set(b.minuteIndex, b);
    let min3Prev = Number.POSITIVE_INFINITY;
    for (let k = t - 3; k <= t - 1; k++) {
      const bp = barByMin.get(k);
      if (bp && bp.price < min3Prev) min3Prev = bp.price;
    }
    // ETF 互斥版默认取消近 3 分钟贴线要求，避免错过流动性较好的宽基 ETF；
    // 个股仍保留贴线过滤，降低假突破风险（与 ETF 策略文档的默认口径一致）。
    const prox3Required = !isExchangeFundSymbol(params.symbol ?? '');
    const vwapOk =
      price > vwap &&
      (!prox3Required || min3Prev <= vwap * (1 + cfg.vwapProx)) &&
      price <= vwap * (1 + cfg.maxVwapDist);
    if (!vwapOk) return { matched: false, summary: '' };

    // 4. 反飞刀（5 分钟动量 > 0）
    if (cfg.antiKnife) {
      const bpPrev5 = barByMin.get(t - cfg.etfW);
      if (!bpPrev5 || bpPrev5.price <= 0 || price <= bpPrev5.price) {
        return { matched: false, summary: '' };
      }
    }

    const mktNote =
      cfg.mktFilterMode === 'proj_rising' && marketContext.mktProjJumpYi5 !== null
        ? `大盘预测斜率 ${marketContext.mktProjJumpYi5 >= 0 ? '+' : ''}${marketContext.mktProjJumpYi5.toFixed(0)}亿`
        : '大盘量能通过';
    return {
      matched: true,
      summary: `缩转放(${minPrior.toFixed(2)}→${curRoll5.toFixed(2)}x) + 站上均价线${prox3Required ? ' + 近3分钟贴线' : '（ETF免贴线）'} + ${mktNote}`,
    };
  }

  private advanceSurgeState(
    pos: FusionPositionRow,
    pv: number,
    vwap: number | null,
    t: number,
    curRoll5: number | null,
    cfg: FusionStrategyConfig
  ): void {
    const refHigh = pos.refHigh ?? pv;
    if (!pos.inSurge) {
      if (pv >= refHigh) {
        pos.refHigh = pv;
        pos.troughSinceHigh = pv;
        pos.seenPullback = false;
      } else {
        const trough = Math.min(pos.troughSinceHigh ?? pv, pv);
        pos.troughSinceHigh = trough;
        if (refHigh > 0 && (refHigh - trough) / refHigh >= cfg.pbPct) {
          pos.seenPullback = true;
        }
        const reboundHit =
          pv >= refHigh * (1 - cfg.nearHighPct) ||
          (trough > 0 && (pv - trough) / trough >= 0.003 && (vwap === null || pv >= vwap));
        if (pos.seenPullback && reboundHit) {
          pos.inSurge = true;
          pos.surgeStartMinuteIndex = t;
          pos.surgeMaxPrice = pv;
          pos.surgeVolSum = curRoll5 !== null && Number.isFinite(curRoll5) ? curRoll5 : 1.0;
          pos.surgeVolCount = 1;
        }
      }
    } else {
      if (pos.surgeMaxPrice === null || pv > pos.surgeMaxPrice) {
        pos.surgeMaxPrice = pv;
      }
      if (curRoll5 !== null && Number.isFinite(curRoll5)) {
        pos.surgeVolSum += curRoll5;
        pos.surgeVolCount += 1;
      }
    }
  }

  private pickExitReason(params: {
    pos: FusionPositionRow;
    tradeDate: string;
    t: number;
    price: number;
    vwap: number | null;
    bars: readonly FusionBarPoint[];
    mktCumSlope5d: number | null;
    cfg: FusionStrategyConfig;
  }): FusionExitReason | null {
    const { pos, tradeDate, t, price, vwap, bars, mktCumSlope5d, cfg } = params;
    if (pos.pendingExitReason !== null) {
      return pos.pendingExitReason;
    }

    const entryP = pos.entryPrice!;
    const retNow = price / entryP - 1;

    // 1. -2% 硬止损（最高优先级，不受宽限期屏蔽）
    if (retNow <= cfg.stopLoss) {
      return 'STOP_LOSS';
    }

    // 2. T2 破均价线（首日 d1Grace，次日 d2Grace）
    if (pos.belowVwapCount >= cfg.vwapConfirm) {
      if (pos.entryDate === tradeDate) {
        if (pos.seenAboveVwap && t >= (pos.entryMinuteIndex ?? 0) + cfg.d1Grace) {
          return 'ACT15_T2_VWAP_BREAK';
        }
      } else if (t >= cfg.d2Grace) {
        return 'ACT15_T2_VWAP_BREAK';
      }
    }

    // 3. T1 二次冲高缩量未创新高
    if (
      pos.inSurge &&
      pos.surgeStartMinuteIndex !== null &&
      t - pos.surgeStartMinuteIndex >= cfg.tWait
    ) {
      const surgeMax = pos.surgeMaxPrice ?? price;
      const refHigh = pos.refHigh ?? price;
      if (surgeMax <= refHigh * (1 + cfg.brkEps)) {
        const avgRv = pos.surgeVolSum / Math.max(pos.surgeVolCount, 1);
        if (avgRv <= cfg.shrinkExitThresh) {
          return 'ACT15_T1_NO_NEW_HIGH';
        }
        if (surgeMax > refHigh) {
          pos.refHigh = surgeMax;
        }
        pos.inSurge = false;
        pos.seenPullback = false;
        pos.troughSinceHigh = price;
      } else {
        pos.refHigh = surgeMax;
        pos.inSurge = false;
        pos.seenPullback = false;
        pos.troughSinceHigh = price;
      }
    }

    // 4. T3 午后逼近上午高点且大盘 5 日量能斜率失速
    if (cfg.enableR1D2 && t > 119 && mktCumSlope5d !== null && mktCumSlope5d <= cfg.r1D2Slope) {
      let amHigh = 0;
      for (const b of bars) {
        if (b.minuteIndex <= 119 && b.price > amHigh) {
          amHigh = b.price;
        }
      }
      if (amHigh > 0 && price >= amHigh * 0.999) {
        return 'ACT15_T3_VOL_STALL';
      }
    }

    // 5. 次日 14:54 强平（<= T+1）
    if (t >= 234) {
      if (pos.holdTradingDays >= cfg.maxHoldDays) {
        return pos.holdTradingDays === 0 ? 'EOD_FORCE_T0' : 'NEXT_DAY_FORCE_T1';
      }
      if (cfg.overnightGate === 'above_vwap' && vwap !== null && price < vwap) {
        return 'EOD_GATE_EXIT';
      }
    }

    return null;
  }
}
