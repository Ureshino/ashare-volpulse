import { describe, expect, it } from 'vitest';
import {
  ThresholdAlertEngine,
  buildThresholdRuleKey,
  getAlertEventCategory,
  getThresholdCategoryLabel,
  resolveThresholdAlertTone,
} from '../../src/core/thresholdAlertEngine';
import { YI_IN_CNY } from '../../src/shared/constants';
import {
  parseMilestonesTextInput,
  parseOptionalAmountYiInput,
  parseOptionalChangePctAboveInput,
  parseOptionalChangePctBelowInput,
  parseOptionalPriceInput,
  sanitizeIndexThresholdRules,
  sanitizeMarketThresholdRules,
  sanitizeSymbolThresholdRules,
} from '../../src/shared/thresholdRules';

const BASE_TS = Date.parse('2026-12-25T10:05:00+08:00');

describe('ThresholdAlertEngine', () => {
  it('triggers market turnover milestone once on crossing, suppresses initial satisfied, and resets next day', () => {
    const engine = new ThresholdAlertEngine();
    const rules = {
      turnoverMilestonesYi: [10000, 12000],
      predictedAboveYi: null,
      predictedBelowYi: null,
    };

    // 首帧 9800 亿：两档均进入 ARMED，不触发
    const r1 = engine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-24',
      timestampMs: BASE_TS,
      globalAlertsEnabled: true,
      globalStale: false,
      currentMinuteIndex: 60,
      marketRules: rules,
      marketObservation: {
        snapshotValid: true,
        cumTurnover: 9800 * YI_IN_CNY,
        predictedFullDayTurnover: null,
        minuteIndex: 60,
      },
    });
    expect(r1.triggeredEvents).toHaveLength(0);
    expect(engine.getRuleState('MARKET_TOTAL:MARKET_MILESTONE:10000')).toBe('ARMED');

    // 9800 亿 → 10050 亿：仅 10000 亿档触发一次
    const r2 = engine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-24',
      timestampMs: BASE_TS + 3_000,
      globalAlertsEnabled: true,
      globalStale: false,
      currentMinuteIndex: 61,
      marketRules: rules,
      marketObservation: {
        snapshotValid: true,
        cumTurnover: 10050 * YI_IN_CNY,
        predictedFullDayTurnover: null,
        minuteIndex: 61,
      },
    });
    expect(r2.triggeredEvents).toHaveLength(1);
    const ev = r2.triggeredEvents[0];
    expect(ev.eventType).toBe('MARKET_MILESTONE');
    expect(ev.direction).toBeNull();
    expect(ev.slope).toBeNull();
    expect(ev.windowMultiple).toBeNull();
    expect(ev.cumRatio).toBeNull();
    expect(ev.ruleKey).toBe('MARKET_TOTAL:MARKET_MILESTONE:10000');
    expect(ev.thresholdMeta).toEqual({
      ruleType: 'MARKET_MILESTONE',
      thresholdValue: 10000 * YI_IN_CNY,
      actualValue: 10050 * YI_IN_CNY,
      unit: 'CNY',
      tone: 'up',
    });
    expect(ev.message).toContain('10000 亿');
    expect(ev.message).toContain('10050 亿');

    // 继续上涨至 11500 亿：10000 亿档不再重复触发
    const r3 = engine.evaluate({
      mode: 'LIVE',
      phase: 'AFTERNOON_SESSION',
      tradeDate: '2026-12-24',
      timestampMs: BASE_TS + 6_000,
      globalAlertsEnabled: true,
      globalStale: false,
      currentMinuteIndex: 130,
      marketRules: rules,
      marketObservation: {
        snapshotValid: true,
        cumTurnover: 11500 * YI_IN_CNY,
        predictedFullDayTurnover: null,
        minuteIndex: 130,
      },
    });
    expect(r3.triggeredEvents).toHaveLength(0);

    // 首次观察值已经是 10200 亿（新引擎模拟中途启动）：标记 SATISFIED，不补发
    const midStartEngine = new ThresholdAlertEngine();
    const midStart = midStartEngine.evaluate({
      mode: 'LIVE',
      phase: 'AFTERNOON_SESSION',
      tradeDate: '2026-12-24',
      timestampMs: BASE_TS,
      globalAlertsEnabled: true,
      globalStale: false,
      currentMinuteIndex: 130,
      marketRules: { turnoverMilestonesYi: [10000], predictedAboveYi: null, predictedBelowYi: null },
      marketObservation: {
        snapshotValid: true,
        cumTurnover: 10200 * YI_IN_CNY,
        predictedFullDayTurnover: null,
        minuteIndex: 130,
      },
    });
    expect(midStart.triggeredEvents).toHaveLength(0);
    expect(midStartEngine.getRuleState('MARKET_TOTAL:MARKET_MILESTONE:10000')).toBe('SATISFIED');

    // 次一交易日重置后可以再次穿越触发
    engine.resetForTradeDate('2026-12-25');
    engine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS + 86_400_000,
      globalAlertsEnabled: true,
      globalStale: false,
      currentMinuteIndex: 40,
      marketRules: rules,
      marketObservation: {
        snapshotValid: true,
        cumTurnover: 9500 * YI_IN_CNY,
        predictedFullDayTurnover: null,
        minuteIndex: 40,
      },
    });
    const nextDayTrigger = engine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS + 86_403_000,
      globalAlertsEnabled: true,
      globalStale: false,
      currentMinuteIndex: 45,
      marketRules: rules,
      marketObservation: {
        snapshotValid: true,
        cumTurnover: 10010 * YI_IN_CNY,
        predictedFullDayTurnover: null,
        minuteIndex: 45,
      },
    });
    expect(nextDayTrigger.triggeredEvents).toHaveLength(1);
    expect(nextDayTrigger.triggeredEvents[0].tradeDate).toBe('2026-12-25');
  });

  it('enforces 10:00 prediction unlock for pre-10 online sessions vs post-10 mid-start and hot rule edits', () => {
    // 1. 09:30–09:59 在线观察且 09:59 已满足时不触发，10:00 解禁后满足立即触发
    const onlineEngine = new ThresholdAlertEngine();
    const predictRules = {
      turnoverMilestonesYi: [],
      predictedAboveYi: 15000,
      predictedBelowYi: 9000,
    };

    const at0959 = onlineEngine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS,
      globalAlertsEnabled: true,
      globalStale: false,
      currentMinuteIndex: 29, // 09:59
      marketRules: predictRules,
      marketObservation: {
        snapshotValid: true,
        cumTurnover: 5000 * YI_IN_CNY,
        predictedFullDayTurnover: 16200 * YI_IN_CNY,
        minuteIndex: 29,
      },
    });
    expect(at0959.triggeredEvents).toHaveLength(0);
    expect(onlineEngine.getRuleState('MARKET_TOTAL:MARKET_PREDICT_ABOVE:15000')).toBe('ARMED');

    const at1000 = onlineEngine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS + 60_000,
      globalAlertsEnabled: true,
      globalStale: false,
      currentMinuteIndex: 30, // 10:00
      marketRules: predictRules,
      marketObservation: {
        snapshotValid: true,
        cumTurnover: 5200 * YI_IN_CNY,
        predictedFullDayTurnover: 15800 * YI_IN_CNY,
        minuteIndex: 30,
      },
    });
    expect(at1000.triggeredEvents).toHaveLength(1);
    expect(at1000.triggeredEvents[0].eventType).toBe('MARKET_PREDICT_ABOVE');
    expect(at1000.triggeredEvents[0].thresholdMeta?.tone).toBe('up');

    // 10:05 盘中新增/修改预测规则为 14000 亿（此时预测值 15800 亿已满足）：新 ruleKey 应直接 SATISFIED 不补发
    const afterHotEdit = onlineEngine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS + 300_000,
      globalAlertsEnabled: true,
      globalStale: false,
      currentMinuteIndex: 35,
      marketRules: {
        turnoverMilestonesYi: [],
        predictedAboveYi: 14000,
        predictedBelowYi: 9000,
      },
      marketObservation: {
        snapshotValid: true,
        cumTurnover: 5500 * YI_IN_CNY,
        predictedFullDayTurnover: 15800 * YI_IN_CNY,
        minuteIndex: 35,
      },
    });
    expect(afterHotEdit.triggeredEvents).toHaveLength(0);
    expect(onlineEngine.getRuleState('MARKET_TOTAL:MARKET_PREDICT_ABOVE:14000')).toBe('SATISFIED');

    // 2. 10:00 及之后中途首次观察到满足条件：标记 SATISFIED，不补发
    const lateStartEngine = new ThresholdAlertEngine();
    const lateRes = lateStartEngine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS,
      globalAlertsEnabled: true,
      globalStale: false,
      currentMinuteIndex: 30, // 10:00
      marketRules: { turnoverMilestonesYi: [], predictedAboveYi: null, predictedBelowYi: 9000 },
      marketObservation: {
        snapshotValid: true,
        cumTurnover: 2600 * YI_IN_CNY,
        predictedFullDayTurnover: 8500 * YI_IN_CNY,
        minuteIndex: 30,
      },
    });
    expect(lateRes.triggeredEvents).toHaveLength(0);
    expect(lateStartEngine.getRuleState('MARKET_TOTAL:MARKET_PREDICT_BELOW:9000')).toBe('SATISFIED');
  });

  it('ignores 09:25 auction, lunch break, post market, stale snapshots, and zero-price halts without polluting state', () => {
    const engine = new ThresholdAlertEngine();
    const symbolRule = {
      symbol: '588170.SH',
      name: '科创半导体ETF',
      alertEnabled: true,
      snapshotValid: true,
      price: 3.9,
      prevClose: 3.8,
      changePct: 2.63,
      minuteIndex: 0,
      rules: { priceAbove: 3.856 },
    };

    // 09:25 集合竞价：既不触发也不标记 SATISFIED
    const auctionRes = engine.evaluate({
      mode: 'LIVE',
      phase: 'OPEN_AUCTION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS,
      globalAlertsEnabled: true,
      globalStale: false,
      currentMinuteIndex: null,
      symbols: [symbolRule],
    });
    expect(auctionRes.triggeredEvents).toHaveLength(0);
    expect(engine.getRuleState('588170.SH:PRICE_ABOVE:3.856')).toBe('UNSEEN');

    // 09:26 AUCTION_GAP 同样不污染
    engine.evaluate({
      mode: 'LIVE',
      phase: 'AUCTION_GAP',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS + 60_000,
      globalAlertsEnabled: true,
      globalStale: false,
      currentMinuteIndex: null,
      symbols: [symbolRule],
    });
    expect(engine.getRuleState('588170.SH:PRICE_ABOVE:3.856')).toBe('UNSEEN');

    // 停牌零价（price <= 0）与全局陈旧快照：不触发也不污染状态
    engine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS + 120_000,
      globalAlertsEnabled: true,
      globalStale: false,
      currentMinuteIndex: 0,
      symbols: [{ ...symbolRule, price: 0 }],
    });
    expect(engine.getRuleState('588170.SH:PRICE_ABOVE:3.856')).toBe('UNSEEN');

    engine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS + 123_000,
      globalAlertsEnabled: true,
      globalStale: true,
      currentMinuteIndex: 0,
      symbols: [symbolRule],
    });
    expect(engine.getRuleState('588170.SH:PRICE_ABOVE:3.856')).toBe('UNSEEN');

    // 09:30 开盘实际价 3.820 → 进入 ARMED
    engine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS + 126_000,
      globalAlertsEnabled: true,
      globalStale: false,
      currentMinuteIndex: 0,
      symbols: [{ ...symbolRule, price: 3.82 }],
    });
    expect(engine.getRuleState('588170.SH:PRICE_ABOVE:3.856')).toBe('ARMED');

    // 午休时段不触发且保留 ARMED
    const lunchRes = engine.evaluate({
      mode: 'LIVE',
      phase: 'LUNCH_BREAK',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS + 200_000,
      globalAlertsEnabled: true,
      globalStale: false,
      currentMinuteIndex: 119,
      symbols: [{ ...symbolRule, price: 3.86 }],
    });
    expect(lunchRes.triggeredEvents).toHaveLength(0);
    expect(engine.getRuleState('588170.SH:PRICE_ABOVE:3.856')).toBe('ARMED');

    // 15:00 尾盘（AFTERNOON_SESSION, minuteIndex=239）上破 3.856：正常触发且保留 3 位小数
    const triggerRes = engine.evaluate({
      mode: 'LIVE',
      phase: 'AFTERNOON_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS + 300_000,
      globalAlertsEnabled: true,
      globalStale: false,
      currentMinuteIndex: 239,
      symbols: [{ ...symbolRule, price: 3.86, minuteIndex: 239 }],
    });
    expect(triggerRes.triggeredEvents).toHaveLength(1);
    expect(triggerRes.triggeredEvents[0].message).toContain('3.856');
    expect(triggerRes.triggeredEvents[0].message).toContain('3.860');
  });

  it('prevents duplicate triggers on oscillation, supports hydration across restart, hot edits, and respects switches', () => {
    const engine = new ThresholdAlertEngine();
    const ruleKey = buildThresholdRuleKey('600519.SH', 'PRICE_ABOVE', 1500);

    // 模拟盘中重启水合：该规则今日已触发
    engine.resetForTradeDate('2026-12-25', [ruleKey]);
    expect(engine.getRuleState(ruleKey)).toBe('TRIGGERED');

    // 价格先回落至 1490 再重新上穿 1505：水合后绝不二次触发
    const drop = engine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS,
      globalAlertsEnabled: true,
      globalStale: false,
      currentMinuteIndex: 20,
      symbols: [
        {
          symbol: '600519.SH',
          name: '贵州茅台',
          alertEnabled: true,
          snapshotValid: true,
          price: 1490,
          prevClose: 1480,
          minuteIndex: 20,
          rules: { priceAbove: 1500 },
        },
      ],
    });
    expect(drop.triggeredEvents).toHaveLength(0);

    const recross = engine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS + 3_000,
      globalAlertsEnabled: true,
      globalStale: false,
      currentMinuteIndex: 21,
      symbols: [
        {
          symbol: '600519.SH',
          name: '贵州茅台',
          alertEnabled: true,
          snapshotValid: true,
          price: 1505,
          prevClose: 1480,
          minuteIndex: 21,
          rules: { priceAbove: 1500 },
        },
      ],
    });
    expect(recross.triggeredEvents).toHaveLength(0);

    // 盘中修改阈值为 1510（新 ruleKey）：首帧 1505 未达到 → ARMED，随后 1512 穿越触发一次，后续震荡不再触发
    const editedFirst = engine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS + 6_000,
      globalAlertsEnabled: true,
      globalStale: false,
      currentMinuteIndex: 22,
      symbols: [
        {
          symbol: '600519.SH',
          name: '贵州茅台',
          alertEnabled: true,
          snapshotValid: true,
          price: 1505,
          prevClose: 1480,
          minuteIndex: 22,
          rules: { priceAbove: 1510 },
        },
      ],
    });
    expect(editedFirst.triggeredEvents).toHaveLength(0);

    const editedCross = engine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS + 9_000,
      globalAlertsEnabled: true,
      globalStale: false,
      currentMinuteIndex: 23,
      symbols: [
        {
          symbol: '600519.SH',
          name: '贵州茅台',
          alertEnabled: true,
          snapshotValid: true,
          price: 1512,
          prevClose: 1480,
          minuteIndex: 23,
          rules: { priceAbove: 1510 },
        },
      ],
    });
    expect(editedCross.triggeredEvents).toHaveLength(1);
    expect(editedCross.triggeredEvents[0].ruleKey).toBe('600519.SH:PRICE_ABOVE:1510');

    // 回落再穿不触发
    for (const p of [1508, 1515, 1509, 1520]) {
      const osc = engine.evaluate({
        mode: 'LIVE',
        phase: 'MORNING_SESSION',
        tradeDate: '2026-12-25',
        timestampMs: BASE_TS + 12_000,
        globalAlertsEnabled: true,
        globalStale: false,
        currentMinuteIndex: 24,
        symbols: [
          {
            symbol: '600519.SH',
            name: '贵州茅台',
            alertEnabled: true,
            snapshotValid: true,
            price: p,
            prevClose: 1480,
            minuteIndex: 24,
            rules: { priceAbove: 1510 },
          },
        ],
      });
      expect(osc.triggeredEvents).toHaveLength(0);
    }

    // 全局告警关闭或单股开关关闭均不触发
    const switchEngine = new ThresholdAlertEngine();
    switchEngine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS,
      globalAlertsEnabled: true,
      globalStale: false,
      currentMinuteIndex: 10,
      symbols: [
        {
          symbol: '300750.SZ',
          name: '宁德时代',
          alertEnabled: true,
          snapshotValid: true,
          price: 200,
          prevClose: 200,
          changePct: 0,
          minuteIndex: 10,
          rules: { changePctAbove: 3, changePctBelow: -3 },
        },
      ],
    });

    const globalOff = switchEngine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS + 3_000,
      globalAlertsEnabled: false,
      globalStale: false,
      currentMinuteIndex: 11,
      symbols: [
        {
          symbol: '300750.SZ',
          name: '宁德时代',
          alertEnabled: true,
          snapshotValid: true,
          price: 208,
          prevClose: 200,
          changePct: 4,
          minuteIndex: 11,
          rules: { changePctAbove: 3, changePctBelow: -3 },
        },
      ],
    });
    expect(globalOff.triggeredEvents).toHaveLength(0);

    const stockOff = switchEngine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS + 6_000,
      globalAlertsEnabled: true,
      globalStale: false,
      currentMinuteIndex: 12,
      symbols: [
        {
          symbol: '300750.SZ',
          name: '宁德时代',
          alertEnabled: false,
          snapshotValid: true,
          price: 192,
          prevClose: 200,
          changePct: -4,
          minuteIndex: 12,
          rules: { changePctAbove: 3, changePctBelow: -3 },
        },
      ],
    });
    expect(stockOff.triggeredEvents).toHaveLength(0);
  });

  it('requires prevClose > 0 for changePct rules while allowing price rules, and classifies metadata accurately', () => {
    const engine = new ThresholdAlertEngine();
    // prevClose = 0 时涨跌幅规则跳过，价格下破照常 ARMED → TRIGGERED
    engine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS,
      globalAlertsEnabled: true,
      globalStale: false,
      currentMinuteIndex: 10,
      symbols: [
        {
          symbol: '000001.SH',
          name: '上证指数',
          alertEnabled: true,
          snapshotValid: true,
          price: 3350,
          prevClose: 0,
          changePct: -5,
          minuteIndex: 10,
          rules: { priceBelow: 3300, changePctBelow: -2 },
        },
      ],
    });
    const res = engine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS + 3_000,
      globalAlertsEnabled: true,
      globalStale: false,
      currentMinuteIndex: 11,
      symbols: [
        {
          symbol: '000001.SH',
          name: '上证指数',
          alertEnabled: true,
          snapshotValid: true,
          price: 3295,
          prevClose: 0,
          changePct: -5,
          minuteIndex: 11,
          rules: { priceBelow: 3300, changePctBelow: -2 },
        },
      ],
    });
    expect(res.triggeredEvents).toHaveLength(1);
    expect(res.triggeredEvents[0].eventType).toBe('PRICE_BELOW');
    expect(res.triggeredEvents[0].thresholdMeta?.tone).toBe('down');

    expect(getAlertEventCategory('MARKET_MILESTONE')).toBe('MILESTONE');
    expect(getAlertEventCategory('MARKET_PREDICT_ABOVE')).toBe('PREDICT');
    expect(getAlertEventCategory('PRICE_BELOW')).toBe('PRICE');
    expect(getAlertEventCategory('CHANGE_PCT_ABOVE')).toBe('CHANGE_PCT');
    expect(getAlertEventCategory('VOLUME_SLOPE')).toBe('VOLUME_SLOPE');
    expect(getThresholdCategoryLabel('MARKET_MILESTONE')).toBe('里程碑');
    expect(getThresholdCategoryLabel('MARKET_PREDICT_BELOW')).toBe('预测');
    expect(getThresholdCategoryLabel('PRICE_ABOVE')).toBe('价格');
    expect(getThresholdCategoryLabel('CHANGE_PCT_BELOW')).toBe('涨跌幅');
    expect(resolveThresholdAlertTone('CHANGE_PCT_ABOVE')).toBe('up');
    expect(resolveThresholdAlertTone('CHANGE_PCT_BELOW')).toBe('down');
  });

  it('clears non-TRIGGERED states when global alerts switch is turned off (preventing stale bursts on re-enable) and guards zero turnover, invalid snapshots, null prediction, and REPLAY/POST_MARKET', () => {
    const engine = new ThresholdAlertEngine();
    const baseMarketRules = {
      turnoverMilestonesYi: [10000],
      predictedAboveYi: 15000,
      predictedBelowYi: null,
    };

    // 1. 偶发 0 成交额 / snapshotValid=false / REPLAY / POST_MARKET / 10:00 后 predicted=null 均不污染 UNSEEN 状态
    engine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS,
      globalAlertsEnabled: true,
      globalStale: false,
      currentMinuteIndex: 40,
      marketRules: baseMarketRules,
      marketObservation: {
        snapshotValid: true,
        cumTurnover: 0, // 异常 0 成交额绝不误置 ARMED
        predictedFullDayTurnover: null,
        minuteIndex: 40,
      },
      symbols: [
        {
          symbol: '600519.SH',
          name: '贵州茅台',
          alertEnabled: true,
          snapshotValid: false, // 单标快照缺失不污染状态
          price: 1520,
          prevClose: 1500,
          minuteIndex: 40,
          rules: { priceAbove: 1510 },
        },
      ],
    });
    expect(engine.getRuleState('MARKET_TOTAL:MARKET_MILESTONE:10000')).toBe('UNSEEN');
    expect(engine.getRuleState('MARKET_TOTAL:MARKET_PREDICT_ABOVE:15000')).toBe('UNSEEN');
    expect(engine.getRuleState('600519.SH:PRICE_ABOVE:1510')).toBe('UNSEEN');

    // marketObservation.snapshotValid=false 与 REPLAY / POST_MARKET 均不触发不污染
    for (const [mode, phase] of [
      ['REPLAY', 'AFTERNOON_SESSION'],
      ['LIVE', 'POST_MARKET'],
    ] as const) {
      const ignored = engine.evaluate({
        mode,
        phase,
        tradeDate: '2026-12-25',
        timestampMs: BASE_TS + 3_000,
        globalAlertsEnabled: true,
        globalStale: false,
        currentMinuteIndex: 60,
        marketRules: baseMarketRules,
        marketObservation: {
          snapshotValid: false,
          cumTurnover: 12000 * YI_IN_CNY,
          predictedFullDayTurnover: 18000 * YI_IN_CNY,
          minuteIndex: 60,
        },
      });
      expect(ignored.triggeredEvents).toHaveLength(0);
    }
    expect(engine.getRuleState('MARKET_TOTAL:MARKET_MILESTONE:10000')).toBe('UNSEEN');

    // 2. ARMED → 关闭全局告警总开关 → 期间越过里程碑 → 重新开启全局告警：首帧标 SATISFIED 不补发陈旧提醒
    engine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS + 6_000,
      globalAlertsEnabled: true,
      globalStale: false,
      currentMinuteIndex: 45,
      marketRules: { turnoverMilestonesYi: [10000], predictedAboveYi: null, predictedBelowYi: null },
      marketObservation: {
        snapshotValid: true,
        cumTurnover: 9500 * YI_IN_CNY,
        predictedFullDayTurnover: null,
        minuteIndex: 45,
      },
    });
    expect(engine.getRuleState('MARKET_TOTAL:MARKET_MILESTONE:10000')).toBe('ARMED');

    // 关闭全局告警（期间已达 10200 亿）
    const offRes = engine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS + 9_000,
      globalAlertsEnabled: false,
      globalStale: false,
      currentMinuteIndex: 46,
      marketRules: { turnoverMilestonesYi: [10000], predictedAboveYi: null, predictedBelowYi: null },
      marketObservation: {
        snapshotValid: true,
        cumTurnover: 10200 * YI_IN_CNY,
        predictedFullDayTurnover: null,
        minuteIndex: 46,
      },
    });
    expect(offRes.triggeredEvents).toHaveLength(0);
    expect(engine.getRuleState('MARKET_TOTAL:MARKET_MILESTONE:10000')).toBe('UNSEEN');

    // 重新开启全局告警，当前仍在 10300 亿：应标为 SATISFIED 绝不补发
    const reEnabledRes = engine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS + 12_000,
      globalAlertsEnabled: true,
      globalStale: false,
      currentMinuteIndex: 47,
      marketRules: { turnoverMilestonesYi: [10000], predictedAboveYi: null, predictedBelowYi: null },
      marketObservation: {
        snapshotValid: true,
        cumTurnover: 10300 * YI_IN_CNY,
        predictedFullDayTurnover: null,
        minuteIndex: 47,
      },
    });
    expect(reEnabledRes.triggeredEvents).toHaveLength(0);
    expect(engine.getRuleState('MARKET_TOTAL:MARKET_MILESTONE:10000')).toBe('SATISFIED');
  });
});

describe('thresholdRules validation and sanitization', () => {
  it('parses milestones with comma/space deduplication ascending and rejects invalid inputs', () => {
    expect(parseMilestonesTextInput(' 12000，10000 10000, 15000.5 ')).toEqual({
      ok: true,
      value: [10000, 12000, 15000.5],
      error: null,
    });
    expect(parseMilestonesTextInput('')).toEqual({ ok: true, value: [], error: null });
    expect(parseMilestonesTextInput('-5000').ok).toBe(false);
    expect(parseMilestonesTextInput('0').ok).toBe(false);
    expect(parseMilestonesTextInput('abc').ok).toBe(false);
    expect(parseMilestonesTextInput('1000001').ok).toBe(false);

    const tooMany = Array.from({ length: 21 }, (_, i) => String((i + 1) * 1000)).join(',');
    expect(parseMilestonesTextInput(tooMany).ok).toBe(false);
  });

  it('validates price (4 decimals), amount, and changePct inputs and rejects invalid values', () => {
    expect(parseOptionalPriceInput('3.856', '价格上破')).toEqual({
      ok: true,
      value: 3.856,
      error: null,
    });
    expect(parseOptionalPriceInput('0.6225', '价格下破')).toEqual({
      ok: true,
      value: 0.6225,
      error: null,
    });
    expect(parseOptionalPriceInput('0', '价格上破').ok).toBe(false);
    expect(parseOptionalPriceInput('-12', '价格上破').ok).toBe(false);
    expect(parseOptionalPriceInput('not-a-num', '价格上破').ok).toBe(false);

    expect(parseOptionalAmountYiInput('-100', '预测高于').ok).toBe(false);
    expect(parseOptionalAmountYiInput('1000001', '预测高于').ok).toBe(false);
    expect(parseOptionalAmountYiInput('15000', '预测高于').value).toBe(15000);

    expect(parseOptionalChangePctAboveInput('3.5', '涨幅达到').value).toBe(3.5);
    expect(parseOptionalChangePctAboveInput('0', '涨幅达到').ok).toBe(false);
    expect(parseOptionalChangePctAboveInput('-2', '涨幅达到').ok).toBe(false);
    expect(parseOptionalChangePctBelowInput('-3.5', '跌幅达到').value).toBe(-3.5);
    expect(parseOptionalChangePctBelowInput('2', '跌幅达到').ok).toBe(false);
    expect(parseOptionalChangePctBelowInput('0', '跌幅达到').ok).toBe(false);
  });

  it('sanitizes backend rules without keeping negative/zero/out-of-range values', () => {
    expect(
      sanitizeMarketThresholdRules({
        turnoverMilestonesYi: [15000, -100, 0, 10000, 10000, 2_000_000, Number.NaN],
        predictedAboveYi: -50,
        predictedBelowYi: 8500.256,
      })
    ).toEqual({
      turnoverMilestonesYi: [10000, 15000],
      predictedAboveYi: null,
      predictedBelowYi: 8500.26,
    });

    expect(
      sanitizeSymbolThresholdRules({
        priceAbove: 3.8564,
        priceBelow: 0,
        changePctAbove: -2,
        changePctBelow: -3.456,
      })
    ).toEqual({
      priceAbove: 3.8564,
      changePctBelow: -3.46,
    });

    expect(
      sanitizeIndexThresholdRules({
        '000001.sh': { enabled: true, priceAbove: 3500.1234, priceBelow: -1 },
        '600519.SH': { enabled: true, priceAbove: 1500 }, // 非指数代码应过滤
      })
    ).toEqual({
      '000001.SH': { enabled: true, priceAbove: 3500.1234 },
    });
  });
});
