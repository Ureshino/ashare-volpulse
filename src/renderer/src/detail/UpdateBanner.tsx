import type { UpdateState } from '../../../shared/types';

export function formatUpdateBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    return '—';
  }
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

export function formatUpdateSpeed(bytesPerSecond: number | null | undefined): string {
  if (!bytesPerSecond || !Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) {
    return '';
  }
  return `${formatUpdateBytes(bytesPerSecond)}/s`;
}

export function describeUpdateStatusLine(state: UpdateState): string {
  const release = state.release;
  const progress = state.progress;

  switch (state.phase) {
    case 'available': {
      const sizeText =
        release?.asset && release.asset.size > 0
          ? `（${formatUpdateBytes(release.asset.size)}）`
          : '';
      return `当前 v${state.currentVersion}，点击下载更新包${sizeText}`;
    }
    case 'downloading': {
      const pctText =
        progress?.percent !== null && progress?.percent !== undefined
          ? `${progress.percent.toFixed(1)}%`
          : '下载中';
      const bytesText = progress
        ? `${formatUpdateBytes(progress.receivedBytes)} / ${formatUpdateBytes(progress.totalBytes)}`
        : '';
      const speedText = formatUpdateSpeed(progress?.bytesPerSecond);
      return [pctText, bytesText, speedText].filter(Boolean).join(' · ');
    }
    case 'paused': {
      const pctText =
        progress?.percent !== null && progress?.percent !== undefined
          ? `${progress.percent.toFixed(1)}%`
          : '';
      const bytesText = progress
        ? `${formatUpdateBytes(progress.receivedBytes)} / ${formatUpdateBytes(progress.totalBytes)}`
        : '';
      return `已暂停下载${pctText ? ` ${pctText}` : ''}${bytesText ? `（${bytesText}）` : ''}，支持断点续传`;
    }
    case 'verifying':
      return '正在校验安装包完整性（SHA-256）…';
    case 'extracting':
      return '正在解压安装包并校验核心程序文件…';
    case 'installing':
      return '正在退出当前版本并自动替换重启…';
    case 'ready':
      if (state.strategy === 'mac-dmg-open') {
        return state.macInstallGuidance ?? '安装包 (.dmg) 已校验完成，点击一键打开并拖入「应用程序」覆盖';
      }
      if (!state.canInstall && state.installBlockedReason) {
        return state.installBlockedReason;
      }
      return '安装包已校验完成，点击立即重启并自动替换当前版本';
    case 'error':
      return state.error ?? '更新过程出现错误，请重试';
    default:
      return release ? `发现新版本 v${release.version}` : '';
  }
}

export interface UpdateBannerProps {
  updateState: UpdateState | null;
  onOpenChangelog: () => void;
  onStartDownload: () => void;
  onPauseDownload: () => void;
  onCancelDownload: () => void;
  onApplyInstall: () => void;
  onOpenDownloadFolder: () => void;
  onOpenReleasePage: (url: string) => void;
  onDismissLastError: () => void;
}

export function UpdateBanner({
  updateState,
  onOpenChangelog,
  onStartDownload,
  onPauseDownload,
  onCancelDownload,
  onApplyInstall,
  onOpenDownloadFolder,
  onOpenReleasePage,
  onDismissLastError,
}: UpdateBannerProps) {
  if (!updateState) return null;

  const showLastApplyError = Boolean(updateState.lastApplyFailureMessage);
  const showNewRelease = Boolean(updateState.hasUpdate && updateState.release);
  if (!showLastApplyError && !showNewRelease) return null;

  const release = updateState.release;
  const phase = updateState.phase;
  const progress = updateState.progress;
  const hasPartialDownload = Boolean(progress && progress.receivedBytes > 0);
  const showProgressTrack =
    phase === 'downloading' ||
    phase === 'paused' ||
    phase === 'verifying' ||
    phase === 'extracting' ||
    phase === 'installing';

  const progressWidthPct =
    phase === 'verifying' || phase === 'extracting' || phase === 'installing'
      ? 100
      : Math.max(0, Math.min(100, progress?.percent ?? 0));

  return (
    <div className="update-banner-stack">
      {showLastApplyError && (
        <div className="update-last-error-banner" role="alert">
          <span>⚠ {updateState.lastApplyFailureMessage}</span>
          <button type="button" className="btn btn-sm" onClick={onDismissLastError}>
            知道了
          </button>
        </div>
      )}

      {showNewRelease && release && (
        <div
          className={`update-banner ${phase === 'error' ? 'update-banner-error' : ''}`}
          role="region"
          aria-label="应用版本更新提示"
        >
          <div className="update-banner-main">
            <div className="update-banner-info">
              <div className="update-banner-title-row">
                <span className="badge badge-flat">新版本 v{release.version}</span>
                <span className="update-banner-status">{describeUpdateStatusLine(updateState)}</span>
              </div>
              {phase !== 'error' && updateState.error && (
                <div className="update-banner-sub-error">{updateState.error}</div>
              )}
            </div>

            <div className="update-banner-actions">
              <button type="button" className="btn btn-sm" onClick={onOpenChangelog}>
                查看更新日志
              </button>

              {phase === 'available' &&
                (release.asset ? (
                  <button
                    type="button"
                    className="btn btn-sm btn-accent"
                    onClick={onStartDownload}
                  >
                    下载更新
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn btn-sm btn-accent"
                    onClick={() => onOpenReleasePage(release.htmlUrl)}
                  >
                    前往 Release
                  </button>
                ))}

              {phase === 'downloading' && (
                <>
                  <button type="button" className="btn btn-sm" onClick={onPauseDownload}>
                    暂停
                  </button>
                  <button type="button" className="btn btn-sm" onClick={onCancelDownload}>
                    取消
                  </button>
                </>
              )}

              {phase === 'paused' && (
                <>
                  <button
                    type="button"
                    className="btn btn-sm btn-accent"
                    onClick={onStartDownload}
                  >
                    继续下载
                  </button>
                  <button type="button" className="btn btn-sm" onClick={onCancelDownload}>
                    取消
                  </button>
                </>
              )}

              {phase === 'error' &&
                (release.asset ? (
                  <>
                    <button
                      type="button"
                      className="btn btn-sm btn-accent"
                      onClick={onStartDownload}
                    >
                      {hasPartialDownload ? '继续下载' : '重试下载'}
                    </button>
                    {hasPartialDownload && (
                      <button type="button" className="btn btn-sm" onClick={onCancelDownload}>
                        取消
                      </button>
                    )}
                  </>
                ) : (
                  <button
                    type="button"
                    className="btn btn-sm btn-accent"
                    onClick={() => onOpenReleasePage(release.htmlUrl)}
                  >
                    前往 Release
                  </button>
                ))}

              {phase === 'ready' &&
                (updateState.strategy === 'mac-dmg-open' ? (
                  <button
                    type="button"
                    className="btn btn-sm btn-accent"
                    onClick={onApplyInstall}
                  >
                    打开安装包 (.dmg)
                  </button>
                ) : updateState.canInstall ? (
                  <button
                    type="button"
                    className="btn btn-sm btn-accent"
                    onClick={onApplyInstall}
                  >
                    立即重启更新
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn btn-sm btn-accent"
                    onClick={onOpenDownloadFolder}
                  >
                    打开下载目录
                  </button>
                ))}
            </div>
          </div>

          {showProgressTrack && (
            <div className="update-progress-track" aria-hidden="true">
              <div
                className={`update-progress-fill ${
                  phase === 'verifying' || phase === 'extracting' || phase === 'installing'
                    ? 'indeterminate'
                    : ''
                }`}
                style={{ width: `${progressWidthPct}%` }}
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
