import { Notification } from 'electron';
import { extractAlertBaselineTag } from '../../core/baselineEngine';
import {
  getThresholdCategoryLabel,
  getThresholdRuleActionLabel,
  isThresholdAlertEventType,
} from '../../core/thresholdAlertEngine';
import { getShanghaiParts, timestampToMinuteIndex } from '../../core/tradingClock';
import {
  MARKET_TOTAL_SYMBOL,
  MONITORED_INDEX_NAMES,
  SIMULATED_ALERT_PREFIX,
} from '../../shared/constants';
import type {
  AlertDirection,
  AlertDispatchPayload,
  AlertEventInput,
  BossKeyStatus,
} from '../../shared/types';
import type { AppDatabase } from '../storage/database';

export interface NativeNotificationRequest {
  title: string;
  body: string;
  silent: boolean;
  symbol?: string;
}

const DEFAULT_NOTIFICATION_RETENTION_MS = 10 * 60_000;
const MAX_ACTIVE_NOTIFICATIONS = 50;

export interface AlertDispatcherOptions {
  database: Pick<AppDatabase, 'insertAlertEvent'>;
  isMuted: () => boolean;
  broadcastAlert: (payload: AlertDispatchPayload) => void;
  onNotificationClick?: (symbol: string) => void;
  sendNativeNotification?: (req: NativeNotificationRequest) => void;
  /** 实盘告警派发完成后的异步扩展回调（用于驱动插件 onAlert） */
  onDispatched?: (payload: AlertDispatchPayload) => void;
  allowSimulation: boolean;
  nowFn?: () => number;
  /** 原生通知实例强引用兜底释放时长（毫秒，默认 10 分钟，防止长期未关闭导致泄漏） */
  notificationRetentionMs?: number;
}

function formatSignedPct(value: number, digits = 2): string {
  const sign = value >= 0 ? '+' : '';
  return `${sign}${value.toFixed(digits)}%`;
}

export function isSimulatedAlertMessage(message: string): boolean {
  return message.startsWith(SIMULATED_ALERT_PREFIX);
}

export function buildAlertNotification(
  event: AlertEventInput,
  isSimulated: boolean
): Omit<NativeNotificationRequest, 'silent'> {
  const simSuffix = isSimulated ? '（测试演练，非实盘信号）' : '';

  if (event.eventType === 'PLUGIN_SIGNAL') {
    const pluginName = event.pluginMeta?.pluginName?.trim() || '插件扩展';
    const tag = event.pluginMeta?.tag?.trim() || pluginName;
    const prefix = isSimulated ? '【模拟测试】' : '🧩 ';
    const auctionTag = event.minuteIndex === -1 ? ' [09:25]' : '';
    const title = `${prefix}${tag} · ${event.name}${auctionTag}`;
    return {
      title,
      body: `[${pluginName}] ${event.message}${simSuffix}`,
      symbol: event.symbol,
    };
  }

  if (isThresholdAlertEventType(event.eventType)) {
    const ruleType = event.eventType;
    const categoryLabel = getThresholdCategoryLabel(ruleType);
    const actionLabel = getThresholdRuleActionLabel(ruleType);
    const icon =
      ruleType === 'MARKET_MILESTONE'
        ? '🎯 '
        : ruleType === 'MARKET_PREDICT_ABOVE' || ruleType === 'MARKET_PREDICT_BELOW'
          ? '🔮 '
          : ruleType === 'PRICE_ABOVE' || ruleType === 'CHANGE_PCT_ABOVE'
            ? '📈 '
            : '📉 ';
    const prefix = isSimulated ? '【模拟测试】' : icon;
    const titleLabel =
      ruleType === 'MARKET_MILESTONE' ? `${categoryLabel}提醒` : `${categoryLabel} · ${actionLabel}`;
    const title = `${prefix}${titleLabel} · ${event.name}`;
    return {
      title,
      body: `${event.message}${simSuffix}`,
      symbol: event.symbol,
    };
  }

  const dirLabel = event.direction === 'SURGE' ? '快速放量' : '快速缩量';
  const prefix = isSimulated ? '【模拟测试】' : event.direction === 'SURGE' ? '⚡ ' : '📉 ';
  const baselineTag = extractAlertBaselineTag(event.message);
  const baselineSuffix = baselineTag ? `（${baselineTag}）` : '';
  const title = `${prefix}${dirLabel} · ${event.name}${baselineSuffix}`;

  if (
    typeof event.slope === 'number' &&
    Number.isFinite(event.slope) &&
    typeof event.windowMultiple === 'number' &&
    Number.isFinite(event.windowMultiple) &&
    typeof event.cumRatio === 'number' &&
    Number.isFinite(event.cumRatio)
  ) {
    const slopeText = `${formatSignedPct(event.slope, 2)}/分`;
    const multipleText = `${event.windowMultiple.toFixed(2)}x`;
    const ratioText = formatSignedPct(event.cumRatio * 100, 1);
    const body = `斜率 ${slopeText} · 区间倍数 ${multipleText} · 同比 ${ratioText}${simSuffix}`;
    return {
      title,
      body,
      symbol: event.symbol,
    };
  }

  return {
    title,
    body: `${event.message}${simSuffix}`,
    symbol: event.symbol,
  };
}

/**
 * 告警多通道派发器：
 * 1. 持久化写入 SQLite alert_events 表
 * 2. 发送 Windows 原生 Notification（带标的名、方向、斜率与区间倍数）
 * 3. 通过 IPC 推送至渲染进程（HUD 呼吸高亮 + 可静音区分急放/急缩提示音）
 */
export class AlertDispatcher {
  private readonly database: Pick<AppDatabase, 'insertAlertEvent'>;
  private readonly isMuted: () => boolean;
  private readonly broadcastAlert: (payload: AlertDispatchPayload) => void;
  private readonly onNotificationClick?: (symbol: string) => void;
  private readonly sendNativeNotification: (req: NativeNotificationRequest) => void;
  private readonly onDispatched?: (payload: AlertDispatchPayload) => void;
  private readonly allowSimulation: boolean;
  private readonly nowFn: () => number;
  private readonly notificationRetentionMs: number;
  private readonly activeNotifications = new Set<Notification>();
  private readonly notificationCleanupTimers = new Map<
    Notification,
    ReturnType<typeof setTimeout>
  >();

  constructor(options: AlertDispatcherOptions) {
    this.database = options.database;
    this.isMuted = options.isMuted;
    this.broadcastAlert = options.broadcastAlert;
    this.onNotificationClick = options.onNotificationClick;
    this.onDispatched = options.onDispatched;
    this.allowSimulation = options.allowSimulation;
    this.nowFn = options.nowFn ?? Date.now;
    this.notificationRetentionMs =
      typeof options.notificationRetentionMs === 'number' &&
      Number.isFinite(options.notificationRetentionMs) &&
      options.notificationRetentionMs > 0
        ? Math.round(options.notificationRetentionMs)
        : DEFAULT_NOTIFICATION_RETENTION_MS;
    this.sendNativeNotification =
      options.sendNativeNotification ?? ((req) => this.sendElectronNotification(req));
  }

  dispatch(event: AlertEventInput, options?: { isSimulated?: boolean }): AlertDispatchPayload {
    const isSimulated = Boolean(options?.isSimulated) || isSimulatedAlertMessage(event.message);
    const normalizedMessage =
      isSimulated && !isSimulatedAlertMessage(event.message)
        ? `${SIMULATED_ALERT_PREFIX} ${event.message}`
        : event.message;

    const eventToStore: AlertEventInput = {
      ...event,
      message: normalizedMessage,
    };

    // 1. 写入 alert_events 持久库
    const id = this.database.insertAlertEvent(eventToStore);

    // 2. 组装跨进程载荷（静音态仅抑制声音，其余通道照常）
    const muted = this.isMuted();
    const payload: AlertDispatchPayload = {
      ...eventToStore,
      id,
      isRead: false,
      isSimulated,
      muted,
    };

    // 3. 发送 Windows 原生系统通知（系统通知设为 silent，声音由可区分急放/急缩的 Web Audio 精准控制）
    const notification = buildAlertNotification(eventToStore, isSimulated);
    try {
      this.sendNativeNotification({
        ...notification,
        silent: true,
      });
    } catch (err: unknown) {
      console.error(
        '[alerts] Failed to display native notification:',
        err instanceof Error ? err.message : String(err)
      );
    }

    // 4. 经 IPC 通知 HUD 呼吸高亮、提示音与详情事件流
    this.broadcastAlert(payload);

    // 5. 异步通知实盘订阅告警的插件（onAlert），绝不阻塞告警派发主链路
    if (this.onDispatched && !payload.isReplay) {
      try {
        this.onDispatched(payload);
      } catch {
        // 忽略插件外发钩子通知触发异常
      }
    }

    return payload;
  }

  /**
   * 触发开发态模拟测试告警（仅开发/测试环境可用，明确标记 [模拟测试]，绝不伪装为实盘告警）
   */
  dispatchSimulated(
    direction: AlertDirection,
    target?: { symbol?: string; name?: string }
  ): AlertDispatchPayload {
    if (!this.allowSimulation) {
      throw new Error('模拟告警仅限开发与测试环境使用。');
    }

    const nowMs = this.nowFn();
    const shanghai = getShanghaiParts(nowMs);
    const liveMinuteIndex = timestampToMinuteIndex(nowMs);
    const minuteIndex = liveMinuteIndex ?? 60;

    const symbol = target?.symbol?.trim() || MARKET_TOTAL_SYMBOL;
    const name =
      target?.name?.trim() ||
      (symbol === MARKET_TOTAL_SYMBOL
        ? '沪深两市'
        : MONITORED_INDEX_NAMES[symbol] ?? symbol);

    const isSurge = direction === 'SURGE';
    const slope = isSurge ? 4.85 : -4.68;
    const windowMultiple = isSurge ? 1.72 : 0.54;
    const cumRatio = isSurge ? 0.146 : -0.118;
    const dirLabel = isSurge ? '快速放量' : '快速缩量';

    const event: AlertEventInput = {
      symbol,
      name,
      tradeDate: shanghai.dateStr,
      minuteIndex,
      eventType: 'VOLUME_SLOPE',
      direction,
      slope,
      windowMultiple,
      cumRatio,
      ruleKey: null,
      thresholdMeta: null,
      message: `${SIMULATED_ALERT_PREFIX} ${name} 触发${dirLabel}演练（斜率 ${formatSignedPct(slope, 2)}/分，区间 ${windowMultiple.toFixed(2)}x）`,
      createdAt: nowMs,
    };

    return this.dispatch(event, { isSimulated: true });
  }

  notifyBossKeyConflict(status: BossKeyStatus): void {
    if (!status.conflictMessage) return;
    try {
      this.sendNativeNotification({
        title: '全局老板键冲突提醒',
        body: status.conflictMessage,
        silent: this.isMuted(),
      });
    } catch {
      // 忽略通知通道异常
    }
  }

  /** 释放当前持有的全部原生通知强引用与兜底定时器 */
  dispose(): void {
    for (const timer of this.notificationCleanupTimers.values()) {
      clearTimeout(timer);
    }
    this.notificationCleanupTimers.clear();
    this.activeNotifications.clear();
  }

  /** 当前保持强引用的原生通知实例数（供测试与诊断） */
  getActiveNotificationCount(): number {
    return this.activeNotifications.size;
  }

  private releaseNotification(notification: Notification): void {
    const timer = this.notificationCleanupTimers.get(notification);
    if (timer) {
      clearTimeout(timer);
      this.notificationCleanupTimers.delete(notification);
    }
    this.activeNotifications.delete(notification);
  }

  private sendElectronNotification(req: NativeNotificationRequest): void {
    if (!Notification.isSupported()) return;
    const n = new Notification({
      title: req.title,
      body: req.body,
      silent: req.silent,
    });

    // 限制并发强引用上限，避免极端高频且系统不派发 close 时无界增长
    if (this.activeNotifications.size >= MAX_ACTIVE_NOTIFICATIONS) {
      const oldest = this.activeNotifications.values().next().value;
      if (oldest) {
        this.releaseNotification(oldest);
      }
    }

    this.activeNotifications.add(n);
    const release = (): void => {
      this.releaseNotification(n);
    };
    const cleanupTimer = setTimeout(release, this.notificationRetentionMs);
    cleanupTimer.unref?.();
    this.notificationCleanupTimers.set(n, cleanupTimer);

    const symbol = req.symbol;
    n.on('click', () => {
      try {
        if (symbol && this.onNotificationClick) {
          this.onNotificationClick(symbol);
        }
      } finally {
        release();
      }
    });
    n.on('close', release);
    n.on('failed', release);

    try {
      n.show();
    } catch (err) {
      release();
      throw err;
    }
  }
}
