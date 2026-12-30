import { describe, expect, it } from 'vitest';
import {
  AlertEngine,
  buildMarketTotalMultiDayBaseline,
  buildMultiDayAverageBaseline,
  buildPredictionProfile,
  createBaselineMeta,
  evaluateEnergy,
  formatBaselineCopy,
  type BaselineCandidateDay,
  type MinuteTurnoverPoint,
} from '../../src/core';

function makeCompleteDaySeries(
  perMinBase: number,
  options?: { omitMinutes?: number[]; minuteMultiplier?: (m: number) => number }
): MinuteTurnoverPoint[] {
  const omitted = new Set(options?.omitMinutes ?? []);
  const bars: MinuteTurnoverPoint[] = [];
  let cum = 0;
  for (let m = 0; m < 240; m++) {
    const mult = options?.minuteMultiplier ? options.minuteMultiplier(m) : 1;
    cum += perMinBase * mult;
    if (!omitted.has(m)) {
      bars.push({ minuteIndex: m, cumTurnover: cum });
    }
  }
  return bars;
}

describe('baselineEngine (multi-day average baseline)', () => {
  it('computes exact 5-day average baseline, matching hand-calculated R(t), M_W(t), and S_W(t) across lunch break and close', () => {
    // 构造 6 个完整历史日（应只取最近的 5 个：11-18..11-24，排除最早的 11-17）
    // 5 天每分钟单分钟成交额分别为 80, 90, 100, 110, 120 → 严格均值 = 100 / min
    const days: BaselineCandidateDay[] = [
      { tradeDate: '2026-11-17', bars: makeCompleteDaySeries(500), auctionTurnover: 100 }, // 更早，应被忽略
      { tradeDate: '2026-11-18', bars: makeCompleteDaySeries(80), auctionTurnover: 20 },
      { tradeDate: '2026-11-19', bars: makeCompleteDaySeries(90), auctionTurnover: 25 },
      { tradeDate: '2026-11-20', bars: makeCompleteDaySeries(100), auctionTurnover: 30 },
      { tradeDate: '2026-11-23', bars: makeCompleteDaySeries(110), auctionTurnover: 35 },
      { tradeDate: '2026-11-24', bars: makeCompleteDaySeries(120), auctionTurnover: 40 },
    ];

    const baseline = buildMultiDayAverageBaseline(days);
    expect(baseline).not.toBeNull();
    expect(baseline!.sampleDays).toBe(5);
    expect(baseline!.sampleDates).toEqual([
      '2026-11-24',
      '2026-11-23',
      '2026-11-20',
      '2026-11-19',
      '2026-11-18',
    ]);
    // 5 日竞价均值 = (20+25+30+35+40)/5 = 30 <= 首分钟均值 100
    expect(baseline!.auctionTurnover).toBeCloseTo(30, 6);
    expect(baseline!.bars).toHaveLength(240);
    expect(baseline!.bars[0]).toEqual({ minuteIndex: 0, cumTurnover: 100, barTurnover: 70 });
    expect(baseline!.bars[122]).toEqual({ minuteIndex: 122, cumTurnover: 12_300, barTurnover: 100 });
    expect(baseline!.fullDayTurnover).toBeCloseTo(24_000, 6);

    // 构造今日序列：全程在 120/min（同比 5 日均值 100/min 严格为 +20%），
    // 在跨午休 11:28..13:02（minuteIndex 118..122）加速脉冲以验证跨午休斜率连续性
    const todaySeries = makeCompleteDaySeries(100, {
      minuteMultiplier: (m) => {
        if (m >= 118 && m <= 122) {
          return 1.2 + (m - 117) * 0.4; // 1.6, 2.0, 2.4, 2.8, 3.2
        }
        return 1.2;
      },
    });
    const prevDaySeries = days[5].bars; // 昨日是 120/min（若按昨日对比 m=50 为 0% 平量，按 5 日均值则为 +20% 放量）

    // m = 50：今日累计 51*120 = 6120，5 日均值累计 51*100 = 5100 → R = +20%, M_5 = 1.2, S_5 = 0
    const m50 = evaluateEnergy({
      todaySeries,
      prevSeries: prevDaySeries,
      baselineSeries: baseline!.bars,
      baselineAuctionTurnover: baseline!.auctionTurnover,
      minuteIndex: 50,
      elapsedSeconds: 60,
      prevFullDayTurnover: 28_800,
    });
    expect(m50.cumDiff).toBeCloseTo(1020, 6);
    expect(m50.cumRatio).toBeCloseTo(0.2, 6);
    expect(m50.cumRatioPct).toBeCloseTo(20, 6);
    expect(m50.volumeState).toBe('EXPANDING');
    expect(m50.windowMultiple).toBeCloseTo(1.2, 6);
    expect(m50.slope).toBeCloseTo(0, 6);

    // 跨午休 13:02 (minuteIndex = 122)：滚动窗口 [118..122] 跨越 11:29(119)→13:00(120) 连续无断层
    // 手算 118..122 的 M_5(k) 与 D_5(k)：
    // k=118: delta(114..118) = (1.2*4 + 1.6)*100 / 500 = 1.28 → D = +28%
    // k=119: (1.2*3 + 1.6 + 2.0)/5 = 1.44 → D = +44%
    // k=120: (1.2*2 + 1.6 + 2.0 + 2.4)/5 = 1.68 → D = +68%
    // k=121: (1.2 + 1.6 + 2.0 + 2.4 + 2.8)/5 = 2.00 → D = +100%
    // k=122: (1.6 + 2.0 + 2.4 + 2.8 + 3.2)/5 = 2.40 → D = +140%
    // OLS([28, 44, 68, 100, 140]) = (-2*28 -1*44 + 0 + 1*100 + 2*140)/10 = 280/10 = +28.0 %/min
    const m122 = evaluateEnergy({
      todaySeries,
      prevSeries: prevDaySeries,
      baselineSeries: baseline!.bars,
      baselineAuctionTurnover: baseline!.auctionTurnover,
      minuteIndex: 122,
      elapsedSeconds: 60,
      prevFullDayTurnover: 28_800,
    });
    expect(m122.windowMultiple).toBeCloseTo(2.4, 6);
    expect(m122.windowDeviationPct).toBeCloseTo(140, 6);
    expect(m122.slope).toBeCloseTo(28.0, 6);

    // 收盘 15:00 (minuteIndex = 239)：验证全天预测在收盘严格等于今日收盘额，且与 baselineSeries 无关
    const m239 = evaluateEnergy({
      todaySeries,
      prevSeries: prevDaySeries,
      baselineSeries: baseline!.bars,
      baselineAuctionTurnover: baseline!.auctionTurnover,
      minuteIndex: 239,
      elapsedSeconds: 60,
      prevFullDayTurnover: 28_800,
    });
    expect(m239.predictedFullDayTurnover).toBeCloseTo(todaySeries[239].cumTurnover, 6);
    expect(m239.cumRatioPct).toBeGreaterThan(20);
  });

  it('keeps predictedFullDayTurnover strictly unaffected by baselineSeries (both with predictionProfile and single-day fallback)', () => {
    const prevSeries = makeCompleteDaySeries(120);
    const baseline = buildMultiDayAverageBaseline([
      { tradeDate: '2026-11-23', bars: makeCompleteDaySeries(80), auctionTurnover: 20 },
      { tradeDate: '2026-11-24', bars: makeCompleteDaySeries(120), auctionTurnover: 40 },
    ])!;
    const todaySeries = makeCompleteDaySeries(110);
    const profile = buildPredictionProfile([
      { bars: makeCompleteDaySeries(80), auctionTurnover: 20 },
      { bars: makeCompleteDaySeries(120), auctionTurnover: 40 },
    ]);

    // 1. 有多日预测模板时完全一致（模拟 m=30 经过 30 秒时的未闭合累计额 30.5 * 110）
    const midMinuteTodayCum = 30.5 * 110;
    const withPrevOnlyProfile = evaluateEnergy({
      todaySeries,
      prevSeries,
      minuteIndex: 30,
      currentTodayCumTurnover: midMinuteTodayCum,
      elapsedSeconds: 30,
      prevFullDayTurnover: 28_800,
      prevAuctionTurnover: 40,
      predictionProfile: profile,
    });
    const withAvgBaselineProfile = evaluateEnergy({
      todaySeries,
      prevSeries,
      baselineSeries: baseline.bars,
      baselineAuctionTurnover: baseline.auctionTurnover,
      minuteIndex: 30,
      currentTodayCumTurnover: midMinuteTodayCum,
      elapsedSeconds: 30,
      prevFullDayTurnover: 28_800,
      prevAuctionTurnover: 40,
      predictionProfile: profile,
    });
    expect(withAvgBaselineProfile.predictedFullDayTurnover).toBeCloseTo(
      withPrevOnlyProfile.predictedFullDayTurnover!,
      8
    );

    // 2. 无多日预测模板回退单日预测时同样严格沿用昨日单日基线，不受 5 日均值影响
    const withPrevOnlyFallback = evaluateEnergy({
      todaySeries,
      prevSeries,
      minuteIndex: 30,
      currentTodayCumTurnover: midMinuteTodayCum,
      elapsedSeconds: 30,
      prevFullDayTurnover: 28_800,
      prevAuctionTurnover: 40,
      predictionProfile: null,
    });
    const withAvgBaselineFallback = evaluateEnergy({
      todaySeries,
      prevSeries,
      baselineSeries: baseline.bars,
      baselineAuctionTurnover: baseline.auctionTurnover,
      minuteIndex: 30,
      currentTodayCumTurnover: midMinuteTodayCum,
      elapsedSeconds: 30,
      prevFullDayTurnover: 28_800,
      prevAuctionTurnover: 40,
      predictionProfile: null,
    });
    expect(withAvgBaselineFallback.predictedFullDayTurnover).toBeCloseTo(
      withPrevOnlyFallback.predictedFullDayTurnover!,
      8
    );
    // 而对比同比（cumRatioPct）已切换为近 2 日均值（110 vs 100 → +10%，而非 110 vs 120 → -8.33%）
    expect(withPrevOnlyFallback.cumRatioPct).toBeCloseTo(((110 - 120) / 120) * 100, 4);
    expect(withAvgBaselineFallback.cumRatioPct).toBeCloseTo(10, 4);
  });

  it('handles 3 available days (N=3), falls back on < 2 days, excludes partial days, and sets 09:25 auction anchor null if any sample day lacks auction', () => {
    // 仅 3 个完整日 + 1 个缺分钟的残缺日 → 排除残缺日，按 3 日平均
    const partialExcluded = buildMultiDayAverageBaseline([
      { tradeDate: '2026-11-24', bars: makeCompleteDaySeries(999, { omitMinutes: [120] }), auctionTurnover: 10 },
      { tradeDate: '2026-11-23', bars: makeCompleteDaySeries(90), auctionTurnover: 30 },
      { tradeDate: '2026-11-20', bars: makeCompleteDaySeries(100), auctionTurnover: null }, // 缺 09:25 竞价
      { tradeDate: '2026-11-19', bars: makeCompleteDaySeries(110), auctionTurnover: 50 },
    ]);
    expect(partialExcluded).not.toBeNull();
    expect(partialExcluded!.sampleDays).toBe(3);
    expect(partialExcluded!.sampleDates).toEqual(['2026-11-23', '2026-11-20', '2026-11-19']);
    expect(partialExcluded!.bars[0].cumTurnover).toBeCloseTo(100, 6);
    // 2026-11-20 缺竞价 → 均值竞价锚点必须为 null，且首分钟增量 barTurnover 为 null（不把竞价混入 09:30 柱）
    expect(partialExcluded!.auctionTurnover).toBeNull();
    expect(partialExcluded!.bars[0].barTurnover).toBeNull();
    expect(partialExcluded!.bars[1].barTurnover).toBeCloseTo(100, 6);

    // 09:30 未闭合分钟（t=0, elapsedSeconds=20）且均值竞价锚点为 null 时，不得补零插值，返回 UNAVAILABLE
    const t0Unclosed = evaluateEnergy({
      todaySeries: makeCompleteDaySeries(120),
      prevSeries: makeCompleteDaySeries(100),
      baselineSeries: partialExcluded!.bars,
      baselineAuctionTurnover: partialExcluded!.auctionTurnover,
      minuteIndex: 0,
      elapsedSeconds: 20,
      prevAuctionTurnover: 30, // 绝不得借用昨日竞价来替均值基线插值
    });
    expect(t0Unclosed.prevAlignedCumTurnover).toBeNull();
    expect(t0Unclosed.volumeState).toBe('UNAVAILABLE');

    // 竞价均值超过首分钟均值时按首分钟均值钳制
    const clampedAuction = buildMultiDayAverageBaseline([
      { tradeDate: '2026-11-23', bars: makeCompleteDaySeries(100), auctionTurnover: 150 },
      { tradeDate: '2026-11-24', bars: makeCompleteDaySeries(100), auctionTurnover: 150 },
    ]);
    expect(clampedAuction!.auctionTurnover).toBe(100);
    expect(clampedAuction!.bars[0].barTurnover).toBe(0);

    // 仅 1 个完整日（不足 2 日）→ 返回 null，触发回退上一交易日
    const onlyOneDay = buildMultiDayAverageBaseline([
      { tradeDate: '2026-11-24', bars: makeCompleteDaySeries(100), auctionTurnover: 30 },
      { tradeDate: '2026-11-23', bars: makeCompleteDaySeries(100, { omitMinutes: [239] }), auctionTurnover: 30 },
    ]);
    expect(onlyOneDay).toBeNull();

    const fallbackMeta = createBaselineMeta({
      requestedMode: 'avg_5d',
      multiDayBaseline: onlyOneDay,
      prevTradeDate: '2026-11-24',
      hasPrevDayData: true,
    });
    expect(fallbackMeta).toEqual({
      requestedMode: 'avg_5d',
      effectiveMode: 'prev_day',
      targetDays: 5,
      sampleDays: 1,
      fallbackToPrevDay: true,
      sampleDates: ['2026-11-24'],
    });
    expect(formatBaselineCopy(fallbackMeta).comparisonLabel).toBe('基线回退：上一交易日');
  });

  it('excludes single-sided incomplete days for MARKET_TOTAL and filters cross-source historical days for 399006.SZ', () => {
    // 1. MARKET_TOTAL：11-24 仅上证完整、深证缺分钟；11-23 与 11-20 双边均完整 → 排除 11-24，取 2 日平均
    const mtBaseline = buildMarketTotalMultiDayBaseline([
      {
        tradeDate: '2026-11-24',
        shBars: makeCompleteDaySeries(500),
        szBars: makeCompleteDaySeries(600, { omitMinutes: [50] }),
        shAuctionTurnover: 100,
        szAuctionTurnover: 120,
      },
      {
        tradeDate: '2026-11-23',
        shBars: makeCompleteDaySeries(400),
        szBars: makeCompleteDaySeries(600),
        shAuctionTurnover: 80,
        szAuctionTurnover: 120,
      },
      {
        tradeDate: '2026-11-20',
        shBars: makeCompleteDaySeries(600),
        szBars: makeCompleteDaySeries(800),
        shAuctionTurnover: 100,
        szAuctionTurnover: 140,
      },
    ]);
    expect(mtBaseline).not.toBeNull();
    expect(mtBaseline!.sampleDays).toBe(2);
    expect(mtBaseline!.sampleDates).toEqual(['2026-11-23', '2026-11-20']);
    // 两日两市分钟额分别为 1000 与 1400 → 均值 1200；竞价分别为 200 与 240 → 均值 220
    expect(mtBaseline!.bars[0].cumTurnover).toBeCloseTo(1200, 6);
    expect(mtBaseline!.auctionTurnover).toBeCloseTo(220, 6);

    // 2. 399006.SZ 仅保留同源完整日（排除 eastmoney 异源日与混源日）
    const cybDays: BaselineCandidateDay[] = [
      {
        tradeDate: '2026-11-24',
        bars: makeCompleteDaySeries(200),
        sources: ['eastmoney'], // 异源 → 剔除
      },
      {
        tradeDate: '2026-11-23',
        bars: makeCompleteDaySeries(150),
        sources: ['tencent', 'eastmoney'], // 当日混源 → 剔除
      },
      {
        tradeDate: '2026-11-20',
        bars: makeCompleteDaySeries(100),
        sources: ['tencent'],
      },
      {
        tradeDate: '2026-11-19',
        bars: makeCompleteDaySeries(120),
        sources: ['sina'], // 同属 tx_sina 组 → 保留
      },
    ];
    const cybTx = buildMultiDayAverageBaseline(cybDays, {
      symbol: '399006.SZ',
      requiredCybScopeGroup: 'tx_sina',
    });
    expect(cybTx).not.toBeNull();
    expect(cybTx!.sampleDays).toBe(2);
    expect(cybTx!.sampleDates).toEqual(['2026-11-20', '2026-11-19']);
    expect(cybTx!.bars[0].cumTurnover).toBeCloseTo(110, 6);

    // em_hithink 组仅有 1 个纯同源完整日（11-24）→ 不足 2 日返回 null（触发回退）
    const cybEm = buildMultiDayAverageBaseline(cybDays, {
      symbol: '399006.SZ',
      requiredCybScopeGroup: 'em_hithink',
    });
    expect(cybEm).toBeNull();

    // 399006.SZ 未明确当前口径组时严禁跨源混算，返回 null
    const cybUnknown = buildMultiDayAverageBaseline(cybDays, {
      symbol: '399006.SZ',
      requiredCybScopeGroup: null,
    });
    expect(cybUnknown).toBeNull();
  });

  it('enforces cold-start protection and includes baseline wording in alert messages only for non-default baseline modes', () => {
    const engine = new AlertEngine();
    const baseMetrics = {
      minuteIndex: 4, // 09:34 冷启动内
      elapsedSeconds: 60,
      todayCumTurnover: 1e10,
      prevAlignedCumTurnover: 5e9,
      cumDiff: 5e9,
      cumRatio: 1.0,
      cumRatioPct: 100,
      predictedFullDayTurnover: null,
      volumeState: 'EXPANDING' as const,
      slope: 4.5,
      windowMultiple: 1.85,
      windowDeviationPct: 85,
      slopeWindow: 5,
    };

    const cold = engine.evaluate({
      symbol: '000001.SH',
      name: '上证指数',
      tradeDate: '2026-11-25',
      timestampMs: 1_000_000,
      metrics: baseMetrics,
      baselineLabel: '较近 5 日同期',
    });
    expect(cold.triggered).toBe(false);
    expect(cold.skipReason).toBe('COLD_START');

    // 均值基线触发：消息带「（较近 5 日同期）」
    const avgHit = engine.evaluate({
      symbol: '000001.SH',
      name: '上证指数',
      tradeDate: '2026-11-25',
      timestampMs: 2_000_000,
      metrics: { ...baseMetrics, minuteIndex: 5 },
      baselineLabel: '较近 5 日同期',
    });
    expect(avgHit.triggered).toBe(true);
    expect(avgHit.event?.message).toBe('上证指数快速放量（较近 5 日同期）：斜率 +4.50%/分，区间量比 1.85x');

    // 默认上一交易日模式（baselineLabel=null）：消息格式保持零改动
    const defaultHit = engine.evaluate({
      symbol: '399001.SZ',
      name: '深证成指',
      tradeDate: '2026-11-25',
      timestampMs: 2_000_000,
      metrics: { ...baseMetrics, minuteIndex: 5 },
      baselineLabel: null,
    });
    expect(defaultHit.triggered).toBe(true);
    expect(defaultHit.event?.message).toBe('深证成指快速放量：斜率 +4.50%/分，区间量比 1.85x');
  });

  it('isolates custom CYB scope group by default and allows explicit mapping to tx_sina or em_hithink', () => {
    const txDay: BaselineCandidateDay = {
      tradeDate: '2026-11-20',
      bars: makeCompleteDaySeries(100),
      sources: ['tencent'],
    };
    const customDayA: BaselineCandidateDay = {
      tradeDate: '2026-11-23',
      bars: makeCompleteDaySeries(120),
      sources: ['custom'],
    };
    const customDayB: BaselineCandidateDay = {
      tradeDate: '2026-11-24',
      bars: makeCompleteDaySeries(140),
      sources: ['custom'],
    };

    // 默认 custom 为独立组：要求 custom 时仅采信 customDayA/B，绝不混入 tencent
    const isolated = buildMultiDayAverageBaseline([txDay, customDayA, customDayB], {
      symbol: '399006.SZ',
      requiredCybScopeGroup: 'custom',
    });
    expect(isolated).not.toBeNull();
    expect(isolated!.sampleDates).toEqual(['2026-11-24', '2026-11-23']);
    expect(isolated!.bars[0].cumTurnover).toBeCloseTo(130, 6);

    // 显式将 custom 映射到 tx_sina 时，可与 tencent 历史日无缝合并
    const mapped = buildMultiDayAverageBaseline([txDay, customDayA, customDayB], {
      symbol: '399006.SZ',
      requiredCybScopeGroup: 'tx_sina',
      customCybScopeGroup: 'tx_sina',
    });
    expect(mapped).not.toBeNull();
    expect(mapped!.sampleDates).toEqual(['2026-11-24', '2026-11-23', '2026-11-20']);
    expect(mapped!.bars[0].cumTurnover).toBeCloseTo(120, 6);
  });
});
