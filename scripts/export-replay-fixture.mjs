#!/usr/bin/env node
/**
 * 只读导出真实交易日回放样本脚本（技术债治理：回放回归基线）。
 *
 * 用法：
 *   node scripts/export-replay-fixture.mjs [--db <path-to-sqlite>] [--date YYYY-MM-DD] [--out <output.json>] [--allow-missing-representatives]
 *
 * 约束与安全边界：
 * - 默认 SQLite 查找规则与 scripts/verify-replay.mjs 完全一致
 * - 严格只读打开实盘 SQLite（{ open: true, readOnly: true }），绝不修改源数据库
 * - 仅允许导出固定公开白名单标的：000001.SH、399106.SZ、600519.SH、510300.SH
 * - 绝不读取或导出 watchlist、app_settings、alert_events 或任何凭据信息
 * - 默认模式下若缺少公开代表标的（600519.SH / 510300.SH）直接报错提示，严禁替换为自选股
 * - 原始数据若存在缺口原样保留，绝不修补、插值或删除缺口
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

export const FIXTURE_SCHEMA_VERSION = 1;
export const REQUIRED_MARKET_TOTAL_SYMBOLS = Object.freeze(['000001.SH', '399106.SZ']);
export const REPRESENTATIVE_PUBLIC_SYMBOLS = Object.freeze(['600519.SH', '510300.SH']);
export const ALLOWED_PUBLIC_SYMBOLS = Object.freeze([
  ...REQUIRED_MARKET_TOTAL_SYMBOLS,
  ...REPRESENTATIVE_PUBLIC_SYMBOLS,
]);
export const PUBLIC_SYMBOL_NAMES = Object.freeze({
  '000001.SH': '上证指数',
  '399106.SZ': '深证综指',
  '600519.SH': '贵州茅台',
  '510300.SH': '沪深300ETF',
});

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');

export function resolveDefaultDbPath(env = process.env, homedir = os.homedir()) {
  const appData = env.APPDATA || path.join(homedir, 'AppData', 'Roaming');
  const primaryDbPath = path.join(appData, 'ashare-volpulse', 'ashare-volpulse.sqlite');
  const legacyDbPath = path.join(appData, 'a-share-monitor', 'a-share-monitor.sqlite');
  return fs.existsSync(primaryDbPath) || !fs.existsSync(legacyDbPath)
    ? primaryDbPath
    : legacyDbPath;
}

export function parseExportCli(argv) {
  let dbPath = null;
  let tradeDate = null;
  let outPath = null;
  let allowMissingRepresentatives = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--db' && argv[i + 1]) {
      dbPath = argv[++i];
    } else if (arg.startsWith('--db=')) {
      dbPath = arg.slice('--db='.length);
    } else if (arg === '--date' && argv[i + 1]) {
      tradeDate = argv[++i];
    } else if (arg.startsWith('--date=')) {
      tradeDate = arg.slice('--date='.length);
    } else if (arg === '--out' && argv[i + 1]) {
      outPath = argv[++i];
    } else if (arg.startsWith('--out=')) {
      outPath = arg.slice('--out='.length);
    } else if (arg === '--allow-missing-representatives') {
      allowMissingRepresentatives = true;
    } else if (arg === '--help' || arg === '-h') {
      return { help: true };
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }

  if (tradeDate !== null && !DATE_PATTERN.test(tradeDate)) {
    throw new Error(`日期格式非法（需要 YYYY-MM-DD）：${tradeDate}`);
  }

  return {
    help: false,
    dbPath: dbPath || resolveDefaultDbPath(),
    tradeDate,
    outPath,
    allowMissingRepresentatives,
  };
}

function resolvePrevTradeDate(tradeDate, recordedDates, openDaysSet) {
  const sortedDesc = [...recordedDates].sort((a, b) => b.localeCompare(a));
  const recordedPrev = sortedDesc.find((d) => d < tradeDate) ?? null;

  let calendarPrev = null;
  for (const d of openDaysSet) {
    if (d < tradeDate && (calendarPrev === null || d > calendarPrev)) {
      calendarPrev = d;
    }
  }

  if (openDaysSet.has(tradeDate)) {
    return calendarPrev ?? recordedPrev;
  }
  if (recordedPrev && (!calendarPrev || recordedPrev > calendarPrev)) {
    return recordedPrev;
  }
  return calendarPrev ?? recordedPrev;
}

function packSymbolBars(rows) {
  if (rows.length === 0) {
    return null;
  }
  const sourceCounts = new Map();
  for (const r of rows) {
    const src = r.source || 'tencent';
    sourceCounts.set(src, (sourceCounts.get(src) || 0) + 1);
  }
  let defaultSource = 'tencent';
  let maxCount = -1;
  for (const [src, cnt] of sourceCounts.entries()) {
    if (cnt > maxCount) {
      maxCount = cnt;
      defaultSource = src;
    }
  }

  // 每行元组：[minuteIndex, minuteStr, price, cumVolume, cumTurnover, barTurnover]（若单条 source 异于默认则追加第 7 项）
  const packed = rows.map((r) => {
    const src = r.source || 'tencent';
    const base = [
      r.minute_index,
      r.minute_str,
      r.price,
      r.cum_volume,
      r.cum_turnover,
      r.bar_turnover,
    ];
    return src === defaultSource ? base : [...base, src];
  });

  return {
    source: defaultSource,
    rows: packed,
  };
}

/**
 * 从只读 SQLite 导出单个真实交易日及其上一交易日的白名单公开标的样本。
 */
export function exportReplayFixtureFromDb(options) {
  const {
    dbPath,
    tradeDate: requestedDate = null,
    allowMissingRepresentatives = false,
  } = options;

  if (!fs.existsSync(dbPath)) {
    throw new Error(`未找到本地录制数据库：${dbPath}`);
  }

  const sourceDb = new DatabaseSync(dbPath, { open: true, readOnly: true });
  try {
    const recordedDates = sourceDb
      .prepare('SELECT DISTINCT trade_date FROM intraday_bars ORDER BY trade_date DESC')
      .all()
      .map((r) => r.trade_date);

    if (recordedDates.length === 0) {
      throw new Error('本地 SQLite 中没有任何已录制的 intraday_bars 数据。');
    }

    const openDayRows = sourceDb
      .prepare('SELECT date, is_open FROM trading_days ORDER BY date ASC')
      .all();
    const openDaysSet = new Set(openDayRows.filter((r) => Boolean(r.is_open)).map((r) => r.date));

    const tradeDate = requestedDate || recordedDates[0];
    if (!recordedDates.includes(tradeDate)) {
      throw new Error(
        `本地 SQLite 中未找到交易日 ${tradeDate} 的录制数据。可用日期：${recordedDates.slice(0, 10).join(', ')}`
      );
    }

    const prevTradeDate = resolvePrevTradeDate(tradeDate, recordedDates, openDaysSet);
    if (!prevTradeDate || !recordedDates.includes(prevTradeDate)) {
      throw new Error(
        `交易日 ${tradeDate} 缺少已录制的上一交易日（解析结果：${prevTradeDate ?? '无'}），无法导出双日对比样本。`
      );
    }

    const targetDates = [prevTradeDate, tradeDate];
    const barStmt = sourceDb.prepare(
      `SELECT minute_index, minute_str, price, cum_volume, cum_turnover, bar_turnover, source
       FROM intraday_bars
       WHERE symbol = ? AND trade_date = ?
       ORDER BY minute_index ASC`
    );
    const aucStmt = sourceDb.prepare(
      `SELECT symbol, trade_date, open_price, auction_turnover, captured_at
       FROM auction_snapshots
       WHERE symbol = ? AND trade_date = ?`
    );

    const missingRequired = [];
    for (const sym of REQUIRED_MARKET_TOTAL_SYMBOLS) {
      for (const d of targetDates) {
        const rows = barStmt.all(sym, d);
        if (rows.length === 0) {
          missingRequired.push(`${sym}@${d}`);
        }
      }
    }
    if (missingRequired.length > 0) {
      throw new Error(
        `缺少必需的沪深两市核心指数数据（无法构建两市总成交额）：${missingRequired.join(', ')}`
      );
    }

    const includedRepresentatives = [];
    const missingRepresentatives = [];
    for (const sym of REPRESENTATIVE_PUBLIC_SYMBOLS) {
      const prevRows = barStmt.all(sym, prevTradeDate);
      const todayRows = barStmt.all(sym, tradeDate);
      if (prevRows.length > 0 && todayRows.length > 0) {
        includedRepresentatives.push(sym);
      } else {
        missingRepresentatives.push(
          `${sym}(prev=${prevRows.length},today=${todayRows.length})`
        );
      }
    }

    if (missingRepresentatives.length > 0 && !allowMissingRepresentatives) {
      throw new Error(
        `本地数据库缺少固定的公开代表标的数据：${missingRepresentatives.join(', ')}。` +
          '按安全规范严禁替换为用户自选股；请先使用固定公开标的（600519.SH、510300.SH）录制对应交易日，' +
          '或显式传入 --allow-missing-representatives 仅导出 000001.SH 与 399106.SZ。'
      );
    }

    const exportedSymbols = [
      ...REQUIRED_MARKET_TOTAL_SYMBOLS,
      ...includedRepresentatives,
    ];

    const intradayBars = {};
    const auctionSnapshots = [];

    for (const d of targetDates) {
      intradayBars[d] = {};
      for (const sym of exportedSymbols) {
        const rows = barStmt.all(sym, d);
        const packed = packSymbolBars(rows);
        if (packed) {
          intradayBars[d][sym] = packed;
        }
        const auc = aucStmt.get(sym, d);
        if (auc) {
          auctionSnapshots.push({
            symbol: auc.symbol,
            tradeDate: auc.trade_date,
            openPrice: auc.open_price,
            auctionTurnover: auc.auction_turnover,
            capturedAt: auc.captured_at,
          });
        }
      }
    }

    // 仅保留覆盖 prevTradeDate..tradeDate 区间所需的最小交易日历（不含其它无关记录）
    let tradingDays = openDayRows
      .filter((r) => r.date >= prevTradeDate && r.date <= tradeDate)
      .map((r) => ({ date: r.date, isOpen: Boolean(r.is_open) }));

    if (
      !tradingDays.some((d) => d.date === prevTradeDate && d.isOpen) ||
      !tradingDays.some((d) => d.date === tradeDate && d.isOpen)
    ) {
      tradingDays = [
        { date: prevTradeDate, isOpen: true },
        { date: tradeDate, isOpen: true },
      ];
    }

    return {
      schemaVersion: FIXTURE_SCHEMA_VERSION,
      tradeDate,
      prevTradeDate,
      symbols: exportedSymbols,
      representativeSymbols: includedRepresentatives.map((symbol) => ({
        symbol,
        name: PUBLIC_SYMBOL_NAMES[symbol] || symbol,
      })),
      tradingDays,
      auctionSnapshots,
      intradayBars,
    };
  } finally {
    sourceDb.close();
  }
}

function main() {
  const cli = parseExportCli(process.argv.slice(2));
  if (cli.help) {
    console.log(
      '用法：node scripts/export-replay-fixture.mjs [--db <sqlite>] [--date YYYY-MM-DD] [--out <file.json>] [--allow-missing-representatives]'
    );
    return;
  }

  const fixture = exportReplayFixtureFromDb({
    dbPath: cli.dbPath,
    tradeDate: cli.tradeDate,
    allowMissingRepresentatives: cli.allowMissingRepresentatives,
  });

  const outPath =
    cli.outPath ||
    path.join(projectRoot, 'tests', 'fixtures', 'replay', `${fixture.tradeDate}.fixture.json`);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const serialized = `${JSON.stringify(fixture)}\n`;
  fs.writeFileSync(outPath, serialized, 'utf8');

  const sizeKb = (Buffer.byteLength(serialized, 'utf8') / 1024).toFixed(1);
  const counts = {};
  for (const d of [fixture.prevTradeDate, fixture.tradeDate]) {
    counts[d] = {};
    for (const sym of fixture.symbols) {
      counts[d][sym] = fixture.intradayBars[d]?.[sym]?.rows?.length ?? 0;
    }
  }
  console.log(
    JSON.stringify(
      {
        outPath,
        tradeDate: fixture.tradeDate,
        prevTradeDate: fixture.prevTradeDate,
        symbols: fixture.symbols,
        barCounts: counts,
        auctionSnapshots: fixture.auctionSnapshots.length,
        sizeKb: Number(sizeKb),
      },
      null,
      2
    )
  );
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  try {
    main();
  } catch (err) {
    console.error(`[export-replay-fixture] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
