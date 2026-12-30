import { useEffect, useRef, useState } from 'react';
import { PLUGIN_GUIDE_DOC_URL } from '../../../../shared/constants';
import type {
  PluginConfigValues,
  PluginImportMismatchInfo,
  PluginImportPreview,
  PluginItemView,
  PluginLogEntry,
  PluginManagerSnapshot,
} from '../../../../shared/pluginTypes';
import type { WatchlistItemRow } from '../../../../shared/types';
import { formatClockTime } from '../../utils/format';
import { PluginConfigForm } from './PluginConfigForm';
import { PluginImportModal } from './PluginImportModal';

export interface PluginsSectionProps {
  snapshot: PluginManagerSnapshot | null;
  configDrafts: Record<string, PluginConfigValues>;
  watchlistRows: readonly WatchlistItemRow[];
  onSnapshotUpdated: (next: PluginManagerSnapshot) => void;
  onConfigDraftChange: (pluginId: string, next: PluginConfigValues) => void;
  onConfigDraftReset: (pluginId: string) => void;
  onOpenExternalUrl?: (url: string) => void;
  onModalOpenChange?: (open: boolean) => void;
}

export function hasUnsavedPluginConfigDrafts(
  snapshot: PluginManagerSnapshot | null,
  drafts: Record<string, PluginConfigValues>
): boolean {
  if (!snapshot) return false;
  for (const plugin of snapshot.plugins) {
    const draft = drafts[plugin.id];
    if (!draft) continue;
    if (JSON.stringify(draft) !== JSON.stringify(plugin.configValues)) {
      return true;
    }
  }
  return false;
}

export function hasPluginAttentionNeeded(snapshot: PluginManagerSnapshot | null): boolean {
  if (!snapshot) return false;
  if (snapshot.worker.crashLimitReached) return true;
  return snapshot.plugins.some(
    (p) => p.status === 'FAULTED' || p.status === 'MODIFIED_PENDING_CONFIRM'
  );
}

function renderStatusBadge(plugin: PluginItemView): { label: string; className: string } {
  switch (plugin.status) {
    case 'ACTIVE':
      return { label: '运行中', className: 'badge-up' };
    case 'DISABLED':
      return { label: '已停用', className: 'badge-muted' };
    case 'FAULTED':
      return { label: '已熔断', className: 'badge-down' };
    case 'MODIFIED_PENDING_CONFIRM':
      return { label: '本地已修改（待确认）', className: 'badge-warn' };
  }
}

export function PluginsSection({
  snapshot,
  configDrafts,
  watchlistRows,
  onSnapshotUpdated,
  onConfigDraftChange,
  onConfigDraftReset,
  onOpenExternalUrl,
  onModalOpenChange,
}: PluginsSectionProps) {
  const [busyPluginId, setBusyPluginId] = useState<string | null>(null);
  const [globalBusy, setGlobalBusy] = useState(false);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [bannerTip, setBannerTip] = useState<string | null>(null);

  // 两阶段防 TOCTOU 导入弹窗状态
  const [importPreview, setImportPreview] = useState<PluginImportPreview | null>(null);
  const [importCommitting, setImportCommitting] = useState(false);
  const [importMismatch, setImportMismatch] = useState<PluginImportMismatchInfo | null>(null);
  const [importError, setImportError] = useState<string | null>(null);

  // 展开配置或日志抽屉的插件 ID
  const [expandedConfigIds, setExpandedConfigIds] = useState<Record<string, boolean>>({});
  const [logsOpenPluginId, setLogsOpenPluginId] = useState<string | null>(null);
  const [logs, setLogs] = useState<PluginLogEntry[]>([]);
  const logsFetchSeqRef = useRef<number>(0);

  useEffect(() => {
    onModalOpenChange?.(importPreview !== null);
    return () => {
      onModalOpenChange?.(false);
    };
  }, [importPreview, onModalOpenChange]);

  const showTip = (msg: string) => {
    setBannerTip(msg);
    setBannerError(null);
  };

  const handlePickAndPreview = async () => {
    setBannerError(null);
    setImportMismatch(null);
    setImportError(null);
    try {
      const preview = await window.api.pickAndPreviewPlugin();
      if (preview) {
        setImportPreview(preview);
      }
    } catch (err: unknown) {
      setBannerError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCommitImport = async (confirmMismatch: boolean) => {
    if (!importPreview) return;
    setImportCommitting(true);
    setImportError(null);
    try {
      const res = await window.api.commitImportPlugin(importPreview.previewToken, {
        confirmMismatch,
      });
      if (!res.ok) {
        if (res.mismatch) {
          setImportMismatch(res.mismatch);
        }
        setImportError(res.error ?? '插件导入失败');
        return;
      }
      setImportPreview(null);
      setImportMismatch(null);
      if (res.plugin?.id) {
        onConfigDraftReset(res.plugin.id);
      }
      const nextSnap = await window.api.getPluginsSnapshot();
      onSnapshotUpdated(nextSnap);
      showTip(`插件 ${res.plugin?.manifest?.name ?? res.plugin?.id ?? ''} 已安装并生效`);
    } catch (err: unknown) {
      setImportError(err instanceof Error ? err.message : String(err));
    } finally {
      setImportCommitting(false);
    }
  };

  const handleRestartWorker = async () => {
    setGlobalBusy(true);
    setBannerError(null);
    try {
      const next = await window.api.restartPluginWorker();
      onSnapshotUpdated(next);
      showTip('插件子进程已重启（历史 ESM 模块缓存已释放）');
    } catch (err: unknown) {
      setBannerError(err instanceof Error ? err.message : String(err));
    } finally {
      setGlobalBusy(false);
    }
  };

  const fetchPluginLogsSafely = async (pluginId: string) => {
    const seq = ++logsFetchSeqRef.current;
    try {
      const entries = await window.api.getPluginLogs(pluginId);
      if (logsFetchSeqRef.current === seq) {
        setLogs(entries);
      }
    } catch {
      if (logsFetchSeqRef.current === seq) {
        setLogs([]);
      }
    }
  };

  const handleOpenLogs = async (pluginId: string) => {
    if (logsOpenPluginId === pluginId) {
      logsFetchSeqRef.current += 1;
      setLogsOpenPluginId(null);
      return;
    }
    setLogsOpenPluginId(pluginId);
    setLogs([]);
    await fetchPluginLogsSafely(pluginId);
  };

  const plugins = snapshot?.plugins ?? [];
  const worker = snapshot?.worker ?? null;

  return (
    <section className="panel-card">
      <div className="panel-title">
        <span>单文件 JS 插件扩展（v1）</span>
        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
          <button
            type="button"
            className="btn btn-sm btn-accent"
            disabled={globalBusy}
            onClick={() => void handlePickAndPreview()}
          >
            + 导入 .js 插件
          </button>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() =>
              void window.api.openPluginsDir?.().catch((err: unknown) => {
                setBannerError(err instanceof Error ? err.message : String(err));
              })
            }
          >
            打开插件目录
          </button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={globalBusy}
            title="重启独立插件子进程，彻底释放热重载残留的 V8 ESM 模块缓存并重置崩溃配额"
            onClick={() => void handleRestartWorker()}
          >
            重启插件进程
          </button>
          {onOpenExternalUrl && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => onOpenExternalUrl(PLUGIN_GUIDE_DOC_URL)}
            >
              开发指南 ↗
            </button>
          )}
        </div>
      </div>

      <div style={{ fontSize: '12px', color: 'var(--text-secondary)', marginBottom: '10px', lineHeight: 1.5 }}>
        支持单文件 <code>.js</code> 导入自定义分时指标叠加、做T买卖点提醒与实盘告警外发；默认零已装插件、未启用时不启动常驻子进程。
        热重载 ESM 插件会保留旧模块缓存，长期调试后可点击「重启插件进程」彻底释放。
      </div>

      {worker && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '10px',
            flexWrap: 'wrap',
            fontSize: '11px',
            color: 'var(--text-secondary)',
            marginBottom: '10px',
            padding: '6px 10px',
            borderRadius: '6px',
            background: 'rgba(255,255,255,0.025)',
            border: '1px solid var(--border-subtle)',
          }}
        >
          <span>
            子进程状态：
            <strong>{worker.running ? `运行中 (PID ${worker.pid ?? '-'})` : '未启动（懒启动休眠）'}</strong>
          </span>
          <span>已安装：{plugins.length} 个</span>
          {worker.crashRestartCount > 0 && (
            <span className="tone-warn">
              异常重启次数：{worker.crashRestartCount}
              {worker.crashLimitReached ? '（已达上限，请点击「重启插件进程」）' : ''}
            </span>
          )}
        </div>
      )}

      {bannerError && (
        <div className="hud-conflict-banner" style={{ marginBottom: '10px', cursor: 'default' }}>
          {bannerError}
        </div>
      )}
      {bannerTip && (
        <div style={{ color: '#56d364', fontSize: '12px', marginBottom: '10px' }}>{bannerTip}</div>
      )}

      {plugins.length === 0 ? (
        <div className="empty-state-box">
          暂未安装任何插件。点击右上角「+ 导入 .js 插件」选择单文件插件（支持 <code>examples/plugins/</code> 中的官方示例），将先以零执行方式预览源码，确认后才会校验并安装。
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          {plugins.map((plugin) => {
            const statusMeta = renderStatusBadge(plugin);
            const busy = busyPluginId === plugin.id;
            const manifest = plugin.manifest;
            const draft = configDrafts[plugin.id] ?? plugin.configValues;
            const isDirty = JSON.stringify(draft) !== JSON.stringify(plugin.configValues);
            const configExpanded = Boolean(expandedConfigIds[plugin.id]);
            const logsOpen = logsOpenPluginId === plugin.id;
            const supportsReplay = manifest?.supportsReplay !== false;

            return (
              <div
                key={plugin.id}
                style={{
                  border: '1px solid var(--border-subtle)',
                  borderRadius: '8px',
                  padding: '10px 12px',
                  background: 'rgba(255,255,255,0.02)',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'flex-start',
                    gap: '10px',
                    flexWrap: 'wrap',
                  }}
                >
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                      <strong style={{ fontSize: '13px' }}>{manifest?.name ?? plugin.id}</strong>
                      <span className="muted-mono">
                        {plugin.id} · v{manifest?.version ?? '?'}
                      </span>
                      <span className={`badge badge-compact ${statusMeta.className}`}>
                        {statusMeta.label}
                      </span>
                      <span className="badge badge-compact badge-flat">
                        {plugin.moduleFormat.toUpperCase()}
                      </span>
                      {isDirty && <span className="badge badge-compact badge-warn">未保存草稿</span>}
                    </div>
                    {manifest?.description && (
                      <div style={{ fontSize: '12px', color: 'var(--text-secondary)', marginTop: '4px' }}>
                        {manifest.description}
                      </div>
                    )}
                    <div
                      style={{
                        display: 'flex',
                        gap: '12px',
                        flexWrap: 'wrap',
                        fontSize: '11px',
                        color: 'var(--text-secondary)',
                        marginTop: '4px',
                      }}
                    >
                      <span>单帧均耗：{plugin.avgEvalMs !== null ? `${plugin.avgEvalMs}ms` : '—'}</span>
                      <span>今日触发：{plugin.todaySignalCount} 次</span>
                      {manifest?.author && <span>作者：{manifest.author}</span>}
                    </div>
                  </div>

                  <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
                    <label style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '12px' }}>
                      <input
                        type="checkbox"
                        checked={plugin.enabled}
                        disabled={busy || plugin.status === 'MODIFIED_PENDING_CONFIRM'}
                        onChange={async (e) => {
                          setBusyPluginId(plugin.id);
                          try {
                            const next = await window.api.setPluginEnabled(plugin.id, e.target.checked);
                            onSnapshotUpdated(next);
                          } catch (err: unknown) {
                            setBannerError(err instanceof Error ? err.message : String(err));
                          } finally {
                            setBusyPluginId(null);
                          }
                        }}
                      />
                      <span>实盘启用</span>
                    </label>
                    {supportsReplay && (
                      <label style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '12px' }}>
                        <input
                          type="checkbox"
                          checked={plugin.replayEnabled}
                          disabled={busy}
                          onChange={async (e) => {
                            setBusyPluginId(plugin.id);
                            setBannerError(null);
                            try {
                              const next = await window.api.setPluginReplayEnabled(
                                plugin.id,
                                e.target.checked
                              );
                              onSnapshotUpdated(next);
                            } catch (err: unknown) {
                              setBannerError(err instanceof Error ? err.message : String(err));
                            } finally {
                              setBusyPluginId(null);
                            }
                          }}
                        />
                        <span>复盘回放</span>
                      </label>
                    )}
                    {manifest?.configSchema && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() =>
                          setExpandedConfigIds((prev) => ({
                            ...prev,
                            [plugin.id]: !prev[plugin.id],
                          }))
                        }
                      >
                        {configExpanded ? '收起参数' : '配置参数'}
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={busy}
                      onClick={() => void handleOpenLogs(plugin.id)}
                    >
                      {logsOpen ? '收起日志' : '日志'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={busy}
                      onClick={async () => {
                        setBusyPluginId(plugin.id);
                        setBannerError(null);
                        try {
                          const next = await window.api.reloadPlugin(plugin.id);
                          onSnapshotUpdated(next);
                          onConfigDraftReset(plugin.id);
                          showTip(`插件 ${plugin.id} 已确认并重新加载`);
                        } catch (err: unknown) {
                          setBannerError(err instanceof Error ? err.message : String(err));
                        } finally {
                          setBusyPluginId(null);
                        }
                      }}
                    >
                      {plugin.status === 'MODIFIED_PENDING_CONFIRM'
                        ? '确认重新加载'
                        : plugin.status === 'FAULTED'
                          ? '重试 / 重载'
                          : '重新加载'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{ color: '#ff7b72' }}
                      disabled={busy}
                      onClick={async () => {
                        setBusyPluginId(plugin.id);
                        setBannerError(null);
                        try {
                          const next = await window.api.uninstallPlugin(plugin.id, false);
                          onSnapshotUpdated(next);
                          onConfigDraftReset(plugin.id);
                          showTip(`已卸载插件 ${plugin.id}`);
                        } catch (err: unknown) {
                          setBannerError(err instanceof Error ? err.message : String(err));
                        } finally {
                          setBusyPluginId(null);
                        }
                      }}
                    >
                      卸载
                    </button>
                  </div>
                </div>

                {plugin.status === 'MODIFIED_PENDING_CONFIRM' && (
                  <div
                    style={{
                      marginTop: '8px',
                      padding: '6px 8px',
                      borderRadius: '6px',
                      fontSize: '12px',
                      background: 'rgba(210, 153, 34, 0.14)',
                      border: '1px solid rgba(210, 153, 34, 0.45)',
                      color: '#e3b341',
                    }}
                  >
                    检测到本地文件 SHA-256 发生变化，为防静默篡改已暂停自动加载。请检查文件后点击「确认重新加载」更新指纹。
                  </div>
                )}

                {plugin.status === 'FAULTED' && plugin.lastError && (
                  <div
                    style={{
                      marginTop: '8px',
                      padding: '6px 8px',
                      borderRadius: '6px',
                      fontSize: '12px',
                      background: 'rgba(248, 81, 73, 0.14)',
                      border: '1px solid rgba(248, 81, 73, 0.45)',
                      color: '#ff7b72',
                    }}
                  >
                    熔断原因：{plugin.lastError}（修复或调整配置后点击「重试 / 重载」即可恢复）
                  </div>
                )}

                {configExpanded && manifest?.configSchema && (
                  <PluginConfigForm
                    pluginId={plugin.id}
                    schema={manifest.configSchema}
                    draft={draft}
                    dirty={isDirty}
                    secretStatuses={plugin.secretStatuses}
                    encryptionAvailable={snapshot?.encryptionAvailable ?? false}
                    watchlistRows={watchlistRows}
                    saving={busy}
                    onDraftChange={(nextCfg) => onConfigDraftChange(plugin.id, nextCfg)}
                    onResetDraft={() => onConfigDraftReset(plugin.id)}
                    onSaveConfig={async () => {
                      setBusyPluginId(plugin.id);
                      setBannerError(null);
                      try {
                        const next = await window.api.savePluginConfig(plugin.id, draft);
                        onSnapshotUpdated(next);
                        onConfigDraftReset(plugin.id);
                        showTip(`已保存 ${manifest.name} 参数并热生效`);
                      } catch (err: unknown) {
                        setBannerError(err instanceof Error ? err.message : String(err));
                      } finally {
                        setBusyPluginId(null);
                      }
                    }}
                    onSaveSecret={async (fieldKey, plainVal) => {
                      setBannerError(null);
                      try {
                        const next = await window.api.savePluginSecret(plugin.id, fieldKey, plainVal);
                        onSnapshotUpdated(next);
                        showTip(`已加密保存密钥 ${fieldKey}`);
                      } catch (err: unknown) {
                        setBannerError(err instanceof Error ? err.message : String(err));
                        throw err;
                      }
                    }}
                    onClearSecret={async (fieldKey) => {
                      setBannerError(null);
                      try {
                        const next = await window.api.clearPluginSecret(plugin.id, fieldKey);
                        onSnapshotUpdated(next);
                        showTip(`已清除密钥 ${fieldKey}`);
                      } catch (err: unknown) {
                        setBannerError(err instanceof Error ? err.message : String(err));
                        throw err;
                      }
                    }}
                  />
                )}

                {logsOpen && (
                  <div
                    style={{
                      marginTop: '8px',
                      padding: '8px',
                      borderRadius: '6px',
                      background: '#0b0f14',
                      border: '1px solid var(--border-subtle)',
                      maxHeight: '160px',
                      overflow: 'auto',
                      fontSize: '11px',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        marginBottom: '4px',
                        color: 'var(--text-secondary)',
                      }}
                    >
                      <span>插件脱敏日志（最近 100 条，已配置密钥自动替换为 [REDACTED]）</span>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => void fetchPluginLogsSafely(plugin.id)}
                      >
                        刷新日志
                      </button>
                    </div>
                    {logs.length === 0 ? (
                      <div style={{ color: 'var(--text-secondary)' }}>暂无日志记录。</div>
                    ) : (
                      logs.map((entry, idx) => (
                        <div
                          key={`${entry.timestampMs}-${idx}`}
                          style={{
                            color:
                              entry.level === 'error'
                                ? '#ff7b72'
                                : entry.level === 'warn'
                                  ? '#e3b341'
                                  : '#c9d1d9',
                            marginBottom: '2px',
                          }}
                        >
                          [{formatClockTime(entry.timestampMs)}] [{entry.level.toUpperCase()}] {entry.message}
                        </div>
                      ))
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {importPreview && (
        <PluginImportModal
          preview={importPreview}
          committing={importCommitting}
          mismatch={importMismatch}
          error={importError}
          onConfirm={(confirmMismatch) => void handleCommitImport(confirmMismatch)}
          onCancel={() => {
            setImportPreview(null);
            setImportMismatch(null);
            setImportError(null);
          }}
        />
      )}
    </section>
  );
}
