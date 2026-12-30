import type { DatabaseRetentionStats } from '../../../../shared/types';

export interface RetentionStatsSectionProps {
  retention: DatabaseRetentionStats | null;
  onRefresh: () => void;
}

/** 区块 5：本地 SQLite 30 交易日留存统计 */
export function RetentionStatsSection({
  retention,
  onRefresh,
}: RetentionStatsSectionProps) {
  return (
    <section className="panel-card">
      <h2 className="panel-title">
        <span>本地 SQLite 留存统计（自动滚动保留近 30 个交易日）</span>
        <button type="button" className="btn btn-sm" onClick={onRefresh}>
          刷新统计
        </button>
      </h2>
      {retention ? (
        <div className="retention-grid">
          <div className="metric-item">
            <div className="metric-label">缓存交易日历</div>
            <div className="metric-value">{retention.tradingDaysCount} 天</div>
          </div>
          <div className="metric-item">
            <div className="metric-label">1 分钟分时记录</div>
            <div className="metric-value">{retention.intradayBarsCount.toLocaleString('zh-CN')}</div>
          </div>
          <div className="metric-item">
            <div className="metric-label">分时覆盖交易日</div>
            <div className="metric-value">{retention.distinctBarDatesCount} 天</div>
          </div>
          <div className="metric-item">
            <div className="metric-label">竞价快照 / 告警 / 自选</div>
            <div className="metric-value" style={{ fontSize: '13px' }}>
              {retention.auctionSnapshotsCount} / {retention.alertEventsCount} /{' '}
              {retention.watchlistCount}
            </div>
          </div>
        </div>
      ) : (
        <div style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>正在读取统计…</div>
      )}
    </section>
  );
}
