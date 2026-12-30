import { useEffect, useRef, useState } from 'react';
import {
  getThresholdCategoryLabel,
  isThresholdAlertEventType,
  resolveThresholdAlertTone,
} from '../../../core/thresholdAlertEngine';
import {
  HUD_MINIMAL_WATCHLIST_LIMIT,
  MARKET_TOTAL_SYMBOL,
  PLUGIN_GLOBAL_MAX_BADGES_PER_SYMBOL,
} from '../../../shared/constants';
import type {
  LivePluginBadgesPayload,
  PluginSemanticTone,
  SanitizedPluginBadge,
} from '../../../shared/pluginTypes';
import type {
  AlertDirection,
  AlertDispatchPayload,
  DesktopShellState,
  HudMode,
  MarketDashboardState,
  MonitorConfig,
  OpenDetailOptions,
  SymbolEnergySnapshot,
} from '../../../shared/types';
import { playAlertSound } from '../audio/alertSound';
import { ZoomToast } from '../components/ZoomToast';
import {
  extractAlertBaselineTag,
  formatBaselineCopy,
  formatClockTime,
  formatPhaseLabel,
  formatPrice,
  formatProviderLabel,
  formatSignedPct,
  formatSignedTurnover,
  formatSlopeTrend,
  formatTurnover,
  formatVolumeState,
  getSignedToneClass,
  resolveSymbolChangePct,
  resolveSymbolPrice,
  resolveSymbolStatusBadge,
  resolveSymbolTurnover,
} from '../utils/format';

const PULSE_DURATION_MS = 6000;

/** 极简模式仅按当前自选股顺序取前 N 条（默认 3 条），不补占位假数据 */
export function selectMinimalWatchlist(
  items: readonly SymbolEnergySnapshot[],
  limit = HUD_MINIMAL_WATCHLIST_LIMIT
): SymbolEnergySnapshot[] {
  return items.slice(0, Math.max(0, limit));
}

export interface HudAlertPresentation {
  pulseClass: string;
  bannerClass: string;
  summaryText: string;
}

/** 按多态告警事件类型解析 HUD 呼吸高亮样式与标准/极简横幅文案（兼容阈值提醒可空斜率字段） */
export function resolveHudAlertPresentation(
  activeAlert: AlertDispatchPayload | null
): HudAlertPresentation {
  if (!activeAlert) {
    return { pulseClass: '', bannerClass: '', summaryText: '' };
  }

  const prefix = activeAlert.isReplay
    ? '[回放] '
    : activeAlert.isSimulated
      ? '[模拟测试] '
      : '';

  if (activeAlert.eventType === 'PLUGIN_SIGNAL') {
    const tone = activeAlert.pluginMeta?.tone ?? 'neutral';
    const tag = activeAlert.pluginMeta?.tag?.trim() || '插件信号';
    const pluginName = activeAlert.pluginMeta?.pluginName?.trim() || '插件扩展';
    return {
      pulseClass:
        tone === 'up'
          ? 'pulse-threshold-up'
          : tone === 'down'
            ? 'pulse-threshold-down'
            : 'pulse-plugin-neutral',
      bannerClass:
        tone === 'up' ? 'threshold-up' : tone === 'down' ? 'threshold-down' : 'plugin-neutral',
      summaryText: `${prefix}[${pluginName}] ${tag} · ${activeAlert.message}`,
    };
  }

  if (isThresholdAlertEventType(activeAlert.eventType)) {
    const tone =
      activeAlert.thresholdMeta?.tone ?? resolveThresholdAlertTone(activeAlert.eventType);
    const categoryLabel = getThresholdCategoryLabel(activeAlert.eventType);
    return {
      pulseClass: tone === 'down' ? 'pulse-threshold-down' : 'pulse-threshold-up',
      bannerClass: tone === 'down' ? 'threshold-down' : 'threshold-up',
      summaryText: `${prefix}${categoryLabel} · ${activeAlert.message}`,
    };
  }

  const isSurge = activeAlert.direction === 'SURGE';
  const baselineTag = extractAlertBaselineTag(activeAlert.message);
  const hasMetrics =
    typeof activeAlert.slope === 'number' &&
    Number.isFinite(activeAlert.slope) &&
    typeof activeAlert.windowMultiple === 'number' &&
    Number.isFinite(activeAlert.windowMultiple);
  const metricsSuffix = hasMetrics
    ? ` (${formatSignedPct(activeAlert.slope, 2)}/分 · ${activeAlert.windowMultiple!.toFixed(2)}x)`
    : '';
  return {
    pulseClass: isSurge ? 'pulse-surge' : 'pulse-shrink',
    bannerClass: isSurge ? 'surge' : 'shrink',
    summaryText: `${prefix}${activeAlert.name} · ${isSurge ? '急放' : '急缩'}${baselineTag ? ` · ${baselineTag}` : ''}${metricsSuffix}`,
  };
}

function mapPluginToneToBadgeClass(tone: PluginSemanticTone): string {
  switch (tone) {
    case 'up':
      return 'badge-up';
    case 'down':
      return 'badge-down';
    case 'warn':
      return 'badge-warn';
    case 'accent':
      return 'badge-unread';
    default:
      return 'badge-flat';
  }
}

export function selectHudPluginBadges(
  pluginBadges: LivePluginBadgesPayload | null | undefined,
  symbol: string
): SanitizedPluginBadge[] {
  const list = pluginBadges?.bySymbol?.[symbol] ?? [];
  return list.slice(0, PLUGIN_GLOBAL_MAX_BADGES_PER_SYMBOL);
}

export interface HudContentProps {
  market: MarketDashboardState | null;
  shell: DesktopShellState | null;
  monitorConfig: MonitorConfig | null;
  activeAlert: AlertDispatchPayload | null;
  pluginBadges?: LivePluginBadgesPayload | null;
  watchlistExpanded: boolean;
  trayBannerDismissed?: boolean;
  onDismissTrayBanner?: () => void;
  onRetryTray?: () => void;
  onQuitApp?: () => void;
  onToggleWatchlistExpanded: () => void;
  onSetHudMode: (mode: HudMode) => void;
  onSetAlwaysOnTop: (alwaysOnTop: boolean) => void;
  onSetMuted: (muted: boolean) => void;
  onOpenDetail: (options?: OpenDetailOptions) => void;
  onHideHud: () => void;
  onSetHudOpacity: (opacity: number) => void;
  onRefreshMarketNow: () => void;
  onSimulate: (direction: AlertDirection) => void;
}

export function HudContent({
  market,
  shell,
  monitorConfig,
  activeAlert,
  pluginBadges = null,
  watchlistExpanded,
  trayBannerDismissed = false,
  onDismissTrayBanner,
  onRetryTray,
  onQuitApp,
  onToggleWatchlistExpanded,
  onSetHudMode,
  onSetAlwaysOnTop,
  onSetMuted,
  onOpenDetail,
  onHideHud,
  onSetHudOpacity,
  onRefreshMarketNow,
  onSimulate,
}: HudContentProps) {
  const isMinimal = shell?.settings.hudMode === 'minimal';
  const trayStatus = shell?.trayStatus ?? null;
  const showTrayFallbackBanner = Boolean(
    trayStatus &&
      !trayStatus.available &&
      trayStatus.state !== 'retrying' &&
      !trayBannerDismissed
  );
  const total = market?.marketTotal ?? null;
  const status = market?.status ?? null;
  const replay = status?.replay?.active ? status.replay : null;
  const isDegraded = Boolean(status?.degraded || status?.stale || total?.degraded);
  const volBadge = formatVolumeState(total?.metrics?.volumeState);
  const baselineCopy = formatBaselineCopy(total?.baselineMeta);
  const alertPresentation = resolveHudAlertPresentation(activeAlert);
  const isPostCloseReview =
    !replay &&
    status?.mode === 'REPLAY' &&
    (status.phase === 'POST_MARKET' || status.phase === 'CLOSED_DAY');
  const slopeTrend = formatSlopeTrend(
    total?.metrics?.slope,
    total?.metrics?.windowMultiple,
    monitorConfig?.surgeSlopeThreshold ?? 3.0,
    monitorConfig?.shrinkSlopeThreshold ?? -3.0,
    { postCloseReview: isPostCloseReview }
  );
  const opacityPct = Math.round((shell?.settings.hudOpacity ?? 0.9) * 100);

  const pulseClass = alertPresentation.pulseClass;

  const statusDotClass = isDegraded
    ? 'warn'
    : volBadge.tone === 'up'
      ? 'up'
      : volBadge.tone === 'down'
        ? 'down'
        : '';

  const watchlistItems = market?.watchlist ?? [];
  const minimalStocks = selectMinimalWatchlist(watchlistItems);

  if (isMinimal) {
    return (
      <div className="hud-viewport hud-viewport-minimal">
        <section className={`hud-shell hud-shell-minimal ${pulseClass}`}>
          {/* 极简顶栏：仅保留拖拽区、状态圆点、关键状态标识与唯一切换标准按钮 */}
          <header className="hud-header hud-header-minimal drag-region">
            <div className="hud-brand hud-brand-minimal">
              <span className={`status-dot ${statusDotClass}`} />
              <span>沪深能量</span>
              {replay ? (
                <span className="badge badge-compact badge-warn">
                  回放 {replay.currentTimeLabel}
                </span>
              ) : (
                <>
                  {isDegraded && (
                    <span className="badge badge-compact badge-warn">
                      {status?.stale ? '陈旧' : '降级'}
                    </span>
                  )}
                  {!isDegraded && status?.mode === 'REPLAY' && (
                    <span className="badge badge-compact badge-flat">复盘</span>
                  )}
                </>
              )}
            </div>

            <div className="hud-actions no-drag">
              <button
                type="button"
                className="icon-btn icon-btn-minimal"
                title="切换回标准模式"
                onClick={() => onSetHudMode('standard')}
              >
                标准
              </button>
            </div>
          </header>

          {shell?.bossKeyStatus.conflictMessage && (
            <div
              className="hud-conflict-banner hud-conflict-banner-minimal no-drag"
              role="alert"
              onClick={() => onOpenDetail({ tab: 'settings' })}
              title="点击前往设置改绑老板键"
            >
              ⚠ {shell.bossKeyStatus.conflictMessage}
            </div>
          )}

          {showTrayFallbackBanner && (
            <div
              className="hud-conflict-banner hud-conflict-banner-minimal no-drag"
              role="alert"
              onClick={() => onOpenDetail({ tab: 'settings' })}
              title="点击打开设置，可重建托盘或退出应用"
            >
              ⚠ 系统托盘未就绪 · 点击打开设置重试或退出
            </div>
          )}

          {/* 极简核心：沪深总成交 */}
          <div
            className="hud-hero hud-hero-minimal no-drag"
            onClick={() => onOpenDetail({ symbol: MARKET_TOTAL_SYMBOL, tab: 'chart' })}
            title="点击展开两市分时能量对比图"
          >
            <div className="hud-hero-top">
              <span className="hud-hero-label">沪深总成交</span>
              <div style={{ display: 'flex', gap: '4px', alignItems: 'center' }}>
                {isDegraded && (
                  <span className="badge badge-compact badge-warn">
                    {status?.stale ? '陈旧' : '降级'}
                  </span>
                )}
                {baselineCopy.badgeLabel && (
                  <span
                    className={`badge badge-compact ${baselineCopy.isFallback ? 'badge-warn' : 'badge-flat'}`}
                    title={
                      baselineCopy.isMultiDay && total?.baselineMeta?.sampleDates.length
                        ? `均值样本日：${total.baselineMeta.sampleDates.join(' / ')}`
                        : '本地完整历史日不足 2 日，自动回退上一交易日基线'
                    }
                  >
                    {baselineCopy.badgeLabel}
                  </span>
                )}
                <span className={`badge badge-compact badge-${volBadge.tone}`}>
                  {volBadge.label}
                </span>
                {selectHudPluginBadges(pluginBadges, MARKET_TOTAL_SYMBOL).map((pb, idx) => (
                  <span
                    key={`mt-min-${pb.pluginId}-${idx}`}
                    className={`badge badge-compact ${mapPluginToneToBadgeClass(pb.tone)}`}
                    style={pluginBadges?.stale ? { opacity: 0.65 } : undefined}
                    title={`[${pb.pluginName}] ${pb.tooltip ?? pb.text}${pluginBadges?.stale ? '（插件数据陈旧）' : ''}`}
                  >
                    {pb.text}
                  </span>
                ))}
              </div>
            </div>

            <div className="hud-hero-value hud-hero-value-minimal">
              <span className="hud-total-amount hud-total-amount-minimal">
                {total && total.cumTurnover !== null
                  ? formatTurnover(total.cumTurnover)
                  : '降级/无数据'}
              </span>
              <div className="hud-minimal-ratio">
                <span className={getSignedToneClass(total?.metrics?.cumRatioPct)}>
                  {total?.metrics?.cumRatioPct !== null &&
                  total?.metrics?.cumRatioPct !== undefined
                    ? formatSignedPct(total.metrics.cumRatioPct, 1)
                    : '待比对'}
                </span>
                <span className={`slope-chip slope-${slopeTrend.tone}`} title={slopeTrend.label}>
                  <span className="slope-arrow">{slopeTrend.arrow || '·'}</span>
                </span>
              </div>
            </div>
          </div>

          {/* 极简自选股列表：最多展示前 3 条，隐藏管理栏与滚动条 */}
          <div className="hud-minimal-stocks no-drag">
            {minimalStocks.length === 0 ? (
              <div
                className="hud-watchlist-empty hud-watchlist-empty-minimal"
                onClick={() => onOpenDetail({ tab: 'watchlist' })}
              >
                暂无自选股，点击添加
              </div>
            ) : (
              minimalStocks.map((item) => {
                const price = resolveSymbolPrice(item);
                const pct = resolveSymbolChangePct(item);
                const turnover = resolveSymbolTurnover(item);
                const badge = formatVolumeState(item.metrics?.volumeState);
                const toneClass = getSignedToneClass(pct);
                return (
                  <div
                    key={item.symbol}
                    className="hud-quote-row hud-quote-row-minimal"
                    onClick={() => onOpenDetail({ symbol: item.symbol, tab: 'chart' })}
                    title={`点击查看 ${item.name} (${item.symbol}) 分时能量图`}
                  >
                    <div className="hud-quote-name">
                      <span className="quote-title">{item.name}</span>
                    </div>
                    <span className="hud-quote-price">{formatPrice(price, item.symbol)}</span>
                    <span className={`hud-quote-pct ${toneClass}`}>{formatSignedPct(pct, 2)}</span>
                    <span className="hud-quote-turn">
                      {turnover !== null ? formatTurnover(turnover) : '降级'}
                    </span>
                    <span
                      className={`badge badge-compact badge-${item.degraded && turnover === null ? 'warn' : badge.tone}`}
                    >
                      {item.degraded && turnover === null ? '降级' : badge.label}
                    </span>
                  </div>
                );
              })
            )}
          </div>

          {/* 告警横幅：底部悬浮叠加展示，避免挤出第 3 条个股 */}
          {activeAlert && (
            <div
              className={`hud-alert-banner hud-alert-banner-minimal no-drag ${alertPresentation.bannerClass}`}
              onClick={() => onOpenDetail({ symbol: activeAlert.symbol, tab: 'alerts' })}
              title="点击查看异动事件流"
            >
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {alertPresentation.summaryText}
              </span>
              {activeAlert.muted && <span className="badge badge-compact badge-warn">静音</span>}
            </div>
          )}
        </section>
      </div>
    );
  }

  return (
    <div className="hud-viewport">
      <section className={`hud-shell ${pulseClass}`}>
        {/* 顶部拖拽栏 + 快捷按钮 */}
        <header className="hud-header drag-region">
          <div className="hud-brand">
            <span className={`status-dot ${statusDotClass}`} />
            <span>A 股能量看板</span>
            {replay ? (
              <span className="badge badge-warn">
                回放 {replay.tradeDate} {replay.currentTimeLabel}
              </span>
            ) : (
              <>
                <span className="badge badge-muted">{formatPhaseLabel(status?.phase)}</span>
                {status?.mode === 'REPLAY' && <span className="badge badge-flat">复盘</span>}
              </>
            )}
          </div>

          <div className="hud-actions no-drag">
            <button
              type="button"
              className="icon-btn"
              title="切换极简模式（仅显示沪深总成交与前 3 条个股）"
              onClick={() => onSetHudMode('minimal')}
            >
              简
            </button>
            <button
              type="button"
              className={`icon-btn ${shell?.settings.alwaysOnTop ? 'active' : ''}`}
              title={shell?.settings.alwaysOnTop ? '已置顶（点击取消置顶）' : '点击置顶'}
              onClick={() => onSetAlwaysOnTop(!(shell?.settings.alwaysOnTop ?? true))}
            >
              顶
            </button>
            <button
              type="button"
              className={`icon-btn ${shell?.settings.muted ? 'warn' : ''}`}
              title={shell?.settings.muted ? '已静音（点击取消静音）' : '点击静音'}
              onClick={() => onSetMuted(!(shell?.settings.muted ?? false))}
            >
              {shell?.settings.muted ? '静' : '音'}
            </button>
            <button
              type="button"
              className="icon-btn"
              title="展开详情浮层"
              onClick={() => onOpenDetail({ symbol: MARKET_TOTAL_SYMBOL, tab: 'chart' })}
            >
              详
            </button>
            <button
              type="button"
              className="icon-btn"
              title={
                trayStatus?.state === 'failed'
                  ? '系统托盘未就绪，请通过提示栏或设置退出应用'
                  : '最小化至系统托盘'
              }
              disabled={trayStatus?.state === 'failed'}
              onClick={onHideHud}
            >
              ×
            </button>
          </div>
        </header>

        {/* 老板键冲突提示 */}
        {shell?.bossKeyStatus.conflictMessage && (
          <div
            className="hud-conflict-banner no-drag"
            role="alert"
            onClick={() => onOpenDetail({ tab: 'settings' })}
            title="点击前往设置改绑老板键"
          >
            ⚠ {shell.bossKeyStatus.conflictMessage}
          </div>
        )}

        {/* 托盘异常兜底提示与退出/重试入口 */}
        {showTrayFallbackBanner && trayStatus && (
          <div className="hud-tray-banner no-drag" role="alert">
            <div className="hud-tray-banner-text">
              ⚠ {trayStatus.message ?? '未检测到系统托盘图标'}
            </div>
            <div className="hud-tray-banner-actions">
              <button
                type="button"
                className="icon-btn"
                title="重新尝试注册系统托盘图标"
                onClick={() => onRetryTray?.()}
              >
                重试托盘
              </button>
              <button
                type="button"
                className="icon-btn"
                title="打开设置面板"
                onClick={() => onOpenDetail({ tab: 'settings' })}
              >
                设置
              </button>
              <button
                type="button"
                className="icon-btn hud-tray-quit-btn"
                title="直接退出应用程序"
                onClick={() => onQuitApp?.()}
              >
                退出
              </button>
              <button
                type="button"
                className="icon-btn"
                title="暂时隐藏此提示（可随时在设置中重建托盘或退出）"
                onClick={() => onDismissTrayBanner?.()}
              >
                忽略
              </button>
            </div>
          </div>
        )}

        {/* 核心 Hero 区：沪深两市总成交额 + 同比 + 预测全天 + 趋势斜率脉冲 */}
        <div
          className="hud-hero no-drag"
          onClick={() => onOpenDetail({ symbol: MARKET_TOTAL_SYMBOL, tab: 'chart' })}
          title="点击展开两市分时能量对比图"
        >
          <div className="hud-hero-top">
            <span className="hud-hero-label">沪深两市总成交额（沪+深，不含北证）</span>
            <div style={{ display: 'flex', gap: '4px', alignItems: 'center' }}>
              {isDegraded && (
                <span className="badge badge-warn">{status?.stale ? '陈旧' : '降级'}</span>
              )}
              {baselineCopy.badgeLabel && (
                <span
                  className={`badge badge-compact ${baselineCopy.isFallback ? 'badge-warn' : 'badge-flat'}`}
                  title={
                    baselineCopy.isMultiDay && total?.baselineMeta?.sampleDates.length
                      ? `均值样本日：${total.baselineMeta.sampleDates.join(' / ')}`
                      : '本地完整历史日不足 2 日，自动回退上一交易日基线'
                  }
                >
                  {baselineCopy.badgeLabel}
                </span>
              )}
              <span className={`badge badge-${volBadge.tone}`}>{volBadge.label}</span>
              {selectHudPluginBadges(pluginBadges, MARKET_TOTAL_SYMBOL).map((pb, idx) => (
                <span
                  key={`mt-std-${pb.pluginId}-${idx}`}
                  className={`badge badge-compact ${mapPluginToneToBadgeClass(pb.tone)}`}
                  style={pluginBadges?.stale ? { opacity: 0.65 } : undefined}
                  title={`[${pb.pluginName}] ${pb.tooltip ?? pb.text}${pluginBadges?.stale ? '（插件数据陈旧）' : ''}`}
                >
                  {pb.text}
                </span>
              ))}
            </div>
          </div>

          <div className="hud-hero-value">
            <span className="hud-total-amount">
              {total && total.cumTurnover !== null ? formatTurnover(total.cumTurnover) : '降级/无数据'}
            </span>
            <span
              className={getSignedToneClass(total?.metrics?.cumRatioPct)}
              style={{ fontSize: '12px', fontWeight: 600 }}
            >
              {total?.metrics?.cumRatioPct !== null && total?.metrics?.cumRatioPct !== undefined
                ? `${formatSignedPct(total.metrics.cumRatioPct, 1)} / ${formatSignedTurnover(total.metrics.cumDiff)}`
                : '同比待比对'}
            </span>
          </div>

          <div className="hud-hero-sub">
            <span>预测全天 {formatTurnover(total?.metrics?.predictedFullDayTurnover)}</span>
            <span className={`slope-chip slope-${slopeTrend.tone}`}>
              {slopeTrend.arrow && <span className="slope-arrow">{slopeTrend.arrow}</span>}
              <span>{slopeTrend.label}</span>
            </span>
          </div>
        </div>

        {/* 已开启展示的板块与宽基指数精简行（若全部关闭则自动隐藏该区块，把空间让给自选股） */}
        {(market?.indices ?? []).length > 0 && (
          <div className="hud-list-section no-drag">
            <div className="hud-index-list">
              {(market?.indices ?? []).map((item) => {
                const price = resolveSymbolPrice(item);
                const pct = resolveSymbolChangePct(item);
                const turnover = resolveSymbolTurnover(item);
                const statusBadge = resolveSymbolStatusBadge(item, {
                  stale: Boolean(status?.stale),
                });
                const toneClass = getSignedToneClass(pct);
                return (
                  <div
                    key={item.symbol}
                    className="hud-quote-row"
                    onClick={() => onOpenDetail({ symbol: item.symbol, tab: 'chart' })}
                    title={`点击查看 ${item.name}${item.scope ? ` (${item.scope})` : ''} 分时对比图`}
                  >
                    <div className="hud-quote-name">
                      <span className="quote-title">{item.name}</span>
                      {item.scope && <span className="scope-tag">{item.scope}</span>}
                    </div>
                    <span className="hud-quote-price">{formatPrice(price, item.symbol)}</span>
                    <span className={`hud-quote-pct ${toneClass}`}>{formatSignedPct(pct, 2)}</span>
                    <span className="hud-quote-turn">
                      {turnover !== null ? formatTurnover(turnover) : '降级'}
                    </span>
                    <span
                      className={`badge badge-compact ${statusBadge.badgeClass}`}
                      title={statusBadge.title}
                    >
                      {statusBadge.label}
                    </span>
                    {selectHudPluginBadges(pluginBadges, item.symbol).map((pb, idx) => (
                      <span
                        key={`idx-${pb.pluginId}-${idx}`}
                        className={`badge badge-compact ${mapPluginToneToBadgeClass(pb.tone)}`}
                        style={pluginBadges?.stale ? { opacity: 0.65 } : undefined}
                        title={`[${pb.pluginName}] ${pb.tooltip ?? pb.text}${pluginBadges?.stale ? '（插件数据陈旧）' : ''}`}
                      >
                        {pb.text}
                      </span>
                    ))}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* 自选股精简列表（可滚动 / 可折叠） */}
        <div className={`hud-watchlist-section no-drag ${watchlistExpanded ? '' : 'collapsed'}`}>
          <div className="hud-section-bar">
            <button
              type="button"
              className="section-toggle-btn"
              onClick={onToggleWatchlistExpanded}
            >
              <span>{watchlistExpanded ? '▾' : '▸'} 自选股 ({watchlistItems.length})</span>
            </button>
            <button
              type="button"
              className="icon-btn"
              title="管理自选股（添加/删除/排序/单股阈值）"
              onClick={() => onOpenDetail({ tab: 'watchlist' })}
            >
              + 管理
            </button>
          </div>

          {watchlistExpanded && (
            <div className="hud-watchlist-scroll">
              {watchlistItems.length === 0 ? (
                <div
                  className="hud-watchlist-empty"
                  onClick={() => onOpenDetail({ tab: 'watchlist' })}
                >
                  暂无自选股，点击「+ 管理」搜索添加
                </div>
              ) : (
                watchlistItems.map((item) => {
                  const price = resolveSymbolPrice(item);
                  const pct = resolveSymbolChangePct(item);
                  const turnover = resolveSymbolTurnover(item);
                  const statusBadge = resolveSymbolStatusBadge(item, {
                    stale: Boolean(status?.stale),
                  });
                  const toneClass = getSignedToneClass(pct);
                  return (
                    <div
                      key={item.symbol}
                      className="hud-quote-row"
                      onClick={() => onOpenDetail({ symbol: item.symbol, tab: 'chart' })}
                      title={`点击查看 ${item.name} (${item.symbol}) 分时能量图`}
                    >
                      <div className="hud-quote-name">
                        <span className="quote-title">{item.name}</span>
                        <span className="quote-code">{item.symbol.slice(0, 6)}</span>
                      </div>
                      <span className="hud-quote-price">{formatPrice(price, item.symbol)}</span>
                      <span className={`hud-quote-pct ${toneClass}`}>{formatSignedPct(pct, 2)}</span>
                      <span className="hud-quote-turn">
                        {turnover !== null ? formatTurnover(turnover) : '降级'}
                      </span>
                      <span
                        className={`badge badge-compact ${statusBadge.badgeClass}`}
                        title={statusBadge.title}
                      >
                        {statusBadge.label}
                      </span>
                      {selectHudPluginBadges(pluginBadges, item.symbol).map((pb, idx) => (
                        <span
                          key={`${pb.pluginId}-${idx}`}
                          className={`badge badge-compact ${mapPluginToneToBadgeClass(pb.tone)}`}
                          style={pluginBadges?.stale ? { opacity: 0.65 } : undefined}
                          title={`[${pb.pluginName}] ${pb.tooltip ?? pb.text}${pluginBadges?.stale ? '（插件数据陈旧）' : ''}`}
                        >
                          {pb.text}
                        </span>
                      ))}
                    </div>
                  );
                })
              )}
            </div>
          )}
        </div>

        {/* 呼吸告警即时横幅 */}
        {activeAlert && (
          <div
            className={`hud-alert-banner no-drag ${alertPresentation.bannerClass}`}
            onClick={() => onOpenDetail({ symbol: activeAlert.symbol, tab: 'alerts' })}
            title="点击查看异动事件流"
          >
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {alertPresentation.summaryText}
            </span>
            {activeAlert.muted && <span className="badge badge-warn">静音</span>}
          </div>
        )}

        {/* 底部极简状态条：数据源、更新时间、延迟/降级提示、透明度滑块、快捷操作 */}
        <footer className="hud-footer no-drag">
          <div className="hud-footer-row">
            <span className="hud-status-text">
              {replay ? (
                <>
                  回放模式（无实时轮询）· {replay.stepIndex}/{replay.totalSteps - 1}
                  {replay.finished ? ' · 已播完' : ''}
                </>
              ) : (
                <>
                  源：
                  {formatProviderLabel(
                    status?.activeSnapshotProvider ?? status?.activeIntradayProvider,
                    status?.customProviderDisplayName
                  )}
                  {status?.lastLatencyMs !== null && status?.lastLatencyMs !== undefined
                    ? ` (${Math.round(status.lastLatencyMs)}ms)`
                    : ''}
                  {' · '}
                  {formatClockTime(status?.lastUpdatedAt)}
                  {isDegraded ? ' · 降级' : ''}
                </>
              )}
            </span>
            <label className="opacity-control" title={`透明度 ${opacityPct}%`}>
              <span>透 {opacityPct}%</span>
              <input
                type="range"
                min={30}
                max={100}
                step={5}
                value={opacityPct}
                className="opacity-slider"
                onChange={(e) => onSetHudOpacity(Number(e.target.value) / 100)}
              />
            </label>
          </div>

          <div className="hud-footer-row">
            <span>老板键：{shell?.settings.bossKey ?? 'Alt+Shift+A'}</span>
            <div style={{ display: 'flex', gap: '4px' }}>
              <button
                type="button"
                className="icon-btn"
                onClick={onRefreshMarketNow}
              >
                刷新
              </button>
              <button
                type="button"
                className="icon-btn"
                onClick={() => onOpenDetail({ tab: 'settings' })}
              >
                设置
              </button>
              {shell?.isDev && (
                <>
                  <button
                    type="button"
                    className="icon-btn"
                    style={{ color: '#ff7b72' }}
                    title="开发测试：触发模拟急放告警（不伪装实盘）"
                    onClick={() => onSimulate('SURGE')}
                  >
                    测急放
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    style={{ color: '#56d364' }}
                    title="开发测试：触发模拟急缩告警（不伪装实盘）"
                    onClick={() => onSimulate('SHRINK')}
                  >
                    测急缩
                  </button>
                </>
              )}
            </div>
          </div>
        </footer>
      </section>
    </div>
  );
}

export function HudView() {
  const [market, setMarket] = useState<MarketDashboardState | null>(null);
  const [shell, setShell] = useState<DesktopShellState | null>(null);
  const [monitorConfig, setMonitorConfig] = useState<MonitorConfig | null>(null);
  const [activeAlert, setActiveAlert] = useState<AlertDispatchPayload | null>(null);
  const [pluginBadges, setPluginBadges] = useState<LivePluginBadgesPayload | null>(null);
  const [watchlistExpanded, setWatchlistExpanded] = useState<boolean>(true);
  const [trayBannerDismissed, setTrayBannerDismissed] = useState<boolean>(false);
  const pulseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (shell?.trayStatus.available) {
      setTrayBannerDismissed(false);
    }
  }, [shell?.trayStatus.available]);

  useEffect(() => {
    void window.api.getShellState().then(setShell).catch(() => {});
    void window.api.getMonitorConfig().then(setMonitorConfig).catch(() => {});
    void window.api
      .getMarketState()
      .then((initial) => {
        if (initial) setMarket(initial);
      })
      .catch(() => {});
    void window.api
      .getLivePluginBadges?.()
      .then((initial) => {
        if (initial) setPluginBadges(initial);
      })
      .catch(() => {});

    const unsubMarket = window.api.onMarketStateUpdated((next) => {
      setMarket(next);
    });
    const unsubPluginBadges = window.api.onPluginBadgesUpdated?.((next) => {
      setPluginBadges(next);
    });
    const unsubShell = window.api.onShellStateUpdated((next) => {
      setShell(next);
    });
    const unsubMonitor = window.api.onMonitorConfigUpdated((next) => {
      setMonitorConfig(next);
    });
    const unsubAlert = window.api.onAlertTriggered((payload) => {
      setActiveAlert(payload);
      if (pulseTimerRef.current) {
        clearTimeout(pulseTimerRef.current);
      }
      pulseTimerRef.current = setTimeout(() => {
        setActiveAlert(null);
        pulseTimerRef.current = null;
      }, PULSE_DURATION_MS);

      // 仅由常驻 HUD 窗口统一发声，避免与详情浮层重复叠音；静音时不发声
      void playAlertSound(payload, payload.muted);
    });

    return () => {
      unsubMarket();
      unsubPluginBadges?.();
      unsubShell();
      unsubMonitor();
      unsubAlert();
      if (pulseTimerRef.current) {
        clearTimeout(pulseTimerRef.current);
      }
    };
  }, []);

  return (
    <>
      <HudContent
        market={market}
        shell={shell}
        monitorConfig={monitorConfig}
        activeAlert={activeAlert}
        pluginBadges={pluginBadges}
        watchlistExpanded={watchlistExpanded}
        trayBannerDismissed={trayBannerDismissed}
        onDismissTrayBanner={() => setTrayBannerDismissed(true)}
        onRetryTray={() => {
          setTrayBannerDismissed(false);
          void window.api.retryTray().then(setShell).catch(() => {});
        }}
        onQuitApp={() => void window.api.quitApp()}
        onToggleWatchlistExpanded={() => setWatchlistExpanded((v) => !v)}
        onSetHudMode={(mode) => void window.api.setHudMode(mode)}
        onSetAlwaysOnTop={(alwaysOnTop) => void window.api.setAlwaysOnTop(alwaysOnTop)}
        onSetMuted={(muted) => void window.api.setMuted(muted)}
        onOpenDetail={(options) => void window.api.openDetail(options)}
        onHideHud={() => void window.api.hideHud()}
        onSetHudOpacity={(opacity) => void window.api.setHudOpacity(opacity)}
        onRefreshMarketNow={() => void window.api.refreshMarketNow()}
        onSimulate={(direction) =>
          void window.api.simulateAlert(direction, MARKET_TOTAL_SYMBOL).catch(() => {})
        }
      />
      <ZoomToast />
    </>
  );
}
