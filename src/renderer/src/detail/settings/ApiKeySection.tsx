import { useState } from 'react';
import type { ProviderHealthStatus, SecretStatus } from '../../../../shared/types';

function formatSecretSource(source: SecretStatus['source']): string {
  switch (source) {
    case 'safeStorage':
      return '软件内加密存储 (safeStorage)';
    case 'env':
      return '环境变量 (HITHINK_FINANCE_API_KEY)';
    case 'credentialsFile':
      return '本地凭据文件 (credentials.env)';
    default:
      return '未配置';
  }
}

export interface ApiKeySectionProps {
  secretStatus: SecretStatus | null;
  onSecretStatusChange: (status: SecretStatus) => void;
}

/** 区块 3：同花顺 Fuyao API Key 安全管理（加密落盘，永不回显明文） */
export function ApiKeySection({
  secretStatus,
  onSecretStatusChange,
}: ApiKeySectionProps) {
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [keyBusy, setKeyBusy] = useState(false);
  const [keyFeedback, setKeyFeedback] = useState<string | null>(null);
  const [healthResult, setHealthResult] = useState<ProviderHealthStatus | null>(null);

  const handleSaveApiKey = async () => {
    const trimmed = apiKeyInput.trim();
    if (!trimmed) {
      setKeyFeedback('请输入有效的同花顺 API Key');
      return;
    }
    setKeyBusy(true);
    setKeyFeedback(null);
    setHealthResult(null);
    try {
      const nextStatus = await window.api.saveSecretApiKey(trimmed);
      onSecretStatusChange(nextStatus);
      // 立即清空明文输入框，绝不在界面留存明文
      setApiKeyInput('');
      setKeyFeedback('已通过系统 safeStorage 加密保存，明文已清空并已触发交易日历刷新');
    } catch (err: unknown) {
      setKeyFeedback(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setKeyBusy(false);
    }
  };

  const handleClearApiKey = async () => {
    setKeyBusy(true);
    setKeyFeedback(null);
    setHealthResult(null);
    try {
      const nextStatus = await window.api.clearSecretApiKey();
      onSecretStatusChange(nextStatus);
      setKeyFeedback('已清除软件内加密保存的 API Key');
    } catch (err: unknown) {
      setKeyFeedback(`清除失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setKeyBusy(false);
    }
  };

  const handleTestConnection = async () => {
    setKeyBusy(true);
    setHealthResult(null);
    setKeyFeedback(null);
    try {
      const res = await window.api.testHithinkConnection();
      setHealthResult(res);
    } catch (err: unknown) {
      setHealthResult({
        provider: 'hithink',
        ok: false,
        latencyMs: 0,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setKeyBusy(false);
    }
  };

  return (
    <section className="panel-card">
      <h2 className="panel-title">
        <span>同花顺 Fuyao API Key（加密落盘，永不回显明文）</span>
        <span className={`badge ${secretStatus?.configured ? 'badge-down' : 'badge-muted'}`}>
          {secretStatus?.configured ? '已配置' : '未配置'}
        </span>
      </h2>

      <div className="settings-grid">
        <div className="setting-row">
          <div>
            <div>当前凭据来源：{secretStatus ? formatSecretSource(secretStatus.source) : '读取中…'}</div>
            <div className="setting-desc">
              读取优先级：safeStorage 本地加密 → HITHINK_FINANCE_API_KEY → credentials.env
            </div>
          </div>
          <div style={{ display: 'flex', gap: '6px' }}>
            <button
              type="button"
              className="btn"
              disabled={keyBusy}
              onClick={() => void handleTestConnection()}
            >
              {keyBusy ? '测试中…' : '连接测试'}
            </button>
            {secretStatus?.source === 'safeStorage' && (
              <button
                type="button"
                className="btn btn-danger"
                disabled={keyBusy}
                onClick={() => void handleClearApiKey()}
              >
                清除已存 Key
              </button>
            )}
          </div>
        </div>

        <div className="setting-row">
          <div style={{ flex: 1 }}>
            <div>更新 / 保存 API Key</div>
            <div className="setting-desc">
              {secretStatus?.encryptionAvailable === false
                ? '当前系统 safeStorage 不可用，请改用环境变量配置'
                : '保存后使用 Windows DPAPI 加密写入本地文件，界面不回显'}
            </div>
          </div>
          <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
            <input
              type="password"
              autoComplete="off"
              className="text-input"
              style={{ width: '210px' }}
              value={apiKeyInput}
              onChange={(e) => setApiKeyInput(e.target.value)}
              placeholder="输入新同花顺 API Key"
            />
            <button
              type="button"
              className="btn btn-accent"
              disabled={keyBusy || secretStatus?.encryptionAvailable === false}
              onClick={() => void handleSaveApiKey()}
            >
              加密保存
            </button>
          </div>
        </div>

        {keyFeedback && (
          <div style={{ fontSize: '12px', color: '#79c0ff' }}>{keyFeedback}</div>
        )}

        {healthResult && (
          <div
            style={{
              fontSize: '12px',
              color: healthResult.ok ? '#56d364' : '#ff7b72',
            }}
          >
            {healthResult.ok
              ? `✓ 连接测试成功（延迟 ${healthResult.latencyMs}ms）`
              : `✕ 连接测试失败：${healthResult.error ?? '未知错误'}`}
          </div>
        )}
      </div>
    </section>
  );
}
