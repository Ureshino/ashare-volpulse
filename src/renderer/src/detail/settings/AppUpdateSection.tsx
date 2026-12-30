import type { UpdateState } from '../../../../shared/types';

export interface AppUpdateSectionProps {
  updateState: UpdateState | null;
  onToggleAutoCheckUpdate?: (enabled: boolean) => void;
  onOpenUpdateChangelog?: () => void;
  onCheckUpdates?: () => void;
}

/** 区块 6：应用更新（GitHub Release 检查、断点续传下载与平台更新） */
export function AppUpdateSection({
  updateState,
  onToggleAutoCheckUpdate,
  onOpenUpdateChangelog,
  onCheckUpdates,
}: AppUpdateSectionProps) {
  const updateBusy =
    updateState?.phase === 'checking' ||
    updateState?.phase === 'downloading' ||
    updateState?.phase === 'verifying' ||
    updateState?.phase === 'extracting' ||
    updateState?.phase === 'installing';
  const lastCheckedText = updateState?.lastCheckedAt
    ? new Date(updateState.lastCheckedAt).toLocaleTimeString('zh-CN', {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      })
    : null;

  return (
    <section className="panel-card">
      <h2 className="panel-title">
        <span>应用更新（GitHub Release）</span>
        <span className="badge badge-muted">
          当前版本 v{updateState?.currentVersion ?? '—'}
        </span>
      </h2>
      <div className="settings-grid">
        <div className="setting-row">
          <div>
            <div>启动时自动检查新版本</div>
            <div className="setting-desc">
              仅静默对比最新正式 GitHub Release，不主动弹窗或推送系统通知；发现新版本后在详情与设置页顶部提示
            </div>
          </div>
          <label className="inline-check">
            <input
              type="checkbox"
              checked={updateState?.autoCheckOnStartup ?? true}
              onChange={(e) => onToggleAutoCheckUpdate?.(e.target.checked)}
            />
            <span>开启自动检查</span>
          </label>
        </div>

        <div className="setting-row">
          <div>
            <div>
              版本状态：
              {updateState?.phase === 'checking'
                ? '正在检查 GitHub Release…'
                : updateState?.hasUpdate && updateState.release
                  ? `发现新版本 v${updateState.release.version}`
                  : updateState?.phase === 'up-to-date'
                    ? '当前已是最新版本'
                    : updateState?.phase === 'error'
                      ? `检查/更新异常：${updateState.error ?? '请稍后重试'}`
                      : updateState?.error
                        ? `上次静默检查失败：${updateState.error}`
                        : '尚未检查'}
              {lastCheckedText ? `（上次检查 ${lastCheckedText}）` : ''}
            </div>
            <div className="setting-desc">
              {updateState?.strategy === 'mac-dmg-open'
                ? 'macOS 未签名分发支持断点续传下载与 SHA-256 校验 .dmg，校验完成后一键打开拖入「应用程序」覆盖。'
                : 'Windows 支持断点续传下载、SHA-256 校验、自动解压替换当前目录并重启（保留本地数据库与配置）。'}
            </div>
          </div>
          <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
            {updateState?.hasUpdate && updateState.release && (
              <button
                type="button"
                className="btn"
                onClick={() => onOpenUpdateChangelog?.()}
              >
                查看更新日志
              </button>
            )}
            <button
              type="button"
              className="btn btn-accent"
              disabled={updateBusy}
              onClick={() => onCheckUpdates?.()}
            >
              {updateState?.phase === 'checking' ? '检查中…' : '检查更新'}
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
