import { useState } from 'react';
import type { CybScopeGroup } from '../../../../core/baselineEngine';
import {
  CUSTOM_PROVIDER_DOC_URL,
  DEFAULT_CUSTOM_PROVIDER_DISPLAY_NAME,
  DEFAULT_CUSTOM_PROVIDER_TIMEOUT_MS,
  MAX_CUSTOM_PROVIDER_DISPLAY_NAME_LENGTH,
  MAX_CUSTOM_PROVIDER_TIMEOUT_MS,
  MIN_CUSTOM_PROVIDER_TIMEOUT_MS,
} from '../../../../shared/constants';
import type {
  CustomHttpProviderConfig,
  CustomProviderCapabilities,
  CustomProviderHealthDetail,
  CustomProviderTokenStatus,
} from '../../../../shared/types';

export interface CustomProviderFormDraft {
  enabled: boolean;
  displayName: string;
  baseUrl: string;
  timeoutMs: string;
  capabilities: CustomProviderCapabilities;
  cybScopeGroup: CybScopeGroup;
}

export function toCustomProviderDraft(config: CustomHttpProviderConfig): CustomProviderFormDraft {
  return {
    enabled: config.enabled,
    displayName: config.displayName,
    baseUrl: config.baseUrl,
    timeoutMs: String(config.timeoutMs),
    capabilities: { ...config.capabilities },
    cybScopeGroup: config.cybScopeGroup,
  };
}

export function hasUnsavedCustomProviderDraft(
  saved: CustomHttpProviderConfig | null,
  draft: CustomProviderFormDraft | null
): boolean {
  if (!saved || !draft) return false;
  return (
    saved.enabled !== draft.enabled ||
    saved.displayName !== draft.displayName ||
    saved.baseUrl !== draft.baseUrl ||
    String(saved.timeoutMs) !== draft.timeoutMs.trim() ||
    saved.cybScopeGroup !== draft.cybScopeGroup ||
    saved.capabilities.snapshots !== draft.capabilities.snapshots ||
    saved.capabilities.intraday !== draft.capabilities.intraday ||
    saved.capabilities.calendar !== draft.capabilities.calendar ||
    saved.capabilities.search !== draft.capabilities.search
  );
}

function formatCybGroupLabel(group: CybScopeGroup | null): string {
  switch (group) {
    case 'tx_sina':
      return '与腾讯/新浪一致 (tx_sina)';
    case 'em_hithink':
      return '与东财/同花顺一致 (em_hithink)';
    default:
      return '独立口径 (custom)';
  }
}

export interface CustomProviderSectionProps {
  config: CustomHttpProviderConfig | null;
  draft: CustomProviderFormDraft | null;
  tokenStatus: CustomProviderTokenStatus | null;
  onDraftChange: (next: CustomProviderFormDraft) => void;
  onConfigSaved: (saved: CustomHttpProviderConfig) => void;
  onTokenStatusChange: (status: CustomProviderTokenStatus) => void;
  onOpenExternalUrl?: (url: string) => void;
}

const CAPABILITY_ITEMS: ReadonlyArray<{
  key: keyof CustomProviderCapabilities;
  label: string;
}> = [
  { key: 'snapshots', label: '实时快照' },
  { key: 'intraday', label: '1 分钟分时' },
  { key: 'calendar', label: '交易日历' },
  { key: 'search', label: '标的搜索' },
];

/**
 * 「数据与系统」子页：自定义 HTTP 数据源公开配置卡片。
 * - 普通配置草稿由父级 SettingsPanel 托管以实现跨子页保留；
 * - Bearer 认证令牌明文仅保存在本组件局部 state，保存或切换子页卸载即自动清空，绝不跨页留存。
 */
export function CustomProviderSection({
  config,
  draft,
  tokenStatus,
  onDraftChange,
  onConfigSaved,
  onTokenStatusChange,
  onOpenExternalUrl,
}: CustomProviderSectionProps) {
  const [tokenInput, setTokenInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [tokenBusy, setTokenBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [tokenFeedback, setTokenFeedback] = useState<string | null>(null);
  const [healthDetail, setHealthDetail] = useState<CustomProviderHealthDetail | null>(null);

  const effectiveDraft: CustomProviderFormDraft = draft ?? {
    enabled: false,
    displayName: DEFAULT_CUSTOM_PROVIDER_DISPLAY_NAME,
    baseUrl: '',
    timeoutMs: String(DEFAULT_CUSTOM_PROVIDER_TIMEOUT_MS),
    capabilities: { snapshots: true, intraday: true, calendar: true, search: false },
    cybScopeGroup: 'custom',
  };

  const dirty = hasUnsavedCustomProviderDraft(config, draft);

  const parseDraftTimeout = (): number => {
    const parsed = Number(effectiveDraft.timeoutMs.trim());
    if (!Number.isFinite(parsed)) return DEFAULT_CUSTOM_PROVIDER_TIMEOUT_MS;
    return Math.round(
      Math.max(MIN_CUSTOM_PROVIDER_TIMEOUT_MS, Math.min(MAX_CUSTOM_PROVIDER_TIMEOUT_MS, parsed))
    );
  };

  const handleSaveConfig = async () => {
    setSaving(true);
    setFeedback(null);
    setErrorMsg(null);
    try {
      const saved = await window.api.saveCustomProviderConfig({
        enabled: effectiveDraft.enabled,
        displayName: effectiveDraft.displayName,
        baseUrl: effectiveDraft.baseUrl,
        timeoutMs: parseDraftTimeout(),
        capabilities: { ...effectiveDraft.capabilities },
        cybScopeGroup: effectiveDraft.cybScopeGroup,
      });
      onConfigSaved(saved);
      const rawTimeout = effectiveDraft.timeoutMs.trim();
      const timeoutAdjustedNote =
        rawTimeout !== String(saved.timeoutMs)
          ? `（请求超时已校准为 ${saved.timeoutMs}ms）`
          : '';
      setFeedback(
        saved.enabled
          ? `已保存并热切换至自定义 HTTP 数据源（无需重启）${timeoutAdjustedNote}`
          : `已保存（自定义数据源已关闭，使用默认内置源）${timeoutAdjustedNote}`
      );
    } catch (err: unknown) {
      setErrorMsg(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const handleTestConnection = async () => {
    const baseUrl = effectiveDraft.baseUrl.trim();
    if (!baseUrl) {
      setErrorMsg('请先填写服务地址（Base URL）再测试连接');
      return;
    }
    setTesting(true);
    setFeedback(null);
    setErrorMsg(null);
    setHealthDetail(null);
    try {
      const trimmedToken = tokenInput.trim();
      const res = await window.api.testCustomProviderConnection({
        baseUrl,
        timeoutMs: parseDraftTimeout(),
        token: trimmedToken || null,
        useStoredToken: !trimmedToken && Boolean(tokenStatus?.configured),
      });
      setHealthDetail(res);
    } catch (err: unknown) {
      setHealthDetail({
        provider: 'custom',
        ok: false,
        latencyMs: 0,
        error: err instanceof Error ? err.message : String(err),
        protocolVersion: null,
        serverName: null,
        capabilities: null,
        cybScopeGroup: null,
      });
    } finally {
      setTesting(false);
    }
  };

  const handleApplyProbedCapabilities = () => {
    if (!healthDetail?.ok || !healthDetail.capabilities) return;
    onDraftChange({
      ...effectiveDraft,
      displayName:
        effectiveDraft.displayName.trim() === DEFAULT_CUSTOM_PROVIDER_DISPLAY_NAME &&
        healthDetail.serverName
          ? healthDetail.serverName
          : effectiveDraft.displayName,
      capabilities: { ...healthDetail.capabilities },
      cybScopeGroup: healthDetail.cybScopeGroup ?? effectiveDraft.cybScopeGroup,
    });
    setFeedback('已将探测到的能力与口径同步至草稿，点击「保存配置」后生效');
  };

  const handleSaveToken = async () => {
    const trimmed = tokenInput.trim();
    if (!trimmed) {
      setTokenFeedback('请输入有效的 Bearer 认证令牌');
      return;
    }
    setTokenBusy(true);
    setTokenFeedback(null);
    try {
      const next = await window.api.saveCustomProviderToken(trimmed);
      onTokenStatusChange(next);
      setTokenInput('');
      setTokenFeedback('认证令牌已通过系统 safeStorage 加密保存，明文已清空');
    } catch (err: unknown) {
      setTokenFeedback(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setTokenBusy(false);
    }
  };

  const handleClearToken = async () => {
    setTokenBusy(true);
    setTokenFeedback(null);
    try {
      const next = await window.api.clearCustomProviderToken();
      onTokenStatusChange(next);
      setTokenFeedback('已清除保存的 Bearer 认证令牌');
    } catch (err: unknown) {
      setTokenFeedback(`清除失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setTokenBusy(false);
    }
  };

  return (
    <section className="panel-card">
      <h2 className="panel-title">
        <span>自定义 HTTP 数据源（协议 v1，可选）</span>
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
          <button
            type="button"
            className="btn"
            onClick={() => onOpenExternalUrl?.(CUSTOM_PROVIDER_DOC_URL)}
          >
            查看协议文档
          </button>
          <span className={`badge ${config?.enabled ? 'badge-down' : 'badge-muted'}`}>
            {config?.enabled ? '已启用' : '未启用'}
          </span>
        </div>
      </h2>

      <div className="settings-grid">
        <div className="setting-row">
          <div>
            <div>启用自定义 HTTP 数据源</div>
            <div className="setting-desc">
              默认关闭；开启后按勾选能力优先接管，上游异常时自动降级回内置公开源。
            </div>
          </div>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={effectiveDraft.enabled}
              onChange={(e) => onDraftChange({ ...effectiveDraft, enabled: e.target.checked })}
            />
            <span>{effectiveDraft.enabled ? '启用' : '关闭'}</span>
          </label>
        </div>

        <div className="setting-row">
          <div style={{ flex: 1, minWidth: 0 }}>
            <div>显示名称</div>
            <div className="setting-desc">用于状态条显示（最多 {MAX_CUSTOM_PROVIDER_DISPLAY_NAME_LENGTH} 字）</div>
          </div>
          <input
            type="text"
            className="text-input"
            maxLength={MAX_CUSTOM_PROVIDER_DISPLAY_NAME_LENGTH}
            value={effectiveDraft.displayName}
            placeholder={DEFAULT_CUSTOM_PROVIDER_DISPLAY_NAME}
            onChange={(e) => onDraftChange({ ...effectiveDraft, displayName: e.target.value })}
            style={{ width: '180px' }}
          />
        </div>

        <div className="setting-row">
          <div style={{ flex: 1, minWidth: 0 }}>
            <div>服务地址（Base URL）</div>
            <div className="setting-desc">仅支持 http:// 或 https://，勿在 URL 中嵌入账号密码</div>
          </div>
          <input
            type="text"
            className="text-input"
            value={effectiveDraft.baseUrl}
            placeholder="http://127.0.0.1:18080"
            onChange={(e) => onDraftChange({ ...effectiveDraft, baseUrl: e.target.value })}
            style={{ width: '240px' }}
          />
        </div>

        <div className="setting-row">
          <div>
            <div>请求超时（毫秒）</div>
            <div className="setting-desc">
              允许范围 {MIN_CUSTOM_PROVIDER_TIMEOUT_MS}–{MAX_CUSTOM_PROVIDER_TIMEOUT_MS}ms
            </div>
          </div>
          <input
            type="number"
            className="text-input"
            min={MIN_CUSTOM_PROVIDER_TIMEOUT_MS}
            max={MAX_CUSTOM_PROVIDER_TIMEOUT_MS}
            value={effectiveDraft.timeoutMs}
            onChange={(e) => onDraftChange({ ...effectiveDraft, timeoutMs: e.target.value })}
            style={{ width: '110px' }}
          />
        </div>

        <div className="setting-row">
          <div>
            <div>接管能力</div>
            <div className="setting-desc">建议同时勾选实时快照与 1 分钟分时以保持今/昨同源</div>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px', justifyContent: 'flex-end' }}>
            {CAPABILITY_ITEMS.map((item) => (
              <label
                key={item.key}
                style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', cursor: 'pointer' }}
              >
                <input
                  type="checkbox"
                  checked={effectiveDraft.capabilities[item.key]}
                  onChange={(e) =>
                    onDraftChange({
                      ...effectiveDraft,
                      capabilities: {
                        ...effectiveDraft.capabilities,
                        [item.key]: e.target.checked,
                      },
                    })
                  }
                />
                <span>{item.label}</span>
              </label>
            ))}
          </div>
        </div>

        <div className="setting-row">
          <div>
            <div>创业板指（399006.SZ）口径组</div>
            <div className="setting-desc">默认独立口径防止跨源混除制造假放缩量</div>
          </div>
          <select
            className="text-input"
            value={effectiveDraft.cybScopeGroup}
            onChange={(e) =>
              onDraftChange({
                ...effectiveDraft,
                cybScopeGroup: e.target.value as CybScopeGroup,
              })
            }
            style={{ width: '230px' }}
          >
            <option value="custom">独立口径 (custom)</option>
            <option value="tx_sina">与腾讯/新浪一致 (tx_sina)</option>
            <option value="em_hithink">与东财/同花顺一致 (em_hithink)</option>
          </select>
        </div>

        <div className="setting-row">
          <div className="setting-desc">
            {dirty ? '存在未保存修改，点击「保存配置」后立即生效' : '修改配置保存后即时热生效'}
          </div>
          <div style={{ display: 'flex', gap: '6px' }}>
            <button
              type="button"
              className="btn"
              disabled={testing || saving}
              onClick={() => void handleTestConnection()}
            >
              {testing ? '测试中…' : '连接测试'}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={saving || testing}
              onClick={() => void handleSaveConfig()}
            >
              {saving ? '保存中…' : '保存配置'}
            </button>
          </div>
        </div>

        {feedback && <div className="setting-desc tone-down">{feedback}</div>}
        {errorMsg && <div className="setting-desc tone-warn">{errorMsg}</div>}

        {healthDetail && (
          <div
            className="setting-row"
            style={{ flexDirection: 'column', alignItems: 'flex-start', gap: '6px' }}
          >
            <div className={healthDetail.ok ? 'tone-down' : 'tone-warn'}>
              {healthDetail.ok
                ? `连接正常 · 延迟 ${healthDetail.latencyMs}ms · 协议 v${healthDetail.protocolVersion ?? '?'}${healthDetail.serverName ? ` · ${healthDetail.serverName}` : ''}`
                : `连接失败：${healthDetail.error ?? '未知错误'}`}
            </div>
            {healthDetail.ok && healthDetail.capabilities && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center' }}>
                {CAPABILITY_ITEMS.map((item) => {
                  const supported = healthDetail.capabilities?.[item.key] === true;
                  return (
                    <span
                      key={item.key}
                      className={`badge ${supported ? 'badge-down' : 'badge-muted'}`}
                    >
                      {item.label}: {supported ? '支持' : '不支持'}
                    </span>
                  );
                })}
                <span className="badge badge-muted">
                  口径: {formatCybGroupLabel(healthDetail.cybScopeGroup)}
                </span>
                <button
                  type="button"
                  className="btn"
                  onClick={handleApplyProbedCapabilities}
                >
                  按探测结果同步
                </button>
              </div>
            )}
          </div>
        )}

        <div
          className="setting-row"
          style={{
            borderTop: '1px solid rgba(255, 255, 255, 0.08)',
            paddingTop: '10px',
            marginTop: '4px',
            flexWrap: 'wrap',
            gap: '8px',
          }}
        >
          <div style={{ flex: 1, minWidth: '180px' }}>
            <div>
              Bearer 认证令牌（可选）：
              <span className={`badge ${tokenStatus?.configured ? 'badge-down' : 'badge-muted'}`} style={{ marginLeft: '6px' }}>
                {tokenStatus?.configured ? '已配置' : '未配置'}
              </span>
            </div>
            <div className="setting-desc">
              经系统 safeStorage 独立加密存储，永不回显；切换设置子页时自动清空输入。
            </div>
          </div>
          <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
            <input
              type="password"
              className="text-input"
              value={tokenInput}
              placeholder="输入新令牌（可选）"
              autoComplete="off"
              onChange={(e) => setTokenInput(e.target.value)}
              style={{ width: '190px' }}
            />
            <button
              type="button"
              className="btn"
              disabled={tokenBusy}
              onClick={() => void handleSaveToken()}
            >
              {tokenBusy ? '处理中…' : '保存令牌'}
            </button>
            {tokenStatus?.configured && (
              <button
                type="button"
                className="btn btn-danger"
                disabled={tokenBusy}
                onClick={() => void handleClearToken()}
              >
                清除令牌
              </button>
            )}
          </div>
        </div>
        {tokenFeedback && <div className="setting-desc">{tokenFeedback}</div>}
      </div>
    </section>
  );
}
