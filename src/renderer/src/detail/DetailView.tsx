import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ALL_INDEX_SYMBOLS,
  MARKET_TOTAL_SYMBOL,
  PLUGIN_GLOBAL_MAX_BADGES_PER_SYMBOL,
} from '../../../shared/constants';
import type {
  LivePluginBadgesPayload,
  LivePluginOverlaysPayload,
  PluginSemanticTone,
} from '../../../shared/pluginTypes';
import type {
  AlertDirection,
  AlertEventRow,
  BossKeyStatus,
  DesktopShellState,
  DetailTab,
  MarketDashboardState,
  MonitorConfig,
  UpdateState,
  WatchlistItemRow,
} from '../../../shared/types';
import {
  formatBaselineCopy,
  formatClockTime,
  formatPhaseLabel,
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
import { ZoomToast } from '../components/ZoomToast';
import { AlertsPanel, type AlertHistoryScope } from './AlertsPanel';
import { EnergyDualChart } from './EnergyDualChart';
import {
  ReplayConsolePanel,
  shouldShowPostCloseReplayGuide,
  type ReplayLaunchRequest,
} from './ReplayConsolePanel';
import {
  DEFAULT_SETTINGS_SUBPAGE,
  SettingsPanel,
  type SettingsSubPage,
} from './SettingsPanel';
import { UpdateChangelogModal } from './UpdateChangelogModal';
import { WatchlistPanel } from './WatchlistPanel';
import { IntradayView } from './IntradayView';

const MANAGED_INDEX_SET = new Set<string>(ALL_INDEX_SYMBOLS);

export function DetailView() {
  const [market, setMarket] = useState<MarketDashboardState | null>(null);
  const [shell, setShell] = useState<DesktopShellState | null>(null);
  const [monitorConfig, setMonitorConfig] = useState<MonitorConfig | null>(null);
  const [watchlistRows, setWatchlistRows] = useState<WatchlistItemRow[]>([]);
  const [alerts, setAlerts] = useState<AlertEventRow[]>([]);
  const [alertsLoadedScopeKey, setAlertsLoadedScopeKey] = useState<string | null>(null);
  const [alertScope, setAlertScope] = useState<AlertHistoryScope>('today');
  const [activeTab, setActiveTab] = useState<DetailTab>('chart');
  const [activeSettingsSubPage, setActiveSettingsSubPage] =
    useState<SettingsSubPage>(DEFAULT_SETTINGS_SUBPAGE);
  const [selectedSymbol, setSelectedSymbol] = useState<string>(MARKET_TOTAL_SYMBOL);
  const [replayLaunchRequest, setReplayLaunchRequest] = useState<ReplayLaunchRequest | null>(null);
  const [pendingCleanupPromptSeq, setPendingCleanupPromptSeq] = useState<number>(0);
  const [bossKeyInput, setBossKeyInput] = useState<string>('Alt+Shift+A');
  const [bossKeyFeedback, setBossKeyFeedback] = useState<BossKeyStatus | null>(null);
  const [updateState, setUpdateState] = useState<UpdateState | null>(null);
  const [pluginOverlays, setPluginOverlays] = useState<LivePluginOverlaysPayload | null>(null);
  const [pluginBadges, setPluginBadges] = useState<LivePluginBadgesPayload | null>(null);
  const [changelogModalOpen, setChangelogModalOpen] = useState<boolean>(false);
  const [childModalOpen, setChildModalOpen] = useState<boolean>(false);
  const lastFocusSeqRef = useRef<number>(-1);
  const lastCleanupPromptSeqRef = useRef<number>(0);
  const launchSeqRef = useRef<number>(0);
  const lastSavedBossKeyRef = useRef<string | null>(null);
  const modalOpenRef = useRef<boolean>(false);
  const alertScopeRef = useRef<AlertHistoryScope>('today');
  const activeTradeDateRef = useRef<string | undefined>(undefined);
  const lastReplayStepRef = useRef<number>(-1);

  const activeTradeDate = market?.status.tradeDate ?? undefined;
  alertScopeRef.current = alertScope;
  activeTradeDateRef.current = activeTradeDate;

  const loadAlerts = useCallback((scope?: AlertHistoryScope, tradeDate?: string) => {
    const resolvedScope = scope ?? alertScopeRef.current;
    const resolvedDate = resolvedScope === 'today' ? (tradeDate ?? activeTradeDateRef.current) : undefined;
    const scopeKey = resolvedScope === 'all' ? '__ALL__' : (resolvedDate ?? '__TODAY_UNKNOWN__');
    void window.api
      .getRecentAlerts(resolvedDate, 150)
      .then((rows) => {
        setAlerts(rows);
        setAlertsLoadedScopeKey(scopeKey);
      })
      .catch(() => {});
  }, []);

  const loadWatchlist = useCallback(() => {
    void window.api
      .getWatchlist()
      .then(setWatchlistRows)
      .catch(() => {});
  }, []);

  const handleModalOpenChange = useCallback((open: boolean) => {
    setChildModalOpen(open);
  }, []);

  useEffect(() => {
    if (activeTab !== 'watchlist' && activeTab !== 'settings' && childModalOpen) {
      setChildModalOpen(false);
    }
  }, [activeTab, childModalOpen]);

  useEffect(() => {
    const effectiveOpen = childModalOpen || changelogModalOpen;
    modalOpenRef.current = effectiveOpen;
    void window.api.setDetailModalOpen(effectiveOpen).catch(() => {});
  }, [childModalOpen, changelogModalOpen]);

  useEffect(() => {
    loadAlerts(alertScope, activeTradeDate);
  }, [alertScope, activeTradeDate, loadAlerts]);

  useEffect(() => {
    const applyShellState = (next: DesktopShellState, isInitial: boolean) => {
      setShell(next);
      setBossKeyFeedback(next.bossKeyStatus);

      if (isInitial || next.detailFocusSeq !== lastFocusSeqRef.current) {
        lastFocusSeqRef.current = next.detailFocusSeq;
        setActiveTab(next.activeDetailTab);
        setSelectedSymbol(next.activeDetailSymbol);
      }

      if (next.cleanupPromptSeq > lastCleanupPromptSeqRef.current) {
        lastCleanupPromptSeqRef.current = next.cleanupPromptSeq;
        setActiveTab('settings');
        setActiveSettingsSubPage('system');
        setPendingCleanupPromptSeq(next.cleanupPromptSeq);
      }

      if (isInitial || next.settings.bossKey !== lastSavedBossKeyRef.current) {
        lastSavedBossKeyRef.current = next.settings.bossKey;
        setBossKeyInput(next.settings.bossKey);
      }
    };

    void window.api
      .getShellState()
      .then((initial) => applyShellState(initial, true))
      .catch(() => {});
    void window.api
      .getMonitorConfig()
      .then(setMonitorConfig)
      .catch(() => {});
    void window.api
      .getMarketState()
      .then((initial) => {
        if (initial) setMarket(initial);
      })
      .catch(() => {});
    void window.api
      .getUpdateState()
      .then(setUpdateState)
      .catch(() => {});
    void window.api
      .getLivePluginOverlays?.()
      .then((initial) => {
        if (initial) setPluginOverlays(initial);
      })
      .catch(() => {});
    void window.api
      .getLivePluginBadges?.()
      .then((initial) => {
        if (initial) setPluginBadges(initial);
      })
      .catch(() => {});
    loadWatchlist();

    const unsubMarket = window.api.onMarketStateUpdated((next) => {
      const replayInfo = next.status.replay;
      if (replayInfo?.active) {
        if (replayInfo.stepIndex === 0 || replayInfo.stepIndex < lastReplayStepRef.current) {
          // 重新回放时立即清空上一轮界面残留告警，与主进程 replayAlerts 保持一致
          setAlerts([]);
        }
        lastReplayStepRef.current = replayInfo.stepIndex;
      } else {
        lastReplayStepRef.current = -1;
      }
      setMarket(next);
    });
    const unsubShell = window.api.onShellStateUpdated((next) => applyShellState(next, false));
    const unsubMonitor = window.api.onMonitorConfigUpdated(setMonitorConfig);
    const unsubUpdate = window.api.onUpdateStateUpdated((next) => {
      setUpdateState(next);
      if (!next.hasUpdate || !next.release) {
        setChangelogModalOpen(false);
      }
    });
    const unsubAlert = window.api.onAlertTriggered((payload) => {
      const scope = alertScopeRef.current;
      const tradeDate = activeTradeDateRef.current;
      if (scope === 'today' && tradeDate && payload.tradeDate !== tradeDate) {
        return;
      }
      setAlerts((prev) => [payload, ...prev.filter((item) => item.id !== payload.id)].slice(0, 150));
    });
    const unsubPluginOverlays = window.api.onPluginOverlaysUpdated?.((next) => {
      setPluginOverlays(next);
    });
    const unsubPluginBadges = window.api.onPluginBadgesUpdated?.((next) => {
      setPluginBadges(next);
    });

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !modalOpenRef.current) {
        void window.api.hideDetail();
      }
    };
    window.addEventListener('keydown', onKeyDown);

    return () => {
      unsubMarket();
      unsubShell();
      unsubMonitor();
      unsubUpdate();
      unsubAlert();
      unsubPluginOverlays?.();
      unsubPluginBadges?.();
      window.removeEventListener('keydown', onKeyDown);
      if (modalOpenRef.current) {
        modalOpenRef.current = false;
        void window.api.setDetailModalOpen(false).catch(() => {});
      }
    };
  }, [loadWatchlist]);

  const handleSaveBossKey = async () => {
    try {
      const status = await window.api.setBossKey(bossKeyInput);
      setBossKeyFeedback(status);
    } catch (err: unknown) {
      setBossKeyFeedback({
        accelerator: bossKeyFeedback?.accelerator ?? '',
        registered: bossKeyFeedback?.registered ?? false,
        conflictMessage: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleKeepCurrentBossKey = async () => {
    const active = bossKeyFeedback?.accelerator;
    if (!active) return;
    setBossKeyInput(active);
    try {
      const status = await window.api.setBossKey(active);
      setBossKeyFeedback(status);
    } catch (err: unknown) {
      setBossKeyFeedback({
        accelerator: bossKeyFeedback?.accelerator ?? active,
        registered: bossKeyFeedback?.registered ?? false,
        conflictMessage: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleSimulate = async (direction: AlertDirection) => {
    try {
      await window.api.simulateAlert(direction, selectedSymbol);
      loadAlerts();
    } catch {
      // 非开发态或主进程异常时静默忽略
    }
  };

  const handleWatchlistChanged = (rows: WatchlistItemRow[]) => {
    setWatchlistRows(rows);
    if (
      selectedSymbol !== MARKET_TOTAL_SYMBOL &&
      !MANAGED_INDEX_SET.has(selectedSymbol) &&
      !rows.some((r) => r.symbol === selectedSymbol)
    ) {
      setSelectedSymbol(MARKET_TOTAL_SYMBOL);
    }
  };

  // 若用户在设置中关闭了当前正在查看的可选指数，自动安全回退至沪深两市总览
  useEffect(() => {
    if (!market || selectedSymbol === MARKET_TOTAL_SYMBOL) return;
    const stillVisible =
      market.indices.some((i) => i.symbol === selectedSymbol) ||
      market.watchlist.some((w) => w.symbol === selectedSymbol);
    if (!stillVisible) {
      setSelectedSymbol(MARKET_TOTAL_SYMBOL);
    }
  }, [market, selectedSymbol]);

  const handleJumpToChart = (symbol: string) => {
    setSelectedSymbol(symbol);
    setActiveTab('chart');
  };

  const handleJumpToReplayConsole = () => {
    launchSeqRef.current += 1;
    setReplayLaunchRequest({
      symbol: selectedSymbol,
      tradeDate: market?.status.tradeDate ?? null,
      seq: launchSeqRef.current,
    });
    setActiveTab('replay');
  };

  const handleLaunchRequestConsumed = useCallback((seq: number) => {
    setReplayLaunchRequest((prev) => (prev && prev.seq === seq ? null : prev));
  }, []);

  const handleCleanupPromptConsumed = useCallback((seq: number) => {
    setPendingCleanupPromptSeq((prev) => (prev === seq ? 0 : prev));
  }, []);

  const handleCheckUpdates = useCallback(() => {
    void window.api.checkForUpdates().then(setUpdateState).catch(() => {});
  }, []);

  const handleToggleAutoCheckUpdate = useCallback((enabled: boolean) => {
    void window.api.setAutoCheckUpdate(enabled).then(setUpdateState).catch(() => {});
  }, []);

  const handleStartUpdateDownload = useCallback(() => {
    void window.api.startUpdateDownload().then(setUpdateState).catch(() => {});
  }, []);

  const handlePauseUpdateDownload = useCallback(() => {
    void window.api.pauseUpdateDownload().then(setUpdateState).catch(() => {});
  }, []);

  const handleCancelUpdateDownload = useCallback(() => {
    void window.api.cancelUpdateDownload().then(setUpdateState).catch(() => {});
  }, []);

  const handleApplyUpdateInstall = useCallback(() => {
    void window.api.applyUpdateInstall().then(setUpdateState).catch(() => {});
  }, []);

  const handleOpenUpdateDownloadFolder = useCallback(() => {
    void window.api.openUpdateDownloadFolder().catch(() => {});
  }, []);

  const handleOpenExternalUrl = useCallback((url: string) => {
    void window.api.openExternalUrl(url).catch(() => {});
  }, []);

  const handleDismissLastUpdateError = useCallback(() => {
    void window.api.dismissLastUpdateError().then(setUpdateState).catch(() => {});
  }, []);

  const handleMarkAlertRead = useCallback(
    (id: number) => {
      setAlerts((prev) =>
        prev.map((item) => (item.id === id ? { ...item, isRead: true } : item))
      );
      void window.api.markAlertRead(id).catch(() => {
        loadAlerts();
      });
    },
    [loadAlerts]
  );

  const handleMarkAllAlertsRead = useCallback(() => {
    const targetDate = alertScopeRef.current === 'today' ? activeTradeDateRef.current : undefined;
    setAlerts((prev) =>
      prev.map((item) =>
        !targetDate || item.tradeDate === targetDate ? { ...item, isRead: true } : item
      )
    );
    void window.api
      .markAllAlertsRead(targetDate)
      .then(() => {
        loadAlerts();
      })
      .catch(() => {
        loadAlerts();
      });
  }, [loadAlerts]);

  const unreadAlertCount = alerts.reduce((cnt, item) => cnt + (item.isRead ? 0 : 1), 0);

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
      : resolveSymbolTurnover(selectedSnapshot);

  const currentPrice = selectedSnapshot ? resolveSymbolPrice(selectedSnapshot) : null;
  const currentChangePct = selectedSnapshot ? resolveSymbolChangePct(selectedSnapshot) : null;
  const auctionTurnover =
    selectedSymbol === MARKET_TOTAL_SYMBOL
      ? market?.marketTotal.auctionTurnover ?? null
      : selectedSnapshot?.auctionTurnover ?? null;

  const replay = market?.status.replay?.active ? market.status.replay : null;
  const isReplayMode = market?.status.mode === 'REPLAY';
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
  const symbolStatusBadge =
    selectedSymbol === MARKET_TOTAL_SYMBOL
      ? null
      : resolveSymbolStatusBadge(selectedSnapshot, { stale: Boolean(market?.status.stale) });
  const todayAlertsCount = activeTradeDate
    ? alerts.filter((item) => item.tradeDate === activeTradeDate).length
    : 0;
  const alertsReady =
    alertsLoadedScopeKey === '__ALL__' ||
    (Boolean(activeTradeDate) && alertsLoadedScopeKey === activeTradeDate);
  const showPostCloseGuide = shouldShowPostCloseReplayGuide({
    market,
    isCliReplay: Boolean(replay),
    todayAlertsCount,
    alertsReady,
  });

  return (
    <div className="detail-viewport">
      <div className="detail-shell">
        <header className="detail-header drag-region">
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <strong style={{ fontSize: '14px' }}>A 股实时能量看板</strong>
            {replay ? (
              <span className="badge badge-warn">
                回放 {replay.tradeDate} · {replay.currentTimeLabel} ({replay.stepIndex}/
                {replay.totalSteps - 1})
              </span>
            ) : (
              <>
                <span className="badge badge-muted">{formatPhaseLabel(market?.status.phase)}</span>
                {isReplayMode && <span className="badge badge-flat">复盘</span>}
              </>
            )}
            {market?.status.degraded && <span className="badge badge-warn">数据源降级</span>}
          </div>

          <div className="detail-tabs no-drag">
            <button
              type="button"
              className={`tab-btn ${activeTab === 'chart' ? 'active' : ''}`}
              onClick={() => setActiveTab('chart')}
            >
              分时能量
            </button>
            <button type="button" className={`tab-btn ${activeTab === 'intradayLine' ? 'active' : ''}`} onClick={() => setActiveTab('intradayLine')}>分时线</button>
            <button
              type="button"
              className={`tab-btn ${activeTab === 'replay' ? 'active' : ''}`}
              onClick={() => setActiveTab('replay')}
            >
              复盘回放
            </button>
            <button
              type="button"
              className={`tab-btn ${activeTab === 'watchlist' ? 'active' : ''}`}
              onClick={() => {
                setActiveTab('watchlist');
                loadWatchlist();
              }}
            >
              自选股 ({watchlistRows.length})
            </button>
            <button
              type="button"
              className={`tab-btn ${activeTab === 'alerts' ? 'active' : ''}`}
              onClick={() => {
                setActiveTab('alerts');
                loadAlerts();
              }}
            >
              <span>异动事件流 ({alerts.length})</span>
              {unreadAlertCount > 0 && (
                <span className="tab-unread-badge" title={`${unreadAlertCount} 条未读异动`}>
                  {unreadAlertCount}
                </span>
              )}
            </button>
            <button
              type="button"
              className={`tab-btn ${activeTab === 'settings' ? 'active' : ''}`}
              onClick={() => setActiveTab('settings')}
            >
              设置
            </button>
            <button
              type="button"
              className="btn"
              title="收起详情浮层（Esc）"
              onClick={() => void window.api.hideDetail()}
            >
              收起 (Esc)
            </button>
          </div>
        </header>

        <main className={`detail-body ${activeTab === 'settings' ? 'detail-body-settings' : ''}`}>
          {activeTab === 'chart' && (
            <>


              {/* 标的切换胶囊：沪深两市 + 四大指数 + 全部自选股 */}
              <div className="symbol-pills">
                <button
                  type="button"
                  className={`pill-btn ${selectedSymbol === MARKET_TOTAL_SYMBOL ? 'active' : ''}`}
                  onClick={() => setSelectedSymbol(MARKET_TOTAL_SYMBOL)}
                >
                  沪深两市
                </button>
                {(market?.indices ?? []).map((idx) => (
                  <button
                    key={idx.symbol}
                    type="button"
                    className={`pill-btn ${selectedSymbol === idx.symbol ? 'active' : ''}`}
                    onClick={() => setSelectedSymbol(idx.symbol)}
                  >
                    {idx.name} ({idx.scope ?? '指数'})
                  </button>
                ))}
                {(market?.watchlist ?? []).map((stock) => (
                  <button
                    key={stock.symbol}
                    type="button"
                    className={`pill-btn pill-stock ${selectedSymbol === stock.symbol ? 'active' : ''}`}
                    onClick={() => setSelectedSymbol(stock.symbol)}
                  >
                    {stock.name}
                  </button>
                ))}
              </div>

              {/* 顶部关键指标卡 */}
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
                    {(pluginBadges?.bySymbol?.[selectedSymbol] ?? [])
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
                            style={pluginBadges?.stale ? { opacity: 0.65 } : undefined}
                            title={`[${pb.pluginName}] ${pb.tooltip ?? pb.text}${pluginBadges?.stale ? '（插件数据陈旧）' : ''}`}
                          >
                            {pb.text}
                          </span>
                        );
                      })}
                    {pluginOverlays?.stale && (
                      <span className="badge badge-compact badge-warn" title="插件评估超时或子进程重启中，暂保留上一帧叠加层">
                        插件陈旧
                      </span>
                    )}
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
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => void window.api.refreshMarketNow()}
                    >
                      {replay ? '重新回放' : '立即刷新'}
                    </button>
                  </div>
                </div>

                <div className="metric-grid">
                  <div className="metric-item">
                    <div className="metric-label">
                      {isReplayMode ? '最近交易日累计成交额' : '今日累计成交额'}
                    </div>
                    <div className="metric-value">
                      {currentTurnover !== null ? formatTurnover(currentTurnover) : '降级/无数据'}
                    </div>
                  </div>
                  <div className="metric-item">
                    <div className="metric-label">{baselineCopy.comparisonLabel}</div>
                    <div
                      className={`metric-value ${getSignedToneClass(metrics?.cumRatioPct)}`}
                    >
                      {metrics?.cumRatioPct !== null && metrics?.cumRatioPct !== undefined
                        ? `${formatSignedPct(metrics.cumRatioPct, 1)} / ${formatSignedTurnover(metrics.cumDiff)}`
                        : '—'}
                    </div>
                  </div>
                  <div className="metric-item">
                    <div className="metric-label">
                      滚动 {metrics?.slopeWindow ?? monitorConfig?.slopeWindow ?? 5}m 斜率 / 倍数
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

              {/* 盘后/休市无实盘告警时的独立复盘回放引导 */}
              {showPostCloseGuide && (
                <div className="replay-guide-banner">
                  <span>
                    当前为盘后/休市复盘视图，当日暂未录制到实盘急缩放告警。可前往独立回放控制台，按配置推演全天放缩三角并自由回放：
                  </span>
                  <button
                    type="button"
                    className="btn btn-sm btn-accent"
                    onClick={handleJumpToReplayConsole}
                  >
                    前往复盘回放 →
                  </button>
                </div>
              )}

              {/* ECharts 上下联动双图 */}
              <section className="panel-card chart-panel-card">
                <EnergyDualChart
                  market={market}
                  symbol={selectedSymbol}
                  alerts={alerts}
                  pluginOverlay={pluginOverlays?.bySymbol?.[selectedSymbol] ?? null}
                  slopeWindow={metrics?.slopeWindow ?? monitorConfig?.slopeWindow ?? 5}
                  expandThresholdPct={monitorConfig?.expandThresholdPct}
                  shrinkThresholdPct={monitorConfig?.shrinkThresholdPct}
                  uiZoomFactor={shell?.settings.uiZoomFactor}
                />
                <div className="chart-meta-bar">
                  <span>
                    交易日：{market?.status.tradeDate ?? '—'} vs{' '}
                    {baselineCopy.isMultiDay
                      ? `${baselineCopy.comparisonLabel}（${activeBaselineMeta?.sampleDates.join(' / ') ?? '—'}）`
                      : baselineCopy.isFallback
                        ? `${baselineCopy.comparisonLabel}（${market?.status.prevTradeDate ?? '—'}）`
                        : `基线日：${market?.status.prevTradeDate ?? '—'}`}{' '}
                    · 快照源：
                    {formatProviderLabel(
                      market?.status.activeSnapshotProvider,
                      market?.status.customProviderDisplayName
                    )}{' '}
                    · 分时源：
                    {formatProviderLabel(
                      market?.status.activeIntradayProvider,
                      market?.status.customProviderDisplayName
                    )}{' '}
                    · 更新：
                    {formatClockTime(market?.status.lastUpdatedAt)}
                  </span>
                  {market?.status.degradedReasons.length ? (
                    <span className="tone-warn">
                      降级：{market.status.degradedReasons.join('；')}
                    </span>
                  ) : null}
                </div>
              </section>
            </>
          )}

          {activeTab === 'intradayLine' && <IntradayView symbol={selectedSymbol} snapshot={selectedSnapshot} displayName={displayName} status={market?.status ?? null} market={market} onSymbolChange={setSelectedSymbol} />}

          {activeTab === 'replay' && (
            <ReplayConsolePanel
              monitorConfig={monitorConfig}
              uiZoomFactor={shell?.settings.uiZoomFactor}
              launchRequest={replayLaunchRequest}
              onLaunchRequestConsumed={handleLaunchRequestConsumed}
              onMonitorConfigApplied={(next) => setMonitorConfig(next)}
            />
          )}

          {activeTab === 'watchlist' && (
            <WatchlistPanel
              watchlistRows={watchlistRows}
              market={market}
              globalConfig={monitorConfig}
              onWatchlistChanged={handleWatchlistChanged}
              onJumpToChart={handleJumpToChart}
              onModalOpenChange={handleModalOpenChange}
            />
          )}

          {activeTab === 'alerts' && (
            <AlertsPanel
              alerts={alerts}
              scope={alertScope}
              tradeDate={activeTradeDate}
              isDev={Boolean(shell?.isDev)}
              isDayReplay={Boolean(replay)}
              replayTradeDate={replay?.tradeDate ?? null}
              onScopeChange={setAlertScope}
              onRefresh={() => loadAlerts()}
              onMarkRead={handleMarkAlertRead}
              onMarkAllRead={handleMarkAllAlertsRead}
              onSimulate={handleSimulate}
              onJumpToChart={handleJumpToChart}
            />
          )}

          {activeTab === 'settings' && (
            <SettingsPanel
              shell={shell}
              monitorConfig={monitorConfig}
              watchlistRows={watchlistRows}
              updateState={updateState}
              bossKeyInput={bossKeyInput}
              bossKeyFeedback={bossKeyFeedback}
              cleanupPromptSeq={pendingCleanupPromptSeq}
              activeSubPage={activeSettingsSubPage}
              onSubPageChange={setActiveSettingsSubPage}
              onCleanupPromptConsumed={handleCleanupPromptConsumed}
              onBossKeyInputChange={setBossKeyInput}
              onSaveBossKey={handleSaveBossKey}
              onKeepCurrentBossKey={handleKeepCurrentBossKey}
              onMonitorConfigUpdated={(next) => setMonitorConfig(next)}
              onModalOpenChange={handleModalOpenChange}
              onOpenUpdateChangelog={() => setChangelogModalOpen(true)}
              onCheckUpdates={handleCheckUpdates}
              onToggleAutoCheckUpdate={handleToggleAutoCheckUpdate}
              onStartUpdateDownload={handleStartUpdateDownload}
              onPauseUpdateDownload={handlePauseUpdateDownload}
              onCancelUpdateDownload={handleCancelUpdateDownload}
              onApplyUpdateInstall={handleApplyUpdateInstall}
              onOpenUpdateDownloadFolder={handleOpenUpdateDownloadFolder}
              onOpenExternalUrl={handleOpenExternalUrl}
              onDismissLastUpdateError={handleDismissLastUpdateError}
            />
          )}
        </main>
      </div>

      {changelogModalOpen && updateState?.release && (
        <UpdateChangelogModal
          updateState={updateState}
          onClose={() => setChangelogModalOpen(false)}
          onStartDownload={handleStartUpdateDownload}
          onPauseDownload={handlePauseUpdateDownload}
          onCancelDownload={handleCancelUpdateDownload}
          onApplyInstall={handleApplyUpdateInstall}
          onOpenDownloadFolder={handleOpenUpdateDownloadFolder}
          onOpenExternalUrl={handleOpenExternalUrl}
        />
      )}
      <ZoomToast />
    </div>
  );
}
