import { useEffect, useState } from 'react';
import { MANAGED_DISPLAY_INDICES } from '../../../../shared/constants';
import type {
  PluginConfigField,
  PluginConfigPrimitive,
  PluginConfigSchema,
  PluginConfigValues,
  PluginSecretFieldStatus,
} from '../../../../shared/pluginTypes';
import type { WatchlistItemRow } from '../../../../shared/types';

export interface PluginConfigFormProps {
  pluginId: string;
  schema: PluginConfigSchema;
  draft: PluginConfigValues;
  dirty: boolean;
  secretStatuses: readonly PluginSecretFieldStatus[];
  encryptionAvailable: boolean;
  watchlistRows: readonly WatchlistItemRow[];
  saving: boolean;
  onDraftChange: (next: PluginConfigValues) => void;
  onSaveConfig: () => void;
  onResetDraft: () => void;
  onSaveSecret: (fieldKey: string, plainValue: string) => Promise<void>;
  onClearSecret: (fieldKey: string) => Promise<void>;
}

function getFieldDefault(field: Exclude<PluginConfigField, { type: 'secret' }>): PluginConfigPrimitive {
  return field.default;
}

/**
 * 零 UI 代码声明式插件配置表单：
 * - 自动渲染 global 全局参数（含独立 safeStorage 加密 secret 字段）与 perSymbol（自选股 + 受管指数）
 * - secret 明文输入框仅驻留组件局部 state，保存、卸载或切换设置子页时立即清空
 */
export function PluginConfigForm({
  pluginId,
  schema,
  draft,
  dirty,
  secretStatuses,
  encryptionAvailable,
  watchlistRows,
  saving,
  onDraftChange,
  onSaveConfig,
  onResetDraft,
  onSaveSecret,
  onClearSecret,
}: PluginConfigFormProps) {
  // 密钥明文输入框严格仅存组件内部态，不提升至父草稿，切页/卸载/隐藏窗口立即清空
  const [secretInputs, setSecretInputs] = useState<Record<string, string>>({});
  const [numericDrafts, setNumericDrafts] = useState<Record<string, string>>({});
  const [secretBusyKey, setSecretBusyKey] = useState<string | null>(null);
  const [selectedAddSymbol, setSelectedAddSymbol] = useState<string>('');

  useEffect(() => {
    setNumericDrafts({});
    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.hidden) {
        setSecretInputs({});
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    return () => {
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      setSecretInputs({});
    };
  }, [pluginId]);

  const globalFields = schema.global ?? [];
  const perSymbolFields = (schema.perSymbol ?? []).filter(
    (f): f is Exclude<PluginConfigField, { type: 'secret' }> => f.type !== 'secret'
  );
  const nonSecretGlobalFields = globalFields.filter(
    (f): f is Exclude<PluginConfigField, { type: 'secret' }> => f.type !== 'secret'
  );
  const secretFields = globalFields.filter(
    (f): f is Extract<PluginConfigField, { type: 'secret' }> => f.type === 'secret'
  );

  const secretStatusMap = new Map(secretStatuses.map((s) => [s.key, s.configured]));

  const candidateSymbols: Array<{ symbol: string; name: string; group: string }> = [
    ...watchlistRows.map((w) => ({ symbol: w.symbol, name: w.name, group: '自选股' })),
    ...MANAGED_DISPLAY_INDICES.map((idx) => ({
      symbol: idx.symbol,
      name: idx.name,
      group: '受管指数',
    })),
  ];

  const configuredSymbols = Object.keys(draft.perSymbol);
  const availableToAdd = candidateSymbols.filter((c) => !(c.symbol in draft.perSymbol));

  const updateGlobalField = (key: string, value: PluginConfigPrimitive) => {
    onDraftChange({
      global: { ...draft.global, [key]: value },
      perSymbol: draft.perSymbol,
    });
  };

  const updateSymbolField = (symbol: string, key: string, value: PluginConfigPrimitive) => {
    const existing = draft.perSymbol[symbol] ?? {};
    onDraftChange({
      global: draft.global,
      perSymbol: {
        ...draft.perSymbol,
        [symbol]: { ...existing, [key]: value },
      },
    });
  };

  const addSymbolOverride = (symbol: string) => {
    if (!symbol || symbol in draft.perSymbol) return;
    const defaults: Record<string, PluginConfigPrimitive> = {};
    for (const f of perSymbolFields) {
      defaults[f.key] = getFieldDefault(f);
    }
    onDraftChange({
      global: draft.global,
      perSymbol: {
        ...draft.perSymbol,
        [symbol]: defaults,
      },
    });
    setSelectedAddSymbol('');
  };

  const removeSymbolOverride = (symbol: string) => {
    const nextPerSymbol = { ...draft.perSymbol };
    delete nextPerSymbol[symbol];
    onDraftChange({
      global: draft.global,
      perSymbol: nextPerSymbol,
    });
  };

  const renderFieldInput = (
    draftKey: string,
    field: Exclude<PluginConfigField, { type: 'secret' }>,
    value: PluginConfigPrimitive,
    onChange: (val: PluginConfigPrimitive) => void
  ) => {
    if (field.type === 'boolean') {
      return (
        <input
          type="checkbox"
          checked={Boolean(value)}
          disabled={saving}
          onChange={(e) => onChange(e.target.checked)}
        />
      );
    }
    if (field.type === 'select') {
      return (
        <select
          className="input-sm"
          value={String(value ?? field.default)}
          disabled={saving}
          onChange={(e) => onChange(e.target.value)}
        >
          {field.options.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
      );
    }
    if (field.type === 'number') {
      const displayValue =
        draftKey in numericDrafts
          ? numericDrafts[draftKey]
          : value === null || value === undefined
            ? ''
            : String(value);
      return (
        <input
          type="text"
          inputMode="decimal"
          className="input-sm"
          style={{ width: '110px' }}
          value={displayValue}
          placeholder={field.nullable ? '留空表示不设' : undefined}
          disabled={saving}
          onChange={(e) => {
            const raw = e.target.value;
            setNumericDrafts((prev) => ({ ...prev, [draftKey]: raw }));
            const trimmed = raw.trim();
            if (!trimmed) {
              if (field.nullable) onChange(null);
              return;
            }
            // 允许输入 "-" / "-." 等中间态而不强制回弹
            if (trimmed === '-' || trimmed === '.' || trimmed === '-.') {
              return;
            }
            const parsed = Number(trimmed);
            if (Number.isFinite(parsed)) {
              onChange(parsed);
            }
          }}
          onBlur={() => {
            setNumericDrafts((prev) => {
              const next = { ...prev };
              delete next[draftKey];
              return next;
            });
          }}
        />
      );
    }
    return (
      <input
        type="text"
        className="input-sm"
        style={{ width: '220px' }}
        value={String(value ?? '')}
        maxLength={field.maxLength}
        placeholder={field.placeholder}
        disabled={saving}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  };

  return (
    <div
      style={{
        marginTop: '10px',
        paddingTop: '10px',
        borderTop: '1px dashed var(--border-subtle)',
        display: 'flex',
        flexDirection: 'column',
        gap: '10px',
      }}
    >
      {nonSecretGlobalFields.length > 0 && (
        <div>
          <div style={{ fontSize: '12px', fontWeight: 600, marginBottom: '6px' }}>全局参数</div>
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
              gap: '8px 14px',
            }}
          >
            {nonSecretGlobalFields.map((field) => {
              const val =
                field.key in draft.global ? draft.global[field.key] : getFieldDefault(field);
              return (
                <label
                  key={field.key}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '8px',
                    fontSize: '12px',
                  }}
                  title={field.description}
                >
                  <span>{field.label}</span>
                  {renderFieldInput(`global:${field.key}`, field, val, (nextVal) =>
                    updateGlobalField(field.key, nextVal)
                  )}
                </label>
              );
            })}
          </div>
        </div>
      )}

      {perSymbolFields.length > 0 && (
        <div>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '8px',
              marginBottom: '6px',
              flexWrap: 'wrap',
            }}
          >
            <span style={{ fontSize: '12px', fontWeight: 600 }}>
              单标的覆写参数（覆盖自选股与受管指数）
            </span>
            {availableToAdd.length > 0 && (
              <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                <select
                  className="input-sm"
                  value={selectedAddSymbol}
                  disabled={saving}
                  onChange={(e) => setSelectedAddSymbol(e.target.value)}
                >
                  <option value="">选择自选股或受管指数…</option>
                  {availableToAdd.map((item) => (
                    <option key={item.symbol} value={item.symbol}>
                      [{item.group}] {item.name} ({item.symbol})
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={saving || !selectedAddSymbol}
                  onClick={() => addSymbolOverride(selectedAddSymbol)}
                >
                  + 添加覆写
                </button>
              </div>
            )}
          </div>

          {configuredSymbols.length === 0 ? (
            <div style={{ fontSize: '11px', color: 'var(--text-secondary)' }}>
              暂未配置单标的覆写参数，所有监控标的将使用默认值。
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              {configuredSymbols.map((sym) => {
                const match = candidateSymbols.find((c) => c.symbol === sym);
                const symVals = draft.perSymbol[sym] ?? {};
                return (
                  <div
                    key={sym}
                    style={{
                      padding: '6px 8px',
                      borderRadius: '6px',
                      background: 'rgba(255,255,255,0.025)',
                      border: '1px solid var(--border-subtle)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '6px',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        fontSize: '12px',
                      }}
                    >
                      <span>
                        <strong>{match?.name ?? sym}</strong>{' '}
                        <span className="muted-mono">{sym}</span>
                      </span>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={saving}
                        onClick={() => removeSymbolOverride(sym)}
                      >
                        移除
                      </button>
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px 14px' }}>
                      {perSymbolFields.map((field) => {
                        const val =
                          field.key in symVals ? symVals[field.key] : getFieldDefault(field);
                        return (
                          <label
                            key={field.key}
                            style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '11px' }}
                          >
                            <span>{field.label}</span>
                            {renderFieldInput(`sym:${sym}:${field.key}`, field, val, (nextVal) =>
                              updateSymbolField(sym, field.key, nextVal)
                            )}
                          </label>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {(nonSecretGlobalFields.length > 0 || perSymbolFields.length > 0) && (
        <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
          <button
            type="button"
            className="btn btn-sm btn-accent"
            disabled={saving || !dirty}
            onClick={onSaveConfig}
          >
            {saving ? '保存中…' : '保存参数'}
          </button>
          {dirty && (
            <button type="button" className="btn btn-sm" disabled={saving} onClick={onResetDraft}>
              放弃未保存草稿
            </button>
          )}
        </div>
      )}

      {secretFields.length > 0 && (
        <div
          style={{
            paddingTop: '8px',
            borderTop: '1px dashed var(--border-subtle)',
            display: 'flex',
            flexDirection: 'column',
            gap: '8px',
          }}
        >
          <div style={{ fontSize: '12px', fontWeight: 600 }}>
            加密密钥字段（仅经系统 safeStorage 加密存至 plugin-secrets.enc，绝不回显明文、不进入回放）
          </div>
          {!encryptionAvailable && (
            <div style={{ fontSize: '11px', color: '#e3b341' }}>
              当前环境系统安全存储（safeStorage）不可用，无法保存新的加密密钥。
            </div>
          )}
          {secretFields.map((field) => {
            const configured = secretStatusMap.get(field.key) ?? false;
            const inputVal = secretInputs[field.key] ?? '';
            const busy = secretBusyKey === field.key;
            return (
              <div
                key={field.key}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  flexWrap: 'wrap',
                  fontSize: '12px',
                }}
              >
                <span style={{ minWidth: '120px' }}>{field.label}</span>
                <span className={`badge badge-compact ${configured ? 'badge-up' : 'badge-muted'}`}>
                  {configured ? '已配置' : '未配置'}
                </span>
                <input
                  type="password"
                  autoComplete="off"
                  className="input-sm"
                  style={{ flex: 1, minWidth: '180px' }}
                  placeholder={configured ? '已加密保存，输入新值可覆盖' : (field.placeholder ?? '输入敏感密钥…')}
                  value={inputVal}
                  disabled={busy || !encryptionAvailable}
                  onChange={(e) =>
                    setSecretInputs((prev) => ({ ...prev, [field.key]: e.target.value }))
                  }
                />
                <button
                  type="button"
                  className="btn btn-sm btn-accent"
                  disabled={busy || !encryptionAvailable || !inputVal.trim()}
                  onClick={async () => {
                    const plain = inputVal.trim();
                    if (!plain) return;
                    setSecretBusyKey(field.key);
                    try {
                      await onSaveSecret(field.key, plain);
                      // 保存成功后立即清空明文输入框；失败时保留输入由父级展示错误
                      setSecretInputs((prev) => ({ ...prev, [field.key]: '' }));
                    } catch {
                      // 错误已由父组件 bannerError 提示，避免未捕获 Promise 拒绝
                    } finally {
                      setSecretBusyKey(null);
                    }
                  }}
                >
                  保存密钥
                </button>
                {configured && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busy}
                    onClick={async () => {
                      setSecretBusyKey(field.key);
                      try {
                        await onClearSecret(field.key);
                        setSecretInputs((prev) => ({ ...prev, [field.key]: '' }));
                      } catch {
                        // 错误已由父组件 bannerError 提示，避免未捕获 Promise 拒绝
                      } finally {
                        setSecretBusyKey(null);
                      }
                    }}
                  >
                    清除
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
