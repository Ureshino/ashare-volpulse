import { useState } from 'react';
import {
  formatCnyAsYiText,
  formatThresholdPrice,
  getAlertEventCategory,
  getThresholdCategoryLabel,
  getThresholdRuleActionLabel,
  isThresholdAlertEventType,
  resolveThresholdAlertTone,
} from '../../../core/thresholdAlertEngine';
import { REPLAY_ALERT_PREFIX, SIMULATED_ALERT_PREFIX } from '../../../shared/constants';
import type { AlertDirection, AlertEventRow, ThresholdAlertMeta } from '../../../shared/types';
import { extractAlertBaselineTag, formatClockTime, formatSignedPct } from '../utils/format';

export type AlertHistoryScope = 'today' | 'all';

export type AlertReadFilter = 'ALL' | 'UNREAD' | 'READ';

export type AlertTypeFilter =
  | 'ALL'
  | 'SURGE'
  | 'SHRINK'
  | 'MILESTONE'
  | 'PREDICT'
  | 'PRICE'
  | 'CHANGE_PCT'
  | 'PLUGIN';

export interface AlertsPanelProps {
  alerts: readonly AlertEventRow[];
  scope: AlertHistoryScope;
  tradeDate?: string | null;
  isDev: boolean;
  isDayReplay?: boolean;
  replayTradeDate?: string | null;
  onScopeChange: (scope: AlertHistoryScope) => void;
  onRefresh: () => void;
  onMarkRead: (id: number) => void;
  onMarkAllRead: () => void;
  onSimulate: (direction: AlertDirection) => Promise<void>;
  onJumpToChart: (symbol: string) => void;
}

/** 筛选器匹配函数（导出供单测验证多态类型筛选行为） */
export function matchesAlertTypeFilter(item: AlertEventRow, filter: AlertTypeFilter): boolean {
  if (filter === 'ALL') return true;
  if (filter === 'PLUGIN') {
    return item.eventType === 'PLUGIN_SIGNAL';
  }
  if (item.eventType === 'PLUGIN_SIGNAL') {
    return false;
  }
  if (filter === 'SURGE') {
    return !isThresholdAlertEventType(item.eventType) && item.direction === 'SURGE';
  }
  if (filter === 'SHRINK') {
    return !isThresholdAlertEventType(item.eventType) && item.direction === 'SHRINK';
  }
  return getAlertEventCategory(item.eventType) === filter;
}

function formatThresholdMetaSummary(item: AlertEventRow, meta: ThresholdAlertMeta | null): string | null {
  if (
    !meta ||
    typeof meta.thresholdValue !== 'number' ||
    !Number.isFinite(meta.thresholdValue) ||
    typeof meta.actualValue !== 'number' ||
    !Number.isFinite(meta.actualValue)
  ) {
    return null;
  }
  const actionLabel = getThresholdRuleActionLabel(meta.ruleType);
  if (meta.unit === 'CNY') {
    return `${actionLabel} ${formatCnyAsYiText(meta.thresholdValue, 2)} · 触发值 ${formatCnyAsYiText(meta.actualValue, 1)}`;
  }
  if (meta.unit === 'PRICE') {
    return `${actionLabel} ${formatThresholdPrice(meta.thresholdValue, item.symbol)} · 触发价 ${formatThresholdPrice(meta.actualValue, item.symbol)}`;
  }
  return `${actionLabel} ${formatSignedPct(meta.thresholdValue, 2)} · 触发涨跌幅 ${formatSignedPct(meta.actualValue, 2)}`;
}

export function AlertsPanel({
  alerts,
  scope,
  tradeDate,
  isDev,
  isDayReplay = false,
  replayTradeDate = null,
  onScopeChange,
  onRefresh,
  onMarkRead,
  onMarkAllRead,
  onSimulate,
  onJumpToChart,
}: AlertsPanelProps) {
  const [filter, setFilter] = useState<AlertTypeFilter>('ALL');
  const [readFilter, setReadFilter] = useState<AlertReadFilter>('ALL');

  const unreadCount = alerts.reduce((cnt, item) => cnt + (item.isRead ? 0 : 1), 0);

  const filtered = alerts.filter((item) => {
    if (!matchesAlertTypeFilter(item, filter)) return false;
    if (readFilter === 'UNREAD' && item.isRead) return false;
    if (readFilter === 'READ' && !item.isRead) return false;
    return true;
  });

  return (
    <section className="panel-card">
      <h2 className="panel-title">
        <span>
          {scope === 'today'
            ? `当日异动事件流${tradeDate ? ` (${tradeDate})` : ''}`
            : '全部历史异动事件流'}
          （点击记录可跳转图表并标为已读）
        </span>
        <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
          <div className="segmented-group">
            <button
              type="button"
              className={`seg-btn ${scope === 'today' ? 'active' : ''}`}
              onClick={() => onScopeChange('today')}
            >
              当日
            </button>
            <button
              type="button"
              className={`seg-btn ${scope === 'all' ? 'active' : ''}`}
              onClick={() => onScopeChange('all')}
            >
              全部历史
            </button>
          </div>
          <div className="segmented-group">
            <button
              type="button"
              className={`seg-btn ${readFilter === 'ALL' ? 'active' : ''}`}
              onClick={() => setReadFilter('ALL')}
            >
              全部 ({alerts.length})
            </button>
            <button
              type="button"
              className={`seg-btn ${readFilter === 'UNREAD' ? 'active' : ''}`}
              onClick={() => setReadFilter('UNREAD')}
            >
              未读 ({unreadCount})
            </button>
            <button
              type="button"
              className={`seg-btn ${readFilter === 'READ' ? 'active' : ''}`}
              onClick={() => setReadFilter('READ')}
            >
              已读 ({alerts.length - unreadCount})
            </button>
          </div>
          <div className="segmented-group">
            {(
              [
                ['ALL', '全部类型'],
                ['SURGE', '急放'],
                ['SHRINK', '急缩'],
                ['MILESTONE', '里程碑'],
                ['PREDICT', '预测'],
                ['PRICE', '价格'],
                ['CHANGE_PCT', '涨跌幅'],
                ['PLUGIN', '插件信号'],
              ] as const
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                className={`seg-btn ${filter === val ? 'active' : ''}`}
                onClick={() => setFilter(val)}
              >
                {label}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="btn btn-accent"
            disabled={unreadCount === 0}
            title={
              scope === 'today'
                ? '将当日所有未读异动标记为已读'
                : '将全部历史未读异动标记为已读'
            }
            onClick={onMarkAllRead}
          >
            {unreadCount > 0 ? `全部已读 (${unreadCount})` : '全部已读'}
          </button>
          {isDev && !isDayReplay && (
            <>
              <button
                type="button"
                className="btn btn-surge"
                onClick={() => void onSimulate('SURGE')}
              >
                模拟急放
              </button>
              <button
                type="button"
                className="btn btn-shrink"
                onClick={() => void onSimulate('SHRINK')}
              >
                模拟急缩
              </button>
            </>
          )}
          <button type="button" className="btn" onClick={onRefresh}>
            刷新
          </button>
        </div>
      </h2>

      {isDayReplay && (
        <div
          className="hud-conflict-banner"
          style={{ marginBottom: '10px', cursor: 'default' }}
        >
          回放模式（{replayTradeDate ?? ''}）：以下为本次回放实时触发的演练告警，仅内存展示，不写入实盘
          alert_events，不弹出 Windows 系统通知。
        </div>
      )}

      {filtered.length === 0 ? (
        <div style={{ color: 'var(--text-secondary)', fontSize: '12px', padding: '16px 0' }}>
          {readFilter === 'UNREAD' && alerts.length > 0
            ? '当前范围内没有未读异动记录。'
            : '暂无符合条件的异动告警记录。盘中触发快速放缩量或阈值提醒时将自动记录并推送。'}
        </div>
      ) : (
        <div className="alert-list">
          {filtered.map((item) => {
            const isReplay = item.message.startsWith(REPLAY_ALERT_PREFIX);
            const isSim = item.message.startsWith(SIMULATED_ALERT_PREFIX);

            if (item.eventType === 'PLUGIN_SIGNAL') {
              const pluginMeta = item.pluginMeta;
              const tone = pluginMeta?.tone ?? 'neutral';
              const tag = pluginMeta?.tag?.trim() || '插件信号';
              const pluginName = pluginMeta?.pluginName?.trim() || '插件扩展';
              const badgeToneClass =
                tone === 'up' ? 'badge-up' : tone === 'down' ? 'badge-down' : 'badge-flat';
              const rowToneClass =
                tone === 'up' ? 'threshold-up' : tone === 'down' ? 'threshold-down' : '';
              const timeDisplay =
                item.minuteIndex === -1 ? '09:25' : formatClockTime(item.createdAt);
              return (
                <div
                  key={item.id}
                  className={`alert-row clickable ${rowToneClass} ${item.isRead ? 'read' : 'unread'}`}
                  onClick={() => {
                    if (!item.isRead) {
                      onMarkRead(item.id);
                    }
                    onJumpToChart(item.symbol);
                  }}
                  title={`点击定位 ${item.name} (${item.symbol}) 分时对比图`}
                >
                  <div className="alert-row-head">
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                      {!item.isRead && <span className="unread-dot" aria-label="未读" />}
                      <span className={`badge ${badgeToneClass}`}>{tag}</span>
                      <span className="badge badge-compact badge-muted">[{pluginName}]</span>
                      {item.minuteIndex === -1 && (
                        <span className="badge badge-compact badge-warn">09:25竞价</span>
                      )}
                      <span
                        className={`badge badge-compact ${item.isRead ? 'badge-muted' : 'badge-unread'}`}
                      >
                        {item.isRead ? '已读' : '未读'}
                      </span>
                      {isReplay && <span className="badge badge-flat">回放</span>}
                      {isSim && <span className="badge badge-warn">模拟测试</span>}
                      <strong className="alert-row-title">
                        {item.name} ({item.symbol})
                      </strong>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      {!item.isRead && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          title="仅标记此条为已读"
                          onClick={(e) => {
                            e.stopPropagation();
                            onMarkRead(item.id);
                          }}
                        >
                          标为已读
                        </button>
                      )}
                      <span className="alert-row-meta">
                        {item.tradeDate} {timeDisplay} · 点击看图 →
                      </span>
                    </div>
                  </div>
                  <div className="alert-row-message">{item.message}</div>
                </div>
              );
            }

            if (isThresholdAlertEventType(item.eventType)) {
              const ruleType = item.eventType;
              const tone = item.thresholdMeta?.tone ?? resolveThresholdAlertTone(ruleType);
              const categoryLabel = getThresholdCategoryLabel(ruleType);
              const actionLabel = getThresholdRuleActionLabel(ruleType);
              const metaSummary = formatThresholdMetaSummary(item, item.thresholdMeta ?? null);
              const badgeToneClass =
                ruleType === 'MARKET_MILESTONE'
                  ? 'badge-warn'
                  : tone === 'down'
                    ? 'badge-down'
                    : 'badge-up';
              return (
                <div
                  key={item.id}
                  className={`alert-row clickable ${tone === 'down' ? 'threshold-down' : 'threshold-up'} ${item.isRead ? 'read' : 'unread'}`}
                  onClick={() => {
                    if (!item.isRead) {
                      onMarkRead(item.id);
                    }
                    onJumpToChart(item.symbol);
                  }}
                  title={`点击定位 ${item.name} (${item.symbol}) 分时对比图`}
                >
                  <div className="alert-row-head">
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                      {!item.isRead && <span className="unread-dot" aria-label="未读" />}
                      <span className={`badge ${badgeToneClass}`}>{categoryLabel}</span>
                      <span className="badge badge-compact badge-muted">{actionLabel}</span>
                      <span
                        className={`badge badge-compact ${item.isRead ? 'badge-muted' : 'badge-unread'}`}
                      >
                        {item.isRead ? '已读' : '未读'}
                      </span>
                      {isSim && <span className="badge badge-warn">模拟测试</span>}
                      <strong className="alert-row-title">
                        {item.name} ({item.symbol})
                      </strong>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      {!item.isRead && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          title="仅标记此条为已读"
                          onClick={(e) => {
                            e.stopPropagation();
                            onMarkRead(item.id);
                          }}
                        >
                          标为已读
                        </button>
                      )}
                      <span className="alert-row-meta">
                        {item.tradeDate} {formatClockTime(item.createdAt)} · 点击看图 →
                      </span>
                    </div>
                  </div>
                  {metaSummary && <div className="alert-row-meta">{metaSummary}</div>}
                  <div className="alert-row-message">{item.message}</div>
                </div>
              );
            }

            const baselineTag = extractAlertBaselineTag(item.message);
            const isSurge = item.direction === 'SURGE';
            const hasSlopeMetrics =
              typeof item.slope === 'number' &&
              Number.isFinite(item.slope) &&
              typeof item.windowMultiple === 'number' &&
              Number.isFinite(item.windowMultiple) &&
              typeof item.cumRatio === 'number' &&
              Number.isFinite(item.cumRatio);
            return (
              <div
                key={item.id}
                className={`alert-row clickable ${isSurge ? 'surge' : 'shrink'} ${item.isRead ? 'read' : 'unread'}`}
                onClick={() => {
                  if (!item.isRead) {
                    onMarkRead(item.id);
                  }
                  onJumpToChart(item.symbol);
                }}
                title={`点击定位 ${item.name} (${item.symbol}) 分时对比图`}
              >
                <div className="alert-row-head">
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                    {!item.isRead && <span className="unread-dot" aria-label="未读" />}
                    <span className={`badge ${isSurge ? 'badge-up' : 'badge-down'}`}>
                      {isSurge ? '快速放量' : '快速缩量'}
                    </span>
                    <span
                      className={`badge badge-compact ${item.isRead ? 'badge-muted' : 'badge-unread'}`}
                    >
                      {item.isRead ? '已读' : '未读'}
                    </span>
                    {isReplay && <span className="badge badge-flat">回放</span>}
                    {isSim && <span className="badge badge-warn">模拟测试</span>}
                    {baselineTag && (
                      <span
                        className={`badge badge-compact ${baselineTag.startsWith('基线回退') ? 'badge-warn' : 'badge-flat'}`}
                      >
                        {baselineTag}
                      </span>
                    )}
                    <strong className="alert-row-title">
                      {item.name} ({item.symbol})
                    </strong>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    {!item.isRead && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        title="仅标记此条为已读"
                        onClick={(e) => {
                          e.stopPropagation();
                          onMarkRead(item.id);
                        }}
                      >
                        标为已读
                      </button>
                    )}
                    <span className="alert-row-meta">
                      {item.tradeDate} {formatClockTime(item.createdAt)} · 点击看图 →
                    </span>
                  </div>
                </div>
                {hasSlopeMetrics && (
                  <div className="alert-row-meta">
                    斜率 {formatSignedPct(item.slope, 2)}/分 · 区间倍数{' '}
                    {item.windowMultiple!.toFixed(2)}x · 累计同比{' '}
                    {formatSignedPct(item.cumRatio! * 100, 1)}
                  </div>
                )}
                <div className="alert-row-message">{item.message}</div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
