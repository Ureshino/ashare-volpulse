import { getPrevTradingDate, getShanghaiParts, type MarketPhase } from '../../core';
import { SETTING_CALENDAR_SYNC_DATE } from '../../shared/constants';
import type { CalendarSource, CollectorMode, TradingDayRow } from '../../shared/types';
import type { HithinkProvider, MarketDataProvider } from '../providers';
import type { AppDatabase } from '../storage/database';
import {
  CALENDAR_REPROBE_INTERVAL_MS,
  SEC_09_15,
  SEC_09_35,
  SEC_15_10,
  getDateWeekday,
} from './schedulerHelpers';

export interface CustomCalendarProviderLike {
  isCalendarEnabled(): boolean;
  fetchTradingDays(): Promise<TradingDayRow[]>;
}

export interface TradingCalendarServiceOptions {
  database: AppDatabase;
  hithinkProvider: HithinkProvider;
  customCalendarProvider?: CustomCalendarProviderLike;
  primarySnapshotProvider: MarketDataProvider;
  secondarySnapshotProvider: MarketDataProvider;
  inferTradingDatesFromPublicIntraday: (nowMs: number) => Promise<string[]>;
  isStopped: () => boolean;
}

/**
 * 交易日历同步与交易日/运行模式解析服务：
 * - 优先级：SQLite 当日缓存 → 自定义 HTTP 日历 → 同花顺权威交易日历 → 旧缓存降级 → 公开分时与工作日开盘窗快照探测推断
 * - 负责无 Key 场景下工作日 09:15–09:35 轻量复探今日是否开市
 */
export class TradingCalendarService {
  private readonly db: AppDatabase;
  private readonly hithink: HithinkProvider;
  private readonly customCalendar?: CustomCalendarProviderLike;
  private primarySnapshot: MarketDataProvider;
  private secondarySnapshot: MarketDataProvider;
  private readonly inferTradingDatesFromPublicIntraday: (nowMs: number) => Promise<string[]>;
  private readonly isStopped: () => boolean;

  private openTradingDays: string[] = [];
  private openTradingDaySet = new Set<string>();
  private calendarSource: CalendarSource = 'sqlite_cache';
  private calendarDegraded = false;
  private calendarNeedsTodayReprobe = false;
  private calendarForceReload = false;
  private ignoreTodayCacheOnce = false;
  private lastCalendarReprobeAt = 0;
  private initializedForDate: string | null = null;

  constructor(options: TradingCalendarServiceOptions) {
    this.db = options.database;
    this.hithink = options.hithinkProvider;
    this.customCalendar = options.customCalendarProvider;
    this.primarySnapshot = options.primarySnapshotProvider;
    this.secondarySnapshot = options.secondarySnapshotProvider;
    this.inferTradingDatesFromPublicIntraday = options.inferTradingDatesFromPublicIntraday;
    this.isStopped = options.isStopped;
  }

  updateSnapshotProviders(
    primarySnapshotProvider: MarketDataProvider,
    secondarySnapshotProvider: MarketDataProvider
  ): void {
    this.primarySnapshot = primarySnapshotProvider;
    this.secondarySnapshot = secondarySnapshotProvider;
  }

  /** 失效当日 SQLite 日历缓存标记并强制在下一次 tick 按最新优先级重载 */
  invalidateTodayCacheAndReload(): void {
    this.ignoreTodayCacheOnce = true;
    this.calendarForceReload = true;
    this.calendarNeedsTodayReprobe = false;
  }

  getOpenTradingDaySet(): ReadonlySet<string> {
    return this.openTradingDaySet;
  }

  getCalendarSource(): CalendarSource {
    return this.calendarSource;
  }

  isCalendarDegraded(): boolean {
    return this.calendarDegraded;
  }

  needsTodayReprobe(): boolean {
    return this.calendarNeedsTodayReprobe;
  }

  hasPendingForceReload(): boolean {
    return this.calendarForceReload;
  }

  getInitializedForDate(): string | null {
    return this.initializedForDate;
  }

  requestForceReload(): void {
    this.calendarForceReload = true;
    this.calendarNeedsTodayReprobe = false;
  }

  async ensureInitializedForTick(
    todayStr: string,
    nowMs: number,
    secondsOfDay: number
  ): Promise<void> {
    if (this.calendarForceReload || this.initializedForDate !== todayStr) {
      this.calendarForceReload = false;
      await this.initializeCalendarForDate(todayStr, nowMs);
      if (this.isStopped()) return;
      this.initializedForDate = todayStr;
    } else if (this.calendarNeedsTodayReprobe && secondsOfDay >= SEC_09_15) {
      await this.reprobeTodayTradingStatus(todayStr, nowMs, secondsOfDay);
    }
  }

  resolveDatesAndMode(
    todayStr: string,
    phase: MarketPhase
  ): { displayDate: string | null; prevDate: string | null; mode: CollectorMode } {
    if (
      phase === 'OPEN_AUCTION' ||
      phase === 'AUCTION_GAP' ||
      phase === 'MORNING_SESSION' ||
      phase === 'AFTERNOON_SESSION'
    ) {
      return {
        displayDate: todayStr,
        prevDate: getPrevTradingDate(todayStr, this.openTradingDaySet),
        mode: 'LIVE',
      };
    }

    if (phase === 'LUNCH_BREAK' || phase === 'POST_MARKET') {
      return {
        displayDate: todayStr,
        prevDate: getPrevTradingDate(todayStr, this.openTradingDaySet),
        mode: 'REPLAY',
      };
    }

    // CLOSED_DAY 或 PRE_MARKET（09:15 之前）：复盘最近一个已完成交易日
    let latestCompleted: string | null = null;
    for (const d of this.openTradingDays) {
      if (d < todayStr) {
        latestCompleted = d;
      }
    }
    return {
      displayDate: latestCompleted,
      prevDate: latestCompleted ? getPrevTradingDate(latestCompleted, this.openTradingDaySet) : null,
      mode: 'REPLAY',
    };
  }

  private async initializeCalendarForDate(todayStr: string, nowMs: number): Promise<void> {
    const cachedSyncDate = this.db.getSetting<string>(SETTING_CALENDAR_SYNC_DATE);
    const cachedOpenDays = this.db.getTradingDays(true).map((d) => d.date);
    const skipTodayCache = this.ignoreTodayCacheOnce;
    this.ignoreTodayCacheOnce = false;
    this.calendarNeedsTodayReprobe = false;

    // 1. SQLite 当日缓存有效 → 直接使用（除非配置变更要求强制跳过当日缓存）
    if (!skipTodayCache && cachedSyncDate === todayStr && cachedOpenDays.length > 0) {
      this.setOpenTradingDays(cachedOpenDays, 'sqlite_cache', false);
      return;
    }

    // 2. 启用了自定义 HTTP 数据源日历能力 → 优先拉取并缓存
    if (this.customCalendar?.isCalendarEnabled()) {
      try {
        const fetched = await this.customCalendar.fetchTradingDays();
        if (this.isStopped()) return;
        const openDays = fetched.filter((d) => d.isOpen).map((d) => d.date);
        if (openDays.length > 0) {
          this.db.upsertTradingDays(fetched);
          this.db.setSetting(SETTING_CALENDAR_SYNC_DATE, todayStr);
          this.setOpenTradingDays(openDays, 'custom', false);
          return;
        }
      } catch {
        // 自定义日历源失败，平滑回落至同花顺 / 旧缓存 / 公开推断
      }
    }

    // 3. 配置了同花顺 Key → 拉取近一年权威交易日历并缓存
    if (this.hithink.isConfigured()) {
      try {
        const fetched = await this.hithink.fetchTradingDays();
        if (this.isStopped()) return;
        if (fetched.length > 0) {
          this.db.upsertTradingDays(fetched);
          this.db.setSetting(SETTING_CALENDAR_SYNC_DATE, todayStr);
          const openDays = fetched.filter((d) => d.isOpen).map((d) => d.date);
          this.setOpenTradingDays(openDays, 'hithink', false);
          return;
        }
      } catch {
        // 同花顺拉取失败，回落至已有缓存或公开分时推断
      }
    }

    // 3. 若已有旧缓存且覆盖到 todayStr → 直接降级复用旧缓存
    const maxCachedDate =
      cachedOpenDays.length > 0 ? cachedOpenDays[cachedOpenDays.length - 1] : null;
    if (maxCachedDate !== null && maxCachedDate >= todayStr) {
      this.setOpenTradingDays(cachedOpenDays, 'sqlite_cache', true);
      return;
    }

    // 4. 无缓存或旧缓存未覆盖今日 → 结合公开分时（及工作日开盘窗内单次快照探测）推断交易日，避免误判 CLOSED_DAY
    const inferredDates = await this.inferTradingDatesFromPublicIntraday(nowMs);
    if (this.isStopped()) return;

    const mergedDates = new Set<string>([...cachedOpenDays, ...inferredDates]);
    const weekday = getDateWeekday(todayStr);
    const isWeekday = weekday >= 1 && weekday <= 5;
    const { secondsOfDay } = getShanghaiParts(nowMs);

    if (isWeekday && !mergedDates.has(todayStr)) {
      if (secondsOfDay >= SEC_09_15 && secondsOfDay <= SEC_15_10) {
        const openedToday = await this.probeTodayOpenViaPublicSnapshot(todayStr);
        if (this.isStopped()) return;
        if (openedToday) {
          mergedDates.add(todayStr);
        } else if (secondsOfDay < SEC_09_35) {
          this.calendarNeedsTodayReprobe = true;
          this.lastCalendarReprobeAt = nowMs;
        }
      } else if (secondsOfDay < SEC_09_15) {
        this.calendarNeedsTodayReprobe = true;
        this.lastCalendarReprobeAt = nowMs;
      }
    }

    this.setOpenTradingDays([...mergedDates], 'inferred_degraded', true);
  }

  private async reprobeTodayTradingStatus(
    todayStr: string,
    nowMs: number,
    secondsOfDay: number
  ): Promise<void> {
    if (this.openTradingDaySet.has(todayStr)) {
      this.calendarNeedsTodayReprobe = false;
      return;
    }
    if (secondsOfDay > SEC_15_10) {
      this.calendarNeedsTodayReprobe = false;
      return;
    }
    if (
      this.lastCalendarReprobeAt > 0 &&
      nowMs - this.lastCalendarReprobeAt < CALENDAR_REPROBE_INTERVAL_MS
    ) {
      return;
    }

    this.lastCalendarReprobeAt = nowMs;
    const openedToday = await this.probeTodayOpenViaPublicSnapshot(todayStr);
    if (this.isStopped()) return;

    if (openedToday) {
      this.setOpenTradingDays(
        [...this.openTradingDays, todayStr],
        this.calendarSource,
        this.calendarDegraded
      );
      this.calendarNeedsTodayReprobe = false;
    } else if (secondsOfDay >= SEC_09_35) {
      // 超过 09:35 公开源仍无今日行情，判定为法定节假日休市
      this.calendarNeedsTodayReprobe = false;
    }
  }

  private async probeTodayOpenViaPublicSnapshot(todayStr: string): Promise<boolean> {
    for (const provider of [this.primarySnapshot, this.secondarySnapshot]) {
      try {
        const snaps = await provider.fetchBatchSnapshots(['000001.SH']);
        const sh = snaps.get('000001.SH');
        if (sh && sh.tradeDate === todayStr) {
          return true;
        }
      } catch {
        // 尝试下一公开源
      }
    }
    return false;
  }

  private setOpenTradingDays(
    openDays: readonly string[],
    source: CalendarSource,
    degraded: boolean
  ): void {
    const uniqueSorted = [...new Set(openDays)].sort((a, b) => a.localeCompare(b));
    this.openTradingDays = uniqueSorted;
    this.openTradingDaySet = new Set(uniqueSorted);
    this.calendarSource = source;
    this.calendarDegraded = degraded;
  }
}
