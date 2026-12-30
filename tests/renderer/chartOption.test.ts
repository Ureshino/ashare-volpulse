import { describe, expect, it } from 'vitest';
import {
  buildEnergyChartOption,
  escapeHtml,
  pickTurnoverAxisUnit,
  resolveTooltipSlotIndex,
} from '@renderer/detail/chartOption';
import { CHART_SLOT_COUNT, type EnergyChartDataset } from '../../src/shared/chartData';
import type { VolumePriceQuadrantType, VolumeStateType } from '../../src/shared/types';

function makeStockDataset(overrides?: Partial<EnergyChartDataset>): EnergyChartDataset {
  const empty = () => new Array<number | null>(CHART_SLOT_COUNT).fill(null);
  const xLabels = ['09:25', ...Array.from({ length: 240 }, (_, i) => `M${i}`)];

  const todayCum = empty();
  const prevCum = empty();
  const todayBar = empty();
  const prevBar = empty();
  const marginalDevSeries = empty();
  const slopeSeries = empty();

  // 中小盘个股：全天累计 2.0 亿，单分钟增量 80 万（0.008 亿）
  for (let m = 0; m < 10; m++) {
    todayCum[m + 1] = 1.92e8 + (m + 1) * 80e4;
    prevCum[m + 1] = 1.92e8 + (m + 1) * 80e4;
    todayBar[m + 1] = 80e4;
    prevBar[m + 1] = 80e4;
    marginalDevSeries[m + 1] = 0;
    slopeSeries[m + 1] = 0;
  }

  return {
    symbol: '300750.SZ',
    name: '测试<个股>&A',
    tradeDate: '2026-11-25',
    prevTradeDate: '2026-11-24',
    xLabels,
    todayCum,
    prevCum,
    priceSeries: empty(), // 无价格曲线
    priceSeriesName: '分时<价>',
    todayBar,
    prevBar,
    marginalDevSeries,
    slopeSeries,
    volumeStateSeries: new Array<VolumeStateType>(CHART_SLOT_COUNT).fill('UNAVAILABLE'),
    quadrantSeries: new Array<VolumePriceQuadrantType | null>(CHART_SLOT_COUNT).fill(null),
    slopeWindow: 5,
    todayAuctionTurnover: null,
    prevAuctionTurnover: null,
    baselineMeta: null,
    alertMarkers: [],
    pluginLines: [],
    pluginPriceLines: [],
    pluginMarkers: [],
    hasData: true,
    degraded: false,
    degradedReason: null,
    ...overrides,
  };
}

describe('chartOption', () => {
  it('picks independent units for upper cumulative axis (亿) and lower 1m bar axis (万)', () => {
    const ds = makeStockDataset();
    expect(pickTurnoverAxisUnit(ds.todayCum, ds.prevCum)).toEqual({ divisor: 1e8, unit: '亿' });
    expect(pickTurnoverAxisUnit(ds.todayBar, ds.prevBar)).toEqual({ divisor: 1e4, unit: '万' });

    const option = buildEnergyChartOption(ds) as {
      yAxis: Array<{ name: string; axisLabel: { formatter: (v: number) => string } }>;
      series: Array<{ name: string; data: unknown[] }>;
    };

    expect(option.yAxis[0].name).toBe('累计(亿)');
    expect(option.yAxis[2].name).toBe('增量(万)');
    expect(option.yAxis[2].axisLabel.formatter(80)).toBe('80.0万');

    const prevBarSeries = option.series.find((s) => s.name === '昨日1m增量');
    expect(prevBarSeries?.data[1]).toBeCloseTo(80, 6);
  });

  it('reserves constant right margin for lower right axis even when price series is absent', () => {
    const ds = makeStockDataset();
    const option = buildEnergyChartOption(ds) as {
      grid: Array<{ right: number }>;
    };

    expect(option.grid[0].right).toBe(66);
    expect(option.grid[1].right).toBe(66);
  });

  it('escapes HTML in tooltip labels and keeps flat 0% values in neutral color', () => {
    expect(escapeHtml('<img src=x onerror=1>&"')).toBe('&lt;img src=x onerror=1&gt;&amp;&quot;');

    const ds = makeStockDataset();
    const option = buildEnergyChartOption(ds) as {
      tooltip: { formatter: (params: unknown) => string };
    };

    const html = option.tooltip.formatter([{ dataIndex: 5 }]);
    expect(html).toContain('测试&lt;个股&gt;&amp;A');
    expect(html).not.toContain('<个股>');
    // 0.0% 同比、0.0% 边际量比与 0.00%/分 斜率均使用中性色 #e6edf3 而非红涨色 #ff7b72
    expect(html).toContain('color:#e6edf3;font-weight:600;">0.0%');
    expect(html).toContain('color:#e6edf3;font-weight:600;">0.00%/分');
    expect(html).not.toContain('#ff7b72');
  });

  it('formats exchange ETF prices with 3 decimal places in tooltip and price axis', () => {
    const priceSeries = new Array<number | null>(CHART_SLOT_COUNT).fill(null);
    priceSeries[5] = 0.622;
    const ds = makeStockDataset({
      symbol: '588170.SH',
      name: '科创半导体ETF华夏',
      priceSeries,
      priceSeriesName: '分时价格',
    });

    const option = buildEnergyChartOption(ds) as {
      tooltip: { formatter: (params: unknown) => string };
      yAxis: Array<{ axisLabel: { formatter: (v: number) => string } }>;
    };

    const html = option.tooltip.formatter([{ dataIndex: 5 }]);
    expect(html).toContain('分时价格：<b>0.622</b>');
    expect(option.yAxis[1].axisLabel.formatter(0.622)).toBe('0.622');
  });

  it('displays 15:00 on closing slot 240 and resolves true time slot when only alert scatter series are visible', () => {
    const xLabels = ['09:25', ...Array.from({ length: 240 }, (_, i) => (i === 239 ? '15:00' : `M${i}`))];
    xLabels[123] = '13:02';

    const todayCum = new Array<number | null>(CHART_SLOT_COUNT).fill(null);
    const prevCum = new Array<number | null>(CHART_SLOT_COUNT).fill(null);
    const todayBar = new Array<number | null>(CHART_SLOT_COUNT).fill(null);
    const prevBar = new Array<number | null>(CHART_SLOT_COUNT).fill(null);
    const marginalDevSeries = new Array<number | null>(CHART_SLOT_COUNT).fill(null);
    const slopeSeries = new Array<number | null>(CHART_SLOT_COUNT).fill(null);

    todayCum[0] = 1e7; // 09:25 竞价（用于断言绝不误显示 09:25 数据）
    todayCum[123] = 5.5e8;
    prevCum[123] = 4.0e8;
    todayBar[123] = 1.2e7;
    prevBar[123] = 0.6e7;
    marginalDevSeries[123] = 80;
    slopeSeries[123] = 4.5;

    todayCum[240] = 9.8e8;
    prevCum[240] = 9.0e8;

    const marker = {
      slotIndex: 123,
      minuteIndex: 122,
      minuteLabel: '13:02',
      direction: 'SURGE' as const,
      marginalDevPct: 80,
      slope: 4.5,
      windowMultiple: 1.8,
      cumRatio: 0.375,
      message: '快速放量',
      isSimulated: false,
      isReplay: false,
    };

    const ds = makeStockDataset({
      xLabels,
      todayCum,
      prevCum,
      todayBar,
      prevBar,
      marginalDevSeries,
      slopeSeries,
      alertMarkers: [marker],
    });

    const option = buildEnergyChartOption(ds) as {
      xAxis: Array<{ data: string[] }>;
      tooltip: { formatter: (params: unknown) => string };
    };

    // 1. 槽位 240 在 X 轴数据（决定十字准星标签）与 Tooltip 标题均统一展示 15:00
    expect(option.xAxis[0].data[240]).toBe('15:00');
    expect(option.xAxis[1].data[240]).toBe('15:00');
    const closeHtml = option.tooltip.formatter([{ axisValueIndex: 240, dataIndex: 240 }]);
    expect(closeHtml).toContain('15:00');
    expect(closeHtml).not.toContain('14:59');

    // 2. 隐藏折线/柱状图仅剩稀疏异动散点（dataIndex=0 为散点序号，真实槽位为 123）时，Tooltip 必须展示 13:02 而非 09:25
    expect(
      resolveTooltipSlotIndex(
        [
          {
            seriesType: 'scatter',
            dataIndex: 0,
            value: [123, 80],
            data: { value: [123, 80], meta: marker },
          },
        ],
        xLabels
      )
    ).toBe(123);

    const scatterOnlyHtml = option.tooltip.formatter([
      {
        seriesType: 'scatter',
        dataIndex: 0,
        value: [123, 80],
        data: { value: [123, 80], meta: marker },
      },
    ]);
    expect(scatterOnlyHtml).toContain('13:02');
    expect(scatterOnlyHtml).not.toContain('09:25');
    expect(scatterOnlyHtml).toContain('快速放量');
  });

  it('renders volume-price quadrant pill in tooltip for continuous minutes and omits it on 09:25 or null slots', () => {
    const quadrantSeries = new Array<VolumePriceQuadrantType | null>(CHART_SLOT_COUNT).fill(null);
    // 防御性检验：即使槽位 0 被传入值，09:25 集合竞价 Tooltip 也不得显示量价状态
    quadrantSeries[0] = 'EXPANDING_UP';
    quadrantSeries[5] = 'EXPANDING_DOWN';
    quadrantSeries[6] = 'SHRINKING_UP';

    const ds = makeStockDataset({
      quadrantSeries,
    });
    const option = buildEnergyChartOption(ds) as {
      tooltip: { formatter: (params: unknown) => string };
    };

    const auctionHtml = option.tooltip.formatter([{ axisValueIndex: 0, dataIndex: 0 }]);
    expect(auctionHtml).toContain('09:25（集合竞价锚点）');
    expect(auctionHtml).not.toContain('量价状态');
    expect(auctionHtml).not.toContain('放量上涨');

    const expandDownHtml = option.tooltip.formatter([{ axisValueIndex: 5, dataIndex: 5 }]);
    expect(expandDownHtml).toContain('量价状态');
    expect(expandDownHtml).toContain('放量下跌');
    expect(expandDownHtml).toContain('rgba(35, 134, 54, 0.88)');

    const shrinkUpHtml = option.tooltip.formatter([{ axisValueIndex: 6, dataIndex: 6 }]);
    expect(shrinkUpHtml).toContain('量价状态');
    expect(shrinkUpHtml).toContain('缩量上涨');
    expect(shrinkUpHtml).toContain('#ff948d');

    const flatHtml = option.tooltip.formatter([{ axisValueIndex: 7, dataIndex: 7 }]);
    expect(flatHtml).not.toContain('量价状态');
  });

  it('syncs legend and tooltip baseline copy for avg_5d and fallback while keeping default prev_day unchanged', () => {
    // 1. 默认 prev_day 零改动
    const defaultOpt = buildEnergyChartOption(makeStockDataset()) as {
      legend: { data: string[] };
      series: Array<{ name: string }>;
      tooltip: { formatter: (params: unknown) => string };
    };
    expect(defaultOpt.legend.data).toContain('昨日累计');
    expect(defaultOpt.legend.data).toContain('昨日1m增量');
    const defaultHtml = defaultOpt.tooltip.formatter([{ axisValueIndex: 5, dataIndex: 5 }]);
    expect(defaultHtml).toContain('昨日同期：');
    expect(defaultHtml).toContain('/ 昨 ');

    // 2. 近 4 日同期均值模式
    const avgOpt = buildEnergyChartOption(
      makeStockDataset({
        baselineMeta: {
          requestedMode: 'avg_5d',
          effectiveMode: 'avg_5d',
          targetDays: 5,
          sampleDays: 4,
          fallbackToPrevDay: false,
          sampleDates: ['2026-11-24', '2026-11-23', '2026-11-20', '2026-11-19'],
        },
      })
    ) as typeof defaultOpt;
    expect(avgOpt.legend.data).toContain('近4日均值累计');
    expect(avgOpt.legend.data).toContain('近4日均值1m增量');
    expect(avgOpt.series.some((s) => s.name === '近4日均值累计')).toBe(true);
    expect(avgOpt.series.some((s) => s.name === '近4日均值1m增量')).toBe(true);
    const avgHtml = avgOpt.tooltip.formatter([{ axisValueIndex: 5, dataIndex: 5 }]);
    expect(avgHtml).toContain('近 4 日同期均值：');
    expect(avgHtml).toContain('/ 近4日均 ');

    // 3. 样本不足回退上一交易日模式
    const fbOpt = buildEnergyChartOption(
      makeStockDataset({
        baselineMeta: {
          requestedMode: 'avg_5d',
          effectiveMode: 'prev_day',
          targetDays: 5,
          sampleDays: 1,
          fallbackToPrevDay: true,
          sampleDates: ['2026-11-24'],
        },
      })
    ) as typeof defaultOpt;
    expect(fbOpt.legend.data).toContain('昨日累计（回退）');
    expect(fbOpt.legend.data).toContain('昨日1m增量（回退）');
    const fbHtml = fbOpt.tooltip.formatter([{ axisValueIndex: 5, dataIndex: 5 }]);
    expect(fbHtml).toContain('昨日同期（基线回退）：');
    expect(fbHtml).toContain('/ 昨(回退) ');
  });

  it('renders namespaced plugin lines/markers with [pluginName] tooltip escaping XSS, and skips price-axis plugin overlays when priceSeries is absent', () => {
    const vwapData = new Array<number | null>(CHART_SLOT_COUNT).fill(null);
    vwapData[5] = 15.68;

    // 1. 无价格曲线（如 MARKET_TOTAL 缺上证点位）时安全跳过 price 轴插件线与标注
    const noPriceOpt = buildEnergyChartOption(
      makeStockDataset({
        pluginLines: [
          {
            pluginId: 'community.vwap',
            pluginName: '<script>xss</script>',
            id: 'vwap',
            seriesKey: 'plugin:community.vwap:vwap',
            name: '<b>均价</b>',
            axis: 'price',
            color: '#f59e0b',
            width: 1.4,
            style: 'solid',
            data: vwapData,
            repaintable: false,
          },
        ],
      })
    ) as { series: Array<{ id?: string }> };
    expect(noPriceOpt.series.some((s) => s.id === 'plugin:community.vwap:vwap')).toBe(false);

    // 2. 有价格曲线时渲染带命名空间 ID 的插件线、参考线与买卖点标注，且 Tooltip 强制标注 [插件名] 并转义 HTML
    const priceSeries = new Array<number | null>(CHART_SLOT_COUNT).fill(null);
    priceSeries[5] = 15.8;
    const withPriceOpt = buildEnergyChartOption(
      makeStockDataset({
        priceSeries,
        pluginLines: [
          {
            pluginId: 'community.vwap',
            pluginName: '<script>xss</script>',
            id: 'vwap',
            seriesKey: 'plugin:community.vwap:vwap',
            name: '<b>均价</b>',
            axis: 'price',
            color: '#f59e0b',
            width: 1.4,
            style: 'solid',
            data: vwapData,
            repaintable: false,
          },
        ],
        pluginMarkers: [
          {
            id: 'm1',
            pluginId: 'community.vwap',
            pluginName: '<script>xss</script>',
            slotIndex: 5,
            axis: 'price',
            value: null,
            label: 'T买',
            detail: '<img src=x onerror=alert(1)>',
            shape: 'triangleUp',
            color: '#f85149',
            fromSignal: true,
          },
        ],
      })
    ) as {
      series: Array<{ id?: string; name?: string }>;
      tooltip: { formatter: (params: unknown) => string };
    };

    expect(withPriceOpt.series.some((s) => s.id === 'plugin:community.vwap:vwap')).toBe(true);
    expect(withPriceOpt.series.some((s) => s.id === 'plugin:__markers__:price')).toBe(true);

    const html = withPriceOpt.tooltip.formatter([{ axisValueIndex: 5, dataIndex: 5 }]);
    expect(html).toContain('[&lt;script&gt;xss&lt;/script&gt;]');
    expect(html).toContain('&lt;b&gt;均价&lt;/b&gt;');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img');

    // 验证插件标注与参考线的 label.formatter 为函数，避免 {a}/{b}/{c} 被 ECharts 模板误展开
    const markerSeries = withPriceOpt.series.find(
      (s) => s.id === 'plugin:__markers__:price'
    ) as unknown as {
      data: Array<{ label: { formatter: () => string } }>;
    };
    expect(typeof markerSeries.data[0].label.formatter).toBe('function');
    expect(markerSeries.data[0].label.formatter()).toBe('T买');
  });
});
