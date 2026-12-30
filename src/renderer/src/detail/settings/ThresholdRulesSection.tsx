import { useEffect, useMemo, useRef, useState } from 'react';
import {
  CORE_INDEX_SYMBOLS,
  MANAGED_DISPLAY_INDICES,
  MAX_MARKET_MILESTONES,
  type ManagedDisplayIndexSymbol,
} from '../../../../shared/constants';
import {
  DEFAULT_MARKET_THRESHOLD_RULES,
  hasAnySymbolThresholdRule,
  parseMilestonesTextInput,
  parseOptionalAmountYiInput,
  parseOptionalChangePctAboveInput,
  parseOptionalChangePctBelowInput,
  parseOptionalPriceInput,
  sanitizeIndexThresholdRules,
  sanitizeMarketThresholdRules,
} from '../../../../shared/thresholdRules';
import type {
  ManagedIndexThresholdMap,
  MarketThresholdRules,
  MonitorConfig,
} from '../../../../shared/types';

export interface IndexRuleDraftRow {
  enabled: boolean;
  priceAbove: string;
  priceBelow: string;
  changePctAbove: string;
  changePctBelow: string;
}

export interface ThresholdRulesDraft {
  milestonesText: string;
  predictedAboveYi: string;
  predictedBelowYi: string;
  indices: Record<ManagedDisplayIndexSymbol, IndexRuleDraftRow>;
}

export function toThresholdRulesDraft(cfg: MonitorConfig): ThresholdRulesDraft {
  const market = sanitizeMarketThresholdRules(cfg.marketThresholds, DEFAULT_MARKET_THRESHOLD_RULES);
  const indexMap = sanitizeIndexThresholdRules(cfg.indexThresholds, {});

  const indices = {} as Record<ManagedDisplayIndexSymbol, IndexRuleDraftRow>;
  for (const meta of MANAGED_DISPLAY_INDICES) {
    const sym = meta.symbol as ManagedDisplayIndexSymbol;
    const rule = indexMap[sym];
    indices[sym] = {
      // 未配置阈值规则的指数默认未勾选；已配置规则时按已保存 enabled 状态回显
      enabled: Boolean(rule && rule.enabled !== false),
      priceAbove: rule?.priceAbove !== undefined ? String(rule.priceAbove) : '',
      priceBelow: rule?.priceBelow !== undefined ? String(rule.priceBelow) : '',
      changePctAbove: rule?.changePctAbove !== undefined ? String(rule.changePctAbove) : '',
      changePctBelow: rule?.changePctBelow !== undefined ? String(rule.changePctBelow) : '',
    };
  }

  return {
    milestonesText: market.turnoverMilestonesYi.join(', '),
    predictedAboveYi: market.predictedAboveYi !== null ? String(market.predictedAboveYi) : '',
    predictedBelowYi: market.predictedBelowYi !== null ? String(market.predictedBelowYi) : '',
    indices,
  };
}

function areThresholdConfigsEqual(prev: MonitorConfig, next: MonitorConfig): boolean {
  const prevMarket = sanitizeMarketThresholdRules(prev.marketThresholds, DEFAULT_MARKET_THRESHOLD_RULES);
  const nextMarket = sanitizeMarketThresholdRules(next.marketThresholds, DEFAULT_MARKET_THRESHOLD_RULES);
  const prevIndices = sanitizeIndexThresholdRules(prev.indexThresholds, {});
  const nextIndices = sanitizeIndexThresholdRules(next.indexThresholds, {});
  return (
    JSON.stringify(prevMarket) === JSON.stringify(nextMarket) &&
    JSON.stringify(prevIndices) === JSON.stringify(nextIndices)
  );
}

/**
 * 协调远端 monitorConfig 更新与阈值规则表单草稿：
 * 当仅其他设置项变更（如基线切换、轮询周期或指数展示勾选）或 IPC 重复推送相同配置时，
 * 保留用户正在编辑的阈值规则草稿不被意外冲刷。
 */
export function reconcileThresholdRulesDraft(
  prevConfig: MonitorConfig | null,
  nextConfig: MonitorConfig,
  currentDraft: ThresholdRulesDraft | null,
  forceSync = false
): ThresholdRulesDraft {
  if (!forceSync && prevConfig && currentDraft && areThresholdConfigsEqual(prevConfig, nextConfig)) {
    return currentDraft;
  }
  return toThresholdRulesDraft(nextConfig);
}

/** 比较阈值规则草稿与当前已提交配置，判断是否存在未保存修改 */
export function hasUnsavedThresholdDraft(
  committed: MonitorConfig,
  draft: ThresholdRulesDraft
): boolean {
  const baseline = toThresholdRulesDraft(committed);
  if (
    draft.milestonesText !== baseline.milestonesText ||
    draft.predictedAboveYi !== baseline.predictedAboveYi ||
    draft.predictedBelowYi !== baseline.predictedBelowYi
  ) {
    return true;
  }
  for (const meta of MANAGED_DISPLAY_INDICES) {
    const sym = meta.symbol as ManagedDisplayIndexSymbol;
    const curRow = draft.indices[sym];
    const baseRow = baseline.indices[sym];
    if (!curRow) {
      return true;
    }
    if (
      curRow.enabled !== baseRow.enabled ||
      curRow.priceAbove !== baseRow.priceAbove ||
      curRow.priceBelow !== baseRow.priceBelow ||
      curRow.changePctAbove !== baseRow.changePctAbove ||
      curRow.changePctBelow !== baseRow.changePctBelow
    ) {
      return true;
    }
  }
  return false;
}

export type ThresholdRulesValidationResult =
  | {
      ok: true;
      marketThresholds: MarketThresholdRules;
      indexThresholds: ManagedIndexThresholdMap;
    }
  | {
      ok: false;
      error: string;
    };

function hasAnyDraftInput(row: IndexRuleDraftRow): boolean {
  return Boolean(
    row.priceAbove.trim() ||
      row.priceBelow.trim() ||
      row.changePctAbove.trim() ||
      row.changePctBelow.trim()
  );
}

/**
 * 更新单只指数草稿行：
 * - 显式切换复选框时严格尊重用户选择；
 * - 从「全空且未勾选」首次填入任意阈值时自动勾选启用，避免漏勾；
 * - 将全部 4 个输入框清空时自动恢复未勾选状态。
 */
export function applyIndexRowPatch(
  prevRow: IndexRuleDraftRow,
  patch: Partial<IndexRuleDraftRow>
): IndexRuleDraftRow {
  const nextRow: IndexRuleDraftRow = { ...prevRow, ...patch };
  if (patch.enabled !== undefined) {
    return nextRow;
  }
  const hadAnyBefore = hasAnyDraftInput(prevRow);
  const hasAnyAfter = hasAnyDraftInput(nextRow);
  if (!hadAnyBefore && hasAnyAfter && !prevRow.enabled) {
    return { ...nextRow, enabled: true };
  }
  if (hadAnyBefore && !hasAnyAfter && prevRow.enabled) {
    return { ...nextRow, enabled: false };
  }
  return nextRow;
}

/** 严格校验设置页阈值提醒草稿并生成持久化载荷；任意非法输入一律拒绝并定位具体字段 */
export function validateAndBuildThresholdRulesPatch(
  draft: ThresholdRulesDraft
): ThresholdRulesValidationResult {
  const milestonesRes = parseMilestonesTextInput(draft.milestonesText);
  if (!milestonesRes.ok) {
    return { ok: false, error: milestonesRes.error ?? '两市里程碑输入无效' };
  }

  const predictAboveRes = parseOptionalAmountYiInput(draft.predictedAboveYi, '两市预测高于');
  if (!predictAboveRes.ok) {
    return { ok: false, error: predictAboveRes.error ?? '两市预测高于金额无效' };
  }

  const predictBelowRes = parseOptionalAmountYiInput(draft.predictedBelowYi, '两市预测低于');
  if (!predictBelowRes.ok) {
    return { ok: false, error: predictBelowRes.error ?? '两市预测低于金额无效' };
  }

  const indexThresholds: ManagedIndexThresholdMap = {};
  for (const meta of MANAGED_DISPLAY_INDICES) {
    const sym = meta.symbol as ManagedDisplayIndexSymbol;
    const row = draft.indices[sym];
    if (!row) continue;

    const pAbove = parseOptionalPriceInput(row.priceAbove, `${meta.name}价格上破`);
    if (!pAbove.ok) return { ok: false, error: pAbove.error! };

    const pBelow = parseOptionalPriceInput(row.priceBelow, `${meta.name}价格下破`);
    if (!pBelow.ok) return { ok: false, error: pBelow.error! };

    const pctAbove = parseOptionalChangePctAboveInput(row.changePctAbove, `${meta.name}涨幅达到`);
    if (!pctAbove.ok) return { ok: false, error: pctAbove.error! };

    const pctBelow = parseOptionalChangePctBelowInput(row.changePctBelow, `${meta.name}跌幅达到`);
    if (!pctBelow.ok) return { ok: false, error: pctBelow.error! };

    const rule = {
      ...(pAbove.value !== undefined ? { priceAbove: pAbove.value } : {}),
      ...(pBelow.value !== undefined ? { priceBelow: pBelow.value } : {}),
      ...(pctAbove.value !== undefined ? { changePctAbove: pctAbove.value } : {}),
      ...(pctBelow.value !== undefined ? { changePctBelow: pctBelow.value } : {}),
    };

    if (hasAnySymbolThresholdRule(rule)) {
      indexThresholds[sym] = {
        ...rule,
        enabled: row.enabled,
      };
    }
  }

  return {
    ok: true,
    marketThresholds: {
      turnoverMilestonesYi: milestonesRes.value,
      predictedAboveYi: predictAboveRes.value,
      predictedBelowYi: predictBelowRes.value,
    },
    indexThresholds,
  };
}

export interface ThresholdRulesSectionProps {
  monitorConfig: MonitorConfig | null;
  savingMonitor?: boolean;
  onSaveThresholdRules: (
    patch: Pick<MonitorConfig, 'marketThresholds' | 'indexThresholds'>
  ) => Promise<MonitorConfig>;
  draft?: ThresholdRulesDraft | null;
  onDraftChange?: (
    updater:
      | ThresholdRulesDraft
      | ((prev: ThresholdRulesDraft | null) => ThresholdRulesDraft | null)
  ) => void;
}

/** 区块 3：阈值提醒（两市成交额里程碑 / 全天预测阈值 + 核心/扩展指数价格与涨跌幅提醒） */
export function ThresholdRulesSection({
  monitorConfig,
  savingMonitor = false,
  onSaveThresholdRules,
  draft: controlledDraft,
  onDraftChange,
}: ThresholdRulesSectionProps) {
  const isControlled = controlledDraft !== undefined;
  const [internalDraft, setInternalDraft] = useState<ThresholdRulesDraft | null>(
    monitorConfig ? toThresholdRulesDraft(monitorConfig) : null
  );
  const [saving, setSaving] = useState(false);
  const [savedTip, setSavedTip] = useState<string | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);

  const draft = isControlled ? controlledDraft : internalDraft;
  const prevConfigRef = useRef<MonitorConfig | null>(monitorConfig);
  const draftRef = useRef<ThresholdRulesDraft | null>(draft);
  const mountedRef = useRef(true);
  const tipTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  draftRef.current = draft;

  const updateDraft = (
    updater:
      | ThresholdRulesDraft
      | ((prev: ThresholdRulesDraft | null) => ThresholdRulesDraft | null)
  ) => {
    if (isControlled) {
      onDraftChange?.(updater);
    } else {
      setInternalDraft(updater);
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (tipTimerRef.current) {
        clearTimeout(tipTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (isControlled) return;
    if (!monitorConfig) return;
    const prev = prevConfigRef.current;
    prevConfigRef.current = monitorConfig;
    const nextDraft = reconcileThresholdRulesDraft(prev, monitorConfig, draftRef.current, false);
    setInternalDraft(nextDraft);
  }, [isControlled, monitorConfig]);

  const displayedIndexSet = useMemo(() => {
    const core = monitorConfig?.enabledCoreIndices ?? CORE_INDEX_SYMBOLS;
    const optional = monitorConfig?.enabledOptionalIndices ?? [];
    return new Set<string>([...core, ...optional]);
  }, [monitorConfig?.enabledCoreIndices, monitorConfig?.enabledOptionalIndices]);

  const milestonePreview = useMemo(() => {
    if (!draft) return null;
    return parseMilestonesTextInput(draft.milestonesText);
  }, [draft]);

  const updateIndexRow = (
    symbol: ManagedDisplayIndexSymbol,
    patch: Partial<IndexRuleDraftRow>
  ) => {
    updateDraft((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        indices: {
          ...prev.indices,
          [symbol]: applyIndexRowPatch(prev.indices[symbol], patch),
        },
      };
    });
    setValidationError(null);
  };

  const handleSave = async () => {
    if (!draft || saving || savingMonitor) return;
    const validated = validateAndBuildThresholdRulesPatch(draft);
    if (!validated.ok) {
      setValidationError(validated.error);
      setSavedTip(null);
      return;
    }

    setSaving(true);
    setValidationError(null);
    setSavedTip(null);
    if (tipTimerRef.current) {
      clearTimeout(tipTimerRef.current);
      tipTimerRef.current = null;
    }

    try {
      const updated = await onSaveThresholdRules({
        marketThresholds: validated.marketThresholds,
        indexThresholds: validated.indexThresholds,
      });
      if (!mountedRef.current) return;
      // 直接基于本次保存权威返回值规范化回显，彻底免疫无关 IPC 推送竞态与双推送冲刷草稿
      prevConfigRef.current = updated;
      updateDraft(toThresholdRulesDraft(updated));
      setSavedTip('阈值规则已保存并生效');
      tipTimerRef.current = setTimeout(() => {
        if (!mountedRef.current) return;
        setSavedTip(null);
        tipTimerRef.current = null;
      }, 2400);
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      setValidationError(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (mountedRef.current) {
        setSaving(false);
      }
    }
  };

  return (
    <section className="panel-card">
      <h2 className="panel-title">
        <span>阈值提醒：两市成交额里程碑、预测与指数价位/涨跌幅（当日每规则最多一次）</span>
        <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
          {savedTip && <span className="badge badge-down">{savedTip}</span>}
          {monitorConfig && !monitorConfig.alertsEnabled && (
            <span className="badge badge-warn">全局告警已关闭</span>
          )}
          <button
            type="button"
            className="btn btn-accent"
            disabled={!draft || saving || savingMonitor}
            onClick={() => void handleSave()}
          >
            {saving ? '保存中…' : '保存阈值规则'}
          </button>
        </div>
      </h2>

      <div className="setting-desc" style={{ marginBottom: '10px' }}>
        仅在连续竞价（09:30–11:30、13:00–15:00）观测到穿越时触发；首次观测已满足的规则自动标为当日已达成，不补发提醒。自选股的价格/涨跌幅提醒请在「自选股管理 → 阈值」中配置。
      </div>

      {validationError && (
        <div className="modal-error-banner" role="alert" style={{ marginBottom: '10px' }}>
          ⚠ {validationError}
        </div>
      )}

      {draft && (
        <div className="settings-grid">
          {/* 两市累计成交额里程碑 */}
          <div className="setting-row setting-row-stack">
            <div>
              <div>两市累计成交额里程碑（单位：亿元）</div>
              <div className="setting-desc">
                支持逗号或空格分隔多档（自动去重升序，最多 {MAX_MARKET_MILESTONES} 档，单档范围 (0, 1,000,000] 亿），留空表示不启用
              </div>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', width: '100%' }}>
              <input
                type="text"
                className="text-input threshold-milestones-input"
                aria-label="两市累计成交额里程碑"
                placeholder="例如：10000, 12000, 15000"
                value={draft.milestonesText}
                onChange={(e) => {
                  updateDraft({ ...draft, milestonesText: e.target.value });
                  setValidationError(null);
                }}
              />
              {milestonePreview && !milestonePreview.ok ? (
                <div className="tone-warn" style={{ fontSize: '11px' }}>
                  {milestonePreview.error}
                </div>
              ) : milestonePreview && milestonePreview.value.length > 0 ? (
                <div className="setting-desc">
                  有效档位（{milestonePreview.value.length}/{MAX_MARKET_MILESTONES}）：
                  {milestonePreview.value.map((v) => `${v}亿`).join(' · ')}
                </div>
              ) : null}
            </div>
          </div>

          {/* 两市全天预测成交额 */}
          <div className="setting-row">
            <div>
              <div>两市全天预测成交额阈值（单位：亿元）</div>
              <div className="setting-desc">
                10:00 后解禁判定（避开早盘预测波动）；留空表示不启用
              </div>
            </div>
            <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
              <label className="inline-num">
                <span>预测高于</span>
                <input
                  type="text"
                  inputMode="decimal"
                  aria-label="两市预测高于"
                  className="num-input num-input-wide"
                  placeholder="如 15000"
                  value={draft.predictedAboveYi}
                  onChange={(e) => {
                    updateDraft({ ...draft, predictedAboveYi: e.target.value });
                    setValidationError(null);
                  }}
                />
                <span>亿</span>
              </label>
              <label className="inline-num">
                <span>预测低于</span>
                <input
                  type="text"
                  inputMode="decimal"
                  aria-label="两市预测低于"
                  className="num-input num-input-wide"
                  placeholder="如 8000"
                  value={draft.predictedBelowYi}
                  onChange={(e) => {
                    updateDraft({ ...draft, predictedBelowYi: e.target.value });
                    setValidationError(null);
                  }}
                />
                <span>亿</span>
              </label>
            </div>
          </div>

          {/* 受管核心与可选扩展指数价格/涨跌幅阈值 */}
          <div className="setting-row setting-row-stack">
            <div>
              <div>指数点位与涨跌幅提醒（核心指数 & 可选扩展指数）</div>
              <div className="setting-desc">
                价格留空停用（最多 4 位小数）；涨幅填正数（如 2），跌幅填负数（如 -2）；未开启展示的指数暂不参与判定
              </div>
            </div>
            <div className="threshold-index-list">
              {MANAGED_DISPLAY_INDICES.map((meta) => {
                const sym = meta.symbol as ManagedDisplayIndexSymbol;
                const row = draft.indices[sym];
                const isDisplayed = displayedIndexSet.has(sym);
                return (
                  <div
                    key={sym}
                    className={`threshold-index-row ${row.enabled ? 'enabled' : ''} ${isDisplayed ? '' : 'inactive'}`}
                  >
                    <div className="threshold-index-name">
                      <label className="inline-check" title={`启用或停用 ${meta.name} 阈值提醒`}>
                        <input
                          type="checkbox"
                          checked={row.enabled}
                          onChange={(e) => updateIndexRow(sym, { enabled: e.target.checked })}
                        />
                        <strong>{meta.name}</strong>
                      </label>
                      <span className="muted-mono">{sym}</span>
                      {!isDisplayed && (
                        <span className="badge badge-compact badge-muted">未开启展示·暂不判定</span>
                      )}
                    </div>
                    <div className="threshold-index-inputs">
                      <label className="inline-num">
                        <span>上破</span>
                        <input
                          type="text"
                          inputMode="decimal"
                          aria-label={`${meta.name}价格上破`}
                          className="num-input num-input-wide"
                          placeholder="点位"
                          value={row.priceAbove}
                          onChange={(e) => updateIndexRow(sym, { priceAbove: e.target.value })}
                        />
                      </label>
                      <label className="inline-num">
                        <span>下破</span>
                        <input
                          type="text"
                          inputMode="decimal"
                          aria-label={`${meta.name}价格下破`}
                          className="num-input num-input-wide"
                          placeholder="点位"
                          value={row.priceBelow}
                          onChange={(e) => updateIndexRow(sym, { priceBelow: e.target.value })}
                        />
                      </label>
                      <label className="inline-num">
                        <span>涨幅</span>
                        <input
                          type="text"
                          inputMode="decimal"
                          aria-label={`${meta.name}涨幅达到`}
                          className="num-input"
                          placeholder="+%"
                          value={row.changePctAbove}
                          onChange={(e) => updateIndexRow(sym, { changePctAbove: e.target.value })}
                        />
                        <span>%</span>
                      </label>
                      <label className="inline-num">
                        <span>跌幅</span>
                        <input
                          type="text"
                          inputMode="decimal"
                          aria-label={`${meta.name}跌幅达到`}
                          className="num-input"
                          placeholder="-%"
                          value={row.changePctBelow}
                          onChange={(e) => updateIndexRow(sym, { changePctBelow: e.target.value })}
                        />
                        <span>%</span>
                      </label>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
