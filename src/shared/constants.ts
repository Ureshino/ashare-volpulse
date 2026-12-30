/**
 * 领域与系统常量（严格对齐 docs/PLAN.md 与 docs/DATA_SOURCES.md）
 */

import type { BaselineMode, ReplayMonitorParams } from './types';

export const MARKET_TOTAL_SYMBOL = 'MARKET_TOTAL';

/** 沪深两市总成交额聚合所用的唯一权威组合（不含北证，防重复累加） */
export const MARKET_TOTAL_COMPONENTS = ['000001.SH', '399106.SZ'] as const;

export type IndexScopeBadge = '全市场' | '成分股';

export interface CoreIndexMeta {
  readonly symbol: string;
  readonly name: string;
  readonly scope: IndexScopeBadge;
  readonly scopeDetail: string;
}

/** 默认展示的四大核心板块指数元数据（上、深、双创全市场口径，依据实测结论） */
export const CORE_INDICES: readonly CoreIndexMeta[] = [
  {
    symbol: '000001.SH',
    name: '上证指数',
    scope: '全市场',
    scopeDetail: '沪市全市场（含科创板）',
  },
  {
    symbol: '399001.SZ',
    name: '深证成指',
    scope: '全市场',
    scopeDetail: '深市全市场（实测与 399106.SZ 相等）',
  },
  {
    symbol: '399006.SZ',
    name: '创业板指',
    scope: '全市场',
    scopeDetail: '创业板全市场（腾讯/新浪口径与 399102.SZ 一致）',
  },
  {
    symbol: '000680.SH',
    name: '科创综指',
    scope: '全市场',
    scopeDetail: '科创板全市场（四源实测一致）',
  },
] as const;

export const CORE_INDEX_SYMBOLS = [
  '000001.SH',
  '399001.SZ',
  '399006.SZ',
  '000680.SH',
] as const;

export type CoreIndexSymbol = (typeof CORE_INDEX_SYMBOLS)[number];

/** 可选扩展展示指数元数据（默认关闭，可在设置中按需开启） */
export const OPTIONAL_INDICES: readonly CoreIndexMeta[] = [
  {
    symbol: '000016.SH',
    name: '上证50',
    scope: '成分股',
    scopeDetail: '上证50成分股（50只）',
  },
  {
    symbol: '000300.SH',
    name: '沪深300',
    scope: '成分股',
    scopeDetail: '沪深300成分股（300只）',
  },
  {
    symbol: '000852.SH',
    name: '中证1000',
    scope: '成分股',
    scopeDetail: '中证1000成分股（1000只）',
  },
  {
    symbol: '000688.SH',
    name: '科创50',
    scope: '成分股',
    scopeDetail: '科创50成分股（50只）',
  },
] as const;

export const OPTIONAL_INDEX_SYMBOLS = [
  '000016.SH',
  '000300.SH',
  '000852.SH',
  '000688.SH',
] as const;

export type OptionalIndexSymbol = (typeof OPTIONAL_INDEX_SYMBOLS)[number];

/** 可在设置页独立展示与配置阈值提醒的受管指数元数据（核心 4 只 + 可选 4 只） */
export const MANAGED_DISPLAY_INDICES: readonly CoreIndexMeta[] = [
  ...CORE_INDICES,
  ...OPTIONAL_INDICES,
] as const;

export const MANAGED_DISPLAY_INDEX_SYMBOLS = [
  ...CORE_INDEX_SYMBOLS,
  ...OPTIONAL_INDEX_SYMBOLS,
] as const;

export type ManagedDisplayIndexSymbol = (typeof MANAGED_DISPLAY_INDEX_SYMBOLS)[number];

/** 阈值提醒配置与校验边界常量 */
export const YI_IN_CNY = 1e8;
export const MAX_MARKET_MILESTONES = 20;
export const MAX_THRESHOLD_AMOUNT_YI = 1_000_000;
export const MAX_THRESHOLD_PRICE = 1_000_000;
export const MAX_THRESHOLD_PRICE_DECIMALS = 4;
export const MAX_THRESHOLD_CHANGE_PCT = 100;
/** 两市全天预测成交额阈值规则解禁分钟索引（minuteIndex = 30 对应 10:00） */
export const PREDICTED_THRESHOLD_UNLOCK_MINUTE_INDEX = 30;

/** 盘中行情采集默认必拉取的 5 只基础指数（含深证综指用于两市总成交额聚合） */
export const MONITORED_INDEX_SYMBOLS = [
  '000001.SH',
  '399106.SZ',
  '399001.SZ',
  '399006.SZ',
  '000680.SH',
] as const;

/** 全部受管大盘/宽基指数代码（基础必采 5 只 + 可选扩展 4 只） */
export const ALL_INDEX_SYMBOLS = [
  ...MONITORED_INDEX_SYMBOLS,
  ...OPTIONAL_INDEX_SYMBOLS,
] as const;

/** 全部受管指数标准名称映射（用于同花顺等不返回 name 的快照源补全与告警展示） */
export const MONITORED_INDEX_NAMES: Readonly<Record<string, string>> = {
  '000001.SH': '上证指数',
  '399106.SZ': '深证综指',
  '399001.SZ': '深证成指',
  '399006.SZ': '创业板指',
  '000680.SH': '科创综指',
  '000016.SH': '上证50',
  '000300.SH': '沪深300',
  '000852.SH': '中证1000',
  '000688.SH': '科创50',
};

const CORE_INDEX_SYMBOL_SET = new Set<string>(CORE_INDEX_SYMBOLS);
const OPTIONAL_INDEX_SYMBOL_SET = new Set<string>(OPTIONAL_INDEX_SYMBOLS);

/** 规范化已启用的主要板块指数列表（过滤非法值、去重并保持固定展示顺序） */
export function normalizeEnabledCoreIndices(
  raw: readonly unknown[] | null | undefined
): CoreIndexSymbol[] {
  if (!Array.isArray(raw)) return [...CORE_INDEX_SYMBOLS];
  const enabled = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const upper = item.trim().toUpperCase();
    if (CORE_INDEX_SYMBOL_SET.has(upper)) {
      enabled.add(upper);
    }
  }
  return CORE_INDEX_SYMBOLS.filter((sym) => enabled.has(sym));
}

/** 规范化已启用的可选指数列表（过滤非法值、去重并保持固定展示顺序） */
export function normalizeEnabledOptionalIndices(
  raw: readonly unknown[] | null | undefined
): OptionalIndexSymbol[] {
  if (!Array.isArray(raw)) return [];
  const enabled = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const upper = item.trim().toUpperCase();
    if (OPTIONAL_INDEX_SYMBOL_SET.has(upper)) {
      enabled.add(upper);
    }
  }
  return OPTIONAL_INDEX_SYMBOLS.filter((sym) => enabled.has(sym));
}

/** 按配置解析当前面板应展示的指数列表（已启用的主要板块指数 + 已启用的可选扩展指数） */
export function resolveDisplayedIndices(
  enabledOptionalIndices?: readonly string[],
  enabledCoreIndices?: readonly string[]
): CoreIndexMeta[] {
  const enabledCoreSet = new Set<string>(
    enabledCoreIndices === undefined
      ? CORE_INDEX_SYMBOLS
      : normalizeEnabledCoreIndices(enabledCoreIndices)
  );
  const enabledOptionalSet = new Set<string>(
    normalizeEnabledOptionalIndices(enabledOptionalIndices)
  );
  return [
    ...CORE_INDICES.filter((meta) => enabledCoreSet.has(meta.symbol)),
    ...OPTIONAL_INDICES.filter((meta) => enabledOptionalSet.has(meta.symbol)),
  ];
}

/**
 * 按配置解析当前调度器应采集的指数代码集合：
 * - 始终保留 000001.SH 与 399106.SZ（两市总成交额聚合与右轴上证点位的硬不变量）
 * - 叠加当前已开启展示的主要板块指数与可选扩展指数（关闭展示的非底层指数不浪费请求）
 */
export function resolveMonitoredIndexSymbols(
  enabledOptionalIndices?: readonly string[],
  enabledCoreIndices?: readonly string[]
): string[] {
  const core =
    enabledCoreIndices === undefined
      ? [...CORE_INDEX_SYMBOLS]
      : normalizeEnabledCoreIndices(enabledCoreIndices);
  const optional = normalizeEnabledOptionalIndices(enabledOptionalIndices);
  const result: string[] = [];
  const seen = new Set<string>();
  for (const sym of [...MARKET_TOTAL_COMPONENTS, ...core, ...optional]) {
    if (!seen.has(sym)) {
      seen.add(sym);
      result.push(sym);
    }
  }
  return result;
}

/**
 * 判断标准 thscode 是否为沪深场内基金（ETF / LOF / 封闭式基金等）：
 * - 沪市：50xxxx / 51xxxx / 52xxxx / 56xxxx / 58xxxx.SH
 * - 深市：15xxxx / 16xxxx / 18xxxx.SZ
 */
export function isExchangeFundSymbol(symbol: string | null | undefined): boolean {
  if (!symbol) return false;
  const upper = symbol.trim().toUpperCase();
  return /^(50|51|52|56|58)\d{4}\.SH$/.test(upper) || /^(15|16|18)\d{4}\.SZ$/.test(upper);
}

/**
 * 判断标准 thscode 是否为沪深指数（000xxx.SH / 399xxx.SZ）。
 */
export function isMarketIndexSymbol(symbol: string | null | undefined): boolean {
  if (!symbol) return false;
  const upper = symbol.trim().toUpperCase();
  return /^000\d{3}\.SH$/.test(upper) || /^399\d{3}\.SZ$/.test(upper);
}

/**
 * 判断标准 thscode 是否为人民币计价的沪深 A 股个股：
 * - 沪市：600/601/603/605xxx.SH（主板）、688/689xxx.SH（科创板/CDR）
 * - 深市：000/001/002/003xxx.SZ（主板）、300/301/302xxx.SZ（创业板）
 * 自动排除沪深 B 股（900xxx.SH / 200xxx.SZ）、可转债、债券/逆回购及北证。
 */
export function isAShareStockSymbol(symbol: string | null | undefined): boolean {
  if (!symbol) return false;
  const upper = symbol.trim().toUpperCase();
  return (
    /^(600|601|603|605|688|689)\d{3}\.SH$/.test(upper) ||
    /^(000|001|002|003|300|301|302)\d{3}\.SZ$/.test(upper)
  );
}

/**
 * 判断标准 thscode 是否属于本应用支持的人民币计价沪深标的（A 股、指数或场内 ETF/LOF）。
 */
export function classifySupportedSymbol(
  symbol: string | null | undefined
): 'STOCK' | 'INDEX' | 'FUND' | null {
  if (!symbol) return null;
  if (isMarketIndexSymbol(symbol)) return 'INDEX';
  if (isExchangeFundSymbol(symbol)) return 'FUND';
  if (isAShareStockSymbol(symbol)) return 'STOCK';
  return null;
}

/** 盘中轮询频率与退避预算（依据 Phase 0 压测结论） */
export const DEFAULT_POLLING_INTERVAL_SEC = 3;
export const MIN_POLLING_INTERVAL_SEC = 3;
export const MAX_POLLING_INTERVAL_SEC = 15;
export const MAX_BACKOFF_INTERVAL_SEC = 30;
/** 同花顺紧急兜底最低轮询间隔（秒），严禁进入秒级高频轮询 */
export const HITHINK_FALLBACK_MIN_INTERVAL_SEC = 15;
/** 单次批量快照请求最大标的数 */
export const MAX_BATCH_SNAPSHOT_SYMBOLS = 50;
/** 切至备用源后探测主源恢复的间隔（5 分钟） */
export const PRIMARY_RECOVERY_PROBE_INTERVAL_MS = 5 * 60 * 1000;
/** 连续失败达到该次数时触发主备快照源切换 */
export const FAILOVER_FAILURE_THRESHOLD = 3;
/** SQLite 中记录交易日历最近同步日期的 app_settings 键名 */
export const SETTING_CALENDAR_SYNC_DATE = 'calendar.lastSyncedDate';
/** SQLite 中记录最近一次已完成盘后收盘分时终态校正的标的集合 */
export const SETTING_POST_CLOSE_RECONCILED = 'collector.postCloseReconciled';

/** SQLite 滚动保留交易日数 */
export const DEFAULT_RETENTION_TRADING_DAYS = 30;

/** 同花顺环境变量名 */
export const HITHINK_API_KEY_ENV = 'HITHINK_FINANCE_API_KEY';

/** 软件内加密凭据文件名（存放在 Electron userData 目录） */
export const ENCRYPTED_KEY_FILENAME = 'hithink-key.enc';

/** 自定义 HTTP 数据源配置键、加密令牌文件与协议常量 */
export const SETTING_CUSTOM_HTTP_PROVIDER = 'custom_http_provider_config';
export const ENCRYPTED_CUSTOM_PROVIDER_TOKEN_FILENAME = 'custom-provider-token.enc';
export const DEFAULT_CUSTOM_PROVIDER_DISPLAY_NAME = '自定义源';
export const MAX_CUSTOM_PROVIDER_DISPLAY_NAME_LENGTH = 24;
export const DEFAULT_CUSTOM_PROVIDER_TIMEOUT_MS = 5000;
export const MIN_CUSTOM_PROVIDER_TIMEOUT_MS = 1000;
export const MAX_CUSTOM_PROVIDER_TIMEOUT_MS = 30000;
export const CUSTOM_PROVIDER_PROTOCOL_VERSION = '1';

/** 本地 SQLite 数据库文件名（存放在 Electron userData 目录） */
export const DATABASE_FILENAME = 'ashare-volpulse.sqlite';

/** 更名前的旧版 userData 目录名与数据库文件名（用于首次启动平滑迁移，防止丢数据） */
export const LEGACY_USER_DATA_DIRNAME = 'a-share-monitor';
export const LEGACY_DATABASE_FILENAME = 'a-share-monitor.sqlite';

/** Windows AppUserModelId（保证开发态与便携版原生 Toast 通知正常弹出） */
export const APP_USER_MODEL_ID = 'com.asharevolpulse.app';
/** 应用中文产品名及 Windows 可执行/开始菜单快捷方式文件名 */
export const APP_PRODUCT_NAME = 'A股能量看板';
export const APP_WINDOWS_EXE_NAME = 'A股能量看板.exe';
export const APP_START_MENU_SHORTCUT_FILENAME = 'A股能量看板.lnk';

/** 桌面外壳持久化设置键（存入 SQLite app_settings） */
export const SETTING_HUD_POSITION = 'shell.hudPosition';
export const SETTING_HUD_SIZE = 'shell.hudSize';
export const SETTING_HUD_OPACITY = 'shell.hudOpacity';
export const SETTING_ALWAYS_ON_TOP = 'shell.alwaysOnTop';
export const SETTING_MUTED = 'shell.muted';
export const SETTING_BOSS_KEY = 'shell.bossKey';
export const SETTING_AUTO_LAUNCH = 'shell.autoLaunch';
export const SETTING_HUD_MODE = 'shell.hudMode';
export const SETTING_UI_ZOOM_FACTOR = 'shell.uiZoomFactor';
export const SETTING_MONITOR_CONFIG = 'monitor.config';
export const SETTING_AUTO_CHECK_UPDATE = 'update.autoCheckOnStartup';

/** 应用自动更新 GitHub Release 配置 */
export const GITHUB_RELEASE_REPO = 'LostMoonkin/ashare-volpulse';
export const GITHUB_LATEST_RELEASE_API_URL = `https://api.github.com/repos/${GITHUB_RELEASE_REPO}/releases/latest`;
export const GITHUB_RELEASES_PAGE_URL = `https://github.com/${GITHUB_RELEASE_REPO}/releases`;
export const CUSTOM_PROVIDER_DOC_URL = `https://github.com/${GITHUB_RELEASE_REPO}/blob/main/docs/CUSTOM_PROVIDER.md`;
export const PLUGIN_GUIDE_DOC_URL = `https://github.com/${GITHUB_RELEASE_REPO}/blob/main/docs/PLUGIN_GUIDE.md`;

/** 单文件 JS 插件系统（v1）协议、路径与运行限额常量 */
export const PLUGIN_API_VERSION = 1;
export const PLUGIN_RULE_KEY_PREFIX = 'PLUGIN:';
export const PLUGINS_DIR_NAME = 'plugins';
export const PLUGIN_DATA_DIR_NAME = 'plugin-data';
export const ENCRYPTED_PLUGIN_SECRETS_FILENAME = 'plugin-secrets.enc';

export const PLUGIN_MAX_FILE_BYTES = 2 * 1024 * 1024;
export const PLUGIN_PREVIEW_TOKEN_TTL_MS = 5 * 60 * 1000;
export const PLUGIN_MAX_CONFIG_FIELDS = 20;
export const PLUGIN_SERIES_LENGTH = 241;

export const PLUGIN_MAX_LINES_PER_SYMBOL = 6;
export const PLUGIN_MAX_PRICE_LINES_PER_SYMBOL = 10;
export const PLUGIN_MAX_MARKERS_PER_SYMBOL = 40;
export const PLUGIN_MAX_BADGES_PER_SYMBOL = 2;
export const PLUGIN_GLOBAL_MAX_LINES_PER_CHART = 12;
export const PLUGIN_GLOBAL_MAX_BADGES_PER_SYMBOL = 3;

export const PLUGIN_SIGNAL_SLIDING_WINDOW_MS = 60_000;
export const PLUGIN_SIGNAL_MAX_PER_WINDOW = 5;
export const PLUGIN_SIGNAL_MAX_PER_DAY = 100;
export const PLUGIN_DEFAULT_COOLDOWN_MINUTES = 5;
export const PLUGIN_MAX_COOLDOWN_MINUTES = 240;
export const PLUGIN_MIN_SCHEDULE_INTERVAL_SEC = 5;

export const PLUGIN_EVAL_SOFT_WARN_MS = 100;
export const PLUGIN_EVAL_BUDGET_MS = 150;
export const PLUGIN_LIVE_FRAME_WATCHDOG_MS = 500;
export const PLUGIN_REPLAY_BATCH_WATCHDOG_MS = 5_000;
export const PLUGIN_VALIDATE_TIMEOUT_MS = 5_000;
export const PLUGIN_MAX_CONSECUTIVE_FAULTS = 3;
export const PLUGIN_MAX_CRASH_RESTARTS = 3;

export const PLUGIN_ALERT_MAX_CONCURRENCY = 3;
export const PLUGIN_ALERT_MAX_QUEUE = 20;
export const PLUGIN_ALERT_TIMEOUT_MS = 10_000;
export const PLUGIN_MAX_LOGS_PER_PLUGIN = 100;
export const UPDATE_CACHE_DIRNAME = 'updates';
export const UPDATE_LAST_ERROR_FILENAME = 'last-update-error.json';
export const UPDATE_SHA256_SUMS_FILENAME = 'SHA256SUMS.txt';
export const DEFAULT_AUTO_CHECK_UPDATE = true;

/** 可选滚动斜率窗口（分钟） */
export const ALLOWED_SLOPE_WINDOWS = [3, 5, 10] as const;

/** 可选能量对比基线模式 */
export const ALLOWED_BASELINE_MODES: readonly BaselineMode[] = ['prev_day', 'avg_5d'] as const;
export const DEFAULT_BASELINE_MODE: BaselineMode = 'prev_day';

/** 桌面外壳默认参数 */
export const DEFAULT_HUD_OPACITY = 0.9;
export const MIN_HUD_OPACITY = 0.3;
export const MAX_HUD_OPACITY = 1.0;
export const DEFAULT_UI_ZOOM_FACTOR = 1.0;
export const MIN_UI_ZOOM_FACTOR = 0.85;
export const MAX_UI_ZOOM_FACTOR = 1.5;
export const UI_ZOOM_STEP = 0.05;
/** 设置页与托盘菜单提供的常用界面缩放快捷档位 */
export const UI_ZOOM_PRESETS = [0.9, 1.0, 1.15, 1.25, 1.4, 1.5] as const;
export const DEFAULT_BOSS_KEY = 'Alt+Shift+A';
export const DEFAULT_HUD_MODE = 'standard' as const;
export const HUD_MINIMAL_WATCHLIST_LIMIT = 3;

/** 将界面缩放因子钳制到 [0.85, 1.50] 并对齐 0.05（5%）步进；非法值回退默认 1.0 */
export function clampUiZoomFactor(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_UI_ZOOM_FACTOR;
  }
  const clamped = Math.max(MIN_UI_ZOOM_FACTOR, Math.min(MAX_UI_ZOOM_FACTOR, value));
  const stepped = Math.round(clamped / UI_ZOOM_STEP) * UI_ZOOM_STEP;
  return Number(Math.max(MIN_UI_ZOOM_FACTOR, Math.min(MAX_UI_ZOOM_FACTOR, stepped)).toFixed(2));
}

/** 按步数增减界面缩放因子（+1 表示放大 5%，-1 表示缩小 5%），结果保持在合法区间内 */
export function stepUiZoomFactor(current: number, deltaSteps: number): number {
  const base = clampUiZoomFactor(current);
  if (typeof deltaSteps !== 'number' || !Number.isFinite(deltaSteps) || deltaSteps === 0) {
    return base;
  }
  return clampUiZoomFactor(base + deltaSteps * UI_ZOOM_STEP);
}

/** 将界面缩放因子格式化为整数百分比（如 1.15 -> 115） */
export function formatUiZoomPct(factor: number): number {
  return Math.round(clampUiZoomFactor(factor) * 100);
}

/** 双态窗口默认尺寸与缩放边界（像素） */
export const HUD_DEFAULT_WIDTH = 400;
export const HUD_DEFAULT_HEIGHT = 456;
export const HUD_MIN_WIDTH = 340;
export const HUD_MIN_HEIGHT = 360;
export const HUD_MAX_WIDTH = 720;
export const HUD_MAX_HEIGHT = 960;
export const HUD_MINIMAL_WIDTH = 320;
export const HUD_MINIMAL_HEIGHT = 212;
export const DETAIL_DEFAULT_WIDTH = 960;
export const DETAIL_DEFAULT_HEIGHT = 640;
export const DETAIL_MIN_WIDTH = 780;
export const DETAIL_MIN_HEIGHT = 520;

/** 开发态模拟测试告警的统一标记前缀（严禁伪装成实盘告警） */
export const SIMULATED_ALERT_PREFIX = '[模拟测试]';

/** 全天历史回放告警的统一标记前缀（不入实盘库、不弹系统通知） */
export const REPLAY_ALERT_PREFIX = '[回放]';

/** 全天回放默认每帧间隔（毫秒），约 29 秒跑完 09:25 → 15:00 全天 */
export const DEFAULT_REPLAY_STEP_MS = 120;

/** 交互式独立复盘回放倍速配置（1x=240ms/帧, 2x=120ms/帧, 4x=60ms/帧, 8x=30ms/帧） */
export const REPLAY_SPEED_MULTIPLIERS = [1, 2, 4, 8] as const;
export type ReplaySpeedMultiplier = (typeof REPLAY_SPEED_MULTIPLIERS)[number];
export const DEFAULT_REPLAY_SPEED: ReplaySpeedMultiplier = 2;
export const REPLAY_BASE_STEP_MS = 240;

/** 比较两份回放监控参数是否完全一致 */
export function areReplayParamsEqual(
  a: ReplayMonitorParams,
  b: ReplayMonitorParams
): boolean {
  return (
    a.baselineMode === b.baselineMode &&
    a.expandThresholdPct === b.expandThresholdPct &&
    a.shrinkThresholdPct === b.shrinkThresholdPct &&
    a.slopeWindow === b.slopeWindow &&
    a.alertsEnabled === b.alertsEnabled &&
    a.surgeSlopeThreshold === b.surgeSlopeThreshold &&
    a.surgeMultipleThreshold === b.surgeMultipleThreshold &&
    a.shrinkSlopeThreshold === b.shrinkSlopeThreshold &&
    a.shrinkMultipleThreshold === b.shrinkMultipleThreshold &&
    a.matchMode === b.matchMode &&
    a.cooldownMinutes === b.cooldownMinutes
  );
}
