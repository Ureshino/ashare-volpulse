import { useEffect, useRef, useState } from 'react';
import type {
  UninstallCleanupPreview,
  UninstallCleanupResult,
} from '../../../../shared/types';

export interface UninstallCleanupConfirmModalProps {
  preview: UninstallCleanupPreview | null;
  loading: boolean;
  executing: boolean;
  loadError: string | null;
  result: UninstallCleanupResult | null;
  onCancel: () => void;
  onConfirm: () => void;
  onQuit: () => void;
}

export function UninstallCleanupConfirmModal({
  preview,
  loading,
  executing,
  loadError,
  result,
  onCancel,
  onConfirm,
  onQuit,
}: UninstallCleanupConfirmModalProps) {
  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="确认全量卸载清理"
      onClick={onCancel}
    >
      <div className="modal-card cleanup-modal-card" onClick={(e) => e.stopPropagation()}>
        <h3 style={{ margin: '0 0 8px 0', fontSize: '14px', color: '#ff7b72' }}>
          确认全量清理并退出应用？
        </h3>
        <div className="setting-desc" style={{ marginBottom: '10px', lineHeight: 1.5 }}>
          此操作不可撤销：将清空所有本地历史分时、告警记录、自选股、参数配置、软件内加密 API Key
          以及系统痕迹，完成后自动退出应用。
        </div>

        {preview?.isDev && (
          <div className="cleanup-dev-warning" role="alert">
            ⚠ 当前处于本地开发模式（isDev）：确认后将直接清理本机开发用数据目录与系统注册痕迹，请注意确认路径。
          </div>
        )}

        {loading && (
          <div className="setting-desc" style={{ padding: '10px 0' }}>
            正在扫描本地数据与系统痕迹…
          </div>
        )}

        {loadError && (
          <div className="cleanup-error-box" role="alert">
            {loadError}
          </div>
        )}

        {preview && (
          <>
            <div className="cleanup-section-label">本次将清理的具体项目</div>
            <div className="cleanup-item-list">
              {preview.items.map((item, idx) => (
                <div key={`${item.category}-${idx}`} className="cleanup-item-row">
                  <div className="cleanup-item-head">
                    <strong>{item.label}</strong>
                    <span className={`badge ${item.exists ? 'badge-warn' : 'badge-muted'}`}>
                      {item.exists ? '已检测到' : '未检测到'}
                    </span>
                  </div>
                  <div className="cleanup-item-path">{item.target}</div>
                </div>
              ))}
            </div>

            <div className="cleanup-section-label" style={{ marginTop: '10px' }}>
              安全保留说明
            </div>
            <ul className="cleanup-protected-list">
              {preview.protectedNotes.map((note, idx) => (
                <li key={idx}>{note}</li>
              ))}
            </ul>
          </>
        )}

        {result && result.ok && (
          <div className="cleanup-success-box">
            ✓ 全量清理已执行完毕，应用即将自动退出；退出后可直接删除程序本体目录完成彻底卸载。
          </div>
        )}

        {result && !result.ok && (
          <div className="cleanup-error-box" role="alert">
            <div style={{ fontWeight: 600, marginBottom: '4px' }}>清理过程中存在未完成项：</div>
            <ul style={{ margin: 0, paddingLeft: '16px' }}>
              {result.errors.map((err, idx) => (
                <li key={idx}>{err}</li>
              ))}
            </ul>
          </div>
        )}

        <div className="modal-footer">
          <div className="setting-desc">
            {executing
              ? '正在执行全量清理，请勿重复操作…'
              : result?.ok
                ? '清理已完成，正在退出应用…'
                : result?.irreversible
                  ? '本地服务已停止，请重试清理或直接退出应用'
                  : '按 Esc 或点击取消可放弃操作'}
          </div>
          <div style={{ display: 'flex', gap: '8px' }}>
            {result && !result.ok ? (
              <>
                {!result.irreversible && (
                  <button
                    type="button"
                    className="btn"
                    disabled={executing}
                    onClick={onCancel}
                  >
                    关闭
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-accent"
                  disabled={executing}
                  onClick={onConfirm}
                >
                  重试清理
                </button>
                <button
                  type="button"
                  className="btn btn-danger"
                  disabled={executing}
                  onClick={onQuit}
                >
                  退出应用
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="btn"
                  disabled={executing || Boolean(result?.ok)}
                  onClick={onCancel}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="btn btn-danger"
                  disabled={
                    loading || executing || Boolean(loadError) || Boolean(result?.ok)
                  }
                  onClick={onConfirm}
                >
                  {executing ? '清理中…' : '确认全量清理并退出'}
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export interface UninstallCleanupSectionProps {
  cleanupPromptSeq?: number;
  onCleanupPromptConsumed?: (seq: number) => void;
  onModalOpenChange?: (open: boolean) => void;
}

/** 区块 7：卸载与全量清理（含预览扫描与二次确认弹窗） */
export function UninstallCleanupSection({
  cleanupPromptSeq = 0,
  onCleanupPromptConsumed,
  onModalOpenChange,
}: UninstallCleanupSectionProps) {
  const [cleanupModalOpen, setCleanupModalOpen] = useState(false);
  const [cleanupPreview, setCleanupPreview] = useState<UninstallCleanupPreview | null>(null);
  const [cleanupLoading, setCleanupLoading] = useState(false);
  const [cleanupExecuting, setCleanupExecuting] = useState(false);
  const [cleanupLoadError, setCleanupLoadError] = useState<string | null>(null);
  const [cleanupResult, setCleanupResult] = useState<UninstallCleanupResult | null>(null);
  const mountedRef = useRef(true);
  const previewReqSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const openCleanupModal = () => {
    if (cleanupExecuting || cleanupResult?.ok) return;
    const reqSeq = previewReqSeqRef.current + 1;
    previewReqSeqRef.current = reqSeq;
    setCleanupModalOpen(true);
    setCleanupLoading(true);
    setCleanupLoadError(null);
    setCleanupResult(null);
    setCleanupPreview(null);
    void window.api
      .getUninstallCleanupPreview()
      .then((preview) => {
        if (!mountedRef.current || previewReqSeqRef.current !== reqSeq) return;
        setCleanupPreview(preview);
      })
      .catch((err: unknown) => {
        if (!mountedRef.current || previewReqSeqRef.current !== reqSeq) return;
        setCleanupLoadError(
          `扫描清理清单失败：${err instanceof Error ? err.message : String(err)}`
        );
      })
      .finally(() => {
        if (!mountedRef.current || previewReqSeqRef.current !== reqSeq) return;
        setCleanupLoading(false);
      });
  };

  const closeCleanupModal = () => {
    if (cleanupExecuting || cleanupResult?.ok || cleanupResult?.irreversible) return;
    previewReqSeqRef.current += 1;
    setCleanupModalOpen(false);
  };

  const handleConfirmUninstallCleanup = async () => {
    if (cleanupExecuting || cleanupResult?.ok) return;
    setCleanupExecuting(true);
    setCleanupResult(null);
    try {
      const res = await window.api.executeUninstallCleanup();
      if (mountedRef.current) {
        setCleanupResult(res);
      }
    } catch (err: unknown) {
      if (mountedRef.current) {
        setCleanupResult({
          ok: false,
          willQuit: false,
          irreversible: false,
          removedTargets: [],
          scheduledDeferredUserDataCleanup: false,
          errors: [err instanceof Error ? err.message : String(err)],
        });
      }
    } finally {
      if (mountedRef.current) {
        setCleanupExecuting(false);
      }
    }
  };

  useEffect(() => {
    if (cleanupPromptSeq > 0) {
      openCleanupModal();
      onCleanupPromptConsumed?.(cleanupPromptSeq);
    }
  }, [cleanupPromptSeq, onCleanupPromptConsumed]);

  useEffect(() => {
    onModalOpenChange?.(cleanupModalOpen);
    return () => {
      onModalOpenChange?.(false);
    };
  }, [cleanupModalOpen, onModalOpenChange]);

  useEffect(() => {
    if (!cleanupModalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (!cleanupExecuting && !cleanupResult?.ok && !cleanupResult?.irreversible) {
          previewReqSeqRef.current += 1;
          setCleanupModalOpen(false);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [cleanupModalOpen, cleanupExecuting, cleanupResult]);

  return (
    <>
      <section className="panel-card">
        <h2 className="panel-title">
          <span>卸载与全量清理</span>
          <span className="badge badge-muted">免安装绿色版清理工具</span>
        </h2>
        <div className="setting-row">
          <div>
            <div>全量清理本地数据与系统痕迹并退出</div>
            <div className="setting-desc">
              一次性清理本应用的系统快捷方式/自启/注册表痕迹（如存在）、本地 SQLite
              数据库及用户数据目录（保留程序本体目录与全局同花顺 credentials.env）。
            </div>
          </div>
          <button
            type="button"
            className="btn btn-danger"
            onClick={openCleanupModal}
          >
            全量清理并退出…
          </button>
        </div>
      </section>

      {cleanupModalOpen && (
        <UninstallCleanupConfirmModal
          preview={cleanupPreview}
          loading={cleanupLoading}
          executing={cleanupExecuting}
          loadError={cleanupLoadError}
          result={cleanupResult}
          onCancel={closeCleanupModal}
          onConfirm={() => void handleConfirmUninstallCleanup()}
          onQuit={() => void window.api.quitApp()}
        />
      )}
    </>
  );
}
