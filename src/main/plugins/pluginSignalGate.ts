import {
  PLUGIN_RULE_KEY_PREFIX,
  PLUGIN_SIGNAL_MAX_PER_DAY,
  PLUGIN_SIGNAL_MAX_PER_WINDOW,
  PLUGIN_SIGNAL_SLIDING_WINDOW_MS,
} from '../../shared/constants';
import type { SanitizedPluginSignal } from '../../shared/pluginTypes';

export type PluginSignalBlockReason =
  | 'once_per_day'
  | 'cooldown'
  | 'rate_limit_window'
  | 'rate_limit_day';

export type PluginSignalGateDecision =
  | { readonly allowed: true; readonly ruleKey: string }
  | { readonly allowed: false; readonly reason: PluginSignalBlockReason; readonly ruleKey: string };

/** 宿主统一构造插件信号全局去重规则键：PLUGIN:<pluginId>:<symbol>:<signalKey> */
export function buildPluginRuleKey(
  pluginId: string,
  symbol: string,
  signalKey: string
): string {
  return `${PLUGIN_RULE_KEY_PREFIX}${pluginId}:${symbol.trim().toUpperCase()}:${signalKey}`;
}

export interface PluginSignalGateOptions {
  /** 是否启用实盘 60 秒滑动窗口与每日 100 条硬限流（回放模式可设为 false） */
  readonly enforceRateLimits?: boolean;
  readonly slidingWindowMs?: number;
  readonly maxPerWindow?: number;
  readonly maxPerDay?: number;
}

/**
 * 插件信号去重、冷却与硬限流状态机：
 * - 统一拼接 PLUGIN:<pluginId>:<symbol>:<signalKey>
 * - 支持 oncePerDay（重启仅水合 PLUGIN: 前缀键，与 ThresholdAlertEngine 严格隔离）
 * - 支持 cooldownMinutes（默认 5，范围 0..240）
 * - 实盘硬限流：单插件滑动 60 秒 <= 5 条、每日 <= 100 条（重启从数据库恢复计数）
 * - 关键保证：被限流拦截的信号绝不写入 oncePerDay 或冷却锁定，绝不生成 chartMarker
 */
export class PluginSignalGate {
  private readonly enforceRateLimits: boolean;
  private readonly slidingWindowMs: number;
  private readonly maxPerWindow: number;
  private readonly maxPerDay: number;

  private tradeDate: string | null = null;
  private readonly oncePerDayKeys = new Set<string>();
  private readonly cooldownLastMs = new Map<string, number>();
  private readonly windowTimestamps = new Map<string, number[]>();
  private readonly dailyCounts = new Map<string, number>();

  constructor(options?: PluginSignalGateOptions) {
    this.enforceRateLimits = options?.enforceRateLimits ?? true;
    this.slidingWindowMs = options?.slidingWindowMs ?? PLUGIN_SIGNAL_SLIDING_WINDOW_MS;
    this.maxPerWindow = options?.maxPerWindow ?? PLUGIN_SIGNAL_MAX_PER_WINDOW;
    this.maxPerDay = options?.maxPerDay ?? PLUGIN_SIGNAL_MAX_PER_DAY;
  }

  getTradeDate(): string | null {
    return this.tradeDate;
  }

  /** 切换交易日或启动水合时重置状态（仅接受 PLUGIN: 前缀规则键） */
  resetForTradeDate(
    tradeDate: string | null,
    hydratedPluginRuleKeys?: readonly string[],
    hydratedDailyCounts?: Readonly<Record<string, number>>
  ): void {
    this.tradeDate = tradeDate;
    this.oncePerDayKeys.clear();
    this.cooldownLastMs.clear();
    this.windowTimestamps.clear();
    this.dailyCounts.clear();

    if (hydratedPluginRuleKeys) {
      for (const key of hydratedPluginRuleKeys) {
        if (typeof key === 'string' && key.startsWith(PLUGIN_RULE_KEY_PREFIX)) {
          this.oncePerDayKeys.add(key);
        }
      }
    }

    if (hydratedDailyCounts) {
      for (const [pluginId, count] of Object.entries(hydratedDailyCounts)) {
        if (pluginId && typeof count === 'number' && Number.isFinite(count) && count > 0) {
          this.dailyCounts.set(pluginId, Math.floor(count));
        }
      }
    }
  }

  /** 判定单条插件信号是否放行；仅在全部守卫与限流均通过时提交状态锁定 */
  evaluate(signal: SanitizedPluginSignal, nowMs: number): PluginSignalGateDecision {
    const ruleKey = buildPluginRuleKey(signal.pluginId, signal.symbol, signal.signalKey);

    // 1. 当日单次检查
    if (signal.oncePerDay && this.oncePerDayKeys.has(ruleKey)) {
      return { allowed: false, reason: 'once_per_day', ruleKey };
    }

    // 2. 冷却检查（oncePerDay=true 时忽略冷却）
    if (!signal.oncePerDay && signal.cooldownMinutes > 0) {
      const lastMs = this.cooldownLastMs.get(ruleKey);
      if (lastMs !== undefined && nowMs - lastMs < signal.cooldownMinutes * 60_000) {
        return { allowed: false, reason: 'cooldown', ruleKey };
      }
    }

    // 3. 实盘硬限流检查（不提交任何锁定！）
    if (this.enforceRateLimits) {
      const recent = (this.windowTimestamps.get(signal.pluginId) ?? []).filter(
        (ts) => nowMs - ts < this.slidingWindowMs && ts <= nowMs
      );
      this.windowTimestamps.set(signal.pluginId, recent);
      if (recent.length >= this.maxPerWindow) {
        return { allowed: false, reason: 'rate_limit_window', ruleKey };
      }

      const dayCount = this.dailyCounts.get(signal.pluginId) ?? 0;
      if (dayCount >= this.maxPerDay) {
        return { allowed: false, reason: 'rate_limit_day', ruleKey };
      }

      // 全部通过后才原子提交限流计数
      recent.push(nowMs);
      this.dailyCounts.set(signal.pluginId, dayCount + 1);
    }

    // 4. 全部通过后才锁定 oncePerDay / cooldown
    if (signal.oncePerDay) {
      this.oncePerDayKeys.add(ruleKey);
    } else if (signal.cooldownMinutes > 0) {
      this.cooldownLastMs.set(ruleKey, nowMs);
    }

    return { allowed: true, ruleKey };
  }

  getDailyCount(pluginId: string): number {
    return this.dailyCounts.get(pluginId) ?? 0;
  }

  getAllDailyCounts(): Record<string, number> {
    const result: Record<string, number> = {};
    for (const [pluginId, count] of this.dailyCounts.entries()) {
      result[pluginId] = count;
    }
    return result;
  }
}
