import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_RETENTION_TRADING_DAYS,
  PLUGIN_RULE_KEY_PREFIX,
} from '../../shared/constants';
import type {
  InstalledPluginRecord,
  PluginAlertMeta,
  PluginModuleFormat,
} from '../../shared/pluginTypes';
import type {
  AlertDirection,
  AlertEventInput,
  AlertEventRow,
  AlertEventType,
  AuctionSnapshotRow,
  DatabaseRetentionStats,
  IntradayBarRow,
  PruneResult,
  ThresholdAlertMeta,
  TradingDayRow,
  WatchlistItemRow,
} from '../../shared/types';

/**
 * 基于 Electron / Node 内置 node:sqlite (DatabaseSync) 的本地 SQLite 持久层。
 * 零 MSVC / node-gyp 编译依赖，支持 WAL 模式与事务读写。
 */
export class AppDatabase {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }

    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA foreign_keys = ON;');

    this.initSchema();
  }

  /**
   * 幂等初始化 6 张核心表与查询索引（严格对齐 docs/PLAN.md Phase 1 任务 2）。
   * 重复调用不会破坏已有数据。
   */
  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS trading_days (
        date TEXT PRIMARY KEY,
        is_open INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS intraday_bars (
        symbol TEXT NOT NULL,
        trade_date TEXT NOT NULL,
        minute_index INTEGER NOT NULL,
        minute_str TEXT NOT NULL,
        price REAL NOT NULL,
        cum_volume REAL NOT NULL,
        cum_turnover REAL NOT NULL,
        bar_turnover REAL,
        source TEXT NOT NULL,
        PRIMARY KEY (symbol, trade_date, minute_index)
      );

      CREATE INDEX IF NOT EXISTS idx_intraday_bars_trade_date
        ON intraday_bars (trade_date);

      CREATE TABLE IF NOT EXISTS auction_snapshots (
        symbol TEXT NOT NULL,
        trade_date TEXT NOT NULL,
        open_price REAL NOT NULL,
        auction_turnover REAL NOT NULL,
        captured_at INTEGER NOT NULL,
        PRIMARY KEY (symbol, trade_date)
      );

      CREATE INDEX IF NOT EXISTS idx_auction_snapshots_trade_date
        ON auction_snapshots (trade_date);

      CREATE TABLE IF NOT EXISTS watchlist (
        symbol TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        sort_order INTEGER NOT NULL,
        alert_enabled INTEGER NOT NULL,
        custom_thresholds_json TEXT
      );

      CREATE TABLE IF NOT EXISTS alert_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        symbol TEXT NOT NULL,
        name TEXT NOT NULL,
        trade_date TEXT NOT NULL,
        minute_index INTEGER NOT NULL,
        event_type TEXT NOT NULL DEFAULT 'VOLUME_SLOPE',
        direction TEXT,
        slope REAL,
        window_multiple REAL,
        cum_ratio REAL,
        rule_key TEXT,
        threshold_meta_json TEXT,
        plugin_meta_json TEXT,
        message TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        is_read INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_alert_events_trade_date
        ON alert_events (trade_date);

      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS installed_plugins (
        id TEXT PRIMARY KEY,
        file_name TEXT NOT NULL,
        module_format TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        replay_enabled INTEGER NOT NULL DEFAULT 1,
        config_json TEXT NOT NULL DEFAULT '{}',
        manifest_json TEXT,
        sha256 TEXT NOT NULL,
        installed_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);

    const pluginColumns = this.db.prepare('PRAGMA table_info(installed_plugins)').all() as Array<{
      name: string;
    }>;
    if (!pluginColumns.some((col) => col.name === 'manifest_json')) {
      this.db.exec('ALTER TABLE installed_plugins ADD COLUMN manifest_json TEXT');
    }

    // 兼容旧版数据库平滑幂等迁移：
    // 放宽 alert_events.direction / slope / window_multiple / cum_ratio 为可空，
    // 补充 event_type（历史记录回填 VOLUME_SLOPE）、rule_key、threshold_meta_json 与 is_read，
    // 事务内重建表并严格保留原 id 与全部历史记录。
    const alertColumns = this.db.prepare('PRAGMA table_info(alert_events)').all() as Array<{
      name: string;
      notnull: number;
    }>;
    const alertColMap = new Map(alertColumns.map((col) => [col.name, col]));
    const needsAlertMigration =
      !alertColMap.has('is_read') ||
      !alertColMap.has('event_type') ||
      !alertColMap.has('rule_key') ||
      !alertColMap.has('threshold_meta_json') ||
      alertColMap.get('direction')?.notnull === 1 ||
      alertColMap.get('slope')?.notnull === 1 ||
      alertColMap.get('window_multiple')?.notnull === 1 ||
      alertColMap.get('cum_ratio')?.notnull === 1;

    if (needsAlertMigration) {
      const selectEventType = alertColMap.has('event_type')
        ? "COALESCE(event_type, 'VOLUME_SLOPE')"
        : "'VOLUME_SLOPE'";
      const selectRuleKey = alertColMap.has('rule_key') ? 'rule_key' : 'NULL';
      const selectThresholdMeta = alertColMap.has('threshold_meta_json')
        ? 'threshold_meta_json'
        : 'NULL';
      const selectPluginMeta = alertColMap.has('plugin_meta_json')
        ? 'plugin_meta_json'
        : 'NULL';
      const selectIsRead = alertColMap.has('is_read') ? 'COALESCE(is_read, 0)' : '0';

      this.runInTransaction(() => {
        // 保留原 sqlite_sequence 高水位，防止尾部记录曾被 30 日清理/删除或空表迁移后复用历史 ID
        let prevSeq = 0;
        const hasSeqTable = Boolean(
          this.db
            .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'")
            .get()
        );
        if (hasSeqTable) {
          const seqRow = this.db
            .prepare("SELECT seq FROM sqlite_sequence WHERE name = 'alert_events'")
            .get() as { seq: number } | undefined;
          if (seqRow && Number.isFinite(seqRow.seq) && seqRow.seq > 0) {
            prevSeq = Math.floor(seqRow.seq);
          }
        }

        this.db.exec(`
          CREATE TABLE alert_events_migrated (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            symbol TEXT NOT NULL,
            name TEXT NOT NULL,
            trade_date TEXT NOT NULL,
            minute_index INTEGER NOT NULL,
            event_type TEXT NOT NULL DEFAULT 'VOLUME_SLOPE',
            direction TEXT,
            slope REAL,
            window_multiple REAL,
            cum_ratio REAL,
            rule_key TEXT,
            threshold_meta_json TEXT,
            plugin_meta_json TEXT,
            message TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            is_read INTEGER NOT NULL DEFAULT 0
          );
          INSERT INTO alert_events_migrated (
            id, symbol, name, trade_date, minute_index, event_type,
            direction, slope, window_multiple, cum_ratio,
            rule_key, threshold_meta_json, plugin_meta_json, message, created_at, is_read
          )
          SELECT
            id, symbol, name, trade_date, minute_index, ${selectEventType},
            direction, slope, window_multiple, cum_ratio,
            ${selectRuleKey}, ${selectThresholdMeta}, ${selectPluginMeta}, message, created_at, ${selectIsRead}
          FROM alert_events;
          DROP TABLE alert_events;
          ALTER TABLE alert_events_migrated RENAME TO alert_events;
          CREATE INDEX IF NOT EXISTS idx_alert_events_trade_date
            ON alert_events (trade_date);
          CREATE INDEX IF NOT EXISTS idx_alert_events_trade_date_rule_key
            ON alert_events (trade_date, rule_key);
        `);

        if (prevSeq > 0) {
          const curSeqRow = this.db
            .prepare("SELECT seq FROM sqlite_sequence WHERE name = 'alert_events'")
            .get() as { seq: number } | undefined;
          if (!curSeqRow) {
            this.db
              .prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('alert_events', ?)")
              .run(prevSeq);
          } else if (curSeqRow.seq < prevSeq) {
            this.db
              .prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = 'alert_events'")
              .run(prevSeq);
          }
        }
      });
    } else {
      if (!alertColMap.has('plugin_meta_json')) {
        this.db.exec('ALTER TABLE alert_events ADD COLUMN plugin_meta_json TEXT;');
      }
      this.db.exec(`
        CREATE INDEX IF NOT EXISTS idx_alert_events_trade_date_rule_key
          ON alert_events (trade_date, rule_key);
      `);
    }

    // 兼容旧版数据库平滑迁移：允许 intraday_bars.bar_turnover 为 NULL（跨缺口未知增量不补零、不伪造）
    const barColumns = this.db.prepare('PRAGMA table_info(intraday_bars)').all() as Array<{
      name: string;
      notnull: number;
    }>;
    const barTurnoverCol = barColumns.find((col) => col.name === 'bar_turnover');
    if (barTurnoverCol && barTurnoverCol.notnull === 1) {
      this.runInTransaction(() => {
        this.db.exec(`
          CREATE TABLE intraday_bars_migrated (
            symbol TEXT NOT NULL,
            trade_date TEXT NOT NULL,
            minute_index INTEGER NOT NULL,
            minute_str TEXT NOT NULL,
            price REAL NOT NULL,
            cum_volume REAL NOT NULL,
            cum_turnover REAL NOT NULL,
            bar_turnover REAL,
            source TEXT NOT NULL,
            PRIMARY KEY (symbol, trade_date, minute_index)
          );
          INSERT INTO intraday_bars_migrated (
            symbol, trade_date, minute_index, minute_str,
            price, cum_volume, cum_turnover, bar_turnover, source
          )
          SELECT
            symbol, trade_date, minute_index, minute_str,
            price, cum_volume, cum_turnover, bar_turnover, source
          FROM intraday_bars;
          DROP TABLE intraday_bars;
          ALTER TABLE intraday_bars_migrated RENAME TO intraday_bars;
          CREATE INDEX IF NOT EXISTS idx_intraday_bars_trade_date
            ON intraday_bars (trade_date);
        `);
      });
    }
  }

  /** 在单个 SQLite 事务中执行操作，异常时自动回滚 */
  private runInTransaction<T>(fn: () => T): T {
    this.db.exec('BEGIN');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // ---------------------------------------------------------------------------
  // 1. trading_days
  // ---------------------------------------------------------------------------

  upsertTradingDays(days: readonly TradingDayRow[]): void {
    if (days.length === 0) return;
    const stmt = this.db.prepare(`
      INSERT INTO trading_days (date, is_open)
      VALUES (?, ?)
      ON CONFLICT(date) DO UPDATE SET is_open = excluded.is_open
    `);
    this.runInTransaction(() => {
      for (const day of days) {
        stmt.run(day.date, day.isOpen ? 1 : 0);
      }
    });
  }

  getTradingDays(openOnly = false): TradingDayRow[] {
    const sql = openOnly
      ? 'SELECT date, is_open FROM trading_days WHERE is_open = 1 ORDER BY date ASC'
      : 'SELECT date, is_open FROM trading_days ORDER BY date ASC';
    const rows = this.db.prepare(sql).all() as Array<{ date: string; is_open: number }>;
    return rows.map((r) => ({
      date: r.date,
      isOpen: r.is_open === 1,
    }));
  }

  getRecentOpenTradingDays(limit: number, asOfDate?: string): string[] {
    if (asOfDate !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(asOfDate)) {
      throw new RangeError(`Invalid asOfDate (expected YYYY-MM-DD): ${asOfDate}`);
    }
    const rows = (
      asOfDate !== undefined
        ? this.db
            .prepare(
              'SELECT date FROM trading_days WHERE is_open = 1 AND date <= ? ORDER BY date DESC LIMIT ?'
            )
            .all(asOfDate, limit)
        : this.db
            .prepare('SELECT date FROM trading_days WHERE is_open = 1 ORDER BY date DESC LIMIT ?')
            .all(limit)
    ) as Array<{ date: string }>;
    return rows.map((r) => r.date);
  }

  // ---------------------------------------------------------------------------
  // 2. intraday_bars
  // ---------------------------------------------------------------------------

  upsertIntradayBars(bars: readonly IntradayBarRow[]): void {
    if (bars.length === 0) return;
    const stmt = this.db.prepare(`
      INSERT INTO intraday_bars (
        symbol, trade_date, minute_index, minute_str,
        price, cum_volume, cum_turnover, bar_turnover, source
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(symbol, trade_date, minute_index) DO UPDATE SET
        minute_str = excluded.minute_str,
        price = excluded.price,
        cum_volume = excluded.cum_volume,
        cum_turnover = excluded.cum_turnover,
        bar_turnover = excluded.bar_turnover,
        source = excluded.source
    `);
    this.runInTransaction(() => {
      for (const b of bars) {
        stmt.run(
          b.symbol,
          b.tradeDate,
          b.minuteIndex,
          b.minuteStr,
          b.price,
          b.cumVolume,
          b.cumTurnover,
          b.barTurnover ?? null,
          b.source
        );
      }
    });
  }

  getIntradayBars(symbol: string, tradeDate: string): IntradayBarRow[] {
    const rows = this.db
      .prepare(
        `SELECT symbol, trade_date, minute_index, minute_str,
                price, cum_volume, cum_turnover, bar_turnover, source
         FROM intraday_bars
         WHERE symbol = ? AND trade_date = ?
         ORDER BY minute_index ASC`
      )
      .all(symbol, tradeDate) as Array<{
      symbol: string;
      trade_date: string;
      minute_index: number;
      minute_str: string;
      price: number;
      cum_volume: number;
      cum_turnover: number;
      bar_turnover: number | null;
      source: string;
    }>;

    return rows.map((r) => ({
      symbol: r.symbol,
      tradeDate: r.trade_date,
      minuteIndex: r.minute_index,
      minuteStr: r.minute_str,
      price: r.price,
      cumVolume: r.cum_volume,
      cumTurnover: r.cum_turnover,
      barTurnover: r.bar_turnover,
      source: r.source,
    }));
  }

  /** 查询本地已录制分钟线涵盖的交易日列表（降序，用于全天回放选择） */
  getRecordedBarDates(): string[] {
    const rows = this.db
      .prepare('SELECT DISTINCT trade_date FROM intraday_bars ORDER BY trade_date DESC')
      .all() as Array<{ trade_date: string }>;
    return rows.map((r) => r.trade_date);
  }

  /** 查询本地已录制交易日及其沪深两市核心成分分钟条数摘要（降序） */
  getRecordedDateSummaries(): Array<{
    tradeDate: string;
    shBarCount: number;
    szBarCount: number;
  }> {
    const rows = this.db
      .prepare(
        `SELECT
           trade_date,
           SUM(CASE WHEN symbol = '000001.SH' THEN 1 ELSE 0 END) AS sh_bar_count,
           SUM(CASE WHEN symbol = '399106.SZ' THEN 1 ELSE 0 END) AS sz_bar_count
         FROM intraday_bars
         GROUP BY trade_date
         ORDER BY trade_date DESC`
      )
      .all() as Array<{
      trade_date: string;
      sh_bar_count: number;
      sz_bar_count: number;
    }>;

    return rows.map((r) => ({
      tradeDate: r.trade_date,
      shBarCount: Number(r.sh_bar_count ?? 0),
      szBarCount: Number(r.sz_bar_count ?? 0),
    }));
  }

  /** 查询早于指定交易日的最近 limit 个已录制交易日（降序） */
  getRecentRecordedBarDatesBefore(beforeDate: string, limit = 10): string[] {
    const rows = this.db
      .prepare(
        'SELECT DISTINCT trade_date FROM intraday_bars WHERE trade_date < ? ORDER BY trade_date DESC LIMIT ?'
      )
      .all(beforeDate, limit) as Array<{ trade_date: string }>;
    return rows.map((r) => r.trade_date);
  }

  /** 按指定标的查询早于 beforeDate 的最近 limit 个完整 240 分钟历史交易日（降序，防残缺日/他股挤占样本名额） */
  getRecentCompleteBarDatesForSymbol(symbol: string, beforeDate: string, limit = 10): string[] {
    const rows = this.db
      .prepare(
        `SELECT trade_date
         FROM intraday_bars
         WHERE symbol = ? AND trade_date < ?
         GROUP BY trade_date
         HAVING COUNT(*) >= 240
         ORDER BY trade_date DESC
         LIMIT ?`
      )
      .all(symbol, beforeDate, limit) as Array<{ trade_date: string }>;
    return rows.map((r) => r.trade_date);
  }

  /** 查询沪深两市成分标的（shSymbol 与 szSymbol）同时具备完整 240 分钟的历史交易日（降序） */
  getRecentCompletePairBarDates(
    shSymbol: string,
    szSymbol: string,
    beforeDate: string,
    limit = 10
  ): string[] {
    const rows = this.db
      .prepare(
        `SELECT a.trade_date
         FROM (
           SELECT trade_date FROM intraday_bars
           WHERE symbol = ? AND trade_date < ?
           GROUP BY trade_date
           HAVING COUNT(*) >= 240
         ) a
         INNER JOIN (
           SELECT trade_date FROM intraday_bars
           WHERE symbol = ? AND trade_date < ?
           GROUP BY trade_date
           HAVING COUNT(*) >= 240
         ) b ON a.trade_date = b.trade_date
         ORDER BY a.trade_date DESC
         LIMIT ?`
      )
      .all(shSymbol, beforeDate, szSymbol, beforeDate, limit) as Array<{ trade_date: string }>;
    return rows.map((r) => r.trade_date);
  }

  /** 查询指定交易日在本地已录制分钟线中的所有标的 */
  getRecordedSymbolsForDate(tradeDate: string): string[] {
    const rows = this.db
      .prepare('SELECT DISTINCT symbol FROM intraday_bars WHERE trade_date = ? ORDER BY symbol ASC')
      .all(tradeDate) as Array<{ symbol: string }>;
    return rows.map((r) => r.symbol);
  }

  // ---------------------------------------------------------------------------
  // 3. auction_snapshots
  // ---------------------------------------------------------------------------

  upsertAuctionSnapshot(snapshot: AuctionSnapshotRow): void {
    this.db
      .prepare(
        `INSERT INTO auction_snapshots (
           symbol, trade_date, open_price, auction_turnover, captured_at
         )
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(symbol, trade_date) DO UPDATE SET
           open_price = excluded.open_price,
           auction_turnover = excluded.auction_turnover,
           captured_at = excluded.captured_at`
      )
      .run(
        snapshot.symbol,
        snapshot.tradeDate,
        snapshot.openPrice,
        snapshot.auctionTurnover,
        snapshot.capturedAt
      );
  }

  getAuctionSnapshot(symbol: string, tradeDate: string): AuctionSnapshotRow | null {
    const row = this.db
      .prepare(
        `SELECT symbol, trade_date, open_price, auction_turnover, captured_at
         FROM auction_snapshots
         WHERE symbol = ? AND trade_date = ?`
      )
      .get(symbol, tradeDate) as
      | {
          symbol: string;
          trade_date: string;
          open_price: number;
          auction_turnover: number;
          captured_at: number;
        }
      | undefined;

    if (!row) return null;
    return {
      symbol: row.symbol,
      tradeDate: row.trade_date,
      openPrice: row.open_price,
      auctionTurnover: row.auction_turnover,
      capturedAt: row.captured_at,
    };
  }

  // ---------------------------------------------------------------------------
  // 4. watchlist
  // ---------------------------------------------------------------------------

  upsertWatchlistItem(item: WatchlistItemRow): void {
    this.db
      .prepare(
        `INSERT INTO watchlist (
           symbol, name, sort_order, alert_enabled, custom_thresholds_json
         )
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(symbol) DO UPDATE SET
           name = excluded.name,
           sort_order = excluded.sort_order,
           alert_enabled = excluded.alert_enabled,
           custom_thresholds_json = excluded.custom_thresholds_json`
      )
      .run(
        item.symbol,
        item.name,
        item.sortOrder,
        item.alertEnabled ? 1 : 0,
        item.customThresholdsJson
      );
  }

  getWatchlist(): WatchlistItemRow[] {
    const rows = this.db
      .prepare(
        `SELECT symbol, name, sort_order, alert_enabled, custom_thresholds_json
         FROM watchlist
         ORDER BY sort_order ASC, symbol ASC`
      )
      .all() as Array<{
      symbol: string;
      name: string;
      sort_order: number;
      alert_enabled: number;
      custom_thresholds_json: string | null;
    }>;

    return rows.map((r) => ({
      symbol: r.symbol,
      name: r.name,
      sortOrder: r.sort_order,
      alertEnabled: r.alert_enabled === 1,
      customThresholdsJson: r.custom_thresholds_json,
    }));
  }

  removeWatchlistItem(symbol: string): boolean {
    const result = this.db.prepare('DELETE FROM watchlist WHERE symbol = ?').run(symbol);
    return Number(result.changes) > 0;
  }

  // ---------------------------------------------------------------------------
  // 5. alert_events
  // ---------------------------------------------------------------------------

  insertAlertEvent(event: AlertEventInput): number {
    const eventType: AlertEventType = event.eventType ?? 'VOLUME_SLOPE';
    const thresholdMetaJson = event.thresholdMeta ? JSON.stringify(event.thresholdMeta) : null;
    const pluginMetaJson = event.pluginMeta ? JSON.stringify(event.pluginMeta) : null;
    const result = this.db
      .prepare(
        `INSERT INTO alert_events (
           symbol, name, trade_date, minute_index, event_type, direction,
           slope, window_multiple, cum_ratio, rule_key, threshold_meta_json, plugin_meta_json, message, created_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        event.symbol,
        event.name,
        event.tradeDate,
        event.minuteIndex,
        eventType,
        event.direction ?? null,
        event.slope ?? null,
        event.windowMultiple ?? null,
        event.cumRatio ?? null,
        event.ruleKey ?? null,
        thresholdMetaJson,
        pluginMetaJson,
        event.message,
        event.createdAt
      );
    return Number(result.lastInsertRowid);
  }

  getAlertEvents(tradeDate?: string, limit = 200): AlertEventRow[] {
    const rows = (
      tradeDate
        ? this.db
            .prepare(
              `SELECT id, symbol, name, trade_date, minute_index, event_type, direction,
                      slope, window_multiple, cum_ratio, rule_key, threshold_meta_json,
                      plugin_meta_json, message, created_at, is_read
               FROM alert_events
               WHERE trade_date = ?
               ORDER BY created_at DESC, id DESC
               LIMIT ?`
            )
            .all(tradeDate, limit)
        : this.db
            .prepare(
              `SELECT id, symbol, name, trade_date, minute_index, event_type, direction,
                      slope, window_multiple, cum_ratio, rule_key, threshold_meta_json,
                      plugin_meta_json, message, created_at, is_read
               FROM alert_events
               ORDER BY created_at DESC, id DESC
               LIMIT ?`
            )
            .all(limit)
    ) as Array<{
      id: number;
      symbol: string;
      name: string;
      trade_date: string;
      minute_index: number;
      event_type: string | null;
      direction: string | null;
      slope: number | null;
      window_multiple: number | null;
      cum_ratio: number | null;
      rule_key: string | null;
      threshold_meta_json: string | null;
      plugin_meta_json: string | null;
      message: string;
      created_at: number;
      is_read: number;
    }>;

    return rows.map((r) => {
      let thresholdMeta: ThresholdAlertMeta | null = null;
      if (r.threshold_meta_json) {
        try {
          thresholdMeta = JSON.parse(r.threshold_meta_json) as ThresholdAlertMeta;
        } catch {
          thresholdMeta = null;
        }
      }
      let pluginMeta: PluginAlertMeta | null = null;
      if (r.plugin_meta_json) {
        try {
          pluginMeta = JSON.parse(r.plugin_meta_json) as PluginAlertMeta;
        } catch {
          pluginMeta = null;
        }
      }
      return {
        id: r.id,
        symbol: r.symbol,
        name: r.name,
        tradeDate: r.trade_date,
        minuteIndex: r.minute_index,
        eventType: (r.event_type ?? 'VOLUME_SLOPE') as AlertEventType,
        direction: (r.direction ?? null) as AlertDirection | null,
        slope: r.slope,
        windowMultiple: r.window_multiple,
        cumRatio: r.cum_ratio,
        ruleKey: r.rule_key,
        thresholdMeta,
        pluginMeta,
        message: r.message,
        createdAt: r.created_at,
        isRead: r.is_read === 1,
      };
    });
  }

  /**
   * 查询指定交易日已落盘触发的内置阈值规则 ruleKey 集合（严格排除 PLUGIN: 前缀，避免污染 ThresholdAlertEngine）
   */
  getTriggeredRuleKeys(tradeDate: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT rule_key
         FROM alert_events
         WHERE trade_date = ?
           AND rule_key IS NOT NULL
           AND rule_key != ''
           AND rule_key NOT LIKE ?`
      )
      .all(tradeDate, `${PLUGIN_RULE_KEY_PREFIX}%`) as Array<{ rule_key: string }>;
    return rows.map((r) => r.rule_key);
  }

  /** 查询指定交易日已落盘触发的插件规则键集合（仅返回 PLUGIN: 前缀键，供 PluginSignalGate 水合） */
  getTriggeredPluginRuleKeys(tradeDate: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT rule_key
         FROM alert_events
         WHERE trade_date = ?
           AND rule_key LIKE ?`
      )
      .all(tradeDate, `${PLUGIN_RULE_KEY_PREFIX}%`) as Array<{ rule_key: string }>;
    return rows.map((r) => r.rule_key);
  }

  /** 统计指定交易日各插件已触发的 PLUGIN_SIGNAL 数量（用于重启后恢复每日 100 条硬限流计数） */
  getPluginDailyAlertCounts(tradeDate: string): Record<string, number> {
    const rows = this.db
      .prepare(
        `SELECT plugin_meta_json, rule_key
         FROM alert_events
         WHERE trade_date = ? AND event_type = 'PLUGIN_SIGNAL'`
      )
      .all(tradeDate) as Array<{ plugin_meta_json: string | null; rule_key: string | null }>;

    const counts: Record<string, number> = {};
    for (const row of rows) {
      let pluginId: string | null = null;
      if (row.plugin_meta_json) {
        try {
          const parsed = JSON.parse(row.plugin_meta_json) as { pluginId?: unknown };
          if (typeof parsed.pluginId === 'string' && parsed.pluginId) {
            pluginId = parsed.pluginId;
          }
        } catch {
          pluginId = null;
        }
      }
      if (!pluginId && row.rule_key && row.rule_key.startsWith(PLUGIN_RULE_KEY_PREFIX)) {
        const rest = row.rule_key.slice(PLUGIN_RULE_KEY_PREFIX.length);
        const colonIdx = rest.indexOf(':');
        if (colonIdx > 0) {
          pluginId = rest.slice(0, colonIdx);
        }
      }
      if (pluginId) {
        counts[pluginId] = (counts[pluginId] ?? 0) + 1;
      }
    }
    return counts;
  }

  /** 将指定 ID 的异动事件标记为已读 */
  markAlertEventRead(id: number): boolean {
    if (!Number.isInteger(id)) return false;
    const result = this.db
      .prepare('UPDATE alert_events SET is_read = 1 WHERE id = ? AND is_read = 0')
      .run(id);
    return Number(result.changes) > 0;
  }

  /** 将指定交易日（省略时为全部历史）的所有未读异动事件标记为已读，返回更新条数 */
  markAllAlertEventsRead(tradeDate?: string): number {
    const result = tradeDate
      ? this.db
          .prepare('UPDATE alert_events SET is_read = 1 WHERE trade_date = ? AND is_read = 0')
          .run(tradeDate)
      : this.db.prepare('UPDATE alert_events SET is_read = 1 WHERE is_read = 0').run();
    return Number(result.changes);
  }

  // ---------------------------------------------------------------------------
  // 6. app_settings
  // ---------------------------------------------------------------------------

  setSetting<T>(key: string, value: T): void {
    const json = JSON.stringify(value);
    this.db
      .prepare(
        `INSERT INTO app_settings (key, value_json)
         VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`
      )
      .run(key, json);
  }

  getSetting<T>(key: string): T | null {
    const row = this.db
      .prepare('SELECT value_json FROM app_settings WHERE key = ?')
      .get(key) as { value_json: string } | undefined;
    if (!row) return null;
    return JSON.parse(row.value_json) as T;
  }

  getAllSettings(): Record<string, unknown> {
    const rows = this.db
      .prepare('SELECT key, value_json FROM app_settings ORDER BY key ASC')
      .all() as Array<{ key: string; value_json: string }>;
    const result: Record<string, unknown> = {};
    for (const r of rows) {
      result[r.key] = JSON.parse(r.value_json);
    }
    return result;
  }

  // ---------------------------------------------------------------------------
  // 7. installed_plugins
  // ---------------------------------------------------------------------------

  upsertInstalledPlugin(record: InstalledPluginRecord): void {
    this.db
      .prepare(
        `INSERT INTO installed_plugins (
           id, file_name, module_format, enabled, replay_enabled,
           config_json, manifest_json, sha256, installed_at, updated_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           file_name = excluded.file_name,
           module_format = excluded.module_format,
           enabled = excluded.enabled,
           replay_enabled = excluded.replay_enabled,
           config_json = excluded.config_json,
           manifest_json = COALESCE(excluded.manifest_json, installed_plugins.manifest_json),
           sha256 = excluded.sha256,
           updated_at = excluded.updated_at`
      )
      .run(
        record.id,
        record.fileName,
        record.moduleFormat,
        record.enabled ? 1 : 0,
        record.replayEnabled ? 1 : 0,
        record.configJson,
        record.manifestJson ?? null,
        record.sha256,
        record.installedAt,
        record.updatedAt
      );
  }

  getInstalledPlugins(): InstalledPluginRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, file_name, module_format, enabled, replay_enabled,
                config_json, manifest_json, sha256, installed_at, updated_at
         FROM installed_plugins
         ORDER BY installed_at ASC, id ASC`
      )
      .all() as Array<{
      id: string;
      file_name: string;
      module_format: string;
      enabled: number;
      replay_enabled: number;
      config_json: string;
      manifest_json: string | null;
      sha256: string;
      installed_at: number;
      updated_at: number;
    }>;

    return rows.map((r) => ({
      id: r.id,
      fileName: r.file_name,
      moduleFormat: (r.module_format === 'cjs' ? 'cjs' : 'esm') as PluginModuleFormat,
      enabled: r.enabled === 1,
      replayEnabled: r.replay_enabled === 1,
      configJson: r.config_json,
      manifestJson: r.manifest_json ?? null,
      sha256: r.sha256,
      installedAt: r.installed_at,
      updatedAt: r.updated_at,
    }));
  }

  getInstalledPlugin(id: string): InstalledPluginRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, file_name, module_format, enabled, replay_enabled,
                config_json, manifest_json, sha256, installed_at, updated_at
         FROM installed_plugins
         WHERE id = ?`
      )
      .get(id) as
      | {
          id: string;
          file_name: string;
          module_format: string;
          enabled: number;
          replay_enabled: number;
          config_json: string;
          manifest_json: string | null;
          sha256: string;
          installed_at: number;
          updated_at: number;
        }
      | undefined;

    if (!row) return null;
    return {
      id: row.id,
      fileName: row.file_name,
      moduleFormat: (row.module_format === 'cjs' ? 'cjs' : 'esm') as PluginModuleFormat,
      enabled: row.enabled === 1,
      replayEnabled: row.replay_enabled === 1,
      configJson: row.config_json,
      manifestJson: row.manifest_json ?? null,
      sha256: row.sha256,
      installedAt: row.installed_at,
      updatedAt: row.updated_at,
    };
  }

  updateInstalledPlugin(
    id: string,
    patch: {
      fileName?: string;
      moduleFormat?: PluginModuleFormat;
      enabled?: boolean;
      replayEnabled?: boolean;
      configJson?: string;
      manifestJson?: string | null;
      sha256?: string;
      updatedAt?: number;
    }
  ): boolean {
    const existing = this.getInstalledPlugin(id);
    if (!existing) return false;

    const result = this.db
      .prepare(
        `UPDATE installed_plugins
         SET file_name = ?,
             module_format = ?,
             enabled = ?,
             replay_enabled = ?,
             config_json = ?,
             manifest_json = ?,
             sha256 = ?,
             updated_at = ?
         WHERE id = ?`
      )
      .run(
        patch.fileName ?? existing.fileName,
        patch.moduleFormat ?? existing.moduleFormat,
        (patch.enabled ?? existing.enabled) ? 1 : 0,
        (patch.replayEnabled ?? existing.replayEnabled) ? 1 : 0,
        patch.configJson ?? existing.configJson,
        patch.manifestJson !== undefined ? patch.manifestJson : (existing.manifestJson ?? null),
        patch.sha256 ?? existing.sha256,
        patch.updatedAt ?? Date.now(),
        id
      );
    return Number(result.changes) > 0;
  }

  removeInstalledPlugin(id: string): boolean {
    const result = this.db.prepare('DELETE FROM installed_plugins WHERE id = ?').run(id);
    return Number(result.changes) > 0;
  }

  // ---------------------------------------------------------------------------
  // 30 交易日滚动清理与留存统计
  // ---------------------------------------------------------------------------

  /**
   * 依据 trading_days 中最近 keepDays 个开市日，清理更早的日内行情、竞价与告警记录。
   * - 不触碰 watchlist、app_settings、trading_days
   * - trading_days 为空或开市日不足 keepDays 时不删除任何数据
   * - 传入 asOfDate（YYYY-MM-DD）时仅统计 date <= asOfDate 的开市日，防止日历含未来日期时误删当日/近期数据
   */
  pruneOlderThanTradingDays(
    keepDays = DEFAULT_RETENTION_TRADING_DAYS,
    asOfDate?: string
  ): PruneResult {
    if (!Number.isInteger(keepDays) || keepDays <= 0) {
      throw new Error(`Invalid keepDays: ${keepDays}`);
    }

    const recentOpenDays = this.getRecentOpenTradingDays(keepDays, asOfDate);
    if (recentOpenDays.length < keepDays) {
      return {
        pruned: false,
        keepDays,
        openTradingDaysCount: recentOpenDays.length,
        cutoffDate: null,
        deleted: {
          intradayBars: 0,
          auctionSnapshots: 0,
          alertEvents: 0,
        },
      };
    }

    const cutoffDate = recentOpenDays[recentOpenDays.length - 1];
    const deleted = this.runInTransaction(() => {
      const barsRes = this.db
        .prepare('DELETE FROM intraday_bars WHERE trade_date < ?')
        .run(cutoffDate);
      const auctionRes = this.db
        .prepare('DELETE FROM auction_snapshots WHERE trade_date < ?')
        .run(cutoffDate);
      const alertRes = this.db
        .prepare('DELETE FROM alert_events WHERE trade_date < ?')
        .run(cutoffDate);

      return {
        intradayBars: Number(barsRes.changes),
        auctionSnapshots: Number(auctionRes.changes),
        alertEvents: Number(alertRes.changes),
      };
    });

    return {
      pruned: true,
      keepDays,
      openTradingDaysCount: recentOpenDays.length,
      cutoffDate,
      deleted,
    };
  }

  getRetentionStats(): DatabaseRetentionStats {
    const countOf = (sql: string): number => {
      const row = this.db.prepare(sql).get() as { cnt: number };
      return Number(row?.cnt ?? 0);
    };

    return {
      tradingDaysCount: countOf('SELECT COUNT(*) AS cnt FROM trading_days WHERE is_open = 1'),
      intradayBarsCount: countOf('SELECT COUNT(*) AS cnt FROM intraday_bars'),
      auctionSnapshotsCount: countOf('SELECT COUNT(*) AS cnt FROM auction_snapshots'),
      watchlistCount: countOf('SELECT COUNT(*) AS cnt FROM watchlist'),
      alertEventsCount: countOf('SELECT COUNT(*) AS cnt FROM alert_events'),
      distinctBarDatesCount: countOf('SELECT COUNT(DISTINCT trade_date) AS cnt FROM intraday_bars'),
    };
  }

  close(): void {
    if (!this.closed) {
      this.db.close();
      this.closed = true;
    }
  }
}
