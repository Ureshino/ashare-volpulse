import type {
  PluginImportMismatchInfo,
  PluginImportPreview,
} from '../../../../shared/pluginTypes';

export interface PluginImportModalProps {
  preview: PluginImportPreview;
  committing: boolean;
  mismatch: PluginImportMismatchInfo | null;
  error: string | null;
  onConfirm: (confirmMismatch: boolean) => void;
  onCancel: () => void;
}

/**
 * 两阶段防 TOCTOU 插件导入确认弹窗：
 * - 展示威胁模型风险告知（独立子进程仅做稳定性隔离，非安全沙箱）
 * - 展示静态预览元信息、SHA-256 指纹与完整只读源码
 * - 同 ID 覆盖更新时显式提示「将继承 N 个已保存密钥」
 * - 静态/运行时元信息不符时提供显式二次确认
 */
export function PluginImportModal({
  preview,
  committing,
  mismatch,
  error,
  onConfirm,
  onCancel,
}: PluginImportModalProps) {
  const isOverwrite =
    Boolean(preview.isExisting) ||
    preview.existingVersion !== null ||
    preview.inheritedSecretCount > 0;
  const sizeKb = (preview.fileSizeBytes / 1024).toFixed(1);

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="确认导入单文件 JS 插件"
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(0, 0, 0, 0.72)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 1000,
        padding: '16px',
      }}
    >
      <div
        className="panel-card"
        style={{
          width: 'min(760px, 96vw)',
          maxHeight: '88vh',
          display: 'flex',
          flexDirection: 'column',
          gap: '10px',
          overflow: 'hidden',
        }}
      >
        <div className="panel-title" style={{ marginBottom: 0 }}>
          <strong>导入单文件 JS 插件确认（零执行静态预览）</strong>
          <button type="button" className="btn btn-sm" disabled={committing} onClick={onCancel}>
            取消
          </button>
        </div>

        <div
          className="hud-conflict-banner"
          style={{ cursor: 'default', lineHeight: 1.5, fontSize: '12px' }}
        >
          <strong>安全与信任须知：</strong>
          插件运行在独立子进程中仅用于保障主看盘界面稳定性，<strong>并非安全沙箱</strong>
          ——插件拥有当前操作系统用户的完整 Node.js 联网与本地文件读写能力。请仅导入来自可信作者或您已亲自审阅下方完整源码的插件。
        </div>

        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
            gap: '6px 12px',
            fontSize: '12px',
            padding: '8px 10px',
            borderRadius: '6px',
            background: 'rgba(255,255,255,0.03)',
            border: '1px solid var(--border-subtle)',
          }}
        >
          <div>
            <span style={{ color: 'var(--text-secondary)' }}>文件名：</span>
            <code>{preview.fileName}</code> ({sizeKb} KB)
          </div>
          <div>
            <span style={{ color: 'var(--text-secondary)' }}>模块格式：</span>
            <code>{preview.staticMeta.detectedFormat.toUpperCase()}</code>
          </div>
          <div>
            <span style={{ color: 'var(--text-secondary)' }}>预览 ID：</span>
            <code>{preview.staticMeta.id ?? '未静态识别'}</code>
          </div>
          <div>
            <span style={{ color: 'var(--text-secondary)' }}>预览名称 / 版本：</span>
            {preview.staticMeta.name ?? '—'} · {preview.staticMeta.version ?? '—'}
          </div>
          <div style={{ gridColumn: '1 / -1', wordBreak: 'break-all' }}>
            <span style={{ color: 'var(--text-secondary)' }}>SHA-256（安装时将直接落盘此缓存字节防 TOCTOU）：</span>
            <code>{preview.sha256}</code>
          </div>
        </div>

        {isOverwrite && (
          <div
            style={{
              padding: '8px 10px',
              borderRadius: '6px',
              fontSize: '12px',
              background: 'rgba(210, 153, 34, 0.14)',
              border: '1px solid rgba(210, 153, 34, 0.45)',
              color: '#e3b341',
            }}
          >
            检测到同 ID 插件已安装（版本变更：
            <code>{preview.existingVersion ?? '未知'}</code> →{' '}
            <code>{preview.staticMeta.version ?? '未知'}</code>）。覆盖更新将保留原有非敏感参数，
            {preview.inheritedSecretCount > 0 ? (
              <strong>将继承 {preview.inheritedSecretCount} 个已保存密钥</strong>
            ) : (
              <span>当前无已保存密钥</span>
            )}
            。
          </div>
        )}

        {preview.staticMeta.id === null && !mismatch && (
          <div
            style={{
              padding: '8px 10px',
              borderRadius: '6px',
              fontSize: '12px',
              background: 'rgba(210, 153, 34, 0.14)',
              border: '1px solid rgba(210, 153, 34, 0.45)',
              color: '#e3b341',
            }}
          >
            静态源码未能解析出插件 ID（可能为动态构造），点击安装后将在一次性校验进程核实实际 ID
            并强制要求二次确认（若覆盖同名插件会明确提示继承密钥数量）。
          </div>
        )}

        {mismatch && (
          <div
            style={{
              padding: '8px 10px',
              borderRadius: '6px',
              fontSize: '12px',
              background: 'rgba(248, 81, 73, 0.15)',
              border: '1px solid rgba(248, 81, 73, 0.5)',
              color: '#ff7b72',
            }}
          >
            <div>
              <strong>警告：运行时导出与静态预览不一致！</strong>
            </div>
            <div>
              ID：预览 <code>{mismatch.staticId ?? '未识别'}</code> vs 实际{' '}
              <code>{mismatch.runtimeId}</code>；版本：预览{' '}
              <code>{mismatch.staticVersion ?? '未识别'}</code> vs 实际{' '}
              <code>{mismatch.runtimeVersion}</code>。
            </div>
            {mismatch.isExisting && (
              <div style={{ marginTop: '4px', color: '#e3b341' }}>
                注意：运行时实际 ID <code>{mismatch.runtimeId}</code> 已存在（版本变更：
                <code>{mismatch.existingVersion ?? '未知'}</code> →{' '}
                <code>{mismatch.runtimeVersion}</code>），继续安装将覆盖旧版并
                {(mismatch.inheritedSecretCount ?? 0) > 0 ? (
                  <strong>继承 {mismatch.inheritedSecretCount} 个已保存密钥</strong>
                ) : (
                  <span>保留非敏感参数</span>
                )}
                。
              </div>
            )}
          </div>
        )}

        {error && !mismatch && (
          <div style={{ color: '#ff7b72', fontSize: '12px' }}>安装失败：{error}</div>
        )}

        <div style={{ fontSize: '11px', color: 'var(--text-secondary)' }}>完整源码预览（只读）：</div>
        <pre
          style={{
            flex: 1,
            minHeight: '180px',
            maxHeight: '340px',
            overflow: 'auto',
            margin: 0,
            padding: '10px',
            borderRadius: '6px',
            background: '#0b0f14',
            border: '1px solid var(--border-subtle)',
            fontSize: '11px',
            lineHeight: 1.45,
            color: '#c9d1d9',
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
          }}
        >
          {preview.sourcePreview}
        </pre>

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', paddingTop: '4px' }}>
          <button type="button" className="btn" disabled={committing} onClick={onCancel}>
            取消
          </button>
          {mismatch ? (
            <button
              type="button"
              className="btn btn-surge"
              disabled={committing}
              onClick={() => onConfirm(true)}
            >
              {committing ? '校验安装中…' : '我已核实差异，仍确认安装'}
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-accent"
              disabled={committing}
              onClick={() => onConfirm(false)}
            >
              {committing ? '一次性校验进程验证中…' : '确认信任并安装'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
