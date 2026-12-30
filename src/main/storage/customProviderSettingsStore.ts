import type { CybScopeGroup } from '../../core/baselineEngine';
import {
  DEFAULT_CUSTOM_PROVIDER_DISPLAY_NAME,
  DEFAULT_CUSTOM_PROVIDER_TIMEOUT_MS,
  MAX_CUSTOM_PROVIDER_DISPLAY_NAME_LENGTH,
  MAX_CUSTOM_PROVIDER_TIMEOUT_MS,
  MIN_CUSTOM_PROVIDER_TIMEOUT_MS,
  SETTING_CUSTOM_HTTP_PROVIDER,
} from '../../shared/constants';
import type {
  CustomHttpProviderConfig,
  CustomProviderCapabilities,
} from '../../shared/types';
import type { AppDatabase } from './database';

export const DEFAULT_CUSTOM_HTTP_PROVIDER_CONFIG: CustomHttpProviderConfig = {
  enabled: false,
  displayName: DEFAULT_CUSTOM_PROVIDER_DISPLAY_NAME,
  baseUrl: '',
  timeoutMs: DEFAULT_CUSTOM_PROVIDER_TIMEOUT_MS,
  capabilities: {
    snapshots: true,
    intraday: true,
    calendar: true,
    search: false,
  },
  cybScopeGroup: 'custom',
};

export interface NormalizedBaseUrlResult {
  url: string;
  valid: boolean;
  error: string | null;
}

/**
 * 校验并规范化自定义 HTTP 数据源 Base URL：
 * - 允许空串（表示尚未配置）；
 * - 仅允许 http:// 或 https:// 协议；
 * - 拒绝在 URL 中内嵌 username:password，防止凭据泄漏；
 * - 自动去除末尾连续斜杠（保留 path 前缀）。
 */
export function normalizeCustomProviderBaseUrl(raw: unknown): NormalizedBaseUrlResult {
  if (typeof raw !== 'string') {
    return { url: '', valid: false, error: '服务地址必须是字符串' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { url: '', valid: true, error: null };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { url: trimmed, valid: false, error: '服务地址格式无效，请输入完整的 http:// 或 https:// URL' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { url: trimmed, valid: false, error: '服务地址仅支持 http:// 或 https:// 协议' };
  }

  if (parsed.username || parsed.password) {
    return { url: '', valid: false, error: '严禁在服务地址中嵌入账号密码，请改用 Bearer 认证令牌' };
  }

  if (parsed.search || parsed.hash) {
    return { url: '', valid: false, error: '服务地址不应包含查询参数或锚点（? / #）' };
  }

  // 去掉末尾连续 "/"，同时保留路径前缀（如 http://127.0.0.1:18080/bridge）
  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  const url = `${parsed.origin}${normalizedPath}`;
  return { url, valid: true, error: null };
}

function normalizeDisplayName(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (!trimmed) return DEFAULT_CUSTOM_PROVIDER_DISPLAY_NAME;
  return trimmed.slice(0, MAX_CUSTOM_PROVIDER_DISPLAY_NAME_LENGTH);
}

function normalizeTimeoutMs(raw: unknown, fallback: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  return Math.round(
    Math.max(MIN_CUSTOM_PROVIDER_TIMEOUT_MS, Math.min(MAX_CUSTOM_PROVIDER_TIMEOUT_MS, raw))
  );
}

function normalizeCapabilities(
  raw: Partial<CustomProviderCapabilities> | null | undefined,
  base: CustomProviderCapabilities
): CustomProviderCapabilities {
  const src = raw ?? {};
  return {
    snapshots: typeof src.snapshots === 'boolean' ? src.snapshots : base.snapshots,
    intraday: typeof src.intraday === 'boolean' ? src.intraday : base.intraday,
    calendar: typeof src.calendar === 'boolean' ? src.calendar : base.calendar,
    search: typeof src.search === 'boolean' ? src.search : base.search,
  };
}

function normalizeCybScopeGroup(raw: unknown, fallback: CybScopeGroup): CybScopeGroup {
  if (raw === 'custom' || raw === 'tx_sina' || raw === 'em_hithink') {
    return raw;
  }
  return fallback;
}

export function hasAnyCustomProviderCapability(caps: CustomProviderCapabilities): boolean {
  return caps.snapshots || caps.intraday || caps.calendar || caps.search;
}

/**
 * 保存前严格校验自定义 HTTP 数据源配置。
 * 返回中文错误提示，通过时返回 null。
 */
export function validateCustomHttpProviderConfigForSave(
  config: CustomHttpProviderConfig
): string | null {
  const urlCheck = normalizeCustomProviderBaseUrl(config.baseUrl);
  if (!urlCheck.valid) {
    return urlCheck.error;
  }
  if (config.enabled) {
    if (!urlCheck.url) {
      return '启用自定义 HTTP 数据源前，请先填写有效的服务地址（Base URL）';
    }
    if (!hasAnyCustomProviderCapability(config.capabilities)) {
      return '启用自定义 HTTP 数据源时，请至少勾选一项能力（快照 / 分时 / 交易日历 / 搜索）';
    }
  }
  return null;
}

/** 校验并规范化配置对象（读取历史数据或合并局部更新时使用） */
export function sanitizeCustomHttpProviderConfig(
  raw: Partial<CustomHttpProviderConfig> | null | undefined,
  base: CustomHttpProviderConfig = DEFAULT_CUSTOM_HTTP_PROVIDER_CONFIG
): CustomHttpProviderConfig {
  const src = raw ?? {};
  const urlCheck = src.baseUrl === undefined
    ? normalizeCustomProviderBaseUrl(base.baseUrl)
    : normalizeCustomProviderBaseUrl(src.baseUrl);
  const safeBaseUrl = urlCheck.valid ? urlCheck.url : '';
  const capabilities = normalizeCapabilities(src.capabilities, base.capabilities);
  const requestedEnabled = typeof src.enabled === 'boolean' ? src.enabled : base.enabled;
  const enabled = requestedEnabled && Boolean(safeBaseUrl) && hasAnyCustomProviderCapability(capabilities);

  return {
    enabled,
    displayName: normalizeDisplayName(src.displayName, base.displayName),
    baseUrl: safeBaseUrl,
    timeoutMs: normalizeTimeoutMs(src.timeoutMs, base.timeoutMs),
    capabilities,
    cybScopeGroup: normalizeCybScopeGroup(src.cybScopeGroup, base.cybScopeGroup),
  };
}

/**
 * 自定义 HTTP 数据源配置持久化仓库（存入 SQLite app_settings 表，绝不含认证令牌）。
 */
export class CustomProviderSettingsStore {
  private readonly db: AppDatabase;

  constructor(db: AppDatabase) {
    this.db = db;
  }

  load(): CustomHttpProviderConfig {
    const stored = this.db.getSetting<Partial<CustomHttpProviderConfig>>(
      SETTING_CUSTOM_HTTP_PROVIDER
    );
    return sanitizeCustomHttpProviderConfig(stored, DEFAULT_CUSTOM_HTTP_PROVIDER_CONFIG);
  }

  update(patch: Partial<CustomHttpProviderConfig>): CustomHttpProviderConfig {
    const current = this.load();
    const rawBaseUrl = patch.baseUrl !== undefined ? patch.baseUrl : current.baseUrl;
    const urlCheck = normalizeCustomProviderBaseUrl(rawBaseUrl);
    if (!urlCheck.valid) {
      throw new Error(urlCheck.error ?? '服务地址无效');
    }

    const candidate: CustomHttpProviderConfig = {
      enabled: typeof patch.enabled === 'boolean' ? patch.enabled : current.enabled,
      displayName: normalizeDisplayName(patch.displayName, current.displayName),
      baseUrl: urlCheck.url,
      timeoutMs: normalizeTimeoutMs(patch.timeoutMs, current.timeoutMs),
      capabilities: normalizeCapabilities(patch.capabilities, current.capabilities),
      cybScopeGroup: normalizeCybScopeGroup(patch.cybScopeGroup, current.cybScopeGroup),
    };

    const validationError = validateCustomHttpProviderConfigForSave(candidate);
    if (validationError) {
      throw new Error(validationError);
    }

    this.db.setSetting(SETTING_CUSTOM_HTTP_PROVIDER, candidate);
    return candidate;
  }
}
