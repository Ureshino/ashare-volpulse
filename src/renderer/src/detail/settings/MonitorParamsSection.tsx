import { useEffect, useRef, useState } from 'react';
import { ALLOWED_BASELINE_MODES, ALLOWED_SLOPE_WINDOWS } from '../../../../shared/constants';
import type {
  AlertMatchModeType,
  BaselineMode,
  MonitorConfig,
  SlopeWindowOption,
} from '../../../../shared/types';

export interface NumericDraftStrings {
  expandThresholdPct: string;
  shrinkThresholdPct: string;
  surgeSlopeThreshold: string;
  surgeMultipleThreshold: string;
  shrinkSlopeThreshold: string;
  shrinkMultipleThreshold: string;
  cooldownMinutes: string;
}

export function toNumericDraftStrings(cfg: MonitorConfig): NumericDraftStrings {
  return {
    expandThresholdPct: String(cfg.expandThresholdPct),
    shrinkThresholdPct: String(cfg.shrinkThresholdPct),
    surgeSlopeThreshold: String(cfg.surgeSlopeThreshold),
    surgeMultipleThreshold: String(cfg.surgeMultipleThreshold),
    shrinkSlopeThreshold: String(cfg.shrinkSlopeThreshold),
    shrinkMultipleThreshold: String(cfg.shrinkMultipleThreshold),
    cooldownMinutes: String(cfg.cooldownMinutes),
  };
}

function areNonBaselineMonitorParamsEqual(prev: MonitorConfig, next: MonitorConfig): boolean {
  return (
    prev.pollingIntervalSec === next.pollingIntervalSec &&
    prev.expandThresholdPct === next.expandThresholdPct &&
    prev.shrinkThresholdPct === next.shrinkThresholdPct &&
    prev.slopeWindow === next.slopeWindow &&
    prev.alertsEnabled === next.alertsEnabled &&
    prev.surgeSlopeThreshold === next.surgeSlopeThreshold &&
    prev.surgeMultipleThreshold === next.surgeMultipleThreshold &&
    prev.shrinkSlopeThreshold === next.shrinkSlopeThreshold &&
    prev.shrinkMultipleThreshold === next.shrinkMultipleThreshold &&
    prev.matchMode === next.matchMode &&
    prev.cooldownMinutes === next.cooldownMinutes
  );
}

/**
 * 协调远端 monitorConfig 更新与本地表单草稿：
 * - 当非基线监控参数均未变化（含基线即时切换、invoke 与 MONITOR_CONFIG_UPDATED 双推送重复克隆、或仅改指数展示）
 *   且非显式保存表单触发（forceSync=false）时，保留同卡片未保存草稿并仅同步最新 baselineMode/指数列表；
 * - 首次加载、显式保存表单（forceSync=true）或远端其余参数变更时，全量同步最新配置。
 */
export function reconcileMonitorParamsDraft(
  prevConfig: MonitorConfig | null,
  nextConfig: MonitorConfig,
  currentDraft: MonitorConfig | null,
  currentNumDraft: NumericDraftStrings | null,
  forceSync = false
): { draft: MonitorConfig; numDraft: NumericDraftStrings } {
  if (
    !forceSync &&
    prevConfig &&
    currentDraft &&
    currentNumDraft &&
    areNonBaselineMonitorParamsEqual(prevConfig, nextConfig)
  ) {
    return {
      draft: {
        ...currentDraft,
        baselineMode: nextConfig.baselineMode,
        enabledCoreIndices: nextConfig.enabledCoreIndices,
        enabledOptionalIndices: nextConfig.enabledOptionalIndices,
      },
      numDraft: currentNumDraft,
    };
  }
  return {
    draft: nextConfig,
    numDraft: toNumericDraftStrings(nextConfig),
  };
}

export function hasUnsavedNonBaselineDraft(
  committed: MonitorConfig,
  draft: MonitorConfig,
  numDraft: NumericDraftStrings
): boolean {
  return (
    draft.pollingIntervalSec !== committed.pollingIntervalSec ||
    draft.slopeWindow !== committed.slopeWindow ||
    draft.alertsEnabled !== committed.alertsEnabled ||
    draft.matchMode !== committed.matchMode ||
    numDraft.expandThresholdPct !== String(committed.expandThresholdPct) ||
    numDraft.shrinkThresholdPct !== String(committed.shrinkThresholdPct) ||
    numDraft.surgeSlopeThreshold !== String(committed.surgeSlopeThreshold) ||
    numDraft.surgeMultipleThreshold !== String(committed.surgeMultipleThreshold) ||
    numDraft.shrinkSlopeThreshold !== String(committed.shrinkSlopeThreshold) ||
    numDraft.shrinkMultipleThreshold !== String(committed.shrinkMultipleThreshold) ||
    numDraft.cooldownMinutes !== String(committed.cooldownMinutes)
  );
}

function parseFiniteOrFallback(raw: string, fallback: number): number {
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : fallback;
}

export interface MonitorParamsSectionProps {
  monitorConfig: MonitorConfig | null;
  savingMonitor: boolean;
  monitorSavedTip: string | null;
  monitorError: string | null;
  onApplyMonitorPatch: (patch: Partial<MonitorConfig>) => Promise<void>;
  draft?: MonitorConfig | null;
  numDraft?: NumericDraftStrings | null;
  onDraftChange?: (next: MonitorConfig) => void;
  onNumDraftChange?: (next: NumericDraftStrings) => void;
  onSaveMonitorParams?: (patch: Partial<MonitorConfig>) => Promise<void>;
}

/** 区块 2：行情轮询与放缩量/斜率告警参数（含数值草稿输入保护） */
export function MonitorParamsSection({
  monitorConfig,
  savingMonitor,
  monitorSavedTip,
  monitorError,
  onApplyMonitorPatch,
  draft: controlledDraft,
  numDraft: controlledNumDraft,
  onDraftChange,
  onNumDraftChange,
  onSaveMonitorParams,
}: MonitorParamsSectionProps) {
  const isControlled = controlledDraft !== undefined && controlledNumDraft !== undefined;
  const [internalDraft, setInternalDraft] = useState<MonitorConfig | null>(monitorConfig);
  const [internalNumDraft, setInternalNumDraft] = useState<NumericDraftStrings | null>(
    monitorConfig ? toNumericDraftStrings(monitorConfig) : null
  );
  const [pendingBaselineMode, setPendingBaselineMode] = useState<BaselineMode | null>(null);
  const prevConfigRef = useRef<MonitorConfig | null>(monitorConfig);
  const draftRef = useRef<MonitorConfig | null>(isControlled ? controlledDraft : internalDraft);
  const numDraftRef = useRef<NumericDraftStrings | null>(
    isControlled ? controlledNumDraft : internalNumDraft
  );
  const forceSyncNextConfigRef = useRef(false);

  const draft = isControlled ? controlledDraft : internalDraft;
  const numDraft = isControlled ? controlledNumDraft : internalNumDraft;
  draftRef.current = draft;
  numDraftRef.current = numDraft;

  const updateDraft = (next: MonitorConfig) => {
    if (isControlled) {
      onDraftChange?.(next);
    } else {
      setInternalDraft(next);
    }
  };

  const updateNumDraft = (next: NumericDraftStrings) => {
    if (isControlled) {
      onNumDraftChange?.(next);
    } else {
      setInternalNumDraft(next);
    }
  };

  useEffect(() => {
    if (isControlled) return;
    if (monitorError) {
      forceSyncNextConfigRef.current = false;
    }
  }, [isControlled, monitorError]);

  useEffect(() => {
    if (isControlled) return;
    if (monitorConfig) {
      const prev = prevConfigRef.current;
      const forceSync = forceSyncNextConfigRef.current;
      forceSyncNextConfigRef.current = false;
      prevConfigRef.current = monitorConfig;
      const reconciled = reconcileMonitorParamsDraft(
        prev,
        monitorConfig,
        draftRef.current,
        numDraftRef.current,
        forceSync
      );
      setInternalDraft(reconciled.draft);
      setInternalNumDraft(reconciled.numDraft);
    }
  }, [isControlled, monitorConfig]);

  const committedBaselineMode: BaselineMode = monitorConfig?.baselineMode ?? 'prev_day';
  const activeBaselineMode: BaselineMode = pendingBaselineMode ?? committedBaselineMode;
  const hasUnsavedOtherDraft = Boolean(
    monitorConfig && draft && numDraft && hasUnsavedNonBaselineDraft(monitorConfig, draft, numDraft)
  );

  const handleSelectBaselineMode = async (mode: BaselineMode) => {
    if (!monitorConfig || savingMonitor || mode === committedBaselineMode) return;
    if (!isControlled) {
      forceSyncNextConfigRef.current = false;
    }
    setPendingBaselineMode(mode);
    try {
      await onApplyMonitorPatch({ baselineMode: mode });
    } finally {
      setPendingBaselineMode(null);
    }
  };

  const handleSaveMonitorDraft = () => {
    if (!draft || !numDraft) return;
    if (!isControlled) {
      forceSyncNextConfigRef.current = true;
    }
    const payload: Partial<MonitorConfig> = {
      pollingIntervalSec: draft.pollingIntervalSec,
      baselineMode: committedBaselineMode,
      slopeWindow: draft.slopeWindow,
      alertsEnabled: draft.alertsEnabled,
      matchMode: draft.matchMode,
      expandThresholdPct: parseFiniteOrFallback(
        numDraft.expandThresholdPct,
        draft.expandThresholdPct
      ),
      shrinkThresholdPct: parseFiniteOrFallback(
        numDraft.shrinkThresholdPct,
        draft.shrinkThresholdPct
      ),
      surgeSlopeThreshold: parseFiniteOrFallback(
        numDraft.surgeSlopeThreshold,
        draft.surgeSlopeThreshold
      ),
      surgeMultipleThreshold: parseFiniteOrFallback(
        numDraft.surgeMultipleThreshold,
        draft.surgeMultipleThreshold
      ),
      shrinkSlopeThreshold: parseFiniteOrFallback(
        numDraft.shrinkSlopeThreshold,
        draft.shrinkSlopeThreshold
      ),
      shrinkMultipleThreshold: parseFiniteOrFallback(
        numDraft.shrinkMultipleThreshold,
        draft.shrinkMultipleThreshold
      ),
      cooldownMinutes: parseFiniteOrFallback(numDraft.cooldownMinutes, draft.cooldownMinutes),
    };
    const saveHandler = onSaveMonitorParams ?? onApplyMonitorPatch;
    void saveHandler(payload);
  };

  return (
    <section className="panel-card">
      <h2 className="panel-title">
        <span>监控频率、放缩量与斜率告警参数（即时生效并持久化）</span>
        <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
          {hasUnsavedOtherDraft ? (
            <span className="badge badge-warn">
              {monitorSavedTip ? '对比基线已生效（其余草稿待保存）' : '有未保存参数草稿'}
            </span>
          ) : (
            monitorSavedTip && <span className="badge badge-down">{monitorSavedTip}</span>
          )}
          {monitorError && <span className="badge badge-warn">{monitorError}</span>}
          <button
            type="button"
            className="btn btn-accent"
            disabled={!draft || !numDraft || savingMonitor}
            onClick={handleSaveMonitorDraft}
          >
            {savingMonitor ? '应用中…' : '保存并立即生效'}
          </button>
        </div>
      </h2>

      {draft && numDraft && (
        <div className="settings-grid">
          <div className="setting-row">
            <div>
              <div>对比基线</div>
              <div className="setting-desc">
                作用于累计同比、放缩量状态、滚动斜率与急缩放告警（全天预测继续沿用多日占比模板；不足 2 个完整日自动回退上一交易日）
              </div>
            </div>
            <div className="segmented-group" role="radiogroup" aria-label="对比基线">
              {ALLOWED_BASELINE_MODES.map((mode: BaselineMode) => (
                <button
                  key={mode}
                  type="button"
                  role="radio"
                  aria-checked={activeBaselineMode === mode}
                  disabled={savingMonitor}
                  className={`seg-btn ${activeBaselineMode === mode ? 'active' : ''}`}
                  onClick={() => void handleSelectBaselineMode(mode)}
                >
                  {mode === 'prev_day' ? '上一交易日' : '近 5 日同期均值'}
                </button>
              ))}
            </div>
          </div>

          <div className="setting-row">
            <div>
              <div>盘中快照刷新周期（{draft.pollingIntervalSec} 秒）</div>
              <div className="setting-desc">支持 3–15 秒；异常或限流时自动触发退避降频</div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <input
                type="range"
                min={3}
                max={15}
                step={1}
                value={draft.pollingIntervalSec}
                onChange={(e) =>
                  updateDraft({ ...draft, pollingIntervalSec: Number(e.target.value) })
                }
              />
              <span className="muted-mono" style={{ width: '32px', textAlign: 'right' }}>
                {draft.pollingIntervalSec}s
              </span>
            </div>
          </div>

          <div className="setting-row">
            <div>
              <div>
                放量 / 缩量判定阈值（
                {activeBaselineMode === 'avg_5d' ? '同比近 5 日同期均值' : '同比昨日同期'}）
              </div>
              <div className="setting-desc">默认 ≥ +5% 判放量、≤ -5% 判缩量，其余为平量</div>
            </div>
            <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
              <label className="inline-num">
                <span>放量 ≥</span>
                <input
                  type="number"
                  step="0.5"
                  className="num-input"
                  value={numDraft.expandThresholdPct}
                  onChange={(e) =>
                    updateNumDraft({ ...numDraft, expandThresholdPct: e.target.value })
                  }
                />
                <span>%</span>
              </label>
              <label className="inline-num">
                <span>缩量 ≤</span>
                <input
                  type="number"
                  step="0.5"
                  className="num-input"
                  value={numDraft.shrinkThresholdPct}
                  onChange={(e) =>
                    updateNumDraft({ ...numDraft, shrinkThresholdPct: e.target.value })
                  }
                />
                <span>%</span>
              </label>
            </div>
          </div>

          <div className="setting-row">
            <div>
              <div>滚动斜率窗口长度</div>
              <div className="setting-desc">作用于 OLS 斜率曲线与区间增量倍数（折叠午休后连续计算）</div>
            </div>
            <div className="segmented-group">
              {ALLOWED_SLOPE_WINDOWS.map((w) => (
                <button
                  key={w}
                  type="button"
                  className={`seg-btn ${draft.slopeWindow === w ? 'active' : ''}`}
                  onClick={() => updateDraft({ ...draft, slopeWindow: w as SlopeWindowOption })}
                >
                  {w} 分钟
                </button>
              ))}
            </div>
          </div>

          <div className="setting-row">
            <div>
              <div>快速放量（急放）触发阈值</div>
              <div className="setting-desc">默认边际量比斜率 ≥ +3.0%/分，区间增量倍数 ≥ 1.5x</div>
            </div>
            <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
              <label className="inline-num">
                <span>斜率 ≥</span>
                <input
                  type="number"
                  step="0.1"
                  className="num-input"
                  value={numDraft.surgeSlopeThreshold}
                  onChange={(e) =>
                    updateNumDraft({ ...numDraft, surgeSlopeThreshold: e.target.value })
                  }
                />
                <span>%/分</span>
              </label>
              <label className="inline-num">
                <span>倍数 ≥</span>
                <input
                  type="number"
                  step="0.05"
                  className="num-input"
                  value={numDraft.surgeMultipleThreshold}
                  onChange={(e) =>
                    updateNumDraft({ ...numDraft, surgeMultipleThreshold: e.target.value })
                  }
                />
                <span>x</span>
              </label>
            </div>
          </div>

          <div className="setting-row">
            <div>
              <div>快速缩量（急缩）触发阈值</div>
              <div className="setting-desc">默认边际量比斜率 ≤ -3.0%/分，区间增量倍数 ≤ 0.65x</div>
            </div>
            <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
              <label className="inline-num">
                <span>斜率 ≤</span>
                <input
                  type="number"
                  step="0.1"
                  className="num-input"
                  value={numDraft.shrinkSlopeThreshold}
                  onChange={(e) =>
                    updateNumDraft({ ...numDraft, shrinkSlopeThreshold: e.target.value })
                  }
                />
                <span>%/分</span>
              </label>
              <label className="inline-num">
                <span>倍数 ≤</span>
                <input
                  type="number"
                  step="0.05"
                  className="num-input"
                  value={numDraft.shrinkMultipleThreshold}
                  onChange={(e) =>
                    updateNumDraft({ ...numDraft, shrinkMultipleThreshold: e.target.value })
                  }
                />
                <span>x</span>
              </label>
            </div>
          </div>

          <div className="setting-row">
            <div>
              <div>双指标组合模式、冷却时长与告警总开关</div>
              <div className="setting-desc">同标的同方向触发后在冷却期内不重复弹窗与发声</div>
            </div>
            <div style={{ display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' }}>
              <div className="segmented-group">
                {(['AND', 'OR'] as AlertMatchModeType[]).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    className={`seg-btn ${draft.matchMode === mode ? 'active' : ''}`}
                    onClick={() => updateDraft({ ...draft, matchMode: mode })}
                  >
                    {mode === 'AND' ? '且 (AND)' : '或 (OR)'}
                  </button>
                ))}
              </div>
              <label className="inline-num">
                <span>冷却</span>
                <input
                  type="number"
                  min={1}
                  max={120}
                  step={1}
                  className="num-input"
                  value={numDraft.cooldownMinutes}
                  onChange={(e) =>
                    updateNumDraft({ ...numDraft, cooldownMinutes: e.target.value })
                  }
                />
                <span>分</span>
              </label>
              <label className="inline-check">
                <input
                  type="checkbox"
                  checked={draft.alertsEnabled}
                  onChange={(e) => updateDraft({ ...draft, alertsEnabled: e.target.checked })}
                />
                <span>启用全局告警</span>
              </label>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
