import {
  MARKET_TOTAL_SYMBOL,
  MAX_THRESHOLD_PRICE_DECIMALS,
  PREDICTED_THRESHOLD_UNLOCK_MINUTE_INDEX,
  YI_IN_CNY,
  isExchangeFundSymbol,
} from '../shared/constants';
import type {
  AlertEventInput,
  AlertEventType,
  CollectorMode,
  MarketThresholdRules,
  SymbolThresholdRules,
  ThresholdAlertMeta,
  ThresholdAlertRuleType,
  ThresholdAlertTone,
} from '../shared/types';
import type { MarketPhase } from './tradingClock';

/**
 * 阈值提醒纯领域引擎（零 Electron、零 DOM、零 IO、零系统时钟依赖）
 *
 * 严格遵循 docs/specs/threshold-alerts.md：
 * - 两市累计成交额里程碑、两市全天预测高于/低于（10:00 解禁）
 * - 受管指数与自选股价格上破/下破（保留最多 4 位小数）、涨幅达到 +X% / 跌幅达到 -Y%
 * - 每条规则按确定性 ruleKey 独立跟踪当日状态（UNSEEN → ARMED → TRIGGERED / SATISFIED）
 * - 常规规则必须观察到从 ARMED 穿越到满足才触发；首帧已满足标为 SATISFIED 不补发
 * - 预测规则在 minuteIndex < 30（10:00 前）收到有效连续竞价快照时进入 ARMED 不判定，10:00 解禁后首次满足即触发；
 *   10:00 及之后中途启动或新增/修改规则处于 UNSEEN，首帧即满足标为 SATISFIED 不补发
 * - 仅在 mode === 'LIVE' 且 phase === 'MORNING_SESSION' | 'AFTERNOON_SESSION' 且 !globalStale 时判定
 * - 严禁以顶层 status.degraded 一刀切拦截，按标的自身快照有效性独立判定
 * - 每条规则每个交易日最多触发一次，支持重启水合与跨交易日自动重置
 */

export type ThresholdRuleState = 'UNSEEN' | 'ARMED' | 'SATISFIED' | 'TRIGGERED';

export type ThresholdAlertCategory = 'VOLUME_SLOPE' | 'MILESTONE' | 'PREDICT' | 'PRICE' | 'CHANGE_PCT';

export interface ThresholdMarketObservation {
  /** 两市双边实时快照是否对齐有效（不依赖昨日基线、不受 calendarDegraded 阻断） */
  readonly snapshotValid: boolean;
  readonly cumTurnover: number | null;
  readonly predictedFullDayTurnover: number | null;
  readonly minuteIndex: number | null;
}

export interface ThresholdSymbolObservation {
  readonly symbol: string;
  readonly name: string;
  /** 单标的提醒开关（自选股取 watchlist.alertEnabled；受管指数取 rule.enabled !== false） */
  readonly alertEnabled: boolean;
  /** 单标的实时快照是否属于当日且未缺失（不依赖昨日分时基线） */
  readonly snapshotValid: boolean;
  readonly price: number | null;
  readonly prevClose: number | null;
  readonly changePct?: number | null;
  readonly minuteIndex: number | null;
  readonly rules: SymbolThresholdRules | null | undefined;
}

export interface ThresholdEvaluationInput {
  readonly mode: CollectorMode;
  readonly phase: MarketPhase;
  readonly tradeDate: string | null;
  readonly timestampMs: number;
  readonly globalAlertsEnabled: boolean;
  readonly globalStale: boolean;
  readonly currentMinuteIndex: number | null;
  readonly marketRules?: MarketThresholdRules | null;
  readonly marketObservation?: ThresholdMarketObservation | null;
  readonly symbols?: readonly ThresholdSymbolObservation[];
}

export interface ThresholdEvaluationResult {
  readonly triggeredEvents: AlertEventInput[];
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

/** 规范化 ruleKey 中的数值部分，消除浮点尾数噪声（如 3.850 -> "3.85"） */
export function formatRuleKeyNumber(value: number, maxDecimals = 4): string {
  const factor = 10 ** maxDecimals;
  const rounded = Math.round(value * factor) / factor;
  const normalized = Object.is(rounded, -0) ? 0 : rounded;
  return Number(normalized.toFixed(maxDecimals)).toString();
}

/** 生成确定性规则唯一键 */
export function buildThresholdRuleKey(
  symbol: string,
  ruleType: ThresholdAlertRuleType,
  thresholdDisplayValue: number
): string {
  const normalizedSymbol = symbol.trim().toUpperCase();
  const maxDecimals =
    ruleType === 'PRICE_ABOVE' || ruleType === 'PRICE_BELOW' ? MAX_THRESHOLD_PRICE_DECIMALS : 2;
  return `${normalizedSymbol}:${ruleType}:${formatRuleKeyNumber(thresholdDisplayValue, maxDecimals)}`;
}

const THRESHOLD_ALERT_EVENT_TYPES = new Set<ThresholdAlertRuleType>([
  'MARKET_MILESTONE',
  'MARKET_PREDICT_ABOVE',
  'MARKET_PREDICT_BELOW',
  'PRICE_ABOVE',
  'PRICE_BELOW',
  'CHANGE_PCT_ABOVE',
  'CHANGE_PCT_BELOW',
]);

/** 判断告警事件是否属于阈值提醒（显式白名单，确保 PLUGIN_SIGNAL / VOLUME_SLOPE 均返回 false） */
export function isThresholdAlertEventType(
  eventType: AlertEventType | null | undefined
): eventType is ThresholdAlertRuleType {
  return Boolean(eventType && THRESHOLD_ALERT_EVENT_TYPES.has(eventType as ThresholdAlertRuleType));
}

/** 解析任意告警事件的视觉方向（用于 HUD 呼吸高亮与徽章色调） */
export function resolveThresholdAlertTone(ruleType: ThresholdAlertRuleType): ThresholdAlertTone {
  switch (ruleType) {
    case 'MARKET_MILESTONE':
    case 'MARKET_PREDICT_ABOVE':
    case 'PRICE_ABOVE':
    case 'CHANGE_PCT_ABOVE':
      return 'up';
    case 'MARKET_PREDICT_BELOW':
    case 'PRICE_BELOW':
    case 'CHANGE_PCT_BELOW':
      return 'down';
  }
}

/** 将多态告警事件归类为筛选与徽章分组 */
export function getAlertEventCategory(
  eventType: AlertEventType | null | undefined
): ThresholdAlertCategory {
  switch (eventType) {
    case 'MARKET_MILESTONE':
      return 'MILESTONE';
    case 'MARKET_PREDICT_ABOVE':
    case 'MARKET_PREDICT_BELOW':
      return 'PREDICT';
    case 'PRICE_ABOVE':
    case 'PRICE_BELOW':
      return 'PRICE';
    case 'CHANGE_PCT_ABOVE':
    case 'CHANGE_PCT_BELOW':
      return 'CHANGE_PCT';
    case 'VOLUME_SLOPE':
    default:
      return 'VOLUME_SLOPE';
  }
}

/** 获取阈值提醒事件在事件流/通知中的中文短标识 */
export function getThresholdCategoryLabel(ruleType: ThresholdAlertRuleType): string {
  switch (ruleType) {
    case 'MARKET_MILESTONE':
      return '里程碑';
    case 'MARKET_PREDICT_ABOVE':
    case 'MARKET_PREDICT_BELOW':
      return '预测';
    case 'PRICE_ABOVE':
    case 'PRICE_BELOW':
      return '价格';
    case 'CHANGE_PCT_ABOVE':
    case 'CHANGE_PCT_BELOW':
      return '涨跌幅';
  }
}

/** 获取单条阈值提醒的细分中文动作名称 */
export function getThresholdRuleActionLabel(ruleType: ThresholdAlertRuleType): string {
  switch (ruleType) {
    case 'MARKET_MILESTONE':
      return '成交额里程碑';
    case 'MARKET_PREDICT_ABOVE':
      return '预测高于';
    case 'MARKET_PREDICT_BELOW':
      return '预测低于';
    case 'PRICE_ABOVE':
      return '价格上破';
    case 'PRICE_BELOW':
      return '价格下破';
    case 'CHANGE_PCT_ABOVE':
      return '涨幅达到';
    case 'CHANGE_PCT_BELOW':
      return '跌幅达到';
  }
}

function countEffectiveDecimals(value: number, maxDecimals: number): number {
  const str = formatRuleKeyNumber(value, maxDecimals);
  const dotIdx = str.indexOf('.');
  return dotIdx < 0 ? 0 : str.length - dotIdx - 1;
}

/** 按标的精度格式化阈值/实际价格：ETF 至少 3 位、股票/指数至少 2 位，绝不截断至多 4 位阈值小数 */
export function formatThresholdPrice(value: number, symbol: string, minExtraDecimals = 0): string {
  const baseDecimals = isExchangeFundSymbol(symbol) ? 3 : 2;
  const valueDecimals = countEffectiveDecimals(value, MAX_THRESHOLD_PRICE_DECIMALS);
  const digits = Math.min(
    MAX_THRESHOLD_PRICE_DECIMALS,
    Math.max(baseDecimals, valueDecimals, minExtraDecimals)
  );
  return value.toFixed(digits);
}

/** 将人民币元格式化为亿元展示（如 10050 亿 / 10050.5 亿） */
export function formatCnyAsYiText(cny: number, digits = 1): string {
  const yi = cny / YI_IN_CNY;
  const fixed = yi.toFixed(digits);
  return `${fixed.replace(/\.0+$/, '').replace(/(\.\d*[1-9])0+$/, '$1')} 亿`;
}

function formatSignedPctText(value: number): string {
  const sign = value >= 0 ? '+' : '';
  return `${sign}${value.toFixed(2)}%`;
}

function formatThresholdMessage(params: {
  symbol: string;
  name: string;
  ruleType: ThresholdAlertRuleType;
  thresholdDisplayValue: number;
  actualValue: number;
}): string {
  const { symbol, name, ruleType, thresholdDisplayValue, actualValue } = params;
  switch (ruleType) {
    case 'MARKET_MILESTONE': {
      const targetText = `${formatRuleKeyNumber(thresholdDisplayValue, 2)} 亿`;
      return `${name}累计成交额突破 ${targetText}（当前 ${formatCnyAsYiText(actualValue, 1)}）`;
    }
    case 'MARKET_PREDICT_ABOVE': {
      const targetText = `${formatRuleKeyNumber(thresholdDisplayValue, 2)} 亿`;
      return `${name}全天预测成交额高于 ${targetText}（当前预测 ${formatCnyAsYiText(actualValue, 1)}）`;
    }
    case 'MARKET_PREDICT_BELOW': {
      const targetText = `${formatRuleKeyNumber(thresholdDisplayValue, 2)} 亿`;
      return `${name}全天预测成交额低于 ${targetText}（当前预测 ${formatCnyAsYiText(actualValue, 1)}）`;
    }
    case 'PRICE_ABOVE': {
      const targetDecimals = countEffectiveDecimals(
        thresholdDisplayValue,
        MAX_THRESHOLD_PRICE_DECIMALS
      );
      const targetText = formatThresholdPrice(thresholdDisplayValue, symbol);
      const actualText = formatThresholdPrice(actualValue, symbol, targetDecimals);
      return `${name}价格上破 ${targetText}（当前 ${actualText}）`;
    }
    case 'PRICE_BELOW': {
      const targetDecimals = countEffectiveDecimals(
        thresholdDisplayValue,
        MAX_THRESHOLD_PRICE_DECIMALS
      );
      const targetText = formatThresholdPrice(thresholdDisplayValue, symbol);
      const actualText = formatThresholdPrice(actualValue, symbol, targetDecimals);
      return `${name}价格下破 ${targetText}（当前 ${actualText}）`;
    }
    case 'CHANGE_PCT_ABOVE': {
      return `${name}涨幅达到 ${formatSignedPctText(thresholdDisplayValue)}（当前 ${formatSignedPctText(actualValue)}）`;
    }
    case 'CHANGE_PCT_BELOW': {
      return `${name}跌幅达到 ${formatSignedPctText(thresholdDisplayValue)}（当前 ${formatSignedPctText(actualValue)}）`;
    }
  }
}

function isContinuousTradingPhase(phase: MarketPhase): boolean {
  return phase === 'MORNING_SESSION' || phase === 'AFTERNOON_SESSION';
}

function clampMinuteIndex(minuteIndex: number | null): number {
  if (minuteIndex === null || !Number.isFinite(minuteIndex)) return 0;
  return Math.max(0, Math.min(239, Math.floor(minuteIndex)));
}

/**
 * 状态化阈值提醒引擎（纯逻辑，所有时刻与观测值由调用方显式传入）。
 */
export class ThresholdAlertEngine {
  private activeTradeDate: string | null = null;
  private readonly ruleStates = new Map<string, ThresholdRuleState>();
  private readonly triggeredRuleKeys = new Set<string>();

  /** 切换交易日或主进程启动时重置并水合当日已触发的 ruleKey 集合 */
  resetForTradeDate(
    tradeDate: string | null,
    hydratedTriggeredRuleKeys: readonly string[] = []
  ): void {
    this.activeTradeDate = tradeDate;
    this.ruleStates.clear();
    this.triggeredRuleKeys.clear();
    for (const rawKey of hydratedTriggeredRuleKeys) {
      const key = rawKey.trim();
      if (!key) continue;
      this.triggeredRuleKeys.add(key);
      this.ruleStates.set(key, 'TRIGGERED');
    }
  }

  /** 向当前交易日追加水合已触发 ruleKey（不破坏现有 ARMED/SATISFIED 状态） */
  hydrateTriggeredRuleKeys(ruleKeys: readonly string[]): void {
    for (const rawKey of ruleKeys) {
      const key = rawKey.trim();
      if (!key) continue;
      this.triggeredRuleKeys.add(key);
      this.ruleStates.set(key, 'TRIGGERED');
    }
  }

  /** 查询指定 ruleKey 的当前当日状态（供单元测试校验） */
  getRuleState(ruleKey: string): ThresholdRuleState {
    if (this.triggeredRuleKeys.has(ruleKey)) return 'TRIGGERED';
    return this.ruleStates.get(ruleKey) ?? 'UNSEEN';
  }

  /** 获取当前跟踪的交易日 */
  getActiveTradeDate(): string | null {
    return this.activeTradeDate;
  }

  /**
   * 评估当前帧所有已配置的阈值规则，返回本帧新触发的阈值告警事件列表。
   */
  evaluate(input: ThresholdEvaluationInput): ThresholdEvaluationResult {
    // 若跨日且调用方尚未显式 reset，自动清空旧日状态防串日
    if (input.tradeDate && this.activeTradeDate !== null && input.tradeDate !== this.activeTradeDate) {
      this.resetForTradeDate(input.tradeDate);
    } else if (input.tradeDate && this.activeTradeDate === null) {
      this.activeTradeDate = input.tradeDate;
    }

    // 收集当前全部已配置规则的 ruleKey，清理用户已删除或修改离开配置的非 TRIGGERED 旧状态
    const configuredKeys = this.collectConfiguredRuleKeys(input);
    for (const [key, state] of this.ruleStates.entries()) {
      if (state !== 'TRIGGERED' && !configuredKeys.has(key)) {
        this.ruleStates.delete(key);
      }
    }

    // 连续竞价与新鲜度硬守卫：非实盘、集合竞价（09:15-09:29）、午休、盘后、陈旧快照均不判定且不污染状态
    if (
      !input.globalAlertsEnabled ||
      input.mode !== 'LIVE' ||
      !isContinuousTradingPhase(input.phase) ||
      input.globalStale ||
      !input.tradeDate
    ) {
      return { triggeredEvents: [] };
    }

    const triggeredEvents: AlertEventInput[] = [];

    // 1. 评估沪深两市累计成交额里程碑 & 全天预测成交额规则
    if (input.marketRules && input.marketObservation?.snapshotValid) {
      this.evaluateMarketRules(
        input.tradeDate,
        input.timestampMs,
        input.currentMinuteIndex,
        input.marketRules,
        input.marketObservation,
        triggeredEvents
      );
    }

    // 2. 评估已展示受管指数与自选股的价格 / 涨跌幅规则
    if (input.symbols) {
      for (const obs of input.symbols) {
        if (!obs.alertEnabled || !obs.snapshotValid || !obs.rules) continue;
        this.evaluateSymbolRules(
          input.tradeDate,
          input.timestampMs,
          input.currentMinuteIndex,
          obs,
          triggeredEvents
        );
      }
    }

    return { triggeredEvents };
  }

  private collectConfiguredRuleKeys(input: ThresholdEvaluationInput): Set<string> {
    const keys = new Set<string>();
    // 全局告警总闸门关闭时清理非 TRIGGERED 状态（保留当日已 TRIGGERED 锁定），
    // 确保关闭期间越线的规则在重新开启首帧标为 SATISFIED 而非批量补发陈旧提醒
    if (!input.globalAlertsEnabled) {
      return keys;
    }
    const mr = input.marketRules;
    if (mr) {
      for (const yi of mr.turnoverMilestonesYi) {
        if (isFiniteNumber(yi) && yi > 0) {
          keys.add(buildThresholdRuleKey(MARKET_TOTAL_SYMBOL, 'MARKET_MILESTONE', yi));
        }
      }
      if (isFiniteNumber(mr.predictedAboveYi) && mr.predictedAboveYi > 0) {
        keys.add(
          buildThresholdRuleKey(MARKET_TOTAL_SYMBOL, 'MARKET_PREDICT_ABOVE', mr.predictedAboveYi)
        );
      }
      if (isFiniteNumber(mr.predictedBelowYi) && mr.predictedBelowYi > 0) {
        keys.add(
          buildThresholdRuleKey(MARKET_TOTAL_SYMBOL, 'MARKET_PREDICT_BELOW', mr.predictedBelowYi)
        );
      }
    }

    if (input.symbols) {
      for (const obs of input.symbols) {
        if (!obs.alertEnabled) continue;
        const r = obs.rules;
        if (!r) continue;
        if (isFiniteNumber(r.priceAbove) && r.priceAbove > 0) {
          keys.add(buildThresholdRuleKey(obs.symbol, 'PRICE_ABOVE', r.priceAbove));
        }
        if (isFiniteNumber(r.priceBelow) && r.priceBelow > 0) {
          keys.add(buildThresholdRuleKey(obs.symbol, 'PRICE_BELOW', r.priceBelow));
        }
        if (isFiniteNumber(r.changePctAbove) && r.changePctAbove > 0) {
          keys.add(buildThresholdRuleKey(obs.symbol, 'CHANGE_PCT_ABOVE', r.changePctAbove));
        }
        if (isFiniteNumber(r.changePctBelow) && r.changePctBelow < 0) {
          keys.add(buildThresholdRuleKey(obs.symbol, 'CHANGE_PCT_BELOW', r.changePctBelow));
        }
      }
    }

    return keys;
  }

  private evaluateMarketRules(
    tradeDate: string,
    timestampMs: number,
    fallbackMinuteIndex: number | null,
    rules: MarketThresholdRules,
    obs: ThresholdMarketObservation,
    out: AlertEventInput[]
  ): void {
    const minuteIndex = obs.minuteIndex ?? fallbackMinuteIndex;
    const safeMinuteIndex = clampMinuteIndex(minuteIndex);

    // 1a. 两市累计成交额里程碑（单位统一按人民币元比较；盘中首帧异常 0 成交额绝不误置 ARMED）
    if (isFiniteNumber(obs.cumTurnover) && obs.cumTurnover > 0) {
      for (const thresholdYi of rules.turnoverMilestonesYi) {
        if (!isFiniteNumber(thresholdYi) || thresholdYi <= 0) continue;
        const thresholdCny = thresholdYi * YI_IN_CNY;
        const ruleKey = buildThresholdRuleKey(MARKET_TOTAL_SYMBOL, 'MARKET_MILESTONE', thresholdYi);
        const conditionMet = obs.cumTurnover >= thresholdCny;
        const shouldTrigger = this.stepRegularRule(ruleKey, conditionMet);
        if (shouldTrigger) {
          out.push(
            this.buildEvent({
              symbol: MARKET_TOTAL_SYMBOL,
              name: '沪深两市',
              tradeDate,
              minuteIndex: safeMinuteIndex,
              timestampMs,
              ruleType: 'MARKET_MILESTONE',
              ruleKey,
              thresholdValue: thresholdCny,
              thresholdDisplayValue: thresholdYi,
              actualValue: obs.cumTurnover,
              unit: 'CNY',
            })
          );
        }
      }
    }

    // 1b. 两市全天预测成交额高于 / 低于（10:00 即 minuteIndex >= 30 解禁）
    const isBefore10Am =
      minuteIndex !== null &&
      Number.isFinite(minuteIndex) &&
      minuteIndex < PREDICTED_THRESHOLD_UNLOCK_MINUTE_INDEX;

    const evaluatePredictRule = (
      ruleType: 'MARKET_PREDICT_ABOVE' | 'MARKET_PREDICT_BELOW',
      thresholdYi: number | null
    ): void => {
      if (!isFiniteNumber(thresholdYi) || thresholdYi <= 0) return;
      const ruleKey = buildThresholdRuleKey(MARKET_TOTAL_SYMBOL, ruleType, thresholdYi);
      if (this.triggeredRuleKeys.has(ruleKey)) {
        this.ruleStates.set(ruleKey, 'TRIGGERED');
        return;
      }

      if (isBefore10Am) {
        // 09:30–09:59 收到有效两市连续竞价快照：预先置为 ARMED（不判定、不触发），10:00 解禁后首次满足即触发
        this.ruleStates.set(ruleKey, 'ARMED');
        return;
      }

      // minuteIndex >= 30 才进入判定，且要求预测值非空
      if (minuteIndex === null || !Number.isFinite(minuteIndex)) return;
      if (!isFiniteNumber(obs.predictedFullDayTurnover) || obs.predictedFullDayTurnover <= 0) return;

      const thresholdCny = thresholdYi * YI_IN_CNY;
      const conditionMet =
        ruleType === 'MARKET_PREDICT_ABOVE'
          ? obs.predictedFullDayTurnover >= thresholdCny
          : obs.predictedFullDayTurnover <= thresholdCny;
      const shouldTrigger = this.stepRegularRule(ruleKey, conditionMet);
      if (shouldTrigger) {
        out.push(
          this.buildEvent({
            symbol: MARKET_TOTAL_SYMBOL,
            name: '沪深两市',
            tradeDate,
            minuteIndex: safeMinuteIndex,
            timestampMs,
            ruleType,
            ruleKey,
            thresholdValue: thresholdCny,
            thresholdDisplayValue: thresholdYi,
            actualValue: obs.predictedFullDayTurnover,
            unit: 'CNY',
          })
        );
      }
    };

    evaluatePredictRule('MARKET_PREDICT_ABOVE', rules.predictedAboveYi);
    evaluatePredictRule('MARKET_PREDICT_BELOW', rules.predictedBelowYi);
  }

  private evaluateSymbolRules(
    tradeDate: string,
    timestampMs: number,
    fallbackMinuteIndex: number | null,
    obs: ThresholdSymbolObservation,
    out: AlertEventInput[]
  ): void {
    // 停牌零价或无效报价严禁触发且不污染状态
    if (!isFiniteNumber(obs.price) || obs.price <= 0) return;
    const rules = obs.rules;
    if (!rules) return;

    const safeMinuteIndex = clampMinuteIndex(obs.minuteIndex ?? fallbackMinuteIndex);

    // 价格上破
    if (isFiniteNumber(rules.priceAbove) && rules.priceAbove > 0) {
      const ruleKey = buildThresholdRuleKey(obs.symbol, 'PRICE_ABOVE', rules.priceAbove);
      if (this.stepRegularRule(ruleKey, obs.price >= rules.priceAbove)) {
        out.push(
          this.buildEvent({
            symbol: obs.symbol,
            name: obs.name,
            tradeDate,
            minuteIndex: safeMinuteIndex,
            timestampMs,
            ruleType: 'PRICE_ABOVE',
            ruleKey,
            thresholdValue: rules.priceAbove,
            thresholdDisplayValue: rules.priceAbove,
            actualValue: obs.price,
            unit: 'PRICE',
          })
        );
      }
    }

    // 价格下破
    if (isFiniteNumber(rules.priceBelow) && rules.priceBelow > 0) {
      const ruleKey = buildThresholdRuleKey(obs.symbol, 'PRICE_BELOW', rules.priceBelow);
      if (this.stepRegularRule(ruleKey, obs.price <= rules.priceBelow)) {
        out.push(
          this.buildEvent({
            symbol: obs.symbol,
            name: obs.name,
            tradeDate,
            minuteIndex: safeMinuteIndex,
            timestampMs,
            ruleType: 'PRICE_BELOW',
            ruleKey,
            thresholdValue: rules.priceBelow,
            thresholdDisplayValue: rules.priceBelow,
            actualValue: obs.price,
            unit: 'PRICE',
          })
        );
      }
    }

    // 涨跌幅规则额外要求 prevClose > 0
    if (isFiniteNumber(obs.prevClose) && obs.prevClose > 0) {
      const effectiveChangePct = isFiniteNumber(obs.changePct)
        ? obs.changePct
        : ((obs.price - obs.prevClose) / obs.prevClose) * 100;

      if (isFiniteNumber(effectiveChangePct)) {
        if (isFiniteNumber(rules.changePctAbove) && rules.changePctAbove > 0) {
          const ruleKey = buildThresholdRuleKey(
            obs.symbol,
            'CHANGE_PCT_ABOVE',
            rules.changePctAbove
          );
          if (this.stepRegularRule(ruleKey, effectiveChangePct >= rules.changePctAbove)) {
            out.push(
              this.buildEvent({
                symbol: obs.symbol,
                name: obs.name,
                tradeDate,
                minuteIndex: safeMinuteIndex,
                timestampMs,
                ruleType: 'CHANGE_PCT_ABOVE',
                ruleKey,
                thresholdValue: rules.changePctAbove,
                thresholdDisplayValue: rules.changePctAbove,
                actualValue: effectiveChangePct,
                unit: 'PCT',
              })
            );
          }
        }

        if (isFiniteNumber(rules.changePctBelow) && rules.changePctBelow < 0) {
          const ruleKey = buildThresholdRuleKey(
            obs.symbol,
            'CHANGE_PCT_BELOW',
            rules.changePctBelow
          );
          if (this.stepRegularRule(ruleKey, effectiveChangePct <= rules.changePctBelow)) {
            out.push(
              this.buildEvent({
                symbol: obs.symbol,
                name: obs.name,
                tradeDate,
                minuteIndex: safeMinuteIndex,
                timestampMs,
                ruleType: 'CHANGE_PCT_BELOW',
                ruleKey,
                thresholdValue: rules.changePctBelow,
                thresholdDisplayValue: rules.changePctBelow,
                actualValue: effectiveChangePct,
                unit: 'PCT',
              })
            );
          }
        }
      }
    }
  }

  /**
   * 单条规则当日状态转移（严格对齐 docs/specs/threshold-alerts.md）：
   * - TRIGGERED / SATISFIED：保持当日终态，绝不再触发；
   * - UNSEEN：首帧已满足条件 → 标记为当日 SATISFIED（不补发）；未满足 → ARMED；
   * - ARMED：观测到穿越至满足 → TRIGGERED（返回 true）；未满足 → 维持 ARMED。
   */
  private stepRegularRule(ruleKey: string, conditionMet: boolean): boolean {
    if (this.triggeredRuleKeys.has(ruleKey)) {
      this.ruleStates.set(ruleKey, 'TRIGGERED');
      return false;
    }

    const current = this.ruleStates.get(ruleKey) ?? 'UNSEEN';
    if (current === 'TRIGGERED' || current === 'SATISFIED') {
      return false;
    }

    if (current === 'UNSEEN') {
      this.ruleStates.set(ruleKey, conditionMet ? 'SATISFIED' : 'ARMED');
      return false;
    }

    // current === 'ARMED'
    if (conditionMet) {
      this.ruleStates.set(ruleKey, 'TRIGGERED');
      this.triggeredRuleKeys.add(ruleKey);
      return true;
    }
    return false;
  }

  private buildEvent(params: {
    symbol: string;
    name: string;
    tradeDate: string;
    minuteIndex: number;
    timestampMs: number;
    ruleType: ThresholdAlertRuleType;
    ruleKey: string;
    thresholdValue: number;
    thresholdDisplayValue: number;
    actualValue: number;
    unit: ThresholdAlertMeta['unit'];
  }): AlertEventInput {
    const tone = resolveThresholdAlertTone(params.ruleType);
    const meta: ThresholdAlertMeta = {
      ruleType: params.ruleType,
      thresholdValue: params.thresholdValue,
      actualValue: params.actualValue,
      unit: params.unit,
      tone,
    };

    return {
      symbol: params.symbol,
      name: params.name,
      tradeDate: params.tradeDate,
      minuteIndex: params.minuteIndex,
      eventType: params.ruleType,
      direction: null,
      slope: null,
      windowMultiple: null,
      cumRatio: null,
      ruleKey: params.ruleKey,
      thresholdMeta: meta,
      message: formatThresholdMessage({
        symbol: params.symbol,
        name: params.name,
        ruleType: params.ruleType,
        thresholdDisplayValue: params.thresholdDisplayValue,
        actualValue: params.actualValue,
      }),
      createdAt: params.timestampMs,
    };
  }
}
