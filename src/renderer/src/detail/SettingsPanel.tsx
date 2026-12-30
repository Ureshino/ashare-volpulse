import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import type {
  PluginConfigValues,
  PluginManagerSnapshot,
} from '../../../shared/pluginTypes';
import type {
  BossKeyStatus,
  CustomHttpProviderConfig,
  CustomProviderTokenStatus,
  DatabaseRetentionStats,
  DesktopShellState,
  MonitorConfig,
  SecretStatus,
  UpdateState,
  WatchlistItemRow,
} from '../../../shared/types';
import { ApiKeySection } from './settings/ApiKeySection';
import { AppUpdateSection } from './settings/AppUpdateSection';
import {
  CustomProviderSection,
  hasUnsavedCustomProviderDraft,
  toCustomProviderDraft,
  type CustomProviderFormDraft,
} from './settings/CustomProviderSection';
import { DesktopShellSection } from './settings/DesktopShellSection';
import { IndexDisplaySection } from './settings/IndexDisplaySection';
import {
  MonitorParamsSection,
  hasUnsavedNonBaselineDraft,
  reconcileMonitorParamsDraft,
  toNumericDraftStrings,
  type NumericDraftStrings,
} from './settings/MonitorParamsSection';
import {
  PluginsSection,
  hasPluginAttentionNeeded,
  hasUnsavedPluginConfigDrafts,
} from './settings/PluginsSection';
import { RetentionStatsSection } from './settings/RetentionStatsSection';
import {
  ThresholdRulesSection,
  hasUnsavedThresholdDraft,
  reconcileThresholdRulesDraft,
  toThresholdRulesDraft,
  type ThresholdRulesDraft,
} from './settings/ThresholdRulesSection';
import { UninstallCleanupSection } from './settings/UninstallCleanupSection';
import {
  DEFAULT_SETTINGS_SUBPAGE,
  SETTINGS_SUBPAGES,
  resolveNextSettingsSubPageByKey,
  resolveSettingsNavIndicators,
  resolveSettingsSubPageOnCleanupPrompt,
  type SettingsNavIndicator,
  type SettingsSubPage,
} from './settings/settingsNavigation';

export {
  resolveClickedZoomPct,
  resolveDraggedZoomPct,
  type RealtimeZoomDragAnchor,
} from './settings/DesktopShellSection';
export {
  UninstallCleanupConfirmModal,
  type UninstallCleanupConfirmModalProps,
} from './settings/UninstallCleanupSection';
export {
  DEFAULT_SETTINGS_SUBPAGE,
  SETTINGS_SUBPAGES,
  resolveNextSettingsSubPageByKey,
  resolveSettingsNavIndicators,
  resolveSettingsSubPageOnCleanupPrompt,
  type SettingsNavIndicator,
  type SettingsSubPage,
};

export interface SettingsPanelProps {
  shell: DesktopShellState | null;
  monitorConfig: MonitorConfig | null;
  watchlistRows?: readonly WatchlistItemRow[];
  initialPluginsSnapshot?: PluginManagerSnapshot | null;
  updateState?: UpdateState | null;
  bossKeyInput: string;
  bossKeyFeedback: BossKeyStatus | null;
  cleanupPromptSeq?: number;
  activeSubPage?: SettingsSubPage;
  defaultSubPage?: SettingsSubPage;
  onSubPageChange?: (subPage: SettingsSubPage) => void;
  onCleanupPromptConsumed?: (seq: number) => void;
  onBossKeyInputChange: (val: string) => void;
  onSaveBossKey: () => Promise<void>;
  onKeepCurrentBossKey: () => Promise<void>;
  onMonitorConfigUpdated: (next: MonitorConfig) => void;
  onModalOpenChange?: (open: boolean) => void;
  onOpenUpdateChangelog?: () => void;
  onCheckUpdates?: () => void;
  onToggleAutoCheckUpdate?: (enabled: boolean) => void;
  onStartUpdateDownload?: () => void;
  onPauseUpdateDownload?: () => void;
  onCancelUpdateDownload?: () => void;
  onApplyUpdateInstall?: () => void;
  onOpenUpdateDownloadFolder?: () => void;
  onOpenExternalUrl?: (url: string) => void;
  onDismissLastUpdateError?: () => void;
}

export function SettingsPanel({
  shell,
  monitorConfig,
  watchlistRows = [],
  initialPluginsSnapshot = null,
  updateState = null,
  bossKeyInput,
  bossKeyFeedback,
  cleanupPromptSeq = 0,
  activeSubPage,
  defaultSubPage,
  onSubPageChange,
  onCleanupPromptConsumed,
  onBossKeyInputChange,
  onSaveBossKey,
  onKeepCurrentBossKey,
  onMonitorConfigUpdated,
  onModalOpenChange,
  onOpenUpdateChangelog,
  onCheckUpdates,
  onToggleAutoCheckUpdate,
  onOpenExternalUrl,
}: SettingsPanelProps) {
  const [internalSubPage, setInternalSubPage] = useState<SettingsSubPage>(() =>
    cleanupPromptSeq > 0 ? 'system' : (defaultSubPage ?? DEFAULT_SETTINGS_SUBPAGE)
  );
  const effectiveSubPage = activeSubPage ?? internalSubPage;
  const isControlledSubPage = activeSubPage !== undefined;

  const [isCompactLayout, setIsCompactLayout] = useState(false);
  const contentScrollRef = useRef<HTMLDivElement | null>(null);
  const tabButtonRefs = useRef<Partial<Record<SettingsSubPage, HTMLButtonElement | null>>>({});
  const lastHandledCleanupSeqRef = useRef<number>(
    !isControlledSubPage && cleanupPromptSeq > 0 ? cleanupPromptSeq : 0
  );

  const [effectiveConfig, setEffectiveConfig] = useState<MonitorConfig | null>(monitorConfig);
  const [savingMonitor, setSavingMonitor] = useState(false);
  const [monitorSavedTip, setMonitorSavedTip] = useState<string | null>(null);
  const [monitorError, setMonitorError] = useState<string | null>(null);
  const savedTipTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [monitorDraft, setMonitorDraft] = useState<MonitorConfig | null>(monitorConfig);
  const [monitorNumDraft, setMonitorNumDraft] = useState<NumericDraftStrings | null>(
    monitorConfig ? toNumericDraftStrings(monitorConfig) : null
  );
  const prevMonitorConfigRef = useRef<MonitorConfig | null>(monitorConfig);
  const monitorDraftRef = useRef<MonitorConfig | null>(monitorDraft);
  const monitorNumDraftRef = useRef<NumericDraftStrings | null>(monitorNumDraft);
  monitorDraftRef.current = monitorDraft;
  monitorNumDraftRef.current = monitorNumDraft;

  const [thresholdDraft, setThresholdDraft] = useState<ThresholdRulesDraft | null>(
    monitorConfig ? toThresholdRulesDraft(monitorConfig) : null
  );
  const prevThresholdConfigRef = useRef<MonitorConfig | null>(monitorConfig);
  const thresholdDraftRef = useRef<ThresholdRulesDraft | null>(thresholdDraft);
  thresholdDraftRef.current = thresholdDraft;

  const [secretStatus, setSecretStatus] = useState<SecretStatus | null>(null);
  const [customProviderConfig, setCustomProviderConfig] = useState<CustomHttpProviderConfig | null>(null);
  const [customProviderDraft, setCustomProviderDraft] = useState<CustomProviderFormDraft | null>(null);
  const [customProviderTokenStatus, setCustomProviderTokenStatus] =
    useState<CustomProviderTokenStatus | null>(null);
  const [pluginsSnapshot, setPluginsSnapshot] = useState<PluginManagerSnapshot | null>(
    initialPluginsSnapshot
  );
  const [pluginConfigDrafts, setPluginConfigDrafts] = useState<
    Record<string, PluginConfigValues>
  >({});
  const [retention, setRetention] = useState<DatabaseRetentionStats | null>(null);

  const selectSubPage = useCallback(
    (next: SettingsSubPage) => {
      if (!isControlledSubPage) {
        setInternalSubPage(next);
      }
      onSubPageChange?.(next);
    },
    [isControlledSubPage, onSubPageChange]
  );

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(max-width: 820px)');
    const syncLayout = () => setIsCompactLayout(mq.matches);
    syncLayout();
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', syncLayout);
      return () => mq.removeEventListener('change', syncLayout);
    }
    return undefined;
  }, []);

  useEffect(() => {
    if (monitorConfig) {
      setEffectiveConfig(monitorConfig);
    }
  }, [monitorConfig]);

  useEffect(() => {
    if (!effectiveConfig) return;
    const prevMonitor = prevMonitorConfigRef.current;
    prevMonitorConfigRef.current = effectiveConfig;
    const reconciledMonitor = reconcileMonitorParamsDraft(
      prevMonitor,
      effectiveConfig,
      monitorDraftRef.current,
      monitorNumDraftRef.current,
      false
    );
    monitorDraftRef.current = reconciledMonitor.draft;
    monitorNumDraftRef.current = reconciledMonitor.numDraft;
    setMonitorDraft(reconciledMonitor.draft);
    setMonitorNumDraft(reconciledMonitor.numDraft);

    const prevThreshold = prevThresholdConfigRef.current;
    prevThresholdConfigRef.current = effectiveConfig;
    const reconciledThreshold = reconcileThresholdRulesDraft(
      prevThreshold,
      effectiveConfig,
      thresholdDraftRef.current,
      false
    );
    thresholdDraftRef.current = reconciledThreshold;
    setThresholdDraft(reconciledThreshold);
  }, [effectiveConfig]);

  useEffect(() => {
    const target = resolveSettingsSubPageOnCleanupPrompt(
      effectiveSubPage,
      cleanupPromptSeq,
      lastHandledCleanupSeqRef.current
    );
    if (cleanupPromptSeq > lastHandledCleanupSeqRef.current) {
      lastHandledCleanupSeqRef.current = cleanupPromptSeq;
      if (target !== effectiveSubPage) {
        selectSubPage(target);
      }
    }
  }, [cleanupPromptSeq, effectiveSubPage, selectSubPage]);

  useEffect(() => {
    const pane = contentScrollRef.current;
    if (!pane) return;
    if (typeof pane.scrollTo === 'function') {
      pane.scrollTo({ top: 0 });
    } else {
      pane.scrollTop = 0;
    }
  }, [effectiveSubPage]);

  useEffect(() => {
    return () => {
      if (savedTipTimerRef.current) {
        clearTimeout(savedTipTimerRef.current);
      }
    };
  }, []);

  const loadStorageAndSecret = () => {
    void window.api.getSecretStatus().then(setSecretStatus).catch(() => {});
    void window.api.getDatabaseRetentionStats().then(setRetention).catch(() => {});
    if (typeof window.api.getCustomProviderConfig === 'function') {
      void window.api
        .getCustomProviderConfig()
        .then((cfg) => {
          setCustomProviderConfig(cfg);
          setCustomProviderDraft((prev) => prev ?? toCustomProviderDraft(cfg));
        })
        .catch(() => {});
    }
    if (typeof window.api.getCustomProviderTokenStatus === 'function') {
      void window.api.getCustomProviderTokenStatus().then(setCustomProviderTokenStatus).catch(() => {});
    }
    if (typeof window.api.getPluginsSnapshot === 'function') {
      void window.api.getPluginsSnapshot().then(setPluginsSnapshot).catch(() => {});
    }
  };

  useEffect(() => {
    loadStorageAndSecret();
    const unsubPlugins = window.api.onPluginStateUpdated?.((next) => {
      setPluginsSnapshot(next);
    });
    return () => {
      unsubPlugins?.();
    };
  }, []);

  const showSavedTip = () => {
    setMonitorSavedTip('已保存并实时生效');
    savedTipTimerRef.current = setTimeout(() => {
      setMonitorSavedTip(null);
      savedTipTimerRef.current = null;
    }, 2200);
  };

  const applyMonitorPatch = async (patch: Partial<MonitorConfig>) => {
    setSavingMonitor(true);
    setMonitorSavedTip(null);
    setMonitorError(null);
    if (savedTipTimerRef.current) {
      clearTimeout(savedTipTimerRef.current);
      savedTipTimerRef.current = null;
    }
    try {
      const updated = await window.api.updateMonitorConfig(patch);
      setEffectiveConfig(updated);
      onMonitorConfigUpdated(updated);
      showSavedTip();
    } catch (err: unknown) {
      setMonitorError(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSavingMonitor(false);
    }
  };

  const applyMonitorParamsSave = async (patch: Partial<MonitorConfig>) => {
    setSavingMonitor(true);
    setMonitorSavedTip(null);
    setMonitorError(null);
    if (savedTipTimerRef.current) {
      clearTimeout(savedTipTimerRef.current);
      savedTipTimerRef.current = null;
    }
    try {
      const updated = await window.api.updateMonitorConfig(patch);
      const nextNumDraft = toNumericDraftStrings(updated);
      prevMonitorConfigRef.current = updated;
      monitorDraftRef.current = updated;
      monitorNumDraftRef.current = nextNumDraft;
      setMonitorDraft(updated);
      setMonitorNumDraft(nextNumDraft);
      setEffectiveConfig(updated);
      onMonitorConfigUpdated(updated);
      showSavedTip();
    } catch (err: unknown) {
      setMonitorError(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSavingMonitor(false);
    }
  };

  const applyThresholdPatch = async (
    patch: Pick<MonitorConfig, 'marketThresholds' | 'indexThresholds'>
  ): Promise<MonitorConfig> => {
    setSavingMonitor(true);
    try {
      const updated = await window.api.updateMonitorConfig(patch);
      const nextThresholdDraft = toThresholdRulesDraft(updated);
      prevThresholdConfigRef.current = updated;
      thresholdDraftRef.current = nextThresholdDraft;
      setThresholdDraft(nextThresholdDraft);
      setEffectiveConfig(updated);
      onMonitorConfigUpdated(updated);
      return updated;
    } finally {
      setSavingMonitor(false);
    }
  };

  const handleMonitorDraftChange = (next: MonitorConfig) => {
    monitorDraftRef.current = next;
    setMonitorDraft(next);
  };

  const handleMonitorNumDraftChange = (next: NumericDraftStrings) => {
    monitorNumDraftRef.current = next;
    setMonitorNumDraft(next);
  };

  const handleThresholdDraftChange = (
    updater:
      | ThresholdRulesDraft
      | ((prev: ThresholdRulesDraft | null) => ThresholdRulesDraft | null)
  ) => {
    setThresholdDraft((prev) => {
      const next = typeof updater === 'function' ? updater(prev) : updater;
      thresholdDraftRef.current = next;
      return next;
    });
  };

  const handleNavKeyDown = (e: KeyboardEvent<HTMLButtonElement>, current: SettingsSubPage) => {
    const next = resolveNextSettingsSubPageByKey(current, e.key);
    if (!next) return;
    e.preventDefault();
    selectSubPage(next);
    tabButtonRefs.current[next]?.focus();
  };

  const monitorDirty = Boolean(
    effectiveConfig &&
      monitorDraft &&
      monitorNumDraft &&
      hasUnsavedNonBaselineDraft(effectiveConfig, monitorDraft, monitorNumDraft)
  );
  const thresholdsDirty = Boolean(
    effectiveConfig &&
      thresholdDraft &&
      hasUnsavedThresholdDraft(effectiveConfig, thresholdDraft)
  );
  const customProviderDirty = hasUnsavedCustomProviderDraft(
    customProviderConfig,
    customProviderDraft
  );
  const pluginsDirty = hasUnsavedPluginConfigDrafts(pluginsSnapshot, pluginConfigDrafts);
  const pluginsAttention = hasPluginAttentionNeeded(pluginsSnapshot);
  const navIndicators = resolveSettingsNavIndicators({
    monitorDirty,
    thresholdsDirty,
    customProviderDirty,
    pluginsDirty,
    pluginsAttention,
    bossKeyConflict: Boolean(bossKeyFeedback?.conflictMessage),
    hasUpdate: Boolean(updateState?.hasUpdate),
  });

  return (
    <div className="settings-layout">


      <div className="settings-workspace">
        <nav className="settings-sidebar" aria-label="设置分类">
          <div
            className="settings-nav-list"
            role="tablist"
            aria-orientation={isCompactLayout ? 'horizontal' : 'vertical'}
          >
            {SETTINGS_SUBPAGES.map((page) => {
              const isActive = effectiveSubPage === page.id;
              const indicator = navIndicators[page.id];
              return (
                <button
                  key={page.id}
                  ref={(el) => {
                    tabButtonRefs.current[page.id] = el;
                  }}
                  type="button"
                  role="tab"
                  id={`settings-tab-${page.id}`}
                  aria-selected={isActive}
                  aria-controls={`settings-panel-${page.id}`}
                  tabIndex={isActive ? 0 : -1}
                  className={`settings-nav-item ${isActive ? 'active' : ''}`}
                  onClick={() => selectSubPage(page.id)}
                  onKeyDown={(e) => handleNavKeyDown(e, page.id)}
                >
                  <div className="settings-nav-label-row">
                    <span className="settings-nav-label">{page.label}</span>
                    {indicator && (
                      <span
                        role="img"
                        className={`settings-nav-dot dot-${indicator.tone}`}
                        title={indicator.label}
                        aria-label={indicator.label}
                      />
                    )}
                  </div>
                  <div className="settings-nav-desc">{page.desc}</div>
                </button>
              );
            })}
          </div>
        </nav>

        <div
          ref={contentScrollRef}
          className="settings-content-pane"
          role="tabpanel"
          id={`settings-panel-${effectiveSubPage}`}
          aria-labelledby={`settings-tab-${effectiveSubPage}`}
        >
          {effectiveSubPage === 'monitor' && (
            <>
              <IndexDisplaySection
                monitorConfig={effectiveConfig}
                savingMonitor={savingMonitor}
                onApplyMonitorPatch={applyMonitorPatch}
              />

              <MonitorParamsSection
                monitorConfig={effectiveConfig}
                savingMonitor={savingMonitor}
                monitorSavedTip={monitorSavedTip}
                monitorError={monitorError}
                onApplyMonitorPatch={applyMonitorPatch}
                onSaveMonitorParams={applyMonitorParamsSave}
                draft={monitorDraft}
                numDraft={monitorNumDraft}
                onDraftChange={handleMonitorDraftChange}
                onNumDraftChange={handleMonitorNumDraftChange}
              />
            </>
          )}

          {effectiveSubPage === 'thresholds' && (
            <ThresholdRulesSection
              monitorConfig={effectiveConfig}
              savingMonitor={savingMonitor}
              onSaveThresholdRules={applyThresholdPatch}
              draft={thresholdDraft}
              onDraftChange={handleThresholdDraftChange}
            />
          )}

          {effectiveSubPage === 'desktop' && (
            <DesktopShellSection
              shell={shell}
              bossKeyInput={bossKeyInput}
              bossKeyFeedback={bossKeyFeedback}
              onBossKeyInputChange={onBossKeyInputChange}
              onSaveBossKey={onSaveBossKey}
              onKeepCurrentBossKey={onKeepCurrentBossKey}
            />
          )}

          {effectiveSubPage === 'plugins' && (
            <PluginsSection
              snapshot={pluginsSnapshot}
              configDrafts={pluginConfigDrafts}
              watchlistRows={watchlistRows}
              onSnapshotUpdated={setPluginsSnapshot}
              onConfigDraftChange={(pluginId, nextCfg) =>
                setPluginConfigDrafts((prev) => ({ ...prev, [pluginId]: nextCfg }))
              }
              onConfigDraftReset={(pluginId) =>
                setPluginConfigDrafts((prev) => {
                  const next = { ...prev };
                  delete next[pluginId];
                  return next;
                })
              }
              onOpenExternalUrl={onOpenExternalUrl}
              onModalOpenChange={onModalOpenChange}
            />
          )}

          {effectiveSubPage === 'system' && (
            <>
              <ApiKeySection
                secretStatus={secretStatus}
                onSecretStatusChange={setSecretStatus}
              />

              <CustomProviderSection
                config={customProviderConfig}
                draft={customProviderDraft}
                tokenStatus={customProviderTokenStatus}
                onDraftChange={setCustomProviderDraft}
                onConfigSaved={(saved) => {
                  setCustomProviderConfig(saved);
                  setCustomProviderDraft(toCustomProviderDraft(saved));
                }}
                onTokenStatusChange={setCustomProviderTokenStatus}
                onOpenExternalUrl={onOpenExternalUrl}
              />

              <RetentionStatsSection
                retention={retention}
                onRefresh={loadStorageAndSecret}
              />

              <AppUpdateSection
                updateState={updateState}
                onToggleAutoCheckUpdate={onToggleAutoCheckUpdate}
                onOpenUpdateChangelog={onOpenUpdateChangelog}
                onCheckUpdates={onCheckUpdates}
              />

              <UninstallCleanupSection
                cleanupPromptSeq={cleanupPromptSeq}
                onCleanupPromptConsumed={onCleanupPromptConsumed}
                onModalOpenChange={onModalOpenChange}
              />
            </>
          )}
        </div>
      </div>
    </div>
  );
}
