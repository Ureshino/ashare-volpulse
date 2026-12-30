import { useEffect, type ReactNode } from 'react';
import type { UpdateState } from '../../../shared/types';
import { describeUpdateStatusLine, formatUpdateBytes } from './UpdateBanner';

export interface UpdateChangelogModalProps {
  updateState: UpdateState;
  onClose: () => void;
  onStartDownload: () => void;
  onPauseDownload: () => void;
  onCancelDownload: () => void;
  onApplyInstall: () => void;
  onOpenDownloadFolder: () => void;
  onOpenExternalUrl: (url: string) => void;
}

function isSafeHttpsLink(raw: string): boolean {
  try {
    return new URL(raw.trim()).protocol === 'https:';
  } catch {
    return false;
  }
}

/** 纯 React 安全行内 Markdown 渲染：仅支持粗体、行内代码与 https:// 链接，杜绝 HTML 注入 */
function renderInlineMarkdown(
  text: string,
  onOpenExternalUrl: (url: string) => void,
  keyPrefix: string
): ReactNode[] {
  const nodes: ReactNode[] = [];
  const tokenRegex = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\(([^)\s]+)\))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }

    const token = match[0];
    if (token.startsWith('**') && token.endsWith('**')) {
      nodes.push(<strong key={`${keyPrefix}-b-${idx}`}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(
        <code key={`${keyPrefix}-c-${idx}`} className="changelog-inline-code">
          {token.slice(1, -1)}
        </code>
      );
    } else if (token.startsWith('[')) {
      const closeBracket = token.indexOf('](');
      const label = token.slice(1, closeBracket);
      const url = match[2] ?? '';
      if (isSafeHttpsLink(url)) {
        nodes.push(
          <button
            key={`${keyPrefix}-l-${idx}`}
            type="button"
            className="changelog-link-btn"
            onClick={() => onOpenExternalUrl(url)}
            title={url}
          >
            {label}
          </button>
        );
      } else {
        nodes.push(label);
      }
    }

    lastIndex = tokenRegex.lastIndex;
    idx += 1;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }

  return nodes;
}

/** 轻量安全 Markdown 块级渲染（无 dangerouslySetInnerHTML） */
export function SafeMarkdownBody({
  markdown,
  onOpenExternalUrl,
}: {
  markdown: string;
  onOpenExternalUrl: (url: string) => void;
}) {
  const trimmed = markdown.trim();
  if (!trimmed) {
    return (
      <div className="setting-desc" style={{ padding: '10px 0' }}>
        该版本暂未提供详细更新说明，可前往 GitHub Release 页面查看完整记录。
      </div>
    );
  }

  const lines = trimmed.split(/\r?\n/);
  const blocks: ReactNode[] = [];
  let listItems: { key: string; content: string }[] = [];
  let listOrdered = false;

  const flushList = (keySuffix: string) => {
    if (listItems.length === 0) return;
    const Tag = listOrdered ? 'ol' : 'ul';
    blocks.push(
      <Tag key={`list-${keySuffix}`} className="changelog-list">
        {listItems.map((item) => (
          <li key={item.key}>
            {renderInlineMarkdown(item.content, onOpenExternalUrl, item.key)}
          </li>
        ))}
      </Tag>
    );
    listItems = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const line = rawLine.trim();

    if (!line) {
      flushList(`empty-${i}`);
      continue;
    }

    if (/^[-*_]{3,}$/.test(line)) {
      flushList(`hr-${i}`);
      blocks.push(<hr key={`hr-${i}`} className="changelog-hr" />);
      continue;
    }

    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(line);
    if (headingMatch) {
      flushList(`h-${i}`);
      const level = headingMatch[1].length;
      const text = headingMatch[2];
      blocks.push(
        <div key={`h-${i}`} className={`changelog-heading changelog-h${level}`}>
          {renderInlineMarkdown(text, onOpenExternalUrl, `h-${i}`)}
        </div>
      );
      continue;
    }

    const bulletMatch = /^[-*+]\s+(.+)$/.exec(line);
    if (bulletMatch) {
      if (listItems.length > 0 && listOrdered) {
        flushList(`switch-ul-${i}`);
      }
      listOrdered = false;
      listItems.push({ key: `li-${i}`, content: bulletMatch[1] });
      continue;
    }

    const orderedMatch = /^\d+\.\s+(.+)$/.exec(line);
    if (orderedMatch) {
      if (listItems.length > 0 && !listOrdered) {
        flushList(`switch-ol-${i}`);
      }
      listOrdered = true;
      listItems.push({ key: `oli-${i}`, content: orderedMatch[1] });
      continue;
    }

    const quoteMatch = /^>\s*(.+)$/.exec(line);
    if (quoteMatch) {
      flushList(`q-${i}`);
      blocks.push(
        <blockquote key={`q-${i}`} className="changelog-quote">
          {renderInlineMarkdown(quoteMatch[1], onOpenExternalUrl, `q-${i}`)}
        </blockquote>
      );
      continue;
    }

    flushList(`p-${i}`);
    blocks.push(
      <p key={`p-${i}`} className="changelog-paragraph">
        {renderInlineMarkdown(line, onOpenExternalUrl, `p-${i}`)}
      </p>
    );
  }

  flushList('end');
  return <div className="changelog-markdown">{blocks}</div>;
}

function formatPublishedDate(raw: string | null): string {
  if (!raw) return '';
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function UpdateChangelogModal({
  updateState,
  onClose,
  onStartDownload,
  onPauseDownload,
  onCancelDownload,
  onApplyInstall,
  onOpenDownloadFolder,
  onOpenExternalUrl,
}: UpdateChangelogModalProps) {
  const release = updateState.release;
  const phase = updateState.phase;
  const busy = phase === 'extracting' || phase === 'installing';

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (!busy) {
          onClose();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [busy, onClose]);

  if (!release) return null;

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

  const publishedText = formatPublishedDate(release.publishedAt);

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`新版本 v${release.version} 更新日志`}
      onClick={() => {
        if (!busy) onClose();
      }}
    >
      <div className="modal-card changelog-modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="changelog-modal-head">
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <h3 style={{ margin: 0, fontSize: '15px' }}>
                发现新版本 v{release.version}
              </h3>
              <span className="badge badge-muted">当前 v{updateState.currentVersion}</span>
              {release.asset && release.asset.size > 0 && (
                <span className="badge badge-flat">{formatUpdateBytes(release.asset.size)}</span>
              )}
            </div>
            <div className="setting-desc" style={{ marginTop: '4px' }}>
              {release.name !== release.tagName ? `${release.name} · ` : ''}
              {publishedText ? `发布于 ${publishedText}` : release.tagName}
              {release.asset ? ` · 资产 ${release.asset.name}` : ''}
            </div>
          </div>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => onOpenExternalUrl(release.htmlUrl)}
          >
            在 GitHub 查看 ↗
          </button>
        </div>

        <div className="changelog-body-scroll">
          <SafeMarkdownBody markdown={release.body} onOpenExternalUrl={onOpenExternalUrl} />
        </div>

        {showProgressTrack && (
          <div style={{ marginTop: '10px' }}>
            <div className="setting-desc" style={{ marginBottom: '4px' }}>
              {describeUpdateStatusLine(updateState)}
            </div>
            <div className="update-progress-track">
              <div
                className={`update-progress-fill ${
                  phase === 'verifying' || phase === 'extracting' || phase === 'installing'
                    ? 'indeterminate'
                    : ''
                }`}
                style={{ width: `${progressWidthPct}%` }}
              />
            </div>
          </div>
        )}

        {updateState.macInstallGuidance && (
          <div className="cleanup-success-box" style={{ marginTop: '10px' }}>
            ✓ {updateState.macInstallGuidance}
          </div>
        )}

        {updateState.error && (
          <div className="cleanup-error-box" role="alert" style={{ marginTop: '10px' }}>
            {updateState.error}
          </div>
        )}

        {phase === 'ready' &&
          updateState.strategy === 'win-auto-replace' &&
          !updateState.canInstall &&
          updateState.installBlockedReason &&
          !updateState.error && (
            <div className="cleanup-dev-warning" style={{ marginTop: '10px', marginBottom: 0 }}>
              ⚠ {updateState.installBlockedReason}
            </div>
          )}

        <div className="modal-footer">
          <div className="setting-desc">
            {phase === 'ready' && updateState.strategy === 'mac-dmg-open'
              ? 'macOS 未签名包将打开已校验 .dmg，请手动拖入「应用程序」覆盖'
              : phase === 'ready' && updateState.canInstall
                ? '点击后将解压校验并自动重启替换当前版本（本地数据与配置完全保留）'
                : '按 Esc 或点击关闭返回看板'}
          </div>
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
            <button type="button" className="btn" disabled={busy} onClick={onClose}>
              关闭
            </button>

            {phase === 'available' &&
              (release.asset ? (
                <button type="button" className="btn btn-accent" onClick={onStartDownload}>
                  下载更新
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-accent"
                  onClick={() => onOpenExternalUrl(release.htmlUrl)}
                >
                  前往 Release 页面
                </button>
              ))}

            {phase === 'downloading' && (
              <>
                <button type="button" className="btn" onClick={onPauseDownload}>
                  暂停
                </button>
                <button type="button" className="btn" onClick={onCancelDownload}>
                  取消
                </button>
              </>
            )}

            {phase === 'paused' && (
              <>
                <button type="button" className="btn btn-accent" onClick={onStartDownload}>
                  继续下载
                </button>
                <button type="button" className="btn" onClick={onCancelDownload}>
                  取消
                </button>
              </>
            )}

            {phase === 'error' && (
              <>
                <button type="button" className="btn btn-accent" onClick={onStartDownload}>
                  {hasPartialDownload ? '继续下载' : '重试下载'}
                </button>
                {hasPartialDownload && (
                  <button type="button" className="btn" onClick={onCancelDownload}>
                    取消
                  </button>
                )}
              </>
            )}

            {phase === 'ready' &&
              (updateState.strategy === 'mac-dmg-open' ? (
                <button type="button" className="btn btn-accent" onClick={onApplyInstall}>
                  打开安装包 (.dmg)
                </button>
              ) : updateState.canInstall ? (
                <button type="button" className="btn btn-accent" onClick={onApplyInstall}>
                  立即重启更新
                </button>
              ) : (
                <button type="button" className="btn btn-accent" onClick={onOpenDownloadFolder}>
                  打开下载目录
                </button>
              ))}
          </div>
        </div>
      </div>
    </div>
  );
}
