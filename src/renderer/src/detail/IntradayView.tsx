import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KlinePeriod, KlineResponse, MinuteKlinePeriod, MultiKlineResponse } from '../../../shared/kline';
import {
  DEFAULT_MINUTE_KLINE_PERIOD,
  buildKlineMaSeries,
  klinePeriodLabel,
  pickIntradayMaSeries,
} from '../../../shared/kline';
import type { CollectorStatus, SymbolEnergySnapshot, MarketDashboardState } from '../../../shared/types';
import { isExchangeFundSymbol } from '../../../shared/constants';
import { detectPriceVolumeDivergence, evaluateMultiPeriodResonance } from '../../../core/priceVolumeAnalysis';
import { evaluateBollResearch } from '../../../core/bollStrategy';
import { formatDirectVolumePriceQuadrant } from '../utils/format';
import {
  formatClockTime,
  formatPrice,
  formatSignedPct,
  getSignedToneClass,
} from '../utils/format';
import { KlineChart } from './KlineChart';
import {
  INTRADAY_AVERAGE_COLOR,
  buildCandlestickOption,
  buildIntradayLineOption,
  maColor,
} from './klineOption';
import {
  INTRADAY_FINAL_SLOT,
  INTRADAY_LUNCH_SLOT,
  INTRADAY_X_LABELS,
  buildIntradayAverageSeries,
  buildIntradayPriceSeries,
  buildMaReferences,
  lastPositiveValue,
  resolvePriceLimitPct,
  resolveAutoRefreshIntervalMs,
  resolveChartHeaderQuote,
  resolveKlineRefreshIntervalMs,
  shouldAutoRefresh,
} from './intradaySeries';

export type IntradayMode = 'intraday' | 'day' | 'minute';

/** 分钟档位按同花顺习惯从大到小排列 */
const MINUTE_PERIOD_OPTIONS: readonly MinuteKlinePeriod[] = ['m120', 'm60', 'm30', 'm15', 'm5'];

const MODE_OPTIONS: ReadonlyArray<{ value: IntradayMode; label: string }> = [
  { value: 'intraday', label: '实时分时' },
  { value: 'day', label: '日K' },
  { value: 'minute', label: '分钟' },
];

export interface IntradayViewProps {
  symbol: string;
  snapshot: SymbolEnergySnapshot | null;
  displayName: string;
  /** 采集调度器运行态：自动刷新的节拍与开关都跟随它（与分时能量同一节拍） */
  status: CollectorStatus | null;
  market?: MarketDashboardState | null;
  onSymbolChange?: (symbol: string) => void;
}

interface KlineState {
  data: KlineResponse | null;
  loading: boolean;
  error: string | null;
}

const EMPTY_KLINE_STATE: KlineState = { data: null, loading: false, error: null };

/** K 线只对真实 A 股/指数代码有效（MARKET_TOTAL 是聚合伪代码，没有 K 线） */
const KLINE_SYMBOL_PATTERN = /^\d{6}\.(SH|SZ)$/;

function isKlineSymbol(symbol: string): boolean {
  return KLINE_SYMBOL_PATTERN.test(symbol);
}

export function IntradayView({ symbol, snapshot, displayName, status, market, onSymbolChange }: IntradayViewProps) {
  const [mode, setMode] = useState<IntradayMode>('intraday');
  const [minutePeriod, setMinutePeriod] = useState<MinuteKlinePeriod>(DEFAULT_MINUTE_KLINE_PERIOD);

  const [dayState, setDayState] = useState<KlineState>(EMPTY_KLINE_STATE);
  const [minuteState, setMinuteState] = useState<KlineState>(EMPTY_KLINE_STATE);
  const [multiPeriodData, setMultiPeriodData] = useState<MultiKlineResponse>({});

  /** 记录最近一次请求的标识，避免切股票/切周期时旧响应覆盖新数据 */
  const dayRequestRef = useRef(0);
  const minuteRequestRef = useRef(0);

  const fetchDay = useCallback(
    async (targetSymbol: string, options: { silent?: boolean; forceRefresh?: boolean } = {}) => {
      const { silent = false, forceRefresh = false } = options;
      const requestId = dayRequestRef.current + 1;
      dayRequestRef.current = requestId;
      // 静默刷新不点亮 loading 态，避免自动刷新时按钮与空态闪烁
      if (!silent) setDayState((prev) => ({ data: prev.data, loading: true, error: null }));
      try {
        const result = await window.api.getKline({
          symbol: targetSymbol,
          period: 'day',
          forceRefresh,
        });
        if (dayRequestRef.current !== requestId) return;
        setDayState({ data: result, loading: false, error: null });
      } catch (error) {
        if (dayRequestRef.current !== requestId) return;
        const message = error instanceof Error ? error.message : String(error);
        setDayState({ data: null, loading: false, error: message });
      }
    },
    []
  );

  const fetchMinute = useCallback(
    async (
      targetSymbol: string,
      period: MinuteKlinePeriod,
      options: { silent?: boolean; forceRefresh?: boolean } = {}
    ) => {
      const { silent = false, forceRefresh = false } = options;
      const requestId = minuteRequestRef.current + 1;
      minuteRequestRef.current = requestId;
      if (!silent) setMinuteState((prev) => ({ data: prev.data, loading: true, error: null }));
      try {
        const result = await window.api.getKline({
          symbol: targetSymbol,
          period,
          forceRefresh,
        });
        if (minuteRequestRef.current !== requestId) return;
        setMinuteState({ data: result, loading: false, error: null });
      } catch (error) {
        if (minuteRequestRef.current !== requestId) return;
        const message = error instanceof Error ? error.message : String(error);
        setMinuteState({ data: null, loading: false, error: message });
      }
    },
    []
  );

  // 切换标的：重置两个图的数据并重新拉日K（实时分时的水平均线参考线与日K图都依赖它）
  useEffect(() => {
    if (!symbol) return;
    setDayState(EMPTY_KLINE_STATE);
    setMinuteState(EMPTY_KLINE_STATE);
    if (!isKlineSymbol(symbol)) return;
    void fetchDay(symbol);
  }, [symbol, fetchDay]);

  // 进入分钟模式或切换分钟档位时才拉分钟K
  useEffect(() => {
    if (mode !== 'minute' || !symbol || !isKlineSymbol(symbol)) return;
    void fetchMinute(symbol, minutePeriod);
  }, [mode, minutePeriod, symbol, fetchMinute]);

  useEffect(() => {
    if (!isKlineSymbol(symbol)) {
      setMultiPeriodData({});
      return;
    }
    let active = true;
    void window.api.getMultiKline({ symbol, periods: ['day', 'm5', 'm15', 'm30', 'm60'] })
      .then((result) => { if (active) setMultiPeriodData(result); })
      .catch(() => { if (active) setMultiPeriodData({}); });
    return () => { active = false; };
  }, [symbol]);

  const refreshMultiPeriod = useCallback(async (targetSymbol: string) => {
    if (!isKlineSymbol(targetSymbol)) return;
    try {
      const result = await window.api.getMultiKline({
        symbol: targetSymbol,
        periods: ['day', 'm5', 'm15', 'm30', 'm60'],
      });
      setMultiPeriodData(result);
    } catch {
      // 保留上一份多周期数据，避免短暂网络抖动清空分析面板
    }
  }, []);

  /**
   * 自动刷新：与「分时能量」同一节拍。
   * 分时能量的曲线由主进程调度器按 pollingIntervalSec（默认 3s，失败退避至多 30s）
   * 通过 MARKET_STATE_UPDATED 推送驱动；这里复用同一个节拍去补 K 线请求，
   * 只在盘中阶段启用，且日K 只有最后一根会变动，给它一个更长的下限避免无意义的整车重取。
   * 注意：依赖必须是 enabled / interval 这类原始值 —— status 每次推送都是新对象，
   * 若整个放进来会让 effect 每个节拍都重建定时器，导致回调永远不触发。
   */
  const autoRefreshIntervalMs = resolveAutoRefreshIntervalMs(status);
  const autoRefreshEnabled = shouldAutoRefresh(status);

  useEffect(() => {
    if (!symbol || !isKlineSymbol(symbol)) return;
    if (!autoRefreshEnabled || autoRefreshIntervalMs === null) return;

    const periodMs = resolveKlineRefreshIntervalMs(autoRefreshIntervalMs, mode);
    const timer = window.setInterval(() => {
      void refreshMultiPeriod(symbol);
      if (mode === 'minute') {
        void fetchMinute(symbol, minutePeriod, { silent: true });
        return;
      }
      void fetchDay(symbol, { silent: true });
    }, periodMs);

    return () => {
      window.clearInterval(timer);
    };
  }, [
    symbol,
    mode,
    minutePeriod,
    autoRefreshEnabled,
    autoRefreshIntervalMs,
    fetchDay,
    fetchMinute,
    refreshMultiPeriod,
  ]);

  const dayMaSeries = useMemo(() => {
    const bars = dayState.data?.bars ?? [];
    return bars.length > 0 ? buildKlineMaSeries(bars) : [];
  }, [dayState.data]);

  const minuteMaSeries = useMemo(() => {
    const bars = minuteState.data?.bars ?? [];
    return bars.length > 0 ? buildKlineMaSeries(bars) : [];
  }, [minuteState.data]);

  const intradayPriceSeries = useMemo(() => buildIntradayPriceSeries(snapshot), [snapshot]);
  // 涨跌停幅度按板块区分：主板 10% / 创业板与科创板 20% / 北交所 30%，指数返回 null 保持原自适应 scale
  const snapshotIsIndex = snapshot?.isIndex ?? false;
  const priceLimitPct = useMemo(
    () => resolvePriceLimitPct(symbol, displayName, snapshotIsIndex),
    [symbol, displayName, snapshotIsIndex]
  );
  // 指数/聚合口径只保留价格与昨收 0 轴：不叠加黄色均价线、红线/绿线乖离线及买卖箭头
  const intradayAverageSeries = useMemo(
    () =>
      priceLimitPct === null
        ? []
        : buildIntradayAverageSeries(snapshot),
    [snapshot, priceLimitPct]
  );
  const intradayAveragePrice = useMemo(
    () => lastPositiveValue(intradayAverageSeries),
    [intradayAverageSeries]
  );

  // 分时图只取 7/15/55/233 四条参考线：一天只有一条价格曲线，
  // 6 条水平虚线会把标签压在一起，20/60 日线留在日K 与分钟K 的曲线上看
  const maReferences = useMemo(
    () => buildMaReferences(pickIntradayMaSeries(dayMaSeries)),
    [dayMaSeries]
  );

  const quote = snapshot?.quote ?? null;
  // 昨收优先用实时快照（腾讯 parts[4]），快照缺失/为 0 时回落到日K 序列推导值。
  // 两者都没有就保持 null —— 涨跌幅一律不臆造（快照层会把非法昨收写成 0）
  const quotePrevClose = quote?.prevClose ?? null;
  const preClose =
    quotePrevClose !== null && Number.isFinite(quotePrevClose) && quotePrevClose > 0
      ? quotePrevClose
      : (dayState.data?.preClose ?? null);
  const latestPrice = quote?.price ?? null;
  const intradayOption = useMemo(
    () =>
      buildIntradayLineOption({
        xLabels: INTRADAY_X_LABELS,
        priceSeries: intradayPriceSeries,
        averageSeries: intradayAverageSeries,
        priceLimitPct,
        priceSeriesName: displayName || '价格',
        preClose,
        name: displayName,
        lunchSlot: INTRADAY_LUNCH_SLOT,
        finalSlot: INTRADAY_FINAL_SLOT,
      }),
    [intradayPriceSeries, intradayAverageSeries, priceLimitPct, preClose, displayName]
  );

  const dayOption = useMemo(
    () =>
      buildCandlestickOption({
        bars: dayState.data?.bars ?? [],
        maSeries: dayMaSeries,
        period: 'day',
        name: displayName,
      }),
    [dayState.data, dayMaSeries, displayName]
  );

  const minuteOption = useMemo(
    () =>
      buildCandlestickOption({
        bars: minuteState.data?.bars ?? [],
        maSeries: minuteMaSeries,
        period: minutePeriod,
        name: displayName,
      }),
    [minuteState.data, minuteMaSeries, minutePeriod, displayName]
  );

  const activeState = mode === 'minute' ? minuteState : dayState;
  const quadrantBadge = formatDirectVolumePriceQuadrant(snapshot?.metrics?.volumeState, snapshot?.quote?.changePct, snapshot?.degraded);
  const bollSignal = useMemo(() => {
    const bars = dayState.data?.bars ?? [];
    const closes = bars.map((bar) => bar.close);
    const latest = bars[bars.length - 1];
    if (!latest || !isExchangeFundSymbol(symbol)) return null;
    const avgVolume = bars.slice(-21, -1).reduce((sum, bar) => sum + (bar.volume ?? 0), 0) / Math.max(1, Math.min(20, bars.length - 1));
    return evaluateBollResearch({ closes, currentPrice: latest.close, currentVolume: latest.volume, averageVolume: avgVolume });
  }, [dayState.data]);
  const activePeriod: KlinePeriod = mode === 'minute' ? minutePeriod : 'day';

  // 图表标题右侧的「名称 代码 价格 涨幅」：价格优先实时快照最新价，
  // 快照缺失时回落到当前模式已加载数据；涨幅一律相对昨收，缺失显示 '—'，绝不补零
  const fallbackPrice =
    mode === 'intraday'
      ? lastPositiveValue(intradayPriceSeries)
      : (activeState.data?.bars.at(-1)?.close ?? null);
  const headerQuote = resolveChartHeaderQuote({ latestPrice, fallbackPrice, preClose });

  const handleRefresh = () => {
    if (!isKlineSymbol(symbol)) return;
    // 手动刷新一律回源（forceRefresh）：自动刷新吃缓存是为了省流，手动点必须是真数据
    if (mode === 'minute') {
      void fetchMinute(symbol, minutePeriod, { forceRefresh: true });
      return;
    }
    if (mode === 'day') {
      void fetchDay(symbol, { forceRefresh: true });
      return;
    }
    // 实时分时模式没有 K 线请求，沿用手动刷新语义重取日K（参考线依赖它）
    void fetchDay(symbol, { forceRefresh: true });
  };

  const refreshDisabled = activeState.loading || !isKlineSymbol(symbol);
  const analysis = useMemo(() => {
    const periods = new Map<KlinePeriod, readonly import('../../../shared/kline').KlineBarRow[]>();
    for (const [period, result] of Object.entries(multiPeriodData) as Array<[KlinePeriod, KlineResponse]>) {
      if (result) periods.set(period, result.bars);
    }
    if (dayState.data) periods.set('day', dayState.data.bars);
    if (minuteState.data) periods.set(minutePeriod, minuteState.data.bars);
    const divergence = detectPriceVolumeDivergence(activeState.data?.bars ?? []);
    return { divergence, resonance: evaluateMultiPeriodResonance(periods) };
  }, [activeState.data, dayState.data, minuteState.data, minutePeriod, multiPeriodData]);

  return (
    <div className="intraday-view">
      <div className="symbol-pills intraday-line-symbol-pills">
        <button type="button" className={`pill-btn ${symbol === 'MARKET_TOTAL' ? 'active' : ''}`} onClick={() => onSymbolChange?.('MARKET_TOTAL')}>沪深两市</button>
        {(market?.indices ?? []).map((item) => <button type="button" key={item.symbol} className={`pill-btn ${symbol === item.symbol ? 'active' : ''}`} onClick={() => onSymbolChange?.(item.symbol)}>{item.name}</button>)}
        {(market?.watchlist ?? []).map((item) => <button type="button" key={item.symbol} className={`pill-btn pill-stock ${symbol === item.symbol ? 'active' : ''}`} onClick={() => onSymbolChange?.(item.symbol)}>{item.name}</button>)}
      </div>
      <section className="panel-card compact-card intraday-toolbar">
        <div className="intraday-controls">
          <div className="segmented-group" role="group" aria-label="图表模式">
            {MODE_OPTIONS.map((option) => (
              <button
                key={option.value}
                type="button"
                className={`seg-btn ${mode === option.value ? 'active' : ''}`}
                onClick={() => setMode(option.value)}
              >
                {option.label}
              </button>
            ))}
          </div>

          {mode === 'minute' && (
            <div className="segmented-group" role="group" aria-label="分钟周期">
              {MINUTE_PERIOD_OPTIONS.map((period) => (
                <button
                  key={period}
                  type="button"
                  className={`seg-btn ${minutePeriod === period ? 'active' : ''}`}
                  onClick={() => setMinutePeriod(period)}
                >
                  {klinePeriodLabel(period)}
                </button>
              ))}
            </div>
          )}

          {quadrantBadge && <span className={`badge quadrant-badge quadrant-${quadrantBadge.label === '放量上涨' ? 'strong-up' : quadrantBadge.label === '缩量下跌' ? 'strong-down' : quadrantBadge.tone}`} title="量价四象限">{quadrantBadge.label}</span>}
          <button type="button" className="btn btn-sm" onClick={handleRefresh} disabled={refreshDisabled}>
            {activeState.loading ? '刷新中…' : '立即刷新'}
          </button>
        </div>
      </section>

      <section className="panel-card chart-panel-card">
        {/* 图表标题行：左侧「名称 + 股票代码」，右侧「价格 + 当日涨幅」（同花顺个股页口径） */}
        <div className="detail-symbol-head kline-chart-title">
          <div className="detail-symbol-title">
            <span className="detail-symbol-name">{displayName || symbol || '—'}</span>
            <span className="muted-mono">{symbol}</span>
          </div>
          <div className="intraday-quote">
            <span className={`intraday-price ${getSignedToneClass(headerQuote.changePct ?? 0)}`}>
              {headerQuote.price !== null ? formatPrice(headerQuote.price, symbol) : '—'}
            </span>
            <span className={`intraday-change ${getSignedToneClass(headerQuote.changePct ?? 0)}`}>
              {headerQuote.changePct !== null ? formatSignedPct(headerQuote.changePct, 2) : '—'}
            </span>
            {quadrantBadge && <span className={`badge quadrant-badge quadrant-${quadrantBadge.label === '放量上涨' ? 'strong-up' : quadrantBadge.label === '缩量下跌' ? 'strong-down' : quadrantBadge.tone}`} title="量价四象限">{quadrantBadge.label}</span>}
          </div>
          {bollSignal && <span className={`badge badge-compact badge-${bollSignal.action === 'ACCUMULATE' ? 'up' : bollSignal.action === 'REDUCE' ? 'down' : bollSignal.action === 'PAUSE' ? 'down' : 'flat'}`} title={bollSignal.reason}>BOLL·{bollSignal.action === 'ACCUMULATE' ? '缩量下轨' : bollSignal.action === 'REDUCE' ? '上轨减仓' : bollSignal.action === 'PAUSE' ? '暂停加仓' : '观察'}</span>}
        </div>

        {mode === 'intraday' && (
          <div
            className="intraday-avg-line"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '12px',
              padding: '0 2px 4px',
              fontSize: '11px',
              fontWeight: 600,
            }}
          >
            {priceLimitPct !== null && (
              <span style={{ color: INTRADAY_AVERAGE_COLOR }}>
                均价 {intradayAveragePrice !== null ? formatPrice(intradayAveragePrice, symbol) : '—'}
              </span>
            )}
            {maReferences.map((ref) => (
              <span key={ref.window} style={{ color: maColor(ref.window) }}>
                MA{ref.window} {formatPrice(ref.value, symbol)}
              </span>
            ))}
          </div>
        )}

        {mode === 'intraday' && (
          <KlineChart
            option={intradayOption}
            hasData={intradayPriceSeries.some((value) => value !== null)}
            emptyReason={
              isKlineSymbol(symbol)
                ? '当前标的尚无可用分时成交价，未用 0 填充'
                : '沪深两市为聚合口径，没有逐笔分时价，请在上方选择指数或自选股'
            }
          />
        )}
        {mode === 'day' && (
          <KlineChart
            option={dayOption}
            hasData={dayState.data !== null && dayState.data.bars.length > 0}
            emptyReason={dayState.error ?? dayState.data?.degradedReason ?? null}
          />
        )}
        {mode === 'minute' && (
          <KlineChart
            option={minuteOption}
            hasData={minuteState.data !== null && minuteState.data.bars.length > 0}
            emptyReason={minuteState.error ?? minuteState.data?.degradedReason ?? null}
          />
        )}

        <div className="chart-meta-bar">
          <span>
            {mode === 'minute'
              ? `分钟K · ${klinePeriodLabel(minutePeriod)}`
              : mode === 'day'
                ? '日K · 前复权'
                : priceLimitPct !== null
                  ? `实时分时 · 均价线 · 涨跌停 ±${priceLimitPct}%`
                  : '实时分时'}
          </span>
          <span className={autoRefreshEnabled ? undefined : 'muted-mono'}>
            {autoRefreshEnabled && autoRefreshIntervalMs !== null
              ? `自动刷新 每 ${Math.round(
                  resolveKlineRefreshIntervalMs(autoRefreshIntervalMs, mode) / 1000
                )}s`
              : '非交易时段 · 自动刷新已暂停'}
          </span>
          <span>
            {activeState.data
              ? `共 ${activeState.data.bars.length} 根 · 来源 ${
                  activeState.data.source === 'eastmoney' ? '东方财富' : '腾讯财经'
                }`
              : activePeriod === 'day'
                ? // 日K 默认走东财，端点不可用时自动切腾讯，这里只能给范围描述
                  '数据源：东方财富（前复权，失败自动切腾讯）'
                : '数据源：腾讯财经（前复权）'}
          </span>
          {/* 命中本地缓存时给出明确出处：缓存不是实时数据，必须让人一眼看出来 */}
          {activeState.data?.fromCache && activeState.data.cachedAt ? (
            <span className="muted-mono">
              本地缓存 · {formatClockTime(activeState.data.cachedAt)}
            </span>
          ) : (
            <span className="muted-mono">实时取数</span>
          )}
          {activeState.error && <span className="tone-warn">取数失败：{activeState.error}</span>}
          {!activeState.error && activeState.data?.degraded && (
            <span className="tone-warn">降级：{activeState.data.degradedReason ?? '暂无数据'}</span>
          )}
        </div>
      </section>
      <section className="panel-card compact-card analysis-card">
        <div className="detail-symbol-head">
          <strong>量价与多周期分析</strong>
          <span className="muted-mono">基于当前已加载 K 线</span>
        </div>
        <div className="analysis-grid intraday-analysis-columns">
          <div>
            <span className="muted-mono">量价背离</span>
            <strong className={analysis.divergence.type === 'NONE' ? 'tone-flat' : analysis.divergence.type === 'UNAVAILABLE' ? 'tone-warn' : 'tone-warn'}>
              {analysis.divergence.message}
            </strong>
            {analysis.divergence.priceChangePct !== null && analysis.divergence.volumeChangePct !== null && (
              <span className="muted-mono">价格 {formatSignedPct(analysis.divergence.priceChangePct, 2)} · 成交量 {formatSignedPct(analysis.divergence.volumeChangePct, 2)}</span>
            )}
          </div>
          <div>
            <span className="muted-mono">多周期共振</span>
            <strong className={analysis.resonance.direction === 'BULLISH' ? 'tone-up' : analysis.resonance.direction === 'BEARISH' ? 'tone-down' : 'tone-warn'}>{analysis.resonance.message}</strong>
            <span className="muted-mono">{analysis.resonance.periods.map((p) => `${klinePeriodLabel(p.period)}:${p.trend === 'UP' ? '↑' : p.trend === 'DOWN' ? '↓' : p.trend === 'FLAT' ? '→' : '—'}`).join('  ') || '暂无周期数据'}</span>
          </div>
        </div>
      </section>
    </div>
  );
}
