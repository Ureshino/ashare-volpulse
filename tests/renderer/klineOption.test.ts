import { describe, expect, it } from 'vitest';
import type { KlineBarRow, KlineMaSeries } from '../../src/shared/kline';
import { buildKlineMaSeries, pickIntradayMaSeries } from '../../src/shared/kline';
import {
  MA_COLORS,
  buildCandlestickOption,
  buildIntradayLineOption,
  maColor,
} from '../../src/renderer/src/detail/klineOption';
import {
  DAY_MA_REFRESH_MIN_MS,
  INTRADAY_FINAL_SLOT,
  INTRADAY_LUNCH_SLOT,
  INTRADAY_SLOT_COUNT,
  INTRADAY_X_LABELS,
  MAX_AUTO_REFRESH_MS,
  MIN_AUTO_REFRESH_MS,
  buildIntradayAverageSeries,
  buildIntradayBandSeries,
  buildIntradayBandSignals,
  buildIntradayPriceSeries,
  buildMaReferences,
  INTRADAY_BAND_FACTOR,
  lastPositiveValue,
  resolveAutoRefreshIntervalMs,
  resolveChartHeaderQuote,
  resolveIntradayAxisBounds,
  resolveKlineRefreshIntervalMs,
  resolvePriceLimitPct,
  shouldAutoRefresh,
} from '../../src/renderer/src/detail/intradaySeries';
import { TOTAL_TRADING_MINUTES } from '../../src/core/tradingClock';

function makeBars(closes: number[]): KlineBarRow[] {
  return closes.map((close, index) => ({
    time: `2026-11-${String((index % 28) + 1).padStart(2, '0')}`,
    open: close - 0.1,
    close,
    high: close + 0.2,
    low: close - 0.2,
    volume: 1000 + index,
    amount: 100000 + index,
  }));
}

describe('MA colors', () => {
  it('gives each default window a distinct color', () => {
    const colors = [7, 15, 20, 55, 60, 233].map(maColor);
    expect(new Set(colors).size).toBe(6);
    expect(MA_COLORS[7]).toBe(colors[0]);
    // 20 / 60 是新增档位，必须各有色值，不能掉到中性灰
    expect(MA_COLORS[20]).not.toBe('#8b949e');
    expect(MA_COLORS[60]).not.toBe('#8b949e');
  });

  it('falls back to a neutral color for non-default windows', () => {
    expect(maColor(99)).toBe('#8b949e');
  });
});

describe('buildCandlestickOption', () => {
  const bars = makeBars([10, 10.2, 10.1, 10.4, 10.3]);
  const maSeries: KlineMaSeries[] = buildKlineMaSeries(bars);

  it('orders each candle as [open, close, low, high]', () => {
    const option = buildCandlestickOption({ bars, maSeries, period: 'day', name: '测试' }) as any;
    const candle = option.series[0];
    expect(candle.type).toBe('candlestick');
    expect(candle.data[0]).toEqual([bars[0].open, bars[0].close, bars[0].low, bars[0].high]);
  });

  it('emits one line series per MA window plus a volume bar series', () => {
    const option = buildCandlestickOption({ bars, maSeries, period: 'm15', name: '测试' }) as any;
    const lineSeries = option.series.filter((s: any) => s.type === 'line');
    expect(lineSeries).toHaveLength(6);
    expect(lineSeries.map((s: any) => s.name)).toEqual([
      'MA7',
      'MA15',
      'MA20',
      'MA55',
      'MA60',
      'MA233',
    ]);
    // 样本不足的均线必须保留 null，不允许 connectNulls 把缺口连起来
    expect(lineSeries[0].connectNulls).toBe(false);
    expect(lineSeries[5].data.every((v: number | null) => v === null)).toBe(true);

    const volume = option.series.find((s: any) => s.type === 'bar');
    expect(volume).toBeDefined();
    expect(volume.xAxisIndex).toBe(1);
  });

  it('shows each MA latest value in the legend instead of tooltip only', () => {
    // 收盘价 10..14，MA7 最后一根 = (8+9+10+11+12+13+14)/7 之类 —— 这里只要求数值正确出现在图例文字里
    const closes = [10, 11, 12, 13, 14, 15, 16, 17, 18, 19];
    const legendBars = makeBars(closes);
    const legendMa = buildKlineMaSeries(legendBars);
    const option = buildCandlestickOption({
      bars: legendBars,
      maSeries: legendMa,
      period: 'day',
      name: '测试',
    }) as any;

    // 图例项名字必须是纯窗口名（点击开关靠它匹配 series），颜色是该均线自己的色
    const legendData = option.legend.data as Array<{ name: string; textStyle: { color: string } }>;
    expect(legendData.map((d) => d.name)).toEqual(['MA7', 'MA15', 'MA20', 'MA55', 'MA60', 'MA233']);
    expect(legendData[0].textStyle.color).toBe(maColor(7));
    expect(legendData[2].textStyle.color).toBe(maColor(20));

    // 图例文字 = `MAxx 最新值`
    const ma7Last = legendMa[0].values.at(-1) as number;
    expect(option.legend.formatter('MA7')).toBe(`MA7 ${ma7Last.toFixed(2)}`);
    // 样本不足的窗口不允许造假数值，显示破折号
    expect(option.legend.formatter('MA233')).toBe('MA233 —');
    // 未知名字原样返回，不至于把图例搞成空白
    expect(option.legend.formatter('K线')).toBe('K线');
  });

  it('keeps the two-grid layout and enables zoom for long minute series', () => {
    const option = buildCandlestickOption({ bars, maSeries, period: 'm5', name: '测试' }) as any;
    expect(option.grid).toHaveLength(2);
    expect(option.xAxis).toHaveLength(2);
    expect(option.dataZoom.length).toBeGreaterThanOrEqual(2);
  });

  it('opens with the last 120 bars for daily and the last 50 bars for minute periods', () => {
    // 320 根日K → 只展示最近 120 根
    const dayOption = buildCandlestickOption({
      bars: makeBars(Array.from({ length: 320 }, (_v, i) => 10 + i * 0.01)),
      maSeries,
      period: 'day',
      name: '测试',
    }) as any;
    expect(dayOption.dataZoom[0].start).toBe(62.5);
    expect(dayOption.dataZoom[0].end).toBe(100);
    expect(dayOption.dataZoom[1].start).toBe(62.5);
    expect(dayOption.dataZoom[1].end).toBe(100);

    // 800 根 15 分K → 只展示最近 50 根（与周期长短无关）
    const minuteOption = buildCandlestickOption({
      bars: makeBars(Array.from({ length: 800 }, (_v, i) => 10 + i * 0.01)),
      maSeries,
      period: 'm15',
      name: '测试',
    }) as any;
    expect(minuteOption.dataZoom[0].start).toBe(93.75);
    expect(minuteOption.dataZoom[1].start).toBe(93.75);

    // 数据不足视窗根数时展示全部，不硬拉出一个空白的左半边
    const shortOption = buildCandlestickOption({ bars, maSeries, period: 'm120', name: '测试' }) as any;
    expect(shortOption.dataZoom[0].start).toBe(0);
  });

  it('colours volume bars red on up-closes and green on down-closes', () => {
    const option = buildCandlestickOption({ bars, maSeries, period: 'day', name: '测试' }) as any;
    const volume = option.series.find((s: any) => s.type === 'bar');
    const colorFn = volume.itemStyle.color;

    const upBar = { close: 10.5, open: 10.0 };
    const downBar = { close: 10.0, open: 10.5 };
    const upOption = buildCandlestickOption({
      bars: [{ ...bars[0], ...upBar }],
      maSeries,
      period: 'day',
      name: '测试',
    }) as any;
    const downOption = buildCandlestickOption({
      bars: [{ ...bars[0], ...downBar }],
      maSeries,
      period: 'day',
      name: '测试',
    }) as any;
    expect(upOption.series.find((s: any) => s.type === 'bar').itemStyle.color({ dataIndex: 0 })).toBe(
      '#f85149'
    );
    expect(
      downOption.series.find((s: any) => s.type === 'bar').itemStyle.color({ dataIndex: 0 })
    ).toBe('#2ea043');
    // 越界索引必须安全退化，不能抛
    expect(colorFn({ dataIndex: 999 })).toBe('#8b949e');
  });

  it('computes each candle pct against the previous candle close, not against today prevClose', () => {
    // close 序列 10 → 11 → 9.9，逐根涨跌幅应为 +10.00% 与 -10.00%
    const seriesBars = makeBars([10, 11, 9.9]);
    const seriesMa = buildKlineMaSeries(seriesBars);
    const option = buildCandlestickOption({
      bars: seriesBars,
      maSeries: seriesMa,
      period: 'day',
      name: '测试',
    }) as any;
    const formatter = option.tooltip.formatter;

    // 第一根没有前收 → 不显示涨跌幅
    const firstHtml: string = formatter([{ dataIndex: 0 }]);
    expect(firstHtml).not.toContain('%</span>');

    const upHtml: string = formatter([{ dataIndex: 1 }]);
    expect(upHtml).toContain('+10.00%');
    expect(upHtml).toContain('#ff7b72');

    const downHtml: string = formatter([{ dataIndex: 2 }]);
    expect(downHtml).toContain('-10.00%');
    expect(downHtml).toContain('#56d364');
  });
});

describe('buildIntradayLineOption', () => {
  const xLabels = ['09:25', '09:30', '09:31'];
  const priceSeries: Array<number | null> = [10.1, 10.2, null];

  it('draws only the previous close as markLine (MA values are rendered outside the chart)', () => {
    const option = buildIntradayLineOption({
      xLabels,
      priceSeries,
      priceSeriesName: '价格',
      preClose: 10.0,
      name: '浦发银行',
      lunchSlot: INTRADAY_LUNCH_SLOT,
      finalSlot: INTRADAY_FINAL_SLOT,
    }) as any;

    const markLine = option.series[0].markLine;
    expect(markLine.data).toHaveLength(1);
    expect(markLine.data[0].name).toBe('昨收');
    expect(markLine.data[0].lineStyle.type).toBe('dotted');
  });

  it('omits the previous-close line when preClose is missing', () => {
    const option = buildIntradayLineOption({
      xLabels,
      priceSeries,
      priceSeriesName: '价格',
      preClose: null,
      name: '浦发银行',
      lunchSlot: INTRADAY_LUNCH_SLOT,
      finalSlot: INTRADAY_FINAL_SLOT,
    }) as any;
    expect(option.series[0].markLine).toBeUndefined();
  });

  it('keeps null gaps in the price line (no zero filling)', () => {
    const option = buildIntradayLineOption({
      xLabels,
      priceSeries,
      priceSeriesName: '价格',
      preClose: 10.0,
      name: '浦发银行',
      lunchSlot: INTRADAY_LUNCH_SLOT,
      finalSlot: INTRADAY_FINAL_SLOT,
    }) as any;
    expect(option.series[0].data).toEqual([10.1, 10.2, null]);
    expect(option.series[0].connectNulls).toBe(false);
  });

  it('appends the day change pct after the intraday price in the tooltip', () => {
    const option = buildIntradayLineOption({
      xLabels,
      priceSeries: [10.1, 11, null],
      priceSeriesName: '分时价',
      preClose: 10.0,
      name: '浦发银行',
      lunchSlot: INTRADAY_LUNCH_SLOT,
      finalSlot: INTRADAY_FINAL_SLOT,
    }) as any;
    const html: string = option.tooltip.formatter([{ dataIndex: 1 }]);
    expect(html).toContain('11.00');
    expect(html).toContain('+10.00%');
    expect(html).toContain('#ff7b72');
  });

  it('omits the intraday pct when preClose is missing instead of faking it', () => {
    const option = buildIntradayLineOption({
      xLabels,
      priceSeries: [10.1, 11, null],
      priceSeriesName: '分时价',
      preClose: null,
      name: '浦发银行',
      lunchSlot: INTRADAY_LUNCH_SLOT,
      finalSlot: INTRADAY_FINAL_SLOT,
    }) as any;
    const html: string = option.tooltip.formatter([{ dataIndex: 1 }]);
    expect(html).toContain('11.00');
    expect(html).not.toContain('+10.00%');
  });

  it('labels the lunch divider and the closing slot on the x axis', () => {
    const option = buildIntradayLineOption({
      xLabels,
      priceSeries,
      priceSeriesName: '价格',
      preClose: 10.0,
      name: '浦发银行',
      lunchSlot: 1,
      finalSlot: 2,
    }) as any;
    const formatter = option.xAxis[0].axisLabel.formatter;
    expect(formatter('x', 1)).toBe('11:30/13:00');
    expect(formatter('x', 2)).toBe('15:00');
    expect(formatter('09:30', 0)).toBe('09:30');
  });
});

describe('intradaySeries helpers', () => {
  it('exposes a 241-slot folded axis', () => {
    expect(INTRADAY_SLOT_COUNT).toBe(TOTAL_TRADING_MINUTES + 1);
    expect(INTRADAY_SLOT_COUNT).toBe(241);
    expect(INTRADAY_X_LABELS).toHaveLength(241);
    expect(INTRADAY_X_LABELS[0]).toBe('09:25');
    expect(INTRADAY_LUNCH_SLOT).toBe(121);
    expect(INTRADAY_FINAL_SLOT).toBe(240);
  });

  it('places minute 0 at slot 1 and keeps missing minutes null', () => {
    const snapshot: any = {
      todaySeries: [
        { minuteIndex: 0, price: 10.1 },
        { minuteIndex: 2, price: 10.3 },
      ],
      quote: { price: 10.3 },
    };
    const series = buildIntradayPriceSeries(snapshot);
    expect(series).toHaveLength(241);
    expect(series[1]).toBe(10.1);
    expect(series[2]).toBeNull();
    expect(series[3]).toBe(10.3);
    expect(series.filter((v) => v !== null)).toHaveLength(3);
  });

  it('ignores out-of-range minute indices and non-positive prices', () => {
    const snapshot: any = {
      todaySeries: [
        { minuteIndex: -1, price: 10.1 },
        { minuteIndex: 240, price: 10.2 },
        { minuteIndex: 5, price: 0 },
        { minuteIndex: 6, price: Number.NaN },
      ],
      quote: null,
    };
    const series = buildIntradayPriceSeries(snapshot);
    expect(series.filter((v) => v !== null)).toHaveLength(0);
  });

  it('returns an all-null series when the snapshot is missing', () => {
    expect(buildIntradayPriceSeries(null).every((v) => v === null)).toBe(true);
    expect(buildIntradayPriceSeries(undefined)).toHaveLength(241);
  });

  it('skips MA windows without enough samples when building references', () => {
    const bars = makeBars(Array.from({ length: 20 }, (_v, i) => 10 + i * 0.01));
    // 分时参考线只取 7/15/55/233 四条；20 根样本只够 MA7 与 MA15
    const references = buildMaReferences(pickIntradayMaSeries(buildKlineMaSeries(bars)));
    expect(references.map((r) => r.window)).toEqual([7, 15]);
    for (const ref of references) {
      expect(ref.value).toBeGreaterThan(0);
    }
  });
});

describe('auto refresh cadence', () => {
  function makeStatus(phase: string, pollingIntervalSec: number): any {
    return { phase, pollingIntervalSec };
  }

  it('enables auto refresh only during trading phases', () => {
    expect(shouldAutoRefresh(makeStatus('OPEN_AUCTION', 3))).toBe(true);
    expect(shouldAutoRefresh(makeStatus('AUCTION_GAP', 3))).toBe(true);
    expect(shouldAutoRefresh(makeStatus('MORNING_SESSION', 3))).toBe(true);
    expect(shouldAutoRefresh(makeStatus('AFTERNOON_SESSION', 3))).toBe(true);
    expect(shouldAutoRefresh(makeStatus('LUNCH_BREAK', 3))).toBe(false);
    expect(shouldAutoRefresh(makeStatus('POST_MARKET', 3))).toBe(false);
    expect(shouldAutoRefresh(makeStatus('CLOSED_DAY', 3))).toBe(false);
    expect(shouldAutoRefresh(makeStatus('PRE_MARKET', 3))).toBe(false);
    expect(shouldAutoRefresh(null)).toBe(false);
    expect(shouldAutoRefresh(undefined)).toBe(false);
  });

  it('follows the scheduler polling interval and clamps it', () => {
    expect(resolveAutoRefreshIntervalMs(makeStatus('MORNING_SESSION', 3))).toBe(3000);
    expect(resolveAutoRefreshIntervalMs(makeStatus('MORNING_SESSION', 6))).toBe(6000);
    // 低于下限被抬到 3s，高于上限被压到 30s
    expect(resolveAutoRefreshIntervalMs(makeStatus('MORNING_SESSION', 0.5))).toBe(MIN_AUTO_REFRESH_MS);
    expect(resolveAutoRefreshIntervalMs(makeStatus('MORNING_SESSION', 120))).toBe(MAX_AUTO_REFRESH_MS);
    expect(resolveAutoRefreshIntervalMs(null)).toBeNull();
    expect(resolveAutoRefreshIntervalMs(makeStatus('MORNING_SESSION', Number.NaN))).toBeNull();
  });

  it('keeps minute mode on the live cadence but throttles day-kline reloads', () => {
    expect(resolveKlineRefreshIntervalMs(3000, 'minute')).toBe(3000);
    expect(resolveKlineRefreshIntervalMs(3000, 'day')).toBe(DAY_MA_REFRESH_MIN_MS);
    expect(resolveKlineRefreshIntervalMs(3000, 'intraday')).toBe(DAY_MA_REFRESH_MIN_MS);
    // 已经比下限更慢时不再被拉快
    expect(resolveKlineRefreshIntervalMs(90_000, 'day')).toBe(90_000);
  });
});

describe('chart header quote', () => {
  it('prefers the live quote and derives the day change from preClose', () => {
    // 东山精密 002384：昨收 72.52，最新 79.77 -> +10.00%
    const quote = resolveChartHeaderQuote({ latestPrice: 79.77, fallbackPrice: 10, preClose: 72.52 });
    expect(quote.price).toBe(79.77);
    expect(quote.changePct?.toFixed(2)).toBe('10.00');
  });

  it('falls back to the loaded series when the live quote is missing', () => {
    const quote = resolveChartHeaderQuote({ latestPrice: null, fallbackPrice: 10.69, preClose: 10.72 });
    expect(quote.price).toBe(10.69);
    expect(quote.changePct?.toFixed(2)).toBe('-0.28');
  });

  it('never invents a change when preClose or price is invalid', () => {
    expect(resolveChartHeaderQuote({ latestPrice: 10, fallbackPrice: null, preClose: null })).toEqual({
      price: 10,
      changePct: null,
    });
    expect(resolveChartHeaderQuote({ latestPrice: 0, fallbackPrice: null, preClose: 10 })).toEqual({
      price: null,
      changePct: null,
    });
    expect(resolveChartHeaderQuote({ latestPrice: null, fallbackPrice: null, preClose: 10 })).toEqual({
      price: null,
      changePct: null,
    });
  });

  it('picks the last valid price from a slot series', () => {
    expect(lastPositiveValue([null, 10.1, 10.2, null, null])).toBe(10.2);
    expect(lastPositiveValue([null, null])).toBeNull();
    expect(lastPositiveValue([])).toBeNull();
    // 0 与 NaN 都不是有效成交价
    expect(lastPositiveValue([10.1, 0, Number.NaN])).toBe(10.1);
  });
});

describe('intraday price limit by board', () => {
  it('resolves 10% / 20% / 30% by board and ST', () => {
    expect(resolvePriceLimitPct('600519.SH', '贵州茅台', false)).toBe(10);
    expect(resolvePriceLimitPct('000001.SZ', '平安银行', false)).toBe(10);
    expect(resolvePriceLimitPct('300750.SZ', '宁德时代', false)).toBe(20);
    expect(resolvePriceLimitPct('688981.SH', '中芯国际', false)).toBe(20);
    expect(resolvePriceLimitPct('830799.BJ', '艾融软件', false)).toBe(30);
    expect(resolvePriceLimitPct('920001.BJ', '北交所新股', false)).toBe(30);
    expect(resolvePriceLimitPct('600000.SH', '*ST某某', false)).toBe(5);
    // 创业板/科创板的 ST 仍按 20%
    expect(resolvePriceLimitPct('300001.SZ', 'ST创业', false)).toBe(20);
  });

  it('returns null for indices and aggregate market total', () => {
    expect(resolvePriceLimitPct('000001.SH', '上证指数', true)).toBeNull();
    expect(resolvePriceLimitPct('MARKET_TOTAL', '沪深两市', false)).toBeNull();
    expect(resolvePriceLimitPct(null, null, false)).toBeNull();
  });
});

describe('intraday average line and axis bounds', () => {
  it('computes VWAP into 241 slots from cumulative turnover / volume', () => {
    const snapshot: any = {
      todaySeries: [
        { minuteIndex: 0, price: 10.1, cumVolume: 1000, cumTurnover: 10000 },
        { minuteIndex: 1, price: 10.2, cumVolume: 2000, cumTurnover: 20400 },
        { minuteIndex: 2, price: 10.3, cumVolume: 0, cumTurnover: 5000 },
      ],
    };
    const series = buildIntradayAverageSeries(snapshot);
    expect(series).toHaveLength(241);
    expect(series[1]).toBeCloseTo(10);
    expect(series[2]).toBeCloseTo(10.2);
    expect(series[3]).toBeNull();
    expect(buildIntradayAverageSeries(null).every((v) => v === null)).toBe(true);
  });

  it('quantizes bounds to 5% steps around preClose when actual movement is small', () => {
    const bounds = resolveIntradayAxisBounds({
      preClose: 10,
      priceLimitPct: 10,
      priceSeries: [10.1, null],
    });
    expect(bounds).toMatchObject({ pctMin: -5, pctMax: 5, limitPct: 10 });
    expect(bounds?.priceMin).toBeCloseTo(9.5);
    expect(bounds?.priceMax).toBeCloseTo(10.5);

    // 20% 板块：2.5% 波动 → ±5%，不撑到上限或 16%
    const bounds20 = resolveIntradayAxisBounds({
      preClose: 20,
      priceLimitPct: 20,
      priceSeries: [20.5, null],
    });
    expect(bounds20).toMatchObject({ pctMin: -5, pctMax: 5 });
    expect(bounds20?.priceMin).toBeCloseTo(19);
    expect(bounds20?.priceMax).toBeCloseTo(21);

    // 20% 板块按 5% 一档逐级放大：>5%→10%、>10%→15%、>15%→20%
    const bucket = (price: number, preClose = 20) =>
      resolveIntradayAxisBounds({ preClose, priceLimitPct: 20, priceSeries: [price] })?.pctMax;
    expect(bucket(21.01)).toBe(10); // 5.05%
    expect(bucket(22.0)).toBe(10); // 10%
    expect(bucket(22.4)).toBe(15); // 12%
    expect(bucket(23.0)).toBe(15); // 15%
    expect(bucket(23.01)).toBe(20); // 15.05%
    expect(bucket(24.0)).toBe(20); // 20%
  });

  it('expands bounds with actual movement in 5% buckets and caps at the board limit', () => {
    const bounds = resolveIntradayAxisBounds({
      preClose: 10,
      priceLimitPct: 10,
      priceSeries: [10.06, 10.6],
    });
    expect(bounds?.pctMax).toBe(10);
    expect(bounds?.priceMin).toBeCloseTo(9);
    expect(bounds?.priceMax).toBeCloseTo(11);

    const bounds30 = resolveIntradayAxisBounds({
      preClose: 10,
      priceLimitPct: 30,
      priceSeries: [11.6],
    });
    expect(bounds30?.pctMax).toBe(20); // 16% → 20% 档（不直接跳到 30%）

    const bounds30Cap = resolveIntradayAxisBounds({
      preClose: 10,
      priceLimitPct: 30,
      priceSeries: [13.2],
    });
    expect(bounds30Cap?.pctMax).toBe(30);
  });

  it('keeps the previous adaptive scale for indices (no fixed limit range)', () => {
    const bounds = resolveIntradayAxisBounds({
      preClose: 100,
      priceLimitPct: null,
      priceSeries: [101.2, null],
      averageSeries: [100.5, null],
    });
    expect(bounds).toBeNull();
  });

  it('returns null when preClose is missing or invalid', () => {
    expect(
      resolveIntradayAxisBounds({ preClose: null, priceLimitPct: 10, priceSeries: [10] })
    ).toBeNull();
    expect(
      resolveIntradayAxisBounds({ preClose: 0, priceLimitPct: 10, priceSeries: [10] })
    ).toBeNull();
  });

  it('renders adaptive fixed bounds, average series, 0% axis labels and previous-close markLine', () => {
    const priceSeries = new Array<number | null>(241).fill(null);
    priceSeries[1] = 10.1;
    priceSeries[2] = 10.2;
    const averageSeries = new Array<number | null>(241).fill(null);
    averageSeries[1] = 10.2;
    const option = buildIntradayLineOption({
      xLabels: INTRADAY_X_LABELS,
      priceSeries,
      averageSeries,
      priceLimitPct: 10,
      priceSeriesName: '价格',
      preClose: 10,
      name: '测试',
      lunchSlot: INTRADAY_LUNCH_SLOT,
      finalSlot: INTRADAY_FINAL_SLOT,
    }) as any;

    // 最大偏离 2% ≤ 5%，上下限按 5% 档展示 ±5%
    expect(option.yAxis[0].min).toBeCloseTo(9.5);
    expect(option.yAxis[0].max).toBeCloseTo(10.5);
    expect(option.yAxis[0].interval).toBeCloseTo(0.25);
    expect(option.yAxis[1].min).toBe(-5);
    expect(option.yAxis[1].max).toBe(5);
    expect(option.yAxis[1].interval).toBe(2.5);
    expect(option.yAxis[1].axisLabel.formatter(5)).toContain('+5.00%');
    expect(option.yAxis[1].axisLabel.formatter(-5)).toContain('-5.00%');
    expect(option.yAxis[1].axisLabel.formatter(0)).toContain('0.00%');
    expect(option.series).toHaveLength(4);
    expect(option.series.map((item: any) => item.name)).toEqual(['价格', '均价', '红线', '绿线']);
    expect(option.series[1].data[1]).toBe(10.2);
    expect(option.series[1].connectNulls).toBe(false);
    // 红线 = 均价 / 0.98848，绿线 = 均价 * 0.98848，线宽 2
    expect(option.series[2].data[1]).toBeCloseTo(10.2 / 0.98848);
    expect(option.series[3].data[1]).toBeCloseTo(10.2 * 0.98848);
    expect(option.series[2].lineStyle.width).toBe(2);
    expect(option.series[3].lineStyle.width).toBe(2);
    // 实时分时不再画 MA 水平线，markLine 只保留昨收 0 轴
    expect(option.series[0].markLine.data).toHaveLength(1);
    expect(option.series[0].markLine.data.map((d: any) => d.name)).toEqual(['昨收']);
    const tooltip = option.tooltip.formatter([{ dataIndex: 1 }]);
    expect(tooltip).toContain('均价: 10.20');
    expect(tooltip).toContain('+2.00%');
  });

  it('derives the 0.98848 band lines and CROSS buy/sell arrows', () => {
    const average = [null, 10, 10, 10, 10];
    const band = buildIntradayBandSeries(average);
    expect(band.upper[0]).toBeNull();
    expect(band.upper[1]).toBeCloseTo(10 / INTRADAY_BAND_FACTOR);
    expect(band.lower[1]).toBeCloseTo(10 * INTRADAY_BAND_FACTOR);

    const priceSeries = [null, 9.8, 10.0, 10.2, 10.0];
    const signals = buildIntradayBandSignals({
      priceSeries,
      upperSeries: band.upper,
      lowerSeries: band.lower,
    });
    expect(signals).toHaveLength(2);
    expect(signals[0]).toMatchObject({ index: 2, kind: 'buy', value: band.lower[2] });
    expect(signals[1]).toMatchObject({ index: 4, kind: 'sell', value: band.upper[4] });

    const option = buildIntradayLineOption({
      xLabels: INTRADAY_X_LABELS,
      priceSeries,
      averageSeries: average,
      priceLimitPct: null,
      priceSeriesName: '价格',
      preClose: 10,
      name: '测试',
      lunchSlot: INTRADAY_LUNCH_SLOT,
      finalSlot: INTRADAY_FINAL_SLOT,
    }) as any;
    const names = option.series.map((item: any) => item.name);
    expect(names).toEqual(['价格', '均价', '红线', '绿线', '买入信号', '卖出信号']);
    const buy = option.series.find((item: any) => item.name === '买入信号');
    const sell = option.series.find((item: any) => item.name === '卖出信号');
    expect(buy.symbol).toBe('arrow');
    expect(buy.symbolRotate).toBe(0);
    expect(buy.data[0].value[0]).toBe(INTRADAY_X_LABELS[2]);
    expect(buy.data[0].value[1]).toBeCloseTo(band.lower[2] as number);
    expect(sell.symbolRotate).toBe(180);
    expect(sell.data[0].value[0]).toBe(INTRADAY_X_LABELS[4]);
    expect(sell.data[0].value[1]).toBeCloseTo(band.upper[4] as number);
    // 指数不固定涨跌幅区间：保持原来的自适应 scale
    expect(option.yAxis[0].min).toBeUndefined();
    expect(option.yAxis[0].max).toBeUndefined();
    expect(option.yAxis[0].scale).toBe(true);
    expect(option.yAxis[1].min).toBeUndefined();
    expect(option.yAxis[1].scale).toBe(true);
  });
});
