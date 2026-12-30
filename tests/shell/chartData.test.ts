import { describe, expect, it } from 'vitest';
import {
  buildEnergyChartDataset,
  CHART_SLOT_COUNT,
  LUNCH_DIVIDER_SLOT,
} from '../../src/shared/chartData';
import { MARKET_TOTAL_SYMBOL, SIMULATED_ALERT_PREFIX } from '../../src/shared/constants';
import type { AlertEventRow, IntradayBarRow, MarketDashboardState } from '../../src/shared/types';

function makeIndexBars(symbol: string, tradeDate: string, scale: number): IntradayBarRow[] {
  const bars: IntradayBarRow[] = [];
  let cum = 1e9 * scale;
  for (let m = 0; m < 126; m++) {
    // 跨越上午末段 11:29 (119) 到下午开盘 13:00 (120)
    const barTurn = 2e8 * scale * (1 + m * 0.002);
    cum += barTurn;
    bars.push({
      symbol,
      tradeDate,
      minuteIndex: m,
      minuteStr: m < 120 ? '11:29' : '13:00',
      price: 3300 + m * 0.5,
      cumVolume: 1_000_000 * (m + 1),
      cumTurnover: cum,
      barTurnover: barTurn,
      source: 'tencent',
    });
  }
  return bars;
}

function makeDashboard(): MarketDashboardState {
  const todayBars = makeIndexBars('000001.SH', '2026-11-25', 1.25);
  const prevBars = makeIndexBars('000001.SH', '2026-11-24', 1.0);

  return {
    status: {
      mode: 'LIVE',
      phase: 'AFTERNOON_SESSION',
      tradeDate: '2026-11-25',
      prevTradeDate: '2026-11-24',
      activeSnapshotProvider: 'tencent',
      activeIntradayProvider: 'tencent',
      calendarSource: 'sqlite_cache',
      calendarDegraded: false,
      pollingIntervalSec: 3,
      configuredIntervalSec: 3,
      lastUpdatedAt: Date.now(),
      lastLatencyMs: 45,
      consecutiveFailures: 0,
      stale: false,
      degraded: false,
      degradedReasons: [],
    },
    marketTotal: {
      symbol: MARKET_TOTAL_SYMBOL,
      name: '沪深两市',
      tradeDate: '2026-11-25',
      prevTradeDate: '2026-11-24',
      cumTurnover: todayBars[todayBars.length - 1].cumTurnover * 2.1,
      shTurnover: todayBars[todayBars.length - 1].cumTurnover,
      szTurnover: todayBars[todayBars.length - 1].cumTurnover * 1.1,
      auctionTurnover: 1.5e10,
      prevAuctionTurnover: 1.2e10,
      prevFullDayTurnover: 1.5e12,
      metrics: null,
      todaySeries: todayBars.map((b) => ({
        minuteIndex: b.minuteIndex,
        cumTurnover: b.cumTurnover * 2.1,
        barTurnover: b.barTurnover !== null ? b.barTurnover * 2.1 : null,
      })),
      prevSeries: prevBars.map((b) => ({
        minuteIndex: b.minuteIndex,
        cumTurnover: b.cumTurnover * 2.1,
        barTurnover: b.barTurnover !== null ? b.barTurnover * 2.1 : null,
      })),
      degraded: false,
      degradedReason: null,
    },
    indices: [
      {
        symbol: '000001.SH',
        name: '上证指数',
        isIndex: true,
        scope: '全市场',
        quote: null,
        metrics: null,
        auctionTurnover: 7e9,
        prevAuctionTurnover: 6e9,
        prevFullDayTurnover: 7e11,
        todaySeries: todayBars,
        prevSeries: prevBars,
        degraded: false,
        degradedReason: null,
      },
    ],
    watchlist: [],
    recentAlerts: [],
  };
}

describe('buildEnergyChartDataset', () => {
  it('folds lunch break cleanly, keeps 09:25 auction anchor isolated, and computes slope + alert markers', () => {
    const market = makeDashboard();
    const alerts: AlertEventRow[] = [
      {
        id: 1,
        symbol: MARKET_TOTAL_SYMBOL,
        name: '沪深两市',
        tradeDate: '2026-11-25',
        minuteIndex: 122,
        direction: 'SURGE',
        slope: 1.55,
        windowMultiple: 1.72,
        cumRatio: 0.25,
        message: `${SIMULATED_ALERT_PREFIX} 快速放量测试`,
        createdAt: Date.now(),
        isRead: false,
      },
      {
        id: 2,
        symbol: '000001.SH',
        name: '上证指数',
        tradeDate: '2026-11-25',
        minuteIndex: 60,
        direction: 'SHRINK',
        slope: -1.4,
        windowMultiple: 0.58,
        cumRatio: -0.1,
        message: '上证指数快速缩量',
        createdAt: Date.now(),
        isRead: true,
      },
    ];

    const dataset = buildEnergyChartDataset({
      market,
      symbol: MARKET_TOTAL_SYMBOL,
      alerts,
      slopeWindow: 5,
    });

    // 241 个槽位：09:25 + 240 连续分钟，午休折叠在槽位 120(11:29) -> 121(13:00)
    expect(dataset.xLabels).toHaveLength(CHART_SLOT_COUNT);
    expect(dataset.xLabels[0]).toBe('09:25');
    expect(dataset.xLabels[1]).toBe('09:30');
    expect(dataset.xLabels[120]).toBe('11:29');
    expect(dataset.xLabels[LUNCH_DIVIDER_SLOT]).toBe('13:00');
    expect(dataset.xLabels[240]).toBe('15:00');

    // 09:25 竞价锚点独立展示，不混入 1m 增量、边际量比与斜率
    expect(dataset.todayCum[0]).toBe(1.5e10);
    expect(dataset.prevCum[0]).toBe(1.2e10);
    expect(dataset.todayBar[0]).toBeNull();
    expect(dataset.marginalDevSeries[0]).toBeNull();
    expect(dataset.slopeSeries[0]).toBeNull();

    // 跨午休 13:02 (minuteIndex 122 -> slot 123) 连续计算出有效边际量比与斜率，且未来未发生分钟保持 null（绝不补零）
    expect(dataset.marginalDevSeries[123]).toBeCloseTo(25.0, 4);
    expect(dataset.slopeSeries[123]).not.toBeNull();
    expect(dataset.todayCum[200]).toBeNull();
    expect(dataset.todayBar[200]).toBeNull();

    // 大盘总成交额自动叠加「上证点位」作为右轴价格参照
    expect(dataset.priceSeriesName).toBe('上证点位');
    expect(dataset.priceSeries[120]).toBeGreaterThan(3000);

    // 仅映射当前标的的告警散点，纵坐标落于边际量比趋势线上
    expect(dataset.alertMarkers).toHaveLength(1);
    expect(dataset.alertMarkers[0].slotIndex).toBe(123);
    expect(dataset.alertMarkers[0].marginalDevPct).toBeCloseTo(25.0, 4);
    expect(dataset.alertMarkers[0].isSimulated).toBe(true);
  });

  it('marks dataset degraded without zero-filling when market data is missing', () => {
    const empty = buildEnergyChartDataset({
      market: null,
      symbol: '300750.SZ',
      alerts: [],
    });
    expect(empty.hasData).toBe(false);
    expect(empty.degraded).toBe(true);
    expect(empty.todayCum.every((v) => v === null)).toBe(true);
  });

  it('never inflates single-minute bars across missing minute gaps or head gaps', () => {
    const prevSeries = Array.from({ length: 20 }, (_, m) => ({
      minuteIndex: m,
      cumTurnover: (m + 1) * 100,
      barTurnover: 100,
    }));
    // 缺失 11..14 分钟，第 15 分钟 barTurnover=null（由 core 聚合器显式留空以防跨缺口虚增）
    const todaySeries: Array<{ minuteIndex: number; cumTurnover: number; barTurnover: number | null }> = [];
    for (let m = 0; m <= 10; m++) {
      todaySeries.push({ minuteIndex: m, cumTurnover: (m + 1) * 100, barTurnover: 100 });
    }
    todaySeries.push({ minuteIndex: 15, cumTurnover: 1600, barTurnover: null });
    todaySeries.push({ minuteIndex: 16, cumTurnover: 1710, barTurnover: null });

    const base = makeDashboard();
    const dataset = buildEnergyChartDataset({
      market: {
        ...base,
        marketTotal: {
          ...base.marketTotal,
          auctionTurnover: null,
          prevAuctionTurnover: null,
          metrics: null,
          todaySeries,
          prevSeries,
        },
      },
      symbol: MARKET_TOTAL_SYMBOL,
      alerts: [],
      slopeWindow: 5,
    });

    expect(dataset.todayBar[11]).toBe(100); // minuteIndex=10 正常
    expect(dataset.todayBar[15]).toBeNull(); // minuteIndex=14 缺失
    expect(dataset.todayBar[16]).toBeNull(); // minuteIndex=15 跨缺口首分钟保持 null，绝不虚增为 500
    expect(dataset.todayBar[17]).toBe(110); // minuteIndex=16 与 15 连续，可精确回退做差

    // 头部缺 09:30–09:34（首根为 minuteIndex=5 且无显式 barTurnover）同样不得把 6 分钟总和归为单分钟柱
    const headGapDataset = buildEnergyChartDataset({
      market: {
        ...base,
        marketTotal: {
          ...base.marketTotal,
          auctionTurnover: null,
          prevAuctionTurnover: null,
          metrics: null,
          todaySeries: [{ minuteIndex: 5, cumTurnover: 600, barTurnover: null }],
          prevSeries,
        },
      },
      symbol: MARKET_TOTAL_SYMBOL,
      alerts: [],
    });
    expect(headGapDataset.todayBar[6]).toBeNull();
  });

  it('clears un-interpolated live minute metrics when backend live metrics are unavailable (null)', () => {
    const prevSeries = Array.from({ length: 15 }, (_, m) => ({
      minuteIndex: m,
      cumTurnover: (m + 1) * 100,
      barTurnover: 100,
    }));
    const todaySeries = Array.from({ length: 10 }, (_, m) => ({
      minuteIndex: m,
      cumTurnover: (m + 1) * 100,
      barTurnover: 100,
    }));

    const base = makeDashboard();
    const dataset = buildEnergyChartDataset({
      market: {
        ...base,
        marketTotal: {
          ...base.marketTotal,
          auctionTurnover: null,
          prevAuctionTurnover: null,
          todaySeries,
          prevSeries,
          // 第 10 分钟刚走 10 秒（累计 1020），后端插值不可用返回 null
          metrics: {
            minuteIndex: 10,
            elapsedSeconds: 10,
            todayCumTurnover: 1020,
            prevAlignedCumTurnover: null,
            cumDiff: null,
            cumRatio: null,
            cumRatioPct: null,
            predictedFullDayTurnover: null,
            volumeState: 'UNAVAILABLE',
            slope: null,
            windowMultiple: null,
            windowDeviationPct: null,
            slopeWindow: 5,
          },
        },
      },
      symbol: MARKET_TOTAL_SYMBOL,
      alerts: [],
      slopeWindow: 5,
    });

    // 闭合分钟 9（slot 10）保持有效计算，但未闭合分钟 10（slot 11）不得泄漏 60s 未插值的虚假急缩值
    expect(dataset.marginalDevSeries[10]).toBeCloseTo(0, 4);
    expect(dataset.marginalDevSeries[11]).toBeNull();
    expect(dataset.slopeSeries[11]).toBeNull();
  });

  it('keeps SH index reference price curve on MARKET_TOTAL chart even when 000001.SH is hidden from displayed indices', () => {
    const base = makeDashboard();
    const shBars = base.indices.find((i) => i.symbol === '000001.SH')!.todaySeries;
    const dataset = buildEnergyChartDataset({
      market: {
        ...base,
        indices: [],
        marketTotal: {
          ...base.marketTotal,
          shReference: {
            todaySeries: shBars,
            minuteIndex: 122,
            livePrice: 3566.88,
          },
        },
      },
      symbol: MARKET_TOTAL_SYMBOL,
      alerts: [],
      slopeWindow: 5,
    });

    expect(dataset.priceSeriesName).toBe('上证点位');
    expect(dataset.priceSeries[1]).toBeGreaterThan(0);
    expect(dataset.priceSeries[123]).toBe(3566.88);
  });

  it('rejects dirty explicit barTurnover across gaps and missing 09:25 auction anchor for individual stocks/indices', () => {
    const base = makeDashboard();
    const dirtyTodaySeries: IntradayBarRow[] = [
      // 首分钟无 09:25 竞价锚点，即便携带 barTurnover 也不得作为纯 1m 增量柱
      {
        symbol: '600519.SH',
        tradeDate: '2026-11-25',
        minuteIndex: 0,
        minuteStr: '09:30',
        price: 1500,
        cumVolume: 1000,
        cumTurnover: 5e8,
        barTurnover: 5e8,
        source: 'tencent',
      },
      // 紧邻 0 -> 1 连续：正常展示
      {
        symbol: '600519.SH',
        tradeDate: '2026-11-25',
        minuteIndex: 1,
        minuteStr: '09:31',
        price: 1505,
        cumVolume: 1200,
        cumTurnover: 5.5e8,
        barTurnover: 0.5e8,
        source: 'tencent',
      },
      // 跨缺口直接跳到 minuteIndex=65（10:35），即便历史脏库写入了巨额 barTurnover 也必须拦截为 null
      {
        symbol: '600519.SH',
        tradeDate: '2026-11-25',
        minuteIndex: 65,
        minuteStr: '10:35',
        price: 1520,
        cumVolume: 50000,
        cumTurnover: 4.5e9,
        barTurnover: 3.95e9,
        source: 'tencent',
      },
      // 紧邻 65 -> 66 连续：正常展示单分钟增量
      {
        symbol: '600519.SH',
        tradeDate: '2026-11-25',
        minuteIndex: 66,
        minuteStr: '10:36',
        price: 1521,
        cumVolume: 50500,
        cumTurnover: 4.56e9,
        barTurnover: 0.06e9,
        source: 'tencent',
      },
    ];

    const dataset = buildEnergyChartDataset({
      market: {
        ...base,
        watchlist: [
          {
            symbol: '600519.SH',
            name: '贵州茅台',
            isIndex: false,
            quote: null,
            metrics: null,
            auctionTurnover: null,
            prevAuctionTurnover: null,
            prevFullDayTurnover: 6e9,
            todaySeries: dirtyTodaySeries,
            prevSeries: [],
            degraded: true,
            degradedReason: 'MISSING_MINUTES',
          },
        ],
      },
      symbol: '600519.SH',
      alerts: [],
    });

    expect(dataset.todayBar[1]).toBeNull(); // m=0 缺 09:25 竞价锚点
    expect(dataset.todayBar[2]).toBe(0.5e8); // m=1 与 m=0 相邻
    expect(dataset.todayBar[66]).toBeNull(); // m=65 跨缺口，拒绝渲染 39.5 亿巨柱
    expect(dataset.todayBar[67]).toBe(0.06e9); // m=66 与 m=65 相邻
  });

  it('computes historical volumeState and volume-price quadrants using configured thresholds, keeps 09:25 null, and overrides live unclosed minute', () => {
    const base = makeDashboard();
    // 构造 240 根昨日分时（收盘价 prevClose = 100.0，第 0..5 分钟累计额 100..600）
    const prevBars: IntradayBarRow[] = Array.from({ length: 240 }, (_, m) => ({
      symbol: '300750.SZ',
      tradeDate: '2026-11-24',
      minuteIndex: m,
      minuteStr: m === 239 ? '15:00' : `09:${String(30 + (m % 30)).padStart(2, '0')}`,
      price: m === 239 ? 100.0 : 99.5,
      cumVolume: (m + 1) * 1000,
      cumTurnover: (m + 1) * 1e8,
      barTurnover: 1e8,
      source: 'tencent',
    }));

    // 今日分时：
    // m=0: 同比 +7%（在 ±10% 自定义阈值下应为 FLAT），涨幅 +2%
    // m=1: 同比 +12%（>= +10% -> EXPANDING），涨幅 +1.5%（> +0.1% -> EXPANDING_UP）
    // m=2: 同比 -12%（<= -10% -> SHRINKING），涨幅 +1.5%（-> SHRINKING_UP）
    // m=3: 同比 +15%（EXPANDING），涨跌幅恰好 +0.1%（平盘 -> quadrant null）
    // m=4: 实盘未闭合分钟（原始累计额仅 4.5e8 < 昨日 5e8，但后端插值 metrics.volumeState='EXPANDING' 且 quote.changePct=-1.2）
    const todayBars: IntradayBarRow[] = [
      { ...prevBars[0], tradeDate: '2026-11-25', price: 102.0, cumTurnover: 1.07e8 },
      { ...prevBars[1], tradeDate: '2026-11-25', price: 101.5, cumTurnover: 2.24e8 },
      { ...prevBars[2], tradeDate: '2026-11-25', price: 101.5, cumTurnover: 2.64e8 },
      { ...prevBars[3], tradeDate: '2026-11-25', price: 100.1, cumTurnover: 4.6e8 },
    ];

    const stockSnapshot = {
      symbol: '300750.SZ',
      name: '宁德时代',
      isIndex: false,
      quote: {
        symbol: '300750.SZ',
        name: '宁德时代',
        price: 98.8,
        prevClose: 100.0,
        open: 102.0,
        high: 102.0,
        low: 98.8,
        changeAmt: -1.2,
        changePct: -1.2,
        volumeShares: 5000,
        turnover: 4.5e8,
        tradeDate: '2026-11-25',
        timestampMs: Date.now(),
        source: 'tencent' as const,
      },
      metrics: {
        minuteIndex: 4,
        elapsedSeconds: 15,
        todayCumTurnover: 4.5e8,
        prevAlignedCumTurnover: 4.1e8,
        cumDiff: 0.4e8,
        cumRatio: 0.0975,
        cumRatioPct: 11.0,
        predictedFullDayTurnover: null,
        volumeState: 'EXPANDING' as const,
        slope: 0.5,
        windowMultiple: 1.2,
        windowDeviationPct: 20,
        slopeWindow: 5,
      },
      auctionTurnover: 0.2e8,
      prevAuctionTurnover: 0.2e8,
      prevFullDayTurnover: 240e8,
      todaySeries: todayBars,
      prevSeries: prevBars,
      degraded: false,
      degradedReason: null,
    };

    const marketWithCalendarDegraded: MarketDashboardState = {
      ...base,
      status: {
        ...base.status,
        calendarSource: 'inferred_degraded',
        calendarDegraded: true,
        degraded: true,
        degradedReasons: ['CALENDAR_INFERRED_DEGRADED'],
        stale: false,
      },
      watchlist: [stockSnapshot],
    };

    const dataset = buildEnergyChartDataset({
      market: marketWithCalendarDegraded,
      symbol: '300750.SZ',
      alerts: [],
      slopeWindow: 5,
      expandThresholdPct: 10,
      shrinkThresholdPct: -10,
    });

    // 09:25 槽位永不返回象限
    expect(dataset.volumeStateSeries[0]).toBe('UNAVAILABLE');
    expect(dataset.quadrantSeries[0]).toBeNull();

    // 自定义 ±10% 阈值生效；纯 calendarDegraded 不阻断四象限
    expect(dataset.volumeStateSeries[1]).toBe('FLAT');
    expect(dataset.quadrantSeries[1]).toBeNull();

    expect(dataset.volumeStateSeries[2]).toBe('EXPANDING');
    expect(dataset.quadrantSeries[2]).toBe('EXPANDING_UP');

    expect(dataset.volumeStateSeries[3]).toBe('SHRINKING');
    expect(dataset.quadrantSeries[3]).toBe('SHRINKING_UP');

    // 平盘边界 +0.1% 不返回象限
    expect(dataset.volumeStateSeries[4]).toBe('EXPANDING');
    expect(dataset.quadrantSeries[4]).toBeNull();

    // 实盘未闭合当前分钟（minuteIndex=4 -> slot=5）以主进程线性插值后的 metrics.volumeState 覆写
    expect(dataset.volumeStateSeries[5]).toBe('EXPANDING');
    expect(dataset.quadrantSeries[5]).toBe('EXPANDING_DOWN');

    // 两市总成交额恒不返回四象限
    const totalDataset = buildEnergyChartDataset({
      market: marketWithCalendarDegraded,
      symbol: MARKET_TOTAL_SYMBOL,
      alerts: [],
    });
    expect(totalDataset.quadrantSeries.every((q) => q === null)).toBe(true);

    // 全局 stale 或标的 degraded 抑制全部四象限
    const staleDataset = buildEnergyChartDataset({
      market: {
        ...marketWithCalendarDegraded,
        status: { ...marketWithCalendarDegraded.status, stale: true },
      },
      symbol: '300750.SZ',
      alerts: [],
      expandThresholdPct: 10,
      shrinkThresholdPct: -10,
    });
    expect(staleDataset.quadrantSeries.every((q) => q === null)).toBe(true);

    const degradedSymbolDataset = buildEnergyChartDataset({
      market: {
        ...marketWithCalendarDegraded,
        watchlist: [{ ...stockSnapshot, degraded: true, degradedReason: 'MISSING_MINUTES' }],
      },
      symbol: '300750.SZ',
      alerts: [],
      expandThresholdPct: 10,
      shrinkThresholdPct: -10,
    });
    expect(degradedSymbolDataset.quadrantSeries.every((q) => q === null)).toBe(true);

    // 静态复盘无实时快照且昨日分时缺 minuteIndex === 239 时，不得产出四象限
    const noClosePrevDataset = buildEnergyChartDataset({
      market: {
        ...marketWithCalendarDegraded,
        watchlist: [
          {
            ...stockSnapshot,
            quote: null,
            metrics: null,
            prevSeries: prevBars.slice(0, 239), // 仅 0..238，缺 239
          },
        ],
      },
      symbol: '300750.SZ',
      alerts: [],
      expandThresholdPct: 10,
      shrinkThresholdPct: -10,
    });
    expect(noClosePrevDataset.quadrantSeries.every((q) => q === null)).toBe(true);
  });

  it('uses independent baselineSeries for avg_5d comparison curves while preserving untouched prevSeries prices for volume-price quadrants', () => {
    const base = makeDashboard();
    // 昨日 prevSeries：价格收盘 100.0，但成交额偏高（2e8/min），若按昨日比今日（1.2e8/min）是缩量
    const prevBars: IntradayBarRow[] = Array.from({ length: 240 }, (_, m) => ({
      symbol: '300750.SZ',
      tradeDate: '2026-11-24',
      minuteIndex: m,
      minuteStr: m === 239 ? '15:00' : '09:30',
      price: m === 239 ? 100.0 : 99.0,
      cumVolume: (m + 1) * 1000,
      cumTurnover: (m + 1) * 2e8,
      barTurnover: 2e8,
      source: 'tencent',
    }));
    // 5 日均值基线：每分钟 1e8（09:25 竞价均值为 null，绝不借用昨日竞价 0.5e8）
    const baselineSeries = Array.from({ length: 240 }, (_, m) => ({
      minuteIndex: m,
      cumTurnover: (m + 1) * 1e8,
      barTurnover: m === 0 ? null : 1e8,
    }));
    // 今日：每分钟 1.2e8（相对 5 日均值 +20% 放量），价格 102.0（相对昨日真实收盘 100.0 上涨 +2%）→ 放量上涨
    const todayBars: IntradayBarRow[] = Array.from({ length: 10 }, (_, m) => ({
      symbol: '300750.SZ',
      tradeDate: '2026-11-25',
      minuteIndex: m,
      minuteStr: '09:30',
      price: 102.0,
      cumVolume: (m + 1) * 1000,
      cumTurnover: (m + 1) * 1.2e8,
      barTurnover: 1.2e8,
      source: 'tencent',
    }));

    const stockWithAvgBaseline = {
      symbol: '300750.SZ',
      name: '宁德时代',
      isIndex: false,
      quote: null, // 盘后/复盘无实时快照，强制依赖 prevSeries[239].price 推导昨收
      metrics: null,
      auctionTurnover: 0.3e8,
      prevAuctionTurnover: 0.5e8, // 昨日有竞价，但均值基线竞价为 null
      prevFullDayTurnover: 240 * 2e8,
      todaySeries: todayBars,
      prevSeries: prevBars,
      baselineSeries,
      baselineAuctionTurnover: null,
      baselineMeta: {
        requestedMode: 'avg_5d' as const,
        effectiveMode: 'avg_5d' as const,
        targetDays: 5,
        sampleDays: 5,
        fallbackToPrevDay: false,
        sampleDates: ['2026-11-24', '2026-11-23', '2026-11-20', '2026-11-19', '2026-11-18'],
      },
      degraded: false,
      degradedReason: null,
    };

    const dataset = buildEnergyChartDataset({
      market: {
        ...base,
        watchlist: [stockWithAvgBaseline],
      },
      symbol: '300750.SZ',
      alerts: [],
      slopeWindow: 5,
    });

    expect(dataset.baselineMeta?.effectiveMode).toBe('avg_5d');
    // 虚线基线和对比增量柱切换到 5 日均值，且 09:25 均值竞价保持 null 不借用昨日竞价
    expect(dataset.prevCum[0]).toBeNull();
    expect(dataset.prevAuctionTurnover).toBeNull();
    expect(dataset.prevCum[1]).toBe(1e8);
    expect(dataset.prevCum[6]).toBe(6e8);
    expect(dataset.prevBar[1]).toBeNull();
    expect(dataset.prevBar[2]).toBe(1e8);
    // 边际量比相对 5 日均值严格为 +20%
    expect(dataset.marginalDevSeries[6]).toBeCloseTo(20, 4);
    // 量能状态按 5 日均值判为 EXPANDING，昨收按未被覆盖的 prevSeries[239].price=100 推导 → EXPANDING_UP
    expect(dataset.volumeStateSeries[6]).toBe('EXPANDING');
    expect(dataset.quadrantSeries[6]).toBe('EXPANDING_UP');

    // 即使昨日 prevSeries 完全缺失（空数组），只要 baselineSeries 有效，仍正常绘制均值对比与边际量比曲线
    const missingPrevDataset = buildEnergyChartDataset({
      market: {
        ...base,
        marketTotal: {
          ...base.marketTotal,
          prevSeries: [],
          prevAuctionTurnover: null,
          baselineSeries,
          baselineAuctionTurnover: 0.4e8,
          baselineMeta: stockWithAvgBaseline.baselineMeta,
        },
      },
      symbol: MARKET_TOTAL_SYMBOL,
      alerts: [],
      slopeWindow: 5,
    });
    expect(missingPrevDataset.prevCum[0]).toBe(0.4e8);
    expect(missingPrevDataset.prevCum[6]).toBe(6e8);
    expect(missingPrevDataset.marginalDevSeries[6]).not.toBeNull();
  });

  it('filters out threshold alert events from marginal-ratio alertMarkers and keeps only VOLUME_SLOPE alerts', () => {
    const market = makeDashboard();
    const mixedAlerts: AlertEventRow[] = [
      {
        id: 101,
        symbol: MARKET_TOTAL_SYMBOL,
        name: '沪深两市',
        tradeDate: '2026-11-25',
        minuteIndex: 122,
        eventType: 'VOLUME_SLOPE',
        direction: 'SURGE',
        slope: 3.5,
        windowMultiple: 1.7,
        cumRatio: 0.14,
        message: '沪深两市快速放量',
        createdAt: 1764047000000,
        isRead: false,
      },
      {
        id: 102,
        symbol: MARKET_TOTAL_SYMBOL,
        name: '沪深两市',
        tradeDate: '2026-11-25',
        minuteIndex: 121,
        eventType: 'MARKET_MILESTONE',
        direction: null,
        slope: null,
        windowMultiple: null,
        cumRatio: null,
        ruleKey: 'MARKET_TOTAL:MARKET_MILESTONE:10000',
        thresholdMeta: {
          ruleType: 'MARKET_MILESTONE',
          thresholdValue: 1e12,
          actualValue: 1.005e12,
          unit: 'CNY',
          tone: 'up',
        },
        message: '沪深两市累计成交额突破 10000 亿',
        createdAt: 1764046940000,
        isRead: false,
      },
      {
        id: 103,
        symbol: MARKET_TOTAL_SYMBOL,
        name: '沪深两市',
        tradeDate: '2026-11-25',
        minuteIndex: 120,
        eventType: 'MARKET_PREDICT_BELOW',
        direction: null,
        slope: null,
        windowMultiple: null,
        cumRatio: null,
        ruleKey: 'MARKET_TOTAL:MARKET_PREDICT_BELOW:9000',
        thresholdMeta: null,
        message: '沪深两市全天预测成交额低于 9000 亿',
        createdAt: 1764046880000,
        isRead: false,
      },
    ];

    const dataset = buildEnergyChartDataset({
      market,
      symbol: MARKET_TOTAL_SYMBOL,
      alerts: mixedAlerts,
      slopeWindow: 5,
    });

    expect(dataset.alertMarkers).toHaveLength(1);
    expect(dataset.alertMarkers[0].minuteIndex).toBe(122);
    expect(dataset.alertMarkers[0].direction).toBe('SURGE');
  });

  it('projects PLUGIN_SIGNAL chartMarker (including minuteIndex=-1 -> slot 0) to pluginMarkers, keeps lower alertMarkers strictly VOLUME_SLOPE, and caps pluginLines at 12', () => {
    const market = makeDashboard();
    const alerts = [
      {
        id: 201,
        symbol: '000001.SH',
        name: '上证指数',
        tradeDate: '2026-11-25',
        minuteIndex: -1,
        eventType: 'PLUGIN_SIGNAL' as const,
        direction: null,
        slope: null,
        windowMultiple: null,
        cumRatio: null,
        ruleKey: 'PLUGIN:p1:000001.SH:AUCTION',
        thresholdMeta: null,
        pluginMeta: {
          pluginId: 'p1',
          pluginName: '竞价策略',
          tag: '竞买',
          tone: 'up' as const,
          chartMarker: { label: '竞买', shape: 'triangleUp' as const, color: '#f85149' },
        },
        message: '竞价触发',
        createdAt: 1764033900000,
        isRead: false,
      },
    ];

    const fourteenLines = Array.from({ length: 14 }, (_, i) => ({
      pluginId: `p${i}`,
      pluginName: `插件${i}`,
      id: `l${i}`,
      seriesKey: `plugin:p${i}:l${i}`,
      name: `线${i}`,
      axis: 'price' as const,
      color: '#f59e0b',
      width: 1.2,
      style: 'solid' as const,
      data: new Array<number | null>(241).fill(null),
      repaintable: false,
    }));

    const dataset = buildEnergyChartDataset({
      market,
      symbol: '000001.SH',
      alerts,
      pluginOverlay: {
        lines: fourteenLines,
        priceLines: [],
        markers: [],
      },
    });

    expect(dataset.alertMarkers).toHaveLength(0);
    expect(dataset.pluginLines).toHaveLength(12);
    expect(dataset.pluginMarkers).toHaveLength(1);
    expect(dataset.pluginMarkers[0].slotIndex).toBe(0);
    expect(dataset.pluginMarkers[0].label).toBe('竞买');

    // 持久化脏库若含非法 CSS 注入色值，必须二次校验并回退安全色板
    const unsafeDataset = buildEnergyChartDataset({
      market,
      symbol: '000001.SH',
      alerts: [
        {
          ...alerts[0],
          id: 902,
          pluginMeta: {
            ...alerts[0].pluginMeta!,
            chartMarker: {
              label: '测试',
              color: 'red;background:url(javascript:alert(1))',
            },
          },
        },
      ],
    });
    expect(unsafeDataset.pluginMarkers[0].color).toBe('#f85149');
  });
});
