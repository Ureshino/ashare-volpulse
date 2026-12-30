import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ALLOWED_BASELINE_MODES,
  ALLOWED_SLOPE_WINDOWS,
  MARKET_TOTAL_SYMBOL,
  PLUGIN_GLOBAL_MAX_BADGES_PER_SYMBOL,
  REPLAY_SPEED_MULTIPLIERS,
  areReplayParamsEqual,
  type ReplaySpeedMultiplier,
} from '../../../shared/constants';
import type {
  PluginConfigValues,
  PluginSemanticTone,
  ReplayPluginUpdatePatch,
} from '../../../shared/pluginTypes';
import type {
  AlertDirection,
  AlertDispatchPayload,
  AlertMatchModeType,
  BaselineMode,
  MarketDashboardState,
  MonitorConfig,
  ReplayMonitorParams,
  ReplaySessionState,
  SlopeWindowOption,
} from '../../../shared/types';
import { playAlertSound, type AlertSoundTarget } from '../audio/alertSound';
import {
  extractAlertBaselineTag,
  formatBaselineCopy,
  formatClockTime,
  formatPrice,
  formatProviderLabel,
  formatSignedPct,
  formatSignedTurnover,
  formatTurnover,
  formatVolumeState,
  getSignedToneClass,
  resolveSymbolChangePct,
  resolveSymbolPrice,
  resolveSymbolStatusBadge,
  resolveSymbolTurnover,
} from '../utils/format';
import { EnergyDualChart } from './EnergyDualChart';

interface NumericParamDraftStrings {
  expandThresholdPct: string;
  shrinkThresholdPct: string;
  surgeSlopeThreshold: string;
  surgeMultipleThreshold: string;
  shrinkSlopeThreshold: string;
  shrinkMultipleThreshold: string;
  cooldownMinutes: string;
}

function toParamDraftStrings(params: ReplayMonitorParams): NumericParamDraftStrings {
  return {
    expandThresholdPct: String(params.expandThresholdPct),
    shrinkThresholdPct: String(params.shrinkThresholdPct),
    surgeSlopeThreshold: String(params.surgeSlopeThreshold),
    surgeMultipleThreshold: String(params.surgeMultipleThreshold),
    shrinkSlopeThreshold: String(params.shrinkSlopeThreshold),
    shrinkMultipleThreshold: String(params.shrinkMultipleThreshold),
    cooldownMinutes: String(params.cooldownMinutes),
  };
}

function parseFiniteOrFallback(raw: string, fallback: number): number {
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : fallback;
}

/** 仅在「动态播放推进」且未开启回放静音、且该帧新触发告警时解析发声目标（兼容急缩放与 PLUGIN_SIGNAL） */
export function resolveReplaySoundTarget(
  state: Pick<ReplaySessionState, 'triggerReason' | 'newlyTriggeredAlerts'>,
  selectedSymbol: string,
  replayMuted: boolean
): AlertSoundTarget | null {
  if (replayMuted) return null;
  if (state.triggerReason !== 'play') return null;
  if (state.newlyTriggeredAlerts.length === 0) return null;
  const preferred = state.newlyTriggeredAlerts.find((ev) => ev.symbol === selectedSymbol);
  const chosen = preferred ?? state.newlyTriggeredAlerts[0];
  if (chosen.eventType === 'PLUGIN_SIGNAL') {
    return chosen;
  }
  return chosen.direction ?? null;
}

/** 仅在「动态播放推进」且未开启回放静音、且该帧新触发告警时发声；全天直达/Seek/单步均不发声 */
export function resolveReplaySoundDirection(
  state: Pick<ReplaySessionState, 'triggerReason' | 'newlyTriggeredAlerts'>,
  selectedSymbol: string,
  replayMuted: boolean
): AlertDirection | null {
  if (replayMuted) return null;
  if (state.triggerReason !== 'play') return null;
  if (state.newlyTriggeredAlerts.length === 0) return null;
  const preferred = state.newlyTriggeredAlerts.find((ev) => ev.symbol === selectedSymbol);
  const chosen = preferred ?? state.newlyTriggeredAlerts[0];
  return chosen.direction ?? null;
}

/** 判定普通「分时能量」页签是否应展示盘后无实盘告警引导入口（午休不弹出） */
export function shouldShowPostCloseReplayGuide(params: {
  market: MarketDashboardState | null;
  isCliReplay: boolean;
  todayAlertsCount: number;
  alertsReady?: boolean;
}): boolean {
  if (params.isCliReplay) return false;
  if (params.alertsReady === false) return false;
  const status = params.market?.status;
  if (!status || !status.tradeDate) return false;
  if (status.phase === 'LUNCH_BREAK') return false;
  const isPostCloseOrStaticReview =
    status.mode === 'REPLAY' || status.phase === 'POST_MARKET' || status.phase === 'CLOSED_DAY';
  return isPostCloseOrStaticReview && params.todayAlertsCount === 0;
}

/** 决定是否同步回放参数输入框草稿（仅首次加载、显式参数变动或后台 params 真正变化时同步，避免播放帧打断用户输入） */
export function shouldSyncReplayParamDraft(
  prevSyncedParams: ReplayMonitorParams | null,
  nextParams: ReplayMonitorParams,
  forceSync?: boolean
): boolean {
  if (forceSync !== undefined) return forceSync;
  if (!prevSyncedParams) return true;
  return !areReplayParamsEqual(prevSyncedParams, nextParams);
}

export type ReplayLaunchAction =
  | { mode: 'load_date'; tradeDate: string; symbol?: string; consumedSeq: number }
  | { mode: 'use_current'; symbol?: string; consumedSeq?: number }
  | { mode: 'load_default'; symbol?: string; consumedSeq?: number };

/** 计算进入「复盘回放」页签时的引导动作（仅消费未处理过的跳转请求） */
export function resolveReplayLaunchBehavior(
  current: Pick<ReplaySessionState, 'availableDates' | 'tradeDate' | 'marketState'>,
  launchRequest: ReplayLaunchRequest | null,
  handledSeq: number
): ReplayLaunchAction {
  const hasNewLaunch = launchRequest !== null && launchRequest.seq !== handledSeq;
  if (hasNewLaunch && launchRequest) {
    const reqDate = launchRequest.tradeDate?.trim();
    const dateExists =
      Boolean(reqDate) && current.availableDates.some((d) => d.tradeDate === reqDate);
    if (dateExists && reqDate) {
      return {
        mode: 'load_date',
        tradeDate: reqDate,
        symbol: launchRequest.symbol,
        consumedSeq: launchRequest.seq,
      };
    }
    if (current.tradeDate && current.marketState) {
      return {
        mode: 'use_current',
        symbol: launchRequest.symbol,
        consumedSeq: launchRequest.seq,
      };
    }
    return {
      mode: 'load_default',
      symbol: launchRequest.symbol,
      consumedSeq: launchRequest.seq,
    };
  }

  if (current.tradeDate && current.marketState) {
    return { mode: 'use_current' };
  }
  return { mode: 'load_default' };
}

export type ReplayKeyboardAction = 'toggle_play' | 'step_back' | 'step_forward' | null;

/** 解析回放控制台键盘快捷键：按钮获焦时不拦截 ←/→ 单步，仅屏蔽输入类控件与按钮上的 Space */
export function resolveReplayKeyboardAction(params: {
  key: string;
  code: string;
  targetTag?: string | null;
  isContentEditable?: boolean;
}): ReplayKeyboardAction {
  const tag = params.targetTag?.toUpperCase() ?? '';
  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || params.isContentEditable) {
    return null;
  }
  if (params.code === 'Space') {
    return tag === 'BUTTON' ? null : 'toggle_play';
  }
  if (params.key === 'ArrowLeft') {
    return 'step_back';
  }
  if (params.key === 'ArrowRight') {
    return 'step_forward';
  }
  return null;
}

export interface ReplayConsoleContentProps {
  replayState: ReplaySessionState | null;
  selectedSymbol: string;
  uiZoomFactor?: number;
  replayMuted: boolean;
  paramsOpen: boolean;
  paramDraft: NumericParamDraftStrings | null;
  flashAlert: AlertDispatchPayload | null;
  applyTip: string | null;
  busy: boolean;
  alertSymbolFilter: 'ALL' | 'SELECTED';
  alertDirectionFilter: 'ALL' | AlertDirection | 'PLUGIN';
  onSelectSymbol: (symbol: string) => void;
  onSelectDate: (tradeDate: string) => void;
  onRefreshDates: () => void;
  onToggleMuted: () => void;
  onToggleParamsOpen: () => void;
  onParamFieldChange: (key: keyof NumericParamDraftStrings, val: string) => void;
  onPatchParams: (patch: Partial<ReplayMonitorParams>) => void;
  onCommitParamDraft: () => void;
  onResetParams: () => void;
  onApplyParamsToLive: () => void;
  onRestart: () => void;
  onStep: (delta: number) => void;
  onTogglePlay: () => void;
  onSeek: (stepIndex: number) => void;
  onSetSpeed: (speed: ReplaySpeedMultiplier) => void;
  onAlertSymbolFilterChange: (filter: 'ALL' | 'SELECTED') => void;
  onAlertDirectionFilterChange: (filter: 'ALL' | AlertDirection | 'PLUGIN') => void;
  onClickAlertItem: (item: AlertDispatchPayload) => void;
  onUpdateReplayPlugins?: (patch: ReplayPluginUpdatePatch) => void;
}

export function ReplayConsoleContent({
  replayState,
  selectedSymbol,
  uiZoomFactor,
  replayMuted,
  paramsOpen,
  paramDraft,
  flashAlert,
  applyTip,
  busy,
  alertSymbolFilter,
  alertDirectionFilter,
  onSelectSymbol,
  onSelectDate,
  onRefreshDates,
  onToggleMuted,
  onToggleParamsOpen,
  onParamFieldChange,
  onPatchParams,
  onCommitParamDraft,
  onResetParams,
  onApplyParamsToLive,
  onRestart,
  onStep,
  onTogglePlay,
  onSeek,
  onSetSpeed,
  onAlertSymbolFilterChange,
  onAlertDirectionFilterChange,
  onClickAlertItem,
  onUpdateReplayPlugins,
}: ReplayConsoleContentProps) {
  const [pluginsPanelOpen, setPluginsPanelOpen] = useState<boolean>(false);
  const [pluginInputDrafts, setPluginInputDrafts] = useState<Record<string, string>>({});
  const market = replayState?.marketState ?? null;
  const replayPlugins = replayState?.replayPlugins ?? null;
  const availableDates = replayState?.availableDates ?? [];
  const totalSteps = replayState?.totalSteps ?? 0;
  const stepIndex = replayState?.stepIndex ?? 0;
  const maxStep = Math.max(0, totalSteps - 1);
  const currentTimeLabel = replayState?.currentTimeLabel ?? '--:--';
  const playing = Boolean(replayState?.playing);
  const params = replayState?.params ?? null;
  const alerts = replayState?.alerts ?? [];
  const totalDayAlertCount = replayState?.totalDayAlertCount ?? 0;
  const alertCounts = replayState?.alertCountBySymbol ?? {};

  const selectedSnapshot =
    selectedSymbol === MARKET_TOTAL_SYMBOL
      ? null
      : (market?.indices.find((i) => i.symbol === selectedSymbol) ??
          market?.watchlist.find((w) => w.symbol === selectedSymbol) ??
          null);

  const metrics =
    selectedSymbol === MARKET_TOTAL_SYMBOL
      ? market?.marketTotal.metrics ?? null
      : selectedSnapshot?.metrics ?? null;

  const displayName =
    selectedSymbol === MARKET_TOTAL_SYMBOL
      ? '沪深两市总成交额'
      : selectedSnapshot?.name ?? selectedSymbol;

  const currentTurnover =
    selectedSymbol === MARKET_TOTAL_SYMBOL
      ? market?.marketTotal.cumTurnover ?? null
      : (resolveSymbolTurnover(selectedSnapshot) ??
          (stepIndex === 0 ? selectedSnapshot?.auctionTurnover ?? null : null));

  const currentPrice = selectedSnapshot ? resolveSymbolPrice(selectedSnapshot) : null;
  const currentChangePct = selectedSnapshot ? resolveSymbolChangePct(selectedSnapshot) : null;
  const auctionTurnover =
    selectedSymbol === MARKET_TOTAL_SYMBOL
      ? market?.marketTotal.auctionTurnover ?? null
      : selectedSnapshot?.auctionTurnover ?? null;

  const targetDegraded =
    selectedSymbol === MARKET_TOTAL_SYMBOL
      ? Boolean(market?.marketTotal.degraded)
      : Boolean(selectedSnapshot?.degraded);
  const targetDegradedReason =
    selectedSymbol === MARKET_TOTAL_SYMBOL
      ? market?.marketTotal.degradedReason ?? null
      : selectedSnapshot?.degradedReason ?? null;

  const volBadge = formatVolumeState(metrics?.volumeState);
  const activeBaselineMeta =
    selectedSymbol === MARKET_TOTAL_SYMBOL
      ? market?.marketTotal.baselineMeta ?? null
      : selectedSnapshot?.baselineMeta ?? null;
  const baselineCopy = formatBaselineCopy(activeBaselineMeta);
  const flashBaselineTag = extractAlertBaselineTag(flashAlert?.message);
  const symbolStatusBadge =
    selectedSymbol === MARKET_TOTAL_SYMBOL
      ? null
      : resolveSymbolStatusBadge(selectedSnapshot, { stale: Boolean(market?.status.stale) });
  const pulseClass = flashAlert
    ? flashAlert.eventType === 'PLUGIN_SIGNAL'
      ? flashAlert.pluginMeta?.tone === 'down'
        ? 'replay-pulse-shrink'
        : flashAlert.pluginMeta?.tone === 'up'
          ? 'replay-pulse-surge'
          : 'pulse-plugin-neutral'
      : flashAlert.direction === 'SURGE'
        ? 'replay-pulse-surge'
        : 'replay-pulse-shrink'
    : '';

  const filteredAlerts = useMemo(() => {
    return alerts.filter((ev) => {
      if (alertSymbolFilter === 'SELECTED' && ev.symbol !== selectedSymbol) return false;
      if (alertDirectionFilter === 'PLUGIN') {
        return ev.eventType === 'PLUGIN_SIGNAL';
      }
      if (alertDirectionFilter !== 'ALL' && ev.direction !== alertDirectionFilter) return false;
      return true;
    });
  }, [alerts, alertSymbolFilter, alertDirectionFilter, selectedSymbol]);

  const currentDateInfo = availableDates.find((d) => d.tradeDate === replayState?.tradeDate) ?? null;

  return (
    <div className="replay-console-root">
      {/* 顶部控制台栏：日期切换 + 状态标识 + 独立静音开关 + 调参抽屉开关 */}
      <section className={`panel-card compact-card replay-toolbar-card ${pulseClass}`}>
        <div className="replay-toolbar">
          <div className="replay-toolbar-left">
            <label className="replay-date-label">
              <span>回放交易日</span>
              <select
                className="text-input replay-date-select"
                value={replayState?.tradeDate ?? ''}
                disabled={availableDates.length === 0 || busy}
                onChange={(e) => {
                  if (e.target.value) {
                    onSelectDate(e.target.value);
                  }
                }}
              >
                {availableDates.length === 0 ? (
                  <option value="">暂无已录制交易日</option>
                ) : (
                  availableDates.map((d) => {
                    const isAvgMode = params?.baselineMode === 'avg_5d';
                    const isLoadedDate = d.tradeDate === replayState?.tradeDate;
                    const loadedMtMeta = isLoadedDate ? market?.marketTotal.baselineMeta : null;
                    const dateSuffix =
                      isAvgMode && loadedMtMeta?.effectiveMode === 'avg_5d'
                        ? ` (${formatBaselineCopy(loadedMtMeta).comparisonLabel})`
                        : d.hasPrevBaseline && d.prevTradeDate
                          ? ` (基线 ${d.prevTradeDate})`
                          : isAvgMode
                            ? ' (无昨日基线)'
                            : ' (无昨日基线 · 降级)';
                    return (
                      <option key={d.tradeDate} value={d.tradeDate}>
                        {d.tradeDate}
                        {dateSuffix}
                      </option>
                    );
                  })
                )}
              </select>
            </label>
            <button
              type="button"
              className="btn btn-sm"
              title="刷新本地已录制交易日列表与当前日期数据"
              disabled={busy}
              onClick={onRefreshDates}
            >
              刷新日期
            </button>
            {replayState?.tradeDate && (
              <span className={`badge ${playing ? 'badge-up' : 'badge-flat'}`}>
                {playing ? `播放中 ${replayState.speed}x` : '已暂停'} · {currentTimeLabel} (
                {stepIndex}/{maxStep})
              </span>
            )}
            {currentDateInfo &&
              !currentDateInfo.hasPrevBaseline &&
              market?.marketTotal.baselineMeta?.effectiveMode !== 'avg_5d' && (
                <span
                  className="badge badge-warn"
                  title="该交易日缺少上一交易日完整录制基线，同比与斜率指标按降级处理且绝不补零"
                >
                  无昨日基线
                </span>
              )}
          </div>

          <div className="replay-toolbar-right">
            <button
              type="button"
              className={`btn btn-sm ${replayMuted ? '' : 'btn-accent'}`}
              title={
                replayMuted
                  ? '回放提示音当前静音；开启后仅在动态播放推进触发告警时发声'
                  : '点击静音回放提示音'
              }
              onClick={onToggleMuted}
            >
              {replayMuted ? '🔇 回放静音' : '🔊 回放发声'}
            </button>
            <button
              type="button"
              className={`btn btn-sm ${paramsOpen || replayState?.isCustomParams ? 'btn-accent' : ''}`}
              onClick={onToggleParamsOpen}
            >
              参数调优
              {replayState?.isCustomParams ? ' · 已自定义' : ''}
            </button>
          </div>
        </div>

        {flashAlert && (
          <div
            className={`replay-flash-banner ${
              flashAlert.eventType === 'PLUGIN_SIGNAL'
                ? flashAlert.pluginMeta?.tone === 'down'
                  ? 'threshold-down'
                  : flashAlert.pluginMeta?.tone === 'up'
                    ? 'threshold-up'
                    : 'plugin-neutral'
                : flashAlert.direction === 'SURGE'
                  ? 'surge'
                  : 'shrink'
            }`}
          >
            {flashAlert.eventType === 'PLUGIN_SIGNAL' ? (
              <span>
                <strong>{flashAlert.name}</strong> (
                {flashAlert.minuteIndex === -1 ? '09:25' : formatClockTime(flashAlert.createdAt)} ·{' '}
                [{flashAlert.pluginMeta?.pluginName ?? '插件'}]{' '}
                {flashAlert.pluginMeta?.tag ?? '插件信号'}) {flashAlert.message}
              </span>
            ) : (
              <span>
                <strong>{flashAlert.name}</strong> ({formatClockTime(flashAlert.createdAt)} ·{' '}
                {flashAlert.direction === 'SURGE' ? '急放量' : '急缩量'}
                {flashBaselineTag ? ` · ${flashBaselineTag}` : ''})
                {typeof flashAlert.windowMultiple === 'number' &&
                typeof flashAlert.slope === 'number'
                  ? ` ${flashAlert.windowMultiple.toFixed(2)}x · 斜率 ${formatSignedPct(flashAlert.slope, 2)}/分`
                  : ` ${flashAlert.message}`}
              </span>
            )}
          </div>
        )}

        {replayState?.error && (
          <div className="replay-error-banner">
            <span className="badge badge-warn">暂无可用回放数据</span>
            <span>{replayState.error}</span>
          </div>
        )}
      </section>

      {/* 可折叠独立临时参数调优区 */}
      {paramsOpen && params && paramDraft && (
        <section className="panel-card compact-card replay-params-card">
          <div className="replay-params-head">
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <strong style={{ fontSize: '12px' }}>回放独立告警参数</strong>
              <span className="badge badge-muted">
                {replayState?.isCustomParams ? '当前使用回放临时参数（未改动实盘）' : '当前继承实盘配置'}
              </span>
              {applyTip && <span className="tone-up" style={{ fontSize: '11px' }}>{applyTip}</span>}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn-sm"
                disabled={busy}
                onClick={onCommitParamDraft}
              >
                重新推演
              </button>
              <button
                type="button"
                className="btn btn-sm"
                disabled={busy || !replayState?.isCustomParams}
                onClick={onResetParams}
              >
                重置为实盘配置
              </button>
              <button
                type="button"
                className="btn btn-sm btn-accent"
                disabled={busy}
                onClick={onApplyParamsToLive}
              >
                应用为实盘配置
              </button>
            </div>
          </div>

          <div className="replay-params-grid">
            <div className="inline-num">
              <span>对比基线</span>
              <div className="segmented-group" role="radiogroup" aria-label="回放对比基线">
                {ALLOWED_BASELINE_MODES.map((modeOpt: BaselineMode) => (
                  <button
                    key={modeOpt}
                    type="button"
                    role="radio"
                    aria-checked={params.baselineMode === modeOpt}
                    className={`seg-btn ${params.baselineMode === modeOpt ? 'active' : ''}`}
                    onClick={() => onPatchParams({ baselineMode: modeOpt })}
                  >
                    {modeOpt === 'prev_day' ? '上一交易日' : '近 5 日同期均值'}
                  </button>
                ))}
              </div>
            </div>

            <label className="inline-check">
              <input
                type="checkbox"
                checked={params.alertsEnabled}
                onChange={(e) => onPatchParams({ alertsEnabled: e.target.checked })}
              />
              <span>开启急缩放推演</span>
            </label>

            <div className="inline-num">
              <span>斜率窗口</span>
              <div className="segmented-group">
                {ALLOWED_SLOPE_WINDOWS.map((winOpt: SlopeWindowOption) => (
                  <button
                    key={winOpt}
                    type="button"
                    className={`seg-btn ${params.slopeWindow === winOpt ? 'active' : ''}`}
                    onClick={() => onPatchParams({ slopeWindow: winOpt })}
                  >
                    {winOpt}m
                  </button>
                ))}
              </div>
            </div>

            <div className="inline-num">
              <span>触发模式</span>
              <div className="segmented-group">
                {(['AND', 'OR'] as const).map((mode: AlertMatchModeType) => (
                  <button
                    key={mode}
                    type="button"
                    className={`seg-btn ${params.matchMode === mode ? 'active' : ''}`}
                    onClick={() => onPatchParams({ matchMode: mode })}
                  >
                    {mode === 'AND' ? '且' : '或'}
                  </button>
                ))}
              </div>
            </div>

            <label className="inline-num">
              <span>放量 ≥</span>
              <input
                type="text"
                inputMode="decimal"
                className="num-input"
                value={paramDraft.expandThresholdPct}
                onChange={(e) => onParamFieldChange('expandThresholdPct', e.target.value)}
                onBlur={onCommitParamDraft}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') onCommitParamDraft();
                }}
              />
              <span>%</span>
            </label>

            <label className="inline-num">
              <span>缩量 ≤</span>
              <input
                type="text"
                inputMode="decimal"
                className="num-input"
                value={paramDraft.shrinkThresholdPct}
                onChange={(e) => onParamFieldChange('shrinkThresholdPct', e.target.value)}
                onBlur={onCommitParamDraft}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') onCommitParamDraft();
                }}
              />
              <span>%</span>
            </label>

            <label className="inline-num">
              <span>急放斜率 ≥</span>
              <input
                type="text"
                inputMode="decimal"
                className="num-input"
                value={paramDraft.surgeSlopeThreshold}
                onChange={(e) => onParamFieldChange('surgeSlopeThreshold', e.target.value)}
                onBlur={onCommitParamDraft}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') onCommitParamDraft();
                }}
              />
              <span>%/分</span>
            </label>

            <label className="inline-num">
              <span>急放倍数 ≥</span>
              <input
                type="text"
                inputMode="decimal"
                className="num-input"
                value={paramDraft.surgeMultipleThreshold}
                onChange={(e) => onParamFieldChange('surgeMultipleThreshold', e.target.value)}
                onBlur={onCommitParamDraft}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') onCommitParamDraft();
                }}
              />
              <span>x</span>
            </label>

            <label className="inline-num">
              <span>急缩斜率 ≤</span>
              <input
                type="text"
                inputMode="decimal"
                className="num-input"
                value={paramDraft.shrinkSlopeThreshold}
                onChange={(e) => onParamFieldChange('shrinkSlopeThreshold', e.target.value)}
                onBlur={onCommitParamDraft}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') onCommitParamDraft();
                }}
              />
              <span>%/分</span>
            </label>

            <label className="inline-num">
              <span>急缩倍数 ≤</span>
              <input
                type="text"
                inputMode="decimal"
                className="num-input"
                value={paramDraft.shrinkMultipleThreshold}
                onChange={(e) => onParamFieldChange('shrinkMultipleThreshold', e.target.value)}
                onBlur={onCommitParamDraft}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') onCommitParamDraft();
                }}
              />
              <span>x</span>
            </label>

            <label className="inline-num">
              <span>冷却</span>
              <input
                type="text"
                inputMode="numeric"
                className="num-input"
                value={paramDraft.cooldownMinutes}
                onChange={(e) => onParamFieldChange('cooldownMinutes', e.target.value)}
                onBlur={onCommitParamDraft}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') onCommitParamDraft();
                }}
              />
              <span>分</span>
            </label>
          </div>
        </section>
      )}

      {/* 标的切换胶囊（附带截至当前已触发回放告警计数） */}
      {market && (
        <div className="symbol-pills">
          <button
            type="button"
            className={`pill-btn ${selectedSymbol === MARKET_TOTAL_SYMBOL ? 'active' : ''}`}
            onClick={() => onSelectSymbol(MARKET_TOTAL_SYMBOL)}
          >
            沪深两市
            {(alertCounts[MARKET_TOTAL_SYMBOL] ?? 0) > 0 && (
              <span className="pill-alert-count">{alertCounts[MARKET_TOTAL_SYMBOL]}</span>
            )}
          </button>
          {market.indices.map((idx) => (
            <button
              key={idx.symbol}
              type="button"
              className={`pill-btn ${selectedSymbol === idx.symbol ? 'active' : ''}`}
              onClick={() => onSelectSymbol(idx.symbol)}
            >
              {idx.name} ({idx.scope ?? '指数'})
              {(alertCounts[idx.symbol] ?? 0) > 0 && (
                <span className="pill-alert-count">{alertCounts[idx.symbol]}</span>
              )}
            </button>
          ))}
          {market.watchlist.map((stock) => (
            <button
              key={stock.symbol}
              type="button"
              className={`pill-btn pill-stock ${selectedSymbol === stock.symbol ? 'active' : ''}`}
              onClick={() => onSelectSymbol(stock.symbol)}
            >
              {stock.name}
              {(alertCounts[stock.symbol] ?? 0) > 0 && (
                <span className="pill-alert-count">{alertCounts[stock.symbol]}</span>
              )}
            </button>
          ))}
        </div>
      )}

      {/* 播控条：从头播放 / 单步 / 播放暂停 / 倍速 / 时间轴进度条 Seek */}
      {market && (
        <section className="panel-card compact-card replay-transport-card">
          <div className="replay-transport-controls">
            <div className="replay-transport-buttons">
              <button
                type="button"
                className="btn btn-sm"
                title="从 09:25 从头动态播放"
                disabled={busy || totalSteps === 0}
                onClick={(e) => {
                  e.currentTarget.blur();
                  onRestart();
                }}
              >
                ⏮ 从头播放
              </button>
              <button
                type="button"
                className="btn btn-sm"
                title="后退 1 分钟（←）"
                disabled={busy || stepIndex <= 0}
                onClick={(e) => {
                  e.currentTarget.blur();
                  onStep(-1);
                }}
              >
                ◀ -1m
              </button>
              <button
                type="button"
                className="btn btn-sm btn-accent"
                title={playing ? '暂停（Space）' : '播放（Space）'}
                disabled={busy || totalSteps === 0}
                onClick={(e) => {
                  e.currentTarget.blur();
                  onTogglePlay();
                }}
              >
                {playing ? '⏸ 暂停' : stepIndex >= maxStep ? '▶ 重播' : '▶ 播放'}
              </button>
              <button
                type="button"
                className="btn btn-sm"
                title="前进 1 分钟（→）"
                disabled={busy || stepIndex >= maxStep}
                onClick={(e) => {
                  e.currentTarget.blur();
                  onStep(1);
                }}
              >
                ▶ +1m
              </button>
              <button
                type="button"
                className="btn btn-sm"
                title="跳至 15:00 全天收盘"
                disabled={busy || stepIndex >= maxStep}
                onClick={(e) => {
                  e.currentTarget.blur();
                  onSeek(maxStep);
                }}
              >
                ⏭ 15:00
              </button>
            </div>

            <div className="replay-speed-group">
              <span className="replay-speed-label">倍速</span>
              <div className="segmented-group">
                {REPLAY_SPEED_MULTIPLIERS.map((spd) => (
                  <button
                    key={spd}
                    type="button"
                    className={`seg-btn ${replayState?.speed === spd ? 'active' : ''}`}
                    onClick={(e) => {
                      e.currentTarget.blur();
                      onSetSpeed(spd);
                    }}
                  >
                    {spd}x
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="replay-timeline-wrap">
            <input
              type="range"
              aria-label="回放时间轴"
              className="replay-timeline-slider"
              min={0}
              max={maxStep}
              value={stepIndex}
              disabled={totalSteps === 0}
              onChange={(e) => onSeek(Number(e.target.value))}
            />
            <div className="replay-timeline-ticks">
              <span>09:25</span>
              <span>10:30</span>
              <span>11:30 / 13:00</span>
              <span>14:00</span>
              <span>15:00</span>
            </div>
          </div>
        </section>
      )}

      {/* 当前选中标的指标卡 */}
      {market && (
        <section className="panel-card compact-card">
          <div className="detail-symbol-head">
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <strong style={{ fontSize: '14px' }}>{displayName}</strong>
              <span className="muted-mono">{selectedSymbol}</span>
              {selectedSnapshot?.scope && (
                <span className="scope-tag">{selectedSnapshot.scope}</span>
              )}
              {currentPrice !== null && (
                <span style={{ fontSize: '13px', fontWeight: 600 }}>
                  {formatPrice(currentPrice, selectedSymbol)}{' '}
                  <span className={getSignedToneClass(currentChangePct)}>
                    {formatSignedPct(currentChangePct, 2)}
                  </span>
                </span>
              )}
              {(replayPlugins?.badgesBySymbol?.[selectedSymbol] ?? [])
                .slice(0, PLUGIN_GLOBAL_MAX_BADGES_PER_SYMBOL)
                .map((pb, idx) => {
                  const toneClass: Record<PluginSemanticTone, string> = {
                    up: 'badge-up',
                    down: 'badge-down',
                    warn: 'badge-warn',
                    accent: 'badge-unread',
                    neutral: 'badge-flat',
                  };
                  return (
                    <span
                      key={`${pb.pluginId}-${idx}`}
                      className={`badge badge-compact ${toneClass[pb.tone]}`}
                      title={`[${pb.pluginName}] ${pb.tooltip ?? pb.text}`}
                    >
                      {pb.text}
                    </span>
                  );
                })}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              {baselineCopy.badgeLabel && (
                <span
                  className={`badge ${baselineCopy.isFallback ? 'badge-warn' : 'badge-flat'}`}
                  title={
                    baselineCopy.isMultiDay && activeBaselineMeta?.sampleDates.length
                      ? `均值样本日：${activeBaselineMeta.sampleDates.join(' / ')}`
                      : '本地完整历史日不足 2 日，自动回退上一交易日基线'
                  }
                >
                  {baselineCopy.badgeLabel}
                </span>
              )}
              {symbolStatusBadge ? (
                <span
                  className={`badge ${symbolStatusBadge.badgeClass}`}
                  title={symbolStatusBadge.title}
                >
                  {symbolStatusBadge.label}
                </span>
              ) : (
                <>
                  {targetDegraded && (
                    <span className="badge badge-warn" title={targetDegradedReason ?? ''}>
                      降级
                    </span>
                  )}
                  <span className={`badge badge-${volBadge.tone}`}>{volBadge.label}</span>
                </>
              )}
            </div>
          </div>

          <div className="metric-grid">
            <div className="metric-item">
              <div className="metric-label">回放累计成交额 ({currentTimeLabel})</div>
              <div className="metric-value">
                {currentTurnover !== null ? formatTurnover(currentTurnover) : '降级/无数据'}
              </div>
            </div>
            <div className="metric-item">
              <div className="metric-label">{baselineCopy.replayComparisonLabel}</div>
              <div className={`metric-value ${getSignedToneClass(metrics?.cumRatioPct)}`}>
                {metrics?.cumRatioPct !== null && metrics?.cumRatioPct !== undefined
                  ? `${formatSignedPct(metrics.cumRatioPct, 1)} / ${formatSignedTurnover(metrics.cumDiff)}`
                  : '—'}
              </div>
            </div>
            <div className="metric-item">
              <div className="metric-label">
                滚动 {metrics?.slopeWindow ?? params?.slopeWindow ?? 5}m 斜率 / 倍数
              </div>
              <div className="metric-value">
                {metrics?.slope !== null && metrics?.slope !== undefined
                  ? `${formatSignedPct(metrics.slope, 2)}/分`
                  : '—'}{' '}
                ·{' '}
                {metrics?.windowMultiple !== null && metrics?.windowMultiple !== undefined
                  ? `${metrics.windowMultiple.toFixed(2)}x`
                  : '—'}
              </div>
            </div>
            <div className="metric-item">
              <div className="metric-label">预测全天 / 09:25 竞价</div>
              <div className="metric-value" style={{ fontSize: '14px' }}>
                {formatTurnover(metrics?.predictedFullDayTurnover)} /{' '}
                <span style={{ color: 'var(--text-secondary)', fontWeight: 500 }}>
                  {formatTurnover(auctionTurnover)}
                </span>
              </div>
            </div>
          </div>
        </section>
      )}

      {/* 可折叠「插件回放」面板（分钟级近似回测 + 临时非敏感调参 + 触发统计） */}
      {replayPlugins &&
        (replayPlugins.availablePlugins.length > 0 || replayPlugins.error) && (
          <section className="panel-card compact-card">
            <div className="panel-title" style={{ marginBottom: pluginsPanelOpen ? '8px' : 0 }}>
              <span style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <strong>插件回放</strong>
                <span className="badge badge-compact badge-flat">
                  已选 {replayPlugins.enabledPluginIds.length} / {replayPlugins.availablePlugins.length}
                </span>
                {replayPlugins.isCustomConfig && (
                  <span className="badge badge-compact badge-warn">已调参（可应用到实盘）</span>
                )}
              </span>
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                {replayPlugins.isCustomConfig && onUpdateReplayPlugins && (
                  <>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={busy}
                      onClick={() => {
                        setPluginInputDrafts({});
                        onUpdateReplayPlugins({ resetConfigOverrides: true });
                      }}
                    >
                      重置插件参数
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-accent"
                      disabled={busy}
                      onClick={onApplyParamsToLive}
                    >
                      应用插件参数到实盘
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setPluginsPanelOpen((v) => !v)}
                >
                  {pluginsPanelOpen ? '收起插件回放 ▲' : '展开插件回放 ▼'}
                </button>
              </div>
            </div>

            {replayPlugins.error && (
              <div className="hud-conflict-banner" style={{ marginTop: '6px', cursor: 'default' }}>
                插件回放异常（基础 241 帧回放已自动降级照常运行）：{replayPlugins.error}
              </div>
            )}

            {pluginsPanelOpen && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                <div style={{ fontSize: '11px', color: 'var(--text-secondary)' }}>
                  提示：复盘回放为同一份 <code>evaluate</code> 代码的<strong>分钟级近似回测</strong>
                  （取每分钟收盘价，不执行 <code>onSchedule</code> / <code>onAlert</code> 且不注入密钥，严格防前视）。
                </div>
                {replayPlugins.availablePlugins.map((plugin) => {
                  const checked = replayPlugins.enabledPluginIds.includes(plugin.id);
                  const stat = replayPlugins.stats.find((s) => s.pluginId === plugin.id);
                  const currentCfg: PluginConfigValues =
                    replayPlugins.configOverrides[plugin.id] ?? plugin.defaultConfig;
                  const globalFields = (plugin.configSchema?.global ?? []).filter(
                    (f) => f.type !== 'secret'
                  );
                  const perSymbolFields = (plugin.configSchema?.perSymbol ?? []).filter(
                    (f) => f.type !== 'secret'
                  );
                  const currentSymbolCfg =
                    selectedSymbol !== MARKET_TOTAL_SYMBOL
                      ? (currentCfg.perSymbol[selectedSymbol] ?? {})
                      : {};

                  const togglePlugin = (nextChecked: boolean) => {
                    if (!onUpdateReplayPlugins) return;
                    const nextIds = nextChecked
                      ? Array.from(new Set([...replayPlugins.enabledPluginIds, plugin.id]))
                      : replayPlugins.enabledPluginIds.filter((id) => id !== plugin.id);
                    onUpdateReplayPlugins({ enabledPluginIds: nextIds });
                  };

                  const updateGlobalField = (key: string, value: number | boolean | string | null) => {
                    if (!onUpdateReplayPlugins) return;
                    onUpdateReplayPlugins({
                      configOverrides: {
                        [plugin.id]: {
                          global: { ...currentCfg.global, [key]: value },
                          perSymbol: currentCfg.perSymbol,
                        },
                      },
                    });
                  };

                  const updatePerSymbolField = (
                    sym: string,
                    key: string,
                    value: number | boolean | string | null
                  ) => {
                    if (!onUpdateReplayPlugins) return;
                    onUpdateReplayPlugins({
                      configOverrides: {
                        [plugin.id]: {
                          global: currentCfg.global,
                          perSymbol: {
                            ...currentCfg.perSymbol,
                            [sym]: {
                              ...(currentCfg.perSymbol[sym] ?? {}),
                              [key]: value,
                            },
                          },
                        },
                      },
                    });
                  };

                  const renderReplayField = (
                    field: (typeof globalFields)[number],
                    draftKey: string,
                    val: number | boolean | string | null | undefined,
                    onCommit: (nextVal: number | boolean | string | null) => void
                  ) => {
                    if (field.type === 'boolean') {
                      return (
                        <label
                          key={draftKey}
                          style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '11px' }}
                        >
                          <input
                            type="checkbox"
                            checked={Boolean(val)}
                            disabled={busy}
                            onChange={(e) => onCommit(e.target.checked)}
                          />
                          <span>{field.label}</span>
                        </label>
                      );
                    }
                    if (field.type === 'select') {
                      return (
                        <label
                          key={draftKey}
                          style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '11px' }}
                        >
                          <span>{field.label}</span>
                          <select
                            className="input-sm"
                            value={String(val ?? field.default)}
                            disabled={busy}
                            onChange={(e) => onCommit(e.target.value)}
                          >
                            {field.options.map((o) => (
                              <option key={o.value} value={o.value}>
                                {o.label}
                              </option>
                            ))}
                          </select>
                        </label>
                      );
                    }
                    if (field.type === 'number') {
                      const shown =
                        draftKey in pluginInputDrafts
                          ? pluginInputDrafts[draftKey]
                          : val === null || val === undefined
                            ? ''
                            : String(val);
                      const commitNumeric = () => {
                        const raw = (pluginInputDrafts[draftKey] ?? shown).trim();
                        setPluginInputDrafts((prev) => {
                          const next = { ...prev };
                          delete next[draftKey];
                          return next;
                        });
                        if (!raw) {
                          if (field.nullable) onCommit(null);
                          return;
                        }
                        const parsed = Number(raw);
                        if (Number.isFinite(parsed) && parsed !== val) {
                          onCommit(parsed);
                        }
                      };
                      return (
                        <label
                          key={draftKey}
                          style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '11px' }}
                        >
                          <span>{field.label}</span>
                          <input
                            type="text"
                            inputMode="decimal"
                            className="input-sm"
                            style={{ width: '76px' }}
                            value={shown}
                            placeholder={field.nullable ? '留空' : undefined}
                            onChange={(e) =>
                              setPluginInputDrafts((prev) => ({ ...prev, [draftKey]: e.target.value }))
                            }
                            onBlur={commitNumeric}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') commitNumeric();
                            }}
                          />
                        </label>
                      );
                    }
                    const shownText =
                      draftKey in pluginInputDrafts ? pluginInputDrafts[draftKey] : String(val ?? '');
                    const commitText = () => {
                      const nextText = pluginInputDrafts[draftKey] ?? shownText;
                      setPluginInputDrafts((prev) => {
                        const next = { ...prev };
                        delete next[draftKey];
                        return next;
                      });
                      if (nextText !== String(val ?? '')) {
                        onCommit(nextText);
                      }
                    };
                    return (
                      <label
                        key={draftKey}
                        style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '11px' }}
                      >
                        <span>{field.label}</span>
                        <input
                          type="text"
                          className="input-sm"
                          style={{ width: '120px' }}
                          value={shownText}
                          onChange={(e) =>
                            setPluginInputDrafts((prev) => ({ ...prev, [draftKey]: e.target.value }))
                          }
                          onBlur={commitText}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') commitText();
                          }}
                        />
                      </label>
                    );
                  };

                  return (
                    <div
                      key={plugin.id}
                      style={{
                        border: '1px solid var(--border-subtle)',
                        borderRadius: '6px',
                        padding: '8px 10px',
                        background: 'rgba(255,255,255,0.02)',
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          gap: '8px',
                          flexWrap: 'wrap',
                        }}
                      >
                        <label style={{ display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={busy}
                            onChange={(e) => togglePlugin(e.target.checked)}
                          />
                          <strong>{plugin.name}</strong>
                          <span className="muted-mono">v{plugin.version}</span>
                        </label>
                        {stat && (
                          <div style={{ display: 'flex', gap: '8px', fontSize: '11px', color: 'var(--text-secondary)' }}>
                            <span>触发 {stat.triggerCount} 次</span>
                            <span>均耗 {stat.avgEvalMs.toFixed(2)}ms</span>
                            {stat.error && <span className="tone-down">报错：{stat.error}</span>}
                          </div>
                        )}
                      </div>

                      {checked && globalFields.length > 0 && (
                        <div
                          style={{
                            display: 'flex',
                            flexWrap: 'wrap',
                            gap: '10px',
                            marginTop: '8px',
                            paddingTop: '8px',
                            borderTop: '1px dashed var(--border-subtle)',
                          }}
                        >
                          {globalFields.map((field) =>
                            renderReplayField(
                              field,
                              `${plugin.id}:global:${field.key}`,
                              currentCfg.global[field.key] ?? field.default,
                              (nextVal) => updateGlobalField(field.key, nextVal)
                            )
                          )}
                        </div>
                      )}

                      {checked &&
                        perSymbolFields.length > 0 &&
                        selectedSymbol !== MARKET_TOTAL_SYMBOL && (
                          <div
                            style={{
                              display: 'flex',
                              flexWrap: 'wrap',
                              alignItems: 'center',
                              gap: '10px',
                              marginTop: '8px',
                              paddingTop: '8px',
                              borderTop: '1px dashed var(--border-subtle)',
                            }}
                          >
                            <span style={{ fontSize: '11px', color: 'var(--text-secondary)' }}>
                              当前标的（{displayName}）：
                            </span>
                            {perSymbolFields.map((field) =>
                              renderReplayField(
                                field,
                                `${plugin.id}:sym:${selectedSymbol}:${field.key}`,
                                currentSymbolCfg[field.key] ?? field.default,
                                (nextVal) => updatePerSymbolField(selectedSymbol, field.key, nextVal)
                              )
                            )}
                          </div>
                        )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}

      {/* ECharts 双图联动（与实盘同源绘制，三角完全由回放推演告警驱动） */}
      {market && (
        <section className="panel-card chart-panel-card">
          <EnergyDualChart
            market={market}
            symbol={selectedSymbol}
            alerts={alerts}
            pluginOverlay={replayPlugins?.overlaysBySymbol?.[selectedSymbol] ?? null}
            slopeWindow={metrics?.slopeWindow ?? params?.slopeWindow ?? 5}
            expandThresholdPct={params?.expandThresholdPct}
            shrinkThresholdPct={params?.shrinkThresholdPct}
            uiZoomFactor={uiZoomFactor}
          />
          <div className="chart-meta-bar">
            <span>
              独立回放：{replayState?.tradeDate ?? '—'} vs{' '}
              {baselineCopy.isMultiDay
                ? `${baselineCopy.comparisonLabel}（${activeBaselineMeta?.sampleDates.join(' / ') ?? '—'}）`
                : baselineCopy.isFallback
                  ? `${baselineCopy.comparisonLabel}（${replayState?.prevTradeDate ?? '无'}）`
                  : `基线日：${replayState?.prevTradeDate ?? '无'}`}{' '}
              · 源：
              {market.status.activeIntradayProvider
                ? formatProviderLabel(
                    market.status.activeIntradayProvider,
                    market.status.customProviderDisplayName
                  )
                : '本地 SQLite'}{' '}
              · 当前推演时刻：
              {currentTimeLabel}
            </span>
            {market.status.degradedReasons.length > 0 && (
              <span className="tone-warn">降级：{market.status.degradedReasons.join('；')}</span>
            )}
          </div>
        </section>
      )}

      {/* 回放异动事件流（严格仅内存推演，点击直接定位到该标的与分钟） */}
      {market && (
        <section className="panel-card">
          <div className="panel-title">
            <span>
              回放急缩放事件流（截至 {currentTimeLabel} 共 {alerts.length} 条 · 全天共{' '}
              {totalDayAlertCount} 条，点击定位该分钟）
            </span>
            <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
              <div className="segmented-group">
                <button
                  type="button"
                  className={`seg-btn ${alertSymbolFilter === 'ALL' ? 'active' : ''}`}
                  onClick={() => onAlertSymbolFilterChange('ALL')}
                >
                  全部标的
                </button>
                <button
                  type="button"
                  className={`seg-btn ${alertSymbolFilter === 'SELECTED' ? 'active' : ''}`}
                  onClick={() => onAlertSymbolFilterChange('SELECTED')}
                >
                  仅当前标的
                </button>
              </div>
              <div className="segmented-group">
                <button
                  type="button"
                  className={`seg-btn ${alertDirectionFilter === 'ALL' ? 'active' : ''}`}
                  onClick={() => onAlertDirectionFilterChange('ALL')}
                >
                  全部
                </button>
                <button
                  type="button"
                  className={`seg-btn ${alertDirectionFilter === 'SURGE' ? 'active' : ''}`}
                  onClick={() => onAlertDirectionFilterChange('SURGE')}
                >
                  急放
                </button>
                <button
                  type="button"
                  className={`seg-btn ${alertDirectionFilter === 'SHRINK' ? 'active' : ''}`}
                  onClick={() => onAlertDirectionFilterChange('SHRINK')}
                >
                  急缩
                </button>
                <button
                  type="button"
                  className={`seg-btn ${alertDirectionFilter === 'PLUGIN' ? 'active' : ''}`}
                  onClick={() => onAlertDirectionFilterChange('PLUGIN')}
                >
                  插件
                </button>
              </div>
            </div>
          </div>

          {filteredAlerts.length === 0 ? (
            <div className="empty-state-box">
              {totalDayAlertCount === 0
                ? '当前回放参数下该交易日未触发急放/急缩告警；可展开上方「参数调优」调整斜率或倍数阈值后重新推演。'
                : `截至当前时刻（${currentTimeLabel}）暂无符合筛选条件的告警（全天共 ${totalDayAlertCount} 条），可点击「▶ 播放」或拖动时间轴查看。`}
            </div>
          ) : (
            <div className="alert-list replay-alert-list">
              {filteredAlerts.map((ev) => {
                if (ev.eventType === 'PLUGIN_SIGNAL') {
                  const pMeta = ev.pluginMeta;
                  const tone = pMeta?.tone ?? 'neutral';
                  const rowCls =
                    tone === 'up' ? 'threshold-up' : tone === 'down' ? 'threshold-down' : '';
                  const badgeCls =
                    tone === 'up' ? 'badge-up' : tone === 'down' ? 'badge-down' : 'badge-flat';
                  return (
                    <div
                      key={ev.id}
                      className={`alert-row clickable ${rowCls}`}
                      title={`点击定位到 ${ev.name} 的该插件信号分钟`}
                      onClick={() => onClickAlertItem(ev)}
                    >
                      <div className="alert-row-head">
                        <span className="alert-row-title">
                          <strong>{ev.name}</strong>{' '}
                          <span className="muted-mono">{ev.symbol}</span> ·{' '}
                          <span className={`badge ${badgeCls}`}>{pMeta?.tag ?? '插件信号'}</span>{' '}
                          <span className="badge badge-compact badge-muted">
                            [{pMeta?.pluginName ?? '插件'}]
                          </span>
                        </span>
                        <span className="alert-row-meta">
                          {ev.tradeDate} {ev.minuteIndex === -1 ? '09:25' : formatClockTime(ev.createdAt)}
                        </span>
                      </div>
                      <div className="alert-row-message">{ev.message}</div>
                    </div>
                  );
                }

                const isSurge = ev.direction === 'SURGE';
                const evBaselineTag = extractAlertBaselineTag(ev.message);
                return (
                  <div
                    key={ev.id}
                    className={`alert-row clickable ${isSurge ? 'surge' : 'shrink'}`}
                    title={`点击定位到 ${ev.name} 的该异动分钟`}
                    onClick={() => onClickAlertItem(ev)}
                  >
                    <div className="alert-row-head">
                      <span className="alert-row-title">
                        <strong>{ev.name}</strong>{' '}
                        <span className="muted-mono">{ev.symbol}</span> ·{' '}
                        <span className={`badge ${isSurge ? 'badge-up' : 'badge-down'}`}>
                          {isSurge ? '急放量' : '急缩量'}
                        </span>
                        {evBaselineTag && (
                          <>
                            {' '}
                            <span
                              className={`badge badge-compact ${evBaselineTag.startsWith('基线回退') ? 'badge-warn' : 'badge-flat'}`}
                            >
                              {evBaselineTag}
                            </span>
                          </>
                        )}
                      </span>
                      <span className="alert-row-meta">
                        {ev.tradeDate} {formatClockTime(ev.createdAt)}
                        {typeof ev.slope === 'number' && typeof ev.windowMultiple === 'number'
                          ? ` · 斜率 ${formatSignedPct(ev.slope, 2)}/分 · 倍数 ${ev.windowMultiple.toFixed(2)}x`
                          : ''}
                      </span>
                    </div>
                    <div className="alert-row-message">{ev.message}</div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}
    </div>
  );
}

export interface ReplayLaunchRequest {
  symbol?: string;
  tradeDate?: string | null;
  seq: number;
}

export interface ReplayConsolePanelProps {
  monitorConfig: MonitorConfig | null;
  uiZoomFactor?: number;
  launchRequest: ReplayLaunchRequest | null;
  onLaunchRequestConsumed?: (seq: number) => void;
  onMonitorConfigApplied: (next: MonitorConfig) => void;
}

export function ReplayConsolePanel({
  monitorConfig,
  uiZoomFactor,
  launchRequest,
  onLaunchRequestConsumed,
  onMonitorConfigApplied,
}: ReplayConsolePanelProps) {
  const [replayState, setReplayState] = useState<ReplaySessionState | null>(null);
  const [selectedSymbol, setSelectedSymbol] = useState<string>(
    launchRequest?.symbol || MARKET_TOTAL_SYMBOL
  );
  const [replayMuted, setReplayMuted] = useState<boolean>(true);
  const [paramsOpen, setParamsOpen] = useState<boolean>(false);
  const [paramDraft, setParamDraft] = useState<NumericParamDraftStrings | null>(null);
  const [flashAlert, setFlashAlert] = useState<AlertDispatchPayload | null>(null);
  const [applyTip, setApplyTip] = useState<string | null>(null);
  const [busy, setBusy] = useState<boolean>(false);
  const [alertSymbolFilter, setAlertSymbolFilter] = useState<'ALL' | 'SELECTED'>('ALL');
  const [alertDirectionFilter, setAlertDirectionFilter] = useState<
    'ALL' | AlertDirection | 'PLUGIN'
  >('ALL');

  const selectedSymbolRef = useRef(selectedSymbol);
  const replayMutedRef = useRef(replayMuted);
  const playingRef = useRef(false);
  const handledLaunchSeqRef = useRef<number>(-1);
  const lastSyncedParamsRef = useRef<ReplayMonitorParams | null>(null);
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const applyTipTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  selectedSymbolRef.current = selectedSymbol;
  replayMutedRef.current = replayMuted;

  const clearFlash = useCallback(() => {
    if (flashTimerRef.current) {
      clearTimeout(flashTimerRef.current);
      flashTimerRef.current = null;
    }
    setFlashAlert(null);
  }, []);

  const applyIncomingState = useCallback(
    (next: ReplaySessionState, forceSyncDraft?: boolean) => {
      playingRef.current = next.playing;
      setReplayState(next);
      if (shouldSyncReplayParamDraft(lastSyncedParamsRef.current, next.params, forceSyncDraft)) {
        lastSyncedParamsRef.current = next.params;
        setParamDraft(toParamDraftStrings(next.params));
      }

      if (next.triggerReason !== 'play') {
        clearFlash();
        return;
      }

      const soundTarget = resolveReplaySoundTarget(
        next,
        selectedSymbolRef.current,
        replayMutedRef.current
      );
      if (soundTarget) {
        void playAlertSound(soundTarget, false);
      }

      if (next.newlyTriggeredAlerts.length > 0) {
        const chosen =
          next.newlyTriggeredAlerts.find((ev) => ev.symbol === selectedSymbolRef.current) ??
          next.newlyTriggeredAlerts[0];
        if (flashTimerRef.current) {
          clearTimeout(flashTimerRef.current);
        }
        setFlashAlert(chosen);
        flashTimerRef.current = setTimeout(() => {
          setFlashAlert(null);
          flashTimerRef.current = null;
        }, 2500);
      }
    },
    [clearFlash]
  );

  // 订阅独立回放状态推送；组件卸载（切换离开复盘页签）时若正在播放则自动暂停
  useEffect(() => {
    const unsub = window.api.onReplayStateUpdated((next) => {
      applyIncomingState(next);
    });
    return () => {
      unsub();
      if (playingRef.current) {
        void window.api.pauseReplay().catch(() => {});
      }
      if (flashTimerRef.current) {
        clearTimeout(flashTimerRef.current);
      }
      if (applyTipTimerRef.current) {
        clearTimeout(applyTipTimerRef.current);
      }
    };
  }, [applyIncomingState]);

  // 首次挂载或响应来自「分时能量」盘后引导跳转的标的/日期请求
  useEffect(() => {
    let cancelled = false;

    const bootstrap = async () => {
      setBusy(true);
      try {
        const current = await window.api.getReplayState();
        if (cancelled) return;

        const action = resolveReplayLaunchBehavior(
          current,
          launchRequest,
          handledLaunchSeqRef.current
        );
        if (action.consumedSeq !== undefined) {
          handledLaunchSeqRef.current = action.consumedSeq;
          onLaunchRequestConsumed?.(action.consumedSeq);
        }
        if (action.symbol) {
          setSelectedSymbol(action.symbol);
        }

        if (action.mode === 'load_date') {
          const loaded = await window.api.loadReplayDate(action.tradeDate);
          if (!cancelled) applyIncomingState(loaded, true);
          return;
        }
        if (action.mode === 'use_current') {
          applyIncomingState(current, true);
          return;
        }

        const loaded = await window.api.loadReplayDate();
        if (!cancelled) applyIncomingState(loaded, true);
      } catch {
        // IPC 异常时保持静默降级，避免未捕获 Promise 拒绝
      } finally {
        if (!cancelled) setBusy(false);
      }
    };

    void bootstrap();

    return () => {
      cancelled = true;
    };
  }, [applyIncomingState, launchRequest, onLaunchRequestConsumed]);

  // 当前所选标的被配置/自选列表移除时安全回退至沪深两市
  useEffect(() => {
    const market = replayState?.marketState;
    if (!market || selectedSymbol === MARKET_TOTAL_SYMBOL) return;
    const exists =
      market.indices.some((i) => i.symbol === selectedSymbol) ||
      market.watchlist.some((w) => w.symbol === selectedSymbol);
    if (!exists) {
      setSelectedSymbol(MARKET_TOTAL_SYMBOL);
    }
  }, [replayState?.marketState, selectedSymbol]);

  // 键盘播控捷径（Space 播放/暂停，← / → 单步前后退）
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const action = resolveReplayKeyboardAction({
        key: e.key,
        code: e.code,
        targetTag: target?.tagName,
        isContentEditable: target?.isContentEditable,
      });
      if (!action) return;

      e.preventDefault();
      if (action === 'toggle_play') {
        if (playingRef.current) {
          void window.api
            .pauseReplay()
            .then((s) => applyIncomingState(s, false))
            .catch(() => {});
        } else {
          void window.api
            .playReplay()
            .then((s) => applyIncomingState(s, false))
            .catch(() => {});
        }
      } else if (action === 'step_back') {
        void window.api
          .stepReplay(-1)
          .then((s) => applyIncomingState(s, false))
          .catch(() => {});
      } else if (action === 'step_forward') {
        void window.api
          .stepReplay(1)
          .then((s) => applyIncomingState(s, false))
          .catch(() => {});
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [applyIncomingState]);

  const buildNumericPatchFromDraft = useCallback((): Partial<ReplayMonitorParams> => {
    const base = replayState?.params;
    if (!base || !paramDraft) return {};
    return {
      expandThresholdPct: parseFiniteOrFallback(
        paramDraft.expandThresholdPct,
        base.expandThresholdPct
      ),
      shrinkThresholdPct: parseFiniteOrFallback(
        paramDraft.shrinkThresholdPct,
        base.shrinkThresholdPct
      ),
      surgeSlopeThreshold: parseFiniteOrFallback(
        paramDraft.surgeSlopeThreshold,
        base.surgeSlopeThreshold
      ),
      surgeMultipleThreshold: parseFiniteOrFallback(
        paramDraft.surgeMultipleThreshold,
        base.surgeMultipleThreshold
      ),
      shrinkSlopeThreshold: parseFiniteOrFallback(
        paramDraft.shrinkSlopeThreshold,
        base.shrinkSlopeThreshold
      ),
      shrinkMultipleThreshold: parseFiniteOrFallback(
        paramDraft.shrinkMultipleThreshold,
        base.shrinkMultipleThreshold
      ),
      cooldownMinutes: parseFiniteOrFallback(paramDraft.cooldownMinutes, base.cooldownMinutes),
    };
  }, [paramDraft, replayState?.params]);

  const handleSelectDate = (tradeDate: string) => {
    setBusy(true);
    void window.api
      .loadReplayDate(tradeDate)
      .then((next) => applyIncomingState(next, true))
      .catch(() => {})
      .finally(() => setBusy(false));
  };

  const handleRefreshDates = async () => {
    setBusy(true);
    try {
      const dates = await window.api.getReplayAvailableDates();
      const curDate = replayState?.tradeDate;
      const keepCurrent = Boolean(curDate && dates.some((d) => d.tradeDate === curDate));
      const next = await window.api.loadReplayDate(keepCurrent ? curDate : undefined);
      applyIncomingState(next, true);
    } catch {
      // 忽略异常防止崩溃
    } finally {
      setBusy(false);
    }
  };

  const handlePatchParams = (patch: Partial<ReplayMonitorParams>) => {
    const merged: Partial<ReplayMonitorParams> = {
      ...buildNumericPatchFromDraft(),
      ...patch,
    };
    void window.api
      .updateReplayParams(merged)
      .then((next) => applyIncomingState(next, true))
      .catch(() => {});
  };

  const handleCommitParamDraft = () => {
    const patch = buildNumericPatchFromDraft();
    if (Object.keys(patch).length === 0) return;
    void window.api
      .updateReplayParams(patch)
      .then((next) => applyIncomingState(next, true))
      .catch(() => {});
  };

  const handleResetParams = () => {
    void window.api
      .resetReplayParams()
      .then((next) => applyIncomingState(next, true))
      .catch(() => {});
  };

  const handleApplyParamsToLive = async () => {
    setBusy(true);
    try {
      const draftPatch = buildNumericPatchFromDraft();
      if (Object.keys(draftPatch).length > 0) {
        await window.api.updateReplayParams(draftPatch);
      }
      const res = await window.api.applyReplayParamsToLive();
      applyIncomingState(res.replayState, true);
      onMonitorConfigApplied(res.monitorConfig);
      if (applyTipTimerRef.current) {
        clearTimeout(applyTipTimerRef.current);
      }
      setApplyTip('已应用并热生效至实盘');
      applyTipTimerRef.current = setTimeout(() => {
        setApplyTip(null);
        applyTipTimerRef.current = null;
      }, 2500);
    } catch {
      // 忽略异常防止未捕获拒绝
    } finally {
      setBusy(false);
    }
  };

  const handleSeek = (targetStep: number) => {
    void window.api
      .seekReplay(targetStep)
      .then((next) => applyIncomingState(next, false))
      .catch(() => {});
  };

  const handleClickAlertItem = (ev: AlertDispatchPayload) => {
    setSelectedSymbol(ev.symbol);
    // stepIndex 0 为 09:25 竞价锚点，minuteIndex 0..239 严格对应 stepIndex 1..240
    handleSeek(ev.minuteIndex + 1);
  };

  const effectiveParams = replayState?.params ?? (monitorConfig ? { ...monitorConfig } : null);
  const resolvedDraft =
    paramDraft ?? (effectiveParams ? toParamDraftStrings(effectiveParams) : null);

  return (
    <ReplayConsoleContent
      replayState={replayState}
      selectedSymbol={selectedSymbol}
      uiZoomFactor={uiZoomFactor}
      replayMuted={replayMuted}
      paramsOpen={paramsOpen}
      paramDraft={resolvedDraft}
      flashAlert={flashAlert}
      applyTip={applyTip}
      busy={busy}
      alertSymbolFilter={alertSymbolFilter}
      alertDirectionFilter={alertDirectionFilter}
      onSelectSymbol={setSelectedSymbol}
      onSelectDate={handleSelectDate}
      onRefreshDates={() => void handleRefreshDates()}
      onToggleMuted={() => setReplayMuted((m) => !m)}
      onToggleParamsOpen={() => setParamsOpen((o) => !o)}
      onParamFieldChange={(key, val) =>
        setParamDraft((prev) => (prev ? { ...prev, [key]: val } : prev))
      }
      onPatchParams={handlePatchParams}
      onCommitParamDraft={handleCommitParamDraft}
      onResetParams={handleResetParams}
      onApplyParamsToLive={() => void handleApplyParamsToLive()}
      onRestart={() =>
        void window.api
          .restartReplay()
          .then((next) => applyIncomingState(next, false))
          .catch(() => {})
      }
      onStep={(delta) =>
        void window.api
          .stepReplay(delta)
          .then((next) => applyIncomingState(next, false))
          .catch(() => {})
      }
      onTogglePlay={() => {
        if (playingRef.current) {
          void window.api
            .pauseReplay()
            .then((next) => applyIncomingState(next, false))
            .catch(() => {});
        } else {
          void window.api
            .playReplay()
            .then((next) => applyIncomingState(next, false))
            .catch(() => {});
        }
      }}
      onSeek={handleSeek}
      onSetSpeed={(spd) =>
        void window.api
          .setReplaySpeed(spd)
          .then((next) => applyIncomingState(next, false))
          .catch(() => {})
      }
      onAlertSymbolFilterChange={setAlertSymbolFilter}
      onAlertDirectionFilterChange={setAlertDirectionFilter}
      onClickAlertItem={handleClickAlertItem}
      onUpdateReplayPlugins={(patch) => {
        setBusy(true);
        void window.api
          .updateReplayPlugins?.(patch)
          .then((next) => applyIncomingState(next, false))
          .catch(() => {})
          .finally(() => setBusy(false));
      }}
    />
  );
}
