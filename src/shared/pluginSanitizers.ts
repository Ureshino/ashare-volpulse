import {
  PLUGIN_API_VERSION,
  PLUGIN_DEFAULT_COOLDOWN_MINUTES,
  PLUGIN_GLOBAL_MAX_BADGES_PER_SYMBOL,
  PLUGIN_GLOBAL_MAX_LINES_PER_CHART,
  PLUGIN_MAX_BADGES_PER_SYMBOL,
  PLUGIN_MAX_CONFIG_FIELDS,
  PLUGIN_MAX_COOLDOWN_MINUTES,
  PLUGIN_MAX_LINES_PER_SYMBOL,
  PLUGIN_MAX_MARKERS_PER_SYMBOL,
  PLUGIN_MAX_PRICE_LINES_PER_SYMBOL,
  PLUGIN_MIN_SCHEDULE_INTERVAL_SEC,
  PLUGIN_SERIES_LENGTH,
} from './constants';
import type {
  PluginAlertSubscription,
  PluginChartMarker,
  PluginConfigField,
  PluginConfigPrimitive,
  PluginConfigSchema,
  PluginConfigValues,
  PluginLineStyle,
  PluginManifestSummary,
  PluginMarkerShape,
  PluginScopeTarget,
  PluginSemanticTone,
  PluginSignalTone,
  SanitizedPluginBadge,
  SanitizedPluginEvaluateResult,
  SanitizedPluginOverlayLine,
  SanitizedPluginOverlayMarker,
  SanitizedPluginPriceLine,
  SanitizedPluginSignal,
  SanitizedPluginSymbolOverlay,
} from './pluginTypes';

const PLUGIN_ID_REGEX = /^(?!.*\.\.)[a-z0-9](?:[a-z0-9._-]{1,62}[a-z0-9])$/;
const FIELD_KEY_REGEX = /^[a-zA-Z0-9_.-]{1,48}$/;
const FORBIDDEN_FIELD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const WINDOWS_RESERVED_DEVICE_NAMES = new Set([
  'con',
  'prn',
  'aux',
  'nul',
  'com1',
  'com2',
  'com3',
  'com4',
  'com5',
  'com6',
  'com7',
  'com8',
  'com9',
  'lpt1',
  'lpt2',
  'lpt3',
  'lpt4',
  'lpt5',
  'lpt6',
  'lpt7',
  'lpt8',
  'lpt9',
]);

const VALID_SCOPES = new Set<PluginScopeTarget>(['market_total', 'indices', 'watchlist']);
const VALID_ALERT_SUBSCRIPTIONS = new Set<PluginAlertSubscription>(['none', 'self', 'all']);
const VALID_SEMANTIC_TONES = new Set<PluginSemanticTone>([
  'up',
  'down',
  'warn',
  'accent',
  'neutral',
]);
const VALID_SIGNAL_TONES = new Set<PluginSignalTone>(['up', 'down', 'neutral']);
const VALID_LINE_STYLES = new Set<PluginLineStyle>(['solid', 'dashed', 'dotted']);
const VALID_MARKER_SHAPES = new Set<PluginMarkerShape>([
  'triangleUp',
  'triangleDown',
  'circle',
  'diamond',
]);

const HEX_COLOR_REGEX = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const RGB_COLOR_REGEX =
  /^rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)$/;
const RGBA_COLOR_REGEX =
  /^rgba\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(0|1|0?\.\d+|1\.0+)\s*\)$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function truncateText(raw: string, maxLen: number): string {
  const trimmed = raw.trim();
  if (trimmed.length <= maxLen) return trimmed;
  return trimmed.slice(0, maxLen);
}

/**
 * 严格校验插件 ID：
 * - 长度 3..64，仅含小写字母、数字、`.`、`_`、`-`
 * - 禁止连续点号 `..`、禁止以符号或点号开头/结尾
 * - 禁止 Windows 设备保留名（含首点前缀如 `con.v1`）
 */
export function validatePluginId(id: unknown): { valid: boolean; reason?: string } {
  if (typeof id !== 'string') {
    return { valid: false, reason: '插件 id 必须为字符串' };
  }
  if (!PLUGIN_ID_REGEX.test(id)) {
    return {
      valid: false,
      reason:
        '插件 id 必须为 3..64 位小写字母/数字/点/下划线/连字符，且不能含连续点号或以符号开头/结尾',
    };
  }
  const firstSegment = id.split('.')[0] ?? id;
  if (WINDOWS_RESERVED_DEVICE_NAMES.has(id) || WINDOWS_RESERVED_DEVICE_NAMES.has(firstSegment)) {
    return {
      valid: false,
      reason: `插件 id 不可使用 Windows 保留设备名：${firstSegment}`,
    };
  }
  return { valid: true };
}

/** 断言插件 ID 合法（非法则抛错，统一收口 IPC、存储与路径拼接入口） */
export function assertValidPluginId(id: unknown): string {
  const res = validatePluginId(id);
  if (!res.valid) {
    throw new Error(res.reason ?? '非法插件 ID');
  }
  return id as string;
}

/** 校验配置/密钥字段名（阻断原型污染与非法字符） */
export function validateFieldKey(key: unknown): { valid: boolean; reason?: string } {
  if (typeof key !== 'string' || !FIELD_KEY_REGEX.test(key) || FORBIDDEN_FIELD_KEYS.has(key)) {
    return { valid: false, reason: `非法字段名：${String(key)}` };
  }
  return { valid: true };
}

/** 断言配置/密钥字段名合法 */
export function assertValidFieldKey(key: unknown): string {
  const res = validateFieldKey(key);
  if (!res.valid) {
    throw new Error(res.reason ?? '非法字段名');
  }
  return key as string;
}

/** 安全解析并按 schema 清洗已持久化的 configJson（无 schema 时保底保留已有键值防清空） */
export function parseAndSanitizeConfigJson(
  configJson: string,
  schema?: PluginConfigSchema | null
): PluginConfigValues {
  try {
    const parsed = JSON.parse(configJson) as unknown;
    if (schema) {
      return sanitizeConfigValues(schema, parsed);
    }
    if (isPlainRecord(parsed)) {
      const globalObj = isPlainRecord(parsed.global) ? { ...parsed.global } : {};
      const perSymbolObj = isPlainRecord(parsed.perSymbol) ? { ...parsed.perSymbol } : {};
      return {
        global: globalObj as Record<string, PluginConfigPrimitive>,
        perSymbol: perSymbolObj as Record<string, Record<string, PluginConfigPrimitive>>,
      };
    }
    return { global: {}, perSymbol: {} };
  } catch {
    return sanitizeConfigValues(schema ?? null, {});
  }
}

/** 严格白名单校验颜色字符串（拒绝 CSS/HTML 注入） */
export function isSafeColor(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (HEX_COLOR_REGEX.test(trimmed)) return true;

  const rgbMatch = RGB_COLOR_REGEX.exec(trimmed);
  if (rgbMatch) {
    return (
      Number(rgbMatch[1]) <= 255 &&
      Number(rgbMatch[2]) <= 255 &&
      Number(rgbMatch[3]) <= 255
    );
  }

  const rgbaMatch = RGBA_COLOR_REGEX.exec(trimmed);
  if (rgbaMatch) {
    const alpha = Number(rgbaMatch[4]);
    return (
      Number(rgbaMatch[1]) <= 255 &&
      Number(rgbaMatch[2]) <= 255 &&
      Number(rgbaMatch[3]) <= 255 &&
      Number.isFinite(alpha) &&
      alpha >= 0 &&
      alpha <= 1
    );
  }

  return false;
}

function sanitizeColor(raw: unknown, fallback: string): string {
  if (isSafeColor(raw)) return raw.trim();
  return fallback;
}

function sanitizeConfigFieldList(
  rawList: unknown,
  allowSecret: boolean
): PluginConfigField[] {
  if (!Array.isArray(rawList)) return [];
  const fields: PluginConfigField[] = [];
  const seenKeys = new Set<string>();

  for (const item of rawList) {
    if (fields.length >= PLUGIN_MAX_CONFIG_FIELDS) break;
    if (!isPlainRecord(item)) continue;
    const key = typeof item.key === 'string' ? item.key.trim() : '';
    if (!key || !FIELD_KEY_REGEX.test(key) || FORBIDDEN_FIELD_KEYS.has(key) || seenKeys.has(key)) {
      continue;
    }
    const label = typeof item.label === 'string' && item.label.trim()
      ? truncateText(item.label, 48)
      : key;
    const description =
      typeof item.description === 'string' && item.description.trim()
        ? truncateText(item.description, 160)
        : undefined;

    switch (item.type) {
      case 'number': {
        const nullable = item.nullable === true;
        const min = typeof item.min === 'number' && Number.isFinite(item.min) ? item.min : undefined;
        const max = typeof item.max === 'number' && Number.isFinite(item.max) ? item.max : undefined;
        const step =
          typeof item.step === 'number' && Number.isFinite(item.step) && item.step > 0
            ? item.step
            : undefined;
        let def: number | null;
        if (item.default === null && nullable) {
          def = null;
        } else if (typeof item.default === 'number' && Number.isFinite(item.default)) {
          def = item.default;
        } else {
          def = nullable ? null : (min ?? 0);
        }
        if (def !== null) {
          if (min !== undefined && def < min) def = min;
          if (max !== undefined && def > max) def = max;
        }
        fields.push({
          key,
          label,
          ...(description ? { description } : {}),
          type: 'number',
          default: def,
          ...(min !== undefined ? { min } : {}),
          ...(max !== undefined ? { max } : {}),
          ...(step !== undefined ? { step } : {}),
          ...(nullable ? { nullable: true } : {}),
        });
        seenKeys.add(key);
        break;
      }
      case 'boolean': {
        fields.push({
          key,
          label,
          ...(description ? { description } : {}),
          type: 'boolean',
          default: Boolean(item.default),
        });
        seenKeys.add(key);
        break;
      }
      case 'string': {
        const maxLength =
          typeof item.maxLength === 'number' &&
          Number.isInteger(item.maxLength) &&
          item.maxLength > 0
            ? Math.min(item.maxLength, 1000)
            : undefined;
        const rawDef = typeof item.default === 'string' ? item.default : '';
        const def = maxLength !== undefined ? rawDef.slice(0, maxLength) : rawDef;
        const placeholder =
          typeof item.placeholder === 'string' && item.placeholder.trim()
            ? truncateText(item.placeholder, 80)
            : undefined;
        fields.push({
          key,
          label,
          ...(description ? { description } : {}),
          type: 'string',
          default: def,
          ...(placeholder ? { placeholder } : {}),
          ...(maxLength !== undefined ? { maxLength } : {}),
        });
        seenKeys.add(key);
        break;
      }
      case 'select': {
        if (!Array.isArray(item.options) || item.options.length === 0) continue;
        const options: Array<{ value: string; label: string }> = [];
        const seenOpt = new Set<string>();
        for (const opt of item.options) {
          if (!isPlainRecord(opt) || typeof opt.value !== 'string') continue;
          const val = opt.value;
          if (seenOpt.has(val)) continue;
          seenOpt.add(val);
          options.push({
            value: val,
            label:
              typeof opt.label === 'string' && opt.label.trim()
                ? truncateText(opt.label, 48)
                : val,
          });
        }
        if (options.length === 0) continue;
        const def =
          typeof item.default === 'string' && seenOpt.has(item.default)
            ? item.default
            : options[0].value;
        fields.push({
          key,
          label,
          ...(description ? { description } : {}),
          type: 'select',
          default: def,
          options,
        });
        seenKeys.add(key);
        break;
      }
      case 'secret': {
        if (!allowSecret) continue;
        const placeholder =
          typeof item.placeholder === 'string' && item.placeholder.trim()
            ? truncateText(item.placeholder, 80)
            : undefined;
        fields.push({
          key,
          label,
          ...(description ? { description } : {}),
          type: 'secret',
          default: '',
          ...(placeholder ? { placeholder } : {}),
        });
        seenKeys.add(key);
        break;
      }
      default:
        break;
    }
  }

  return fields;
}

/** 清洗声明式配置 Schema（secret 仅允许在 global 中声明，且永不落非敏感配置表） */
export function sanitizeConfigSchema(raw: unknown): PluginConfigSchema | null {
  if (!isPlainRecord(raw)) return null;
  const globalFields = sanitizeConfigFieldList(raw.global, true);
  const perSymbolFields = sanitizeConfigFieldList(raw.perSymbol, false);
  if (globalFields.length === 0 && perSymbolFields.length === 0) {
    return null;
  }
  return {
    ...(globalFields.length > 0 ? { global: globalFields } : {}),
    ...(perSymbolFields.length > 0 ? { perSymbol: perSymbolFields } : {}),
  };
}

/** 提取 Schema 中声明的所有 secret 字段 key */
export function extractSecretFieldKeys(schema: PluginConfigSchema | null | undefined): string[] {
  if (!schema?.global) return [];
  return schema.global
    .filter((f): f is Extract<PluginConfigField, { type: 'secret' }> => f.type === 'secret')
    .map((f) => f.key);
}

function sanitizeFieldValue(
  field: Exclude<PluginConfigField, { type: 'secret' }>,
  rawValue: unknown
): PluginConfigPrimitive {
  switch (field.type) {
    case 'number': {
      if (rawValue === null || rawValue === undefined || rawValue === '') {
        if (field.nullable) return null;
        return field.default;
      }
      const num = typeof rawValue === 'number' ? rawValue : Number(rawValue);
      if (!Number.isFinite(num)) {
        return field.default;
      }
      let clamped = num;
      if (field.min !== undefined && clamped < field.min) clamped = field.min;
      if (field.max !== undefined && clamped > field.max) clamped = field.max;
      return clamped;
    }
    case 'boolean': {
      if (typeof rawValue === 'boolean') return rawValue;
      return field.default;
    }
    case 'string': {
      if (typeof rawValue !== 'string') return field.default;
      return field.maxLength !== undefined ? rawValue.slice(0, field.maxLength) : rawValue;
    }
    case 'select': {
      if (typeof rawValue === 'string' && field.options.some((o) => o.value === rawValue)) {
        return rawValue;
      }
      return field.default;
    }
  }
}

/** 清洗并合并默认值后的非敏感配置（彻底剥离所有 secret 字段） */
export function sanitizeConfigValues(
  schema: PluginConfigSchema | null | undefined,
  rawValues: unknown
): PluginConfigValues {
  const rawObj = isPlainRecord(rawValues) ? rawValues : {};
  const rawGlobal = isPlainRecord(rawObj.global) ? rawObj.global : {};
  const rawPerSymbol = isPlainRecord(rawObj.perSymbol) ? rawObj.perSymbol : {};

  const globalResult: Record<string, PluginConfigPrimitive> = {};
  if (schema?.global) {
    for (const field of schema.global) {
      if (field.type === 'secret') continue;
      globalResult[field.key] = sanitizeFieldValue(field, rawGlobal[field.key]);
    }
  }

  const perSymbolResult: Record<string, Record<string, PluginConfigPrimitive>> = {};
  if (schema?.perSymbol && schema.perSymbol.length > 0) {
    const nonSecretFields = schema.perSymbol.filter(
      (f): f is Exclude<PluginConfigField, { type: 'secret' }> => f.type !== 'secret'
    );
    for (const [rawSym, rawSymValues] of Object.entries(rawPerSymbol)) {
      const symbol = rawSym.trim().toUpperCase();
      if (!symbol || FORBIDDEN_FIELD_KEYS.has(symbol) || !isPlainRecord(rawSymValues)) continue;
      const symEntry: Record<string, PluginConfigPrimitive> = {};
      for (const field of nonSecretFields) {
        symEntry[field.key] = sanitizeFieldValue(field, rawSymValues[field.key]);
      }
      perSymbolResult[symbol] = symEntry;
    }
  }

  return {
    global: globalResult,
    perSymbol: perSymbolResult,
  };
}

/** 校验插件默认导出对象并返回规范化 Manifest 摘要 */
export function validatePluginManifest(raw: unknown):
  | { ok: true; manifest: PluginManifestSummary }
  | { ok: false; error: string } {
  if (!isPlainRecord(raw)) {
    return { ok: false, error: '插件默认导出必须为非空对象' };
  }

  if (raw.apiVersion !== PLUGIN_API_VERSION) {
    return {
      ok: false,
      error: `不支持的 apiVersion：期望 ${PLUGIN_API_VERSION}，收到 ${String(raw.apiVersion)}`,
    };
  }

  const idCheck = validatePluginId(raw.id);
  if (!idCheck.valid) {
    return { ok: false, error: idCheck.reason ?? '插件 id 非法' };
  }
  const id = raw.id as string;

  if (typeof raw.name !== 'string' || !raw.name.trim()) {
    return { ok: false, error: '插件 name 必须为非空字符串' };
  }
  const name = truncateText(raw.name, 32);

  if (typeof raw.version !== 'string' || !raw.version.trim()) {
    return { ok: false, error: '插件 version 必须为非空字符串' };
  }
  const version = truncateText(raw.version, 24);

  if (typeof raw.description !== 'string' || !raw.description.trim()) {
    return { ok: false, error: '插件 description 必须为非空字符串' };
  }
  const description = truncateText(raw.description, 240);

  let author: string | null = null;
  if (raw.author !== undefined && raw.author !== null) {
    if (typeof raw.author !== 'string') {
      return { ok: false, error: '插件 author 必须为字符串' };
    }
    author = raw.author.trim() ? truncateText(raw.author, 48) : null;
  }

  let scope: PluginScopeTarget[] = ['watchlist'];
  if (raw.scope !== undefined) {
    if (!Array.isArray(raw.scope)) {
      return { ok: false, error: '插件 scope 必须为数组' };
    }
    const filtered = raw.scope.filter(
      (item): item is PluginScopeTarget =>
        typeof item === 'string' && VALID_SCOPES.has(item as PluginScopeTarget)
    );
    scope = filtered.length > 0 ? Array.from(new Set(filtered)) : ['watchlist'];
  }

  if (raw.supportsReplay !== undefined && typeof raw.supportsReplay !== 'boolean') {
    return { ok: false, error: '插件 supportsReplay 必须为布尔值' };
  }
  const supportsReplay = raw.supportsReplay ?? true;

  let subscribeAlerts: PluginAlertSubscription = 'none';
  if (raw.subscribeAlerts !== undefined) {
    if (
      typeof raw.subscribeAlerts !== 'string' ||
      !VALID_ALERT_SUBSCRIPTIONS.has(raw.subscribeAlerts as PluginAlertSubscription)
    ) {
      return { ok: false, error: "插件 subscribeAlerts 必须为 'none' | 'self' | 'all'" };
    }
    subscribeAlerts = raw.subscribeAlerts as PluginAlertSubscription;
  }

  if (raw.allowAuctionSignals !== undefined && typeof raw.allowAuctionSignals !== 'boolean') {
    return { ok: false, error: '插件 allowAuctionSignals 必须为布尔值' };
  }
  const allowAuctionSignals = raw.allowAuctionSignals ?? false;

  let scheduleIntervalSec: number | null = null;
  if (raw.scheduleIntervalSec !== undefined && raw.scheduleIntervalSec !== null) {
    if (
      typeof raw.scheduleIntervalSec !== 'number' ||
      !Number.isFinite(raw.scheduleIntervalSec) ||
      raw.scheduleIntervalSec < PLUGIN_MIN_SCHEDULE_INTERVAL_SEC
    ) {
      return {
        ok: false,
        error: `插件 scheduleIntervalSec 必须为不小于 ${PLUGIN_MIN_SCHEDULE_INTERVAL_SEC} 的有限数字`,
      };
    }
    scheduleIntervalSec = Math.floor(raw.scheduleIntervalSec);
  }

  const hookNames = [
    'onInit',
    'onDayStart',
    'onConfigChange',
    'onSchedule',
    'evaluate',
    'onAlert',
    'onDispose',
  ] as const;

  for (const hookName of hookNames) {
    const fn = raw[hookName];
    if (fn !== undefined && typeof fn !== 'function') {
      return { ok: false, error: `插件钩子 ${hookName} 必须为函数` };
    }
  }

  const configSchema = sanitizeConfigSchema(raw.configSchema);

  return {
    ok: true,
    manifest: {
      apiVersion: 1,
      id,
      name,
      version,
      description,
      author,
      scope,
      supportsReplay,
      subscribeAlerts,
      allowAuctionSignals,
      scheduleIntervalSec,
      configSchema,
      hooks: {
        onInit: typeof raw.onInit === 'function',
        onDayStart: typeof raw.onDayStart === 'function',
        onConfigChange: typeof raw.onConfigChange === 'function',
        onSchedule: typeof raw.onSchedule === 'function',
        evaluate: typeof raw.evaluate === 'function',
        onAlert: typeof raw.onAlert === 'function',
        onDispose: typeof raw.onDispose === 'function',
      },
    },
  };
}

function sanitizeChartMarker(raw: unknown): PluginChartMarker | null {
  if (!isPlainRecord(raw)) return null;
  if (typeof raw.label !== 'string' || !raw.label.trim()) return null;
  const label = truncateText(raw.label, 6);
  const shape =
    typeof raw.shape === 'string' && VALID_MARKER_SHAPES.has(raw.shape as PluginMarkerShape)
      ? (raw.shape as PluginMarkerShape)
      : undefined;
  const color = isSafeColor(raw.color) ? raw.color.trim() : undefined;
  const price =
    typeof raw.price === 'number' && Number.isFinite(raw.price) && raw.price > 0
      ? raw.price
      : undefined;
  return {
    label,
    ...(shape ? { shape } : {}),
    ...(color ? { color } : {}),
    ...(price !== undefined ? { price } : {}),
  };
}

function normalizeSeriesData(rawData: unknown): Array<number | null> {
  const result = new Array<number | null>(PLUGIN_SERIES_LENGTH).fill(null);
  if (!Array.isArray(rawData)) return result;
  const len = Math.min(rawData.length, PLUGIN_SERIES_LENGTH);
  for (let i = 0; i < len; i++) {
    const val = rawData[i];
    if (typeof val === 'number' && Number.isFinite(val)) {
      result[i] = val;
    } else {
      // 严禁对缺失值补零
      result[i] = null;
    }
  }
  return result;
}

/** 清洗单插件单帧 evaluate(ctx) 返回值（执行全部单插件限额与合法性守卫） */
export function sanitizeEvaluateResult(
  pluginId: string,
  pluginName: string,
  raw: unknown,
  allowedSymbols?: ReadonlySet<string>
): SanitizedPluginEvaluateResult {
  const signals: SanitizedPluginSignal[] = [];
  const overlays: Record<string, SanitizedPluginSymbolOverlay> = {};
  const badges: Record<string, SanitizedPluginBadge[]> = {};
  const warnings: string[] = [];

  if (!isPlainRecord(raw)) {
    return { signals, overlays, badges, warnings };
  }

  // 1. signals
  if (Array.isArray(raw.signals)) {
    for (const item of raw.signals) {
      if (!isPlainRecord(item)) continue;
      const symbol = typeof item.symbol === 'string' ? item.symbol.trim().toUpperCase() : '';
      if (!symbol) continue;
      if (allowedSymbols && !allowedSymbols.has(symbol)) continue;

      const signalKey =
        typeof item.signalKey === 'string' ? truncateText(item.signalKey, 80) : '';
      const message = typeof item.message === 'string' ? truncateText(item.message, 240) : '';
      if (!signalKey || !message) continue;

      const tone: PluginSignalTone =
        typeof item.tone === 'string' && VALID_SIGNAL_TONES.has(item.tone as PluginSignalTone)
          ? (item.tone as PluginSignalTone)
          : 'neutral';
      const tag =
        typeof item.tag === 'string' && item.tag.trim()
          ? truncateText(item.tag, 12)
          : truncateText(pluginName, 12);

      let cooldownMinutes = PLUGIN_DEFAULT_COOLDOWN_MINUTES;
      if (typeof item.cooldownMinutes === 'number' && Number.isFinite(item.cooldownMinutes)) {
        cooldownMinutes = Math.max(0, Math.min(PLUGIN_MAX_COOLDOWN_MINUTES, item.cooldownMinutes));
      }

      signals.push({
        pluginId,
        pluginName,
        symbol,
        signalKey,
        tone,
        tag,
        message,
        cooldownMinutes,
        oncePerDay: item.oncePerDay === true,
        chartMarker: sanitizeChartMarker(item.chartMarker),
      });
    }
  }

  // 2. overlays
  if (isPlainRecord(raw.overlays)) {
    for (const [rawSym, rawOverlay] of Object.entries(raw.overlays)) {
      const symbol = rawSym.trim().toUpperCase();
      if (!symbol || FORBIDDEN_FIELD_KEYS.has(symbol) || !isPlainRecord(rawOverlay)) continue;
      if (allowedSymbols && !allowedSymbols.has(symbol)) continue;

      const lines: SanitizedPluginOverlayLine[] = [];
      if (Array.isArray(rawOverlay.lines)) {
        if (rawOverlay.lines.length > PLUGIN_MAX_LINES_PER_SYMBOL) {
          warnings.push(
            `插件 ${pluginId} 在 ${symbol} 输出了 ${rawOverlay.lines.length} 条折线，已按单插件上限 ${PLUGIN_MAX_LINES_PER_SYMBOL} 条截断`
          );
        }
        const seenLineIds = new Set<string>();
        for (const item of rawOverlay.lines) {
          if (lines.length >= PLUGIN_MAX_LINES_PER_SYMBOL) break;
          if (!isPlainRecord(item)) continue;
          const lineId = typeof item.id === 'string' ? truncateText(item.id, 48) : '';
          const name = typeof item.name === 'string' ? truncateText(item.name, 16) : '';
          if (!lineId || !name || seenLineIds.has(lineId)) continue;
          seenLineIds.add(lineId);

          const axis = item.axis === 'marginal' ? 'marginal' : 'price';
          const color = sanitizeColor(item.color, '#58a6ff');
          const rawWidth = typeof item.width === 'number' && Number.isFinite(item.width) ? item.width : 1.2;
          const width = Math.max(0.5, Math.min(4, rawWidth));
          const style: PluginLineStyle =
            typeof item.style === 'string' && VALID_LINE_STYLES.has(item.style as PluginLineStyle)
              ? (item.style as PluginLineStyle)
              : 'solid';

          lines.push({
            pluginId,
            pluginName,
            id: lineId,
            seriesKey: `plugin:${pluginId}:${lineId}`,
            name,
            axis,
            color,
            width,
            style,
            data: normalizeSeriesData(item.data),
            repaintable: item.repaintable === true,
          });
        }
      }

      const priceLines: SanitizedPluginPriceLine[] = [];
      if (Array.isArray(rawOverlay.priceLines)) {
        if (rawOverlay.priceLines.length > PLUGIN_MAX_PRICE_LINES_PER_SYMBOL) {
          warnings.push(
            `插件 ${pluginId} 在 ${symbol} 输出了 ${rawOverlay.priceLines.length} 条参考线，已按上限 ${PLUGIN_MAX_PRICE_LINES_PER_SYMBOL} 条截断`
          );
        }
        const seenPriceLineIds = new Set<string>();
        for (const item of rawOverlay.priceLines) {
          if (priceLines.length >= PLUGIN_MAX_PRICE_LINES_PER_SYMBOL) break;
          if (!isPlainRecord(item)) continue;
          const id = typeof item.id === 'string' ? truncateText(item.id, 48) : '';
          const label = typeof item.label === 'string' ? truncateText(item.label, 20) : '';
          if (!id || !label || seenPriceLineIds.has(id)) continue;
          if (typeof item.value !== 'number' || !Number.isFinite(item.value)) continue;
          seenPriceLineIds.add(id);

          const axis = item.axis === 'marginal' ? 'marginal' : 'price';
          const color = sanitizeColor(item.color, '#58a6ff');
          const style: PluginLineStyle =
            typeof item.style === 'string' && VALID_LINE_STYLES.has(item.style as PluginLineStyle)
              ? (item.style as PluginLineStyle)
              : 'dashed';

          priceLines.push({
            pluginId,
            pluginName,
            id,
            label,
            value: item.value,
            axis,
            color,
            style,
          });
        }
      }

      const markers: SanitizedPluginOverlayMarker[] = [];
      if (Array.isArray(rawOverlay.markers)) {
        if (rawOverlay.markers.length > PLUGIN_MAX_MARKERS_PER_SYMBOL) {
          warnings.push(
            `插件 ${pluginId} 在 ${symbol} 输出了 ${rawOverlay.markers.length} 个标注，已按上限 ${PLUGIN_MAX_MARKERS_PER_SYMBOL} 个截断`
          );
        }
        for (let idx = 0; idx < rawOverlay.markers.length; idx++) {
          if (markers.length >= PLUGIN_MAX_MARKERS_PER_SYMBOL) break;
          const item = rawOverlay.markers[idx];
          if (!isPlainRecord(item)) continue;

          let slotIndex: number | null = null;
          if (
            typeof item.slotIndex === 'number' &&
            Number.isInteger(item.slotIndex) &&
            item.slotIndex >= 0 &&
            item.slotIndex < PLUGIN_SERIES_LENGTH
          ) {
            slotIndex = item.slotIndex;
          } else if (
            typeof item.minuteIndex === 'number' &&
            Number.isInteger(item.minuteIndex) &&
            item.minuteIndex >= 0 &&
            item.minuteIndex <= 239
          ) {
            slotIndex = item.minuteIndex + 1;
          }
          if (slotIndex === null) continue;

          const label = typeof item.label === 'string' ? truncateText(item.label, 8) : '';
          if (!label) continue;
          const id =
            typeof item.id === 'string' && item.id.trim()
              ? truncateText(item.id, 48)
              : `m_${slotIndex}_${idx}`;
          const axis = item.axis === 'marginal' ? 'marginal' : 'price';
          const value =
            typeof item.value === 'number' && Number.isFinite(item.value) ? item.value : null;
          const detail =
            typeof item.detail === 'string' && item.detail.trim()
              ? truncateText(item.detail, 160)
              : null;
          const shape: PluginMarkerShape =
            typeof item.shape === 'string' &&
            VALID_MARKER_SHAPES.has(item.shape as PluginMarkerShape)
              ? (item.shape as PluginMarkerShape)
              : 'circle';
          const color = sanitizeColor(item.color, '#58a6ff');

          markers.push({
            pluginId,
            pluginName,
            id,
            slotIndex,
            axis,
            value,
            label,
            detail,
            shape,
            color,
          });
        }
      }

      if (lines.length > 0 || priceLines.length > 0 || markers.length > 0) {
        overlays[symbol] = { lines, priceLines, markers };
      }
    }
  }

  // 3. badges
  if (isPlainRecord(raw.badges)) {
    for (const [rawSym, rawBadgeList] of Object.entries(raw.badges)) {
      const symbol = rawSym.trim().toUpperCase();
      if (!symbol || FORBIDDEN_FIELD_KEYS.has(symbol) || !Array.isArray(rawBadgeList)) continue;
      if (allowedSymbols && !allowedSymbols.has(symbol)) continue;

      if (rawBadgeList.length > PLUGIN_MAX_BADGES_PER_SYMBOL) {
        warnings.push(
          `插件 ${pluginId} 在 ${symbol} 输出了 ${rawBadgeList.length} 个胶囊，已按单插件上限 ${PLUGIN_MAX_BADGES_PER_SYMBOL} 个截断`
        );
      }

      const sanitizedList: SanitizedPluginBadge[] = [];
      for (const item of rawBadgeList) {
        if (sanitizedList.length >= PLUGIN_MAX_BADGES_PER_SYMBOL) break;
        if (!isPlainRecord(item)) continue;
        const text = typeof item.text === 'string' ? truncateText(item.text, 10) : '';
        if (!text) continue;
        const tone: PluginSemanticTone =
          typeof item.tone === 'string' && VALID_SEMANTIC_TONES.has(item.tone as PluginSemanticTone)
            ? (item.tone as PluginSemanticTone)
            : 'neutral';
        const tooltip =
          typeof item.tooltip === 'string' && item.tooltip.trim()
            ? truncateText(item.tooltip, 120)
            : null;
        sanitizedList.push({
          pluginId,
          pluginName,
          text,
          tone,
          tooltip,
        });
      }

      if (sanitizedList.length > 0) {
        badges[symbol] = sanitizedList;
      }
    }
  }

  return { signals, overlays, badges, warnings };
}

/**
 * 合并多插件叠加层，严格执行跨插件单图折线总数硬上限（12 条）
 */
export function mergePluginOverlays(
  orderedOverlays: ReadonlyArray<Record<string, SanitizedPluginSymbolOverlay>>
): {
  bySymbol: Record<string, SanitizedPluginSymbolOverlay>;
  warnings: string[];
} {
  const bySymbol: Record<string, SanitizedPluginSymbolOverlay> = {};
  const warnings: string[] = [];

  for (const perPlugin of orderedOverlays) {
    for (const [symbol, overlay] of Object.entries(perPlugin)) {
      let bucket = bySymbol[symbol];
      if (!bucket) {
        bucket = { lines: [], priceLines: [], markers: [] };
        bySymbol[symbol] = bucket;
      }

      const remainingLineSlots = Math.max(0, PLUGIN_GLOBAL_MAX_LINES_PER_CHART - bucket.lines.length);
      if (overlay.lines.length > remainingLineSlots) {
        warnings.push(
          `${symbol} 跨插件叠加折线超过全局上限 ${PLUGIN_GLOBAL_MAX_LINES_PER_CHART} 条，已按插件启用顺序截断`
        );
      }
      if (remainingLineSlots > 0 && overlay.lines.length > 0) {
        bucket.lines.push(...overlay.lines.slice(0, remainingLineSlots));
      }

      if (overlay.priceLines.length > 0) {
        bucket.priceLines.push(...overlay.priceLines);
      }
      if (overlay.markers.length > 0) {
        bucket.markers.push(...overlay.markers);
      }
    }
  }

  return { bySymbol, warnings };
}

/**
 * 合并多插件胶囊，严格执行跨插件单标的 HUD 胶囊总数硬上限（3 个）
 */
export function mergePluginBadges(
  orderedBadges: ReadonlyArray<Record<string, SanitizedPluginBadge[]>>
): {
  bySymbol: Record<string, SanitizedPluginBadge[]>;
  warnings: string[];
} {
  const bySymbol: Record<string, SanitizedPluginBadge[]> = {};
  const warnings: string[] = [];

  for (const perPlugin of orderedBadges) {
    for (const [symbol, list] of Object.entries(perPlugin)) {
      let bucket = bySymbol[symbol];
      if (!bucket) {
        bucket = [];
        bySymbol[symbol] = bucket;
      }
      const remaining = Math.max(0, PLUGIN_GLOBAL_MAX_BADGES_PER_SYMBOL - bucket.length);
      if (list.length > remaining) {
        warnings.push(
          `${symbol} 跨插件状态胶囊超过全局上限 ${PLUGIN_GLOBAL_MAX_BADGES_PER_SYMBOL} 个，已按插件启用顺序截断`
        );
      }
      if (remaining > 0 && list.length > 0) {
        bucket.push(...list.slice(0, remaining));
      }
    }
  }

  return { bySymbol, warnings };
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 日志与错误文本脱敏：单趟正则将所有已配置的非空密钥明文替换为 `[REDACTED]`
 * （按长度降序构造交替分支，单趟替换避免短密钥（如 "ED"）二次切碎已生成的 `[REDACTED]`）。
 */
export function redactSecretValues(
  text: string,
  secrets: Readonly<Record<string, string | null>> | readonly string[]
): string {
  if (!text) return text;
  const rawValues = Array.isArray(secrets) ? secrets : Object.values(secrets);
  const nonEmpty = Array.from(
    new Set(
      rawValues
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        .map((v) => v.trim())
    )
  ).sort((a, b) => b.length - a.length);

  if (nonEmpty.length === 0) return text;

  const pattern = new RegExp(nonEmpty.map(escapeRegExp).join('|'), 'g');
  return text.replace(pattern, '[REDACTED]');
}

/** 深冻结对象与数组（用于向各插件传递隔离只读 DTO，防止插件间无意串改） */
export function deepFreeze<T>(value: T, visited = new WeakSet<object>()): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  const obj = value as unknown as object;
  if (visited.has(obj)) {
    return value;
  }
  visited.add(obj);

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      deepFreeze(value[i], visited);
    }
  } else {
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key], visited);
    }
  }

  return Object.freeze(value);
}
