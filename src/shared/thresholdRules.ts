import {
  MANAGED_DISPLAY_INDEX_SYMBOLS,
  MAX_MARKET_MILESTONES,
  MAX_THRESHOLD_AMOUNT_YI,
  MAX_THRESHOLD_CHANGE_PCT,
  MAX_THRESHOLD_PRICE,
  MAX_THRESHOLD_PRICE_DECIMALS,
  type ManagedDisplayIndexSymbol,
} from './constants';
import type {
  ManagedIndexThresholdMap,
  ManagedIndexThresholdRule,
  MarketThresholdRules,
  SymbolThresholdRules,
} from './types';

const MANAGED_DISPLAY_INDEX_SET = new Set<string>(MANAGED_DISPLAY_INDEX_SYMBOLS);

export const DEFAULT_MARKET_THRESHOLD_RULES: MarketThresholdRules = {
  turnoverMilestonesYi: [],
  predictedAboveYi: null,
  predictedBelowYi: null,
};

function roundDecimals(value: number, digits: number): number {
  const factor = 10 ** digits;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/** 清洗单档亿元金额（范围 (0, 1_000_000]，最多 2 位小数；非法/非正/越界一律返回 null） */
export function sanitizePositiveAmountYi(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (value <= 0 || value > MAX_THRESHOLD_AMOUNT_YI) return null;
  const rounded = roundDecimals(value, 2);
  if (rounded <= 0 || rounded > MAX_THRESHOLD_AMOUNT_YI) return null;
  return rounded;
}

/** 清洗两市累计成交额里程碑与全天预测阈值规则（自动去重升序、最多 20 档，过滤全部非法值） */
export function sanitizeMarketThresholdRules(
  raw: Partial<MarketThresholdRules> | null | undefined,
  fallback: MarketThresholdRules = DEFAULT_MARKET_THRESHOLD_RULES
): MarketThresholdRules {
  if (raw === undefined) {
    return {
      turnoverMilestonesYi: [...fallback.turnoverMilestonesYi],
      predictedAboveYi: fallback.predictedAboveYi,
      predictedBelowYi: fallback.predictedBelowYi,
    };
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      turnoverMilestonesYi: [],
      predictedAboveYi: null,
      predictedBelowYi: null,
    };
  }

  let milestones: number[];
  if (Array.isArray(raw.turnoverMilestonesYi)) {
    const unique = new Set<number>();
    for (const item of raw.turnoverMilestonesYi) {
      const clean = sanitizePositiveAmountYi(item);
      if (clean !== null) {
        unique.add(clean);
      }
    }
    milestones = [...unique].sort((a, b) => a - b).slice(0, MAX_MARKET_MILESTONES);
  } else {
    milestones = [...fallback.turnoverMilestonesYi];
  }

  const predictedAboveYi =
    'predictedAboveYi' in raw
      ? sanitizePositiveAmountYi(raw.predictedAboveYi)
      : fallback.predictedAboveYi;
  const predictedBelowYi =
    'predictedBelowYi' in raw
      ? sanitizePositiveAmountYi(raw.predictedBelowYi)
      : fallback.predictedBelowYi;

  return {
    turnoverMilestonesYi: milestones,
    predictedAboveYi,
    predictedBelowYi,
  };
}

/** 清洗单标的（受管指数 / 自选股）价格与涨跌幅阈值规则（价格保留最多 4 位小数；非法或非正值忽略） */
export function sanitizeSymbolThresholdRules(
  raw: Partial<SymbolThresholdRules> | null | undefined
): SymbolThresholdRules | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out: SymbolThresholdRules = {};

  if (
    typeof raw.priceAbove === 'number' &&
    Number.isFinite(raw.priceAbove) &&
    raw.priceAbove > 0 &&
    raw.priceAbove <= MAX_THRESHOLD_PRICE
  ) {
    const rounded = roundDecimals(raw.priceAbove, MAX_THRESHOLD_PRICE_DECIMALS);
    if (rounded > 0 && rounded <= MAX_THRESHOLD_PRICE) {
      out.priceAbove = rounded;
    }
  }

  if (
    typeof raw.priceBelow === 'number' &&
    Number.isFinite(raw.priceBelow) &&
    raw.priceBelow > 0 &&
    raw.priceBelow <= MAX_THRESHOLD_PRICE
  ) {
    const rounded = roundDecimals(raw.priceBelow, MAX_THRESHOLD_PRICE_DECIMALS);
    if (rounded > 0 && rounded <= MAX_THRESHOLD_PRICE) {
      out.priceBelow = rounded;
    }
  }

  if (
    typeof raw.changePctAbove === 'number' &&
    Number.isFinite(raw.changePctAbove) &&
    raw.changePctAbove > 0 &&
    raw.changePctAbove <= MAX_THRESHOLD_CHANGE_PCT
  ) {
    const rounded = roundDecimals(raw.changePctAbove, 2);
    if (rounded > 0 && rounded <= MAX_THRESHOLD_CHANGE_PCT) {
      out.changePctAbove = rounded;
    }
  }

  if (
    typeof raw.changePctBelow === 'number' &&
    Number.isFinite(raw.changePctBelow) &&
    raw.changePctBelow < 0 &&
    raw.changePctBelow >= -MAX_THRESHOLD_CHANGE_PCT
  ) {
    const rounded = roundDecimals(raw.changePctBelow, 2);
    if (rounded < 0 && rounded >= -MAX_THRESHOLD_CHANGE_PCT) {
      out.changePctBelow = rounded;
    }
  }

  return Object.keys(out).length > 0 ? out : null;
}

/** 判断单标的阈值规则是否配置了至少一条有效条件 */
export function hasAnySymbolThresholdRule(
  rules: SymbolThresholdRules | null | undefined
): boolean {
  if (!rules) return false;
  return (
    rules.priceAbove !== undefined ||
    rules.priceBelow !== undefined ||
    rules.changePctAbove !== undefined ||
    rules.changePctBelow !== undefined
  );
}

/** 清洗受管核心/可选指数阈值映射（白名单过滤指数代码并清洗数值） */
export function sanitizeIndexThresholdRules(
  raw: ManagedIndexThresholdMap | Record<string, unknown> | null | undefined,
  fallback: ManagedIndexThresholdMap = {}
): ManagedIndexThresholdMap {
  if (raw === undefined) {
    const cloned: ManagedIndexThresholdMap = {};
    for (const [sym, rule] of Object.entries(fallback)) {
      if (rule) {
        cloned[sym as ManagedDisplayIndexSymbol] = { ...rule };
      }
    }
    return cloned;
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }

  const out: ManagedIndexThresholdMap = {};
  for (const [rawSym, rawRule] of Object.entries(raw)) {
    const sym = rawSym.trim().toUpperCase();
    if (!MANAGED_DISPLAY_INDEX_SET.has(sym)) continue;
    if (!rawRule || typeof rawRule !== 'object' || Array.isArray(rawRule)) continue;

    const ruleObj = rawRule as Partial<ManagedIndexThresholdRule>;
    const cleanValues = sanitizeSymbolThresholdRules(ruleObj);
    const enabled = typeof ruleObj.enabled === 'boolean' ? ruleObj.enabled : true;

    if (cleanValues) {
      out[sym as ManagedDisplayIndexSymbol] = {
        ...cleanValues,
        enabled,
      };
    } else if (enabled === false) {
      // 无数值规则时无需落空壳记录
      continue;
    }
  }
  return out;
}

export interface ParsedValidationResult<T> {
  ok: boolean;
  value: T;
  error: string | null;
}

/**
 * 严格解析设置界面「两市累计成交额里程碑」文本输入（逗号 / 中文逗号 / 空格分隔，单位亿元）：
 * - 空字符串表示清空全部里程碑
 * - 任意非法数字、<=0、超 1,000,000 亿或去重后超 20 档一律拒绝并返回清晰提示
 */
export function parseMilestonesTextInput(raw: string): ParsedValidationResult<number[]> {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: [], error: null };
  }

  const tokens = trimmed.split(/[\s,，、;；]+/).filter(Boolean);
  const unique = new Set<number>();

  for (const token of tokens) {
    const num = Number(token);
    if (!Number.isFinite(num)) {
      return {
        ok: false,
        value: [],
        error: `里程碑金额「${token}」不是有效数字（请使用亿元数值，逗号或空格分隔）`,
      };
    }
    if (num <= 0 || num > MAX_THRESHOLD_AMOUNT_YI) {
      return {
        ok: false,
        value: [],
        error: `里程碑金额「${token}」超出合法范围（须在 0 ~ ${MAX_THRESHOLD_AMOUNT_YI.toLocaleString('en-US')} 亿之间）`,
      };
    }
    const clean = sanitizePositiveAmountYi(num);
    if (clean === null) {
      return {
        ok: false,
        value: [],
        error: `里程碑金额「${token}」无效（请填写大于 0 的亿元数值）`,
      };
    }
    unique.add(clean);
  }

  if (unique.size > MAX_MARKET_MILESTONES) {
    return {
      ok: false,
      value: [],
      error: `最多支持设置 ${MAX_MARKET_MILESTONES} 档里程碑（当前已输入 ${unique.size} 档）`,
    };
  }

  return {
    ok: true,
    value: [...unique].sort((a, b) => a - b),
    error: null,
  };
}

/** 严格校验可选的亿元数值输入框（留空返回 null） */
export function parseOptionalAmountYiInput(
  raw: string,
  label: string
): ParsedValidationResult<number | null> {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: null, error: null };
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num <= 0 || num > MAX_THRESHOLD_AMOUNT_YI) {
    return {
      ok: false,
      value: null,
      error: `${label}须为大于 0 且不超过 ${MAX_THRESHOLD_AMOUNT_YI.toLocaleString('en-US')} 亿的有效数字`,
    };
  }
  const clean = sanitizePositiveAmountYi(num);
  if (clean === null) {
    return {
      ok: false,
      value: null,
      error: `${label}无效（请填写大于 0 的亿元数值）`,
    };
  }
  return { ok: true, value: clean, error: null };
}

/** 严格校验可选的价格阈值输入框（留空返回 undefined，最多保留 4 位小数） */
export function parseOptionalPriceInput(
  raw: string,
  label: string
): ParsedValidationResult<number | undefined> {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: undefined, error: null };
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num <= 0 || num > MAX_THRESHOLD_PRICE) {
    return {
      ok: false,
      value: undefined,
      error: `${label}须为大于 0 且不超过 ${MAX_THRESHOLD_PRICE.toLocaleString('en-US')} 的有效数字`,
    };
  }
  const rounded = roundDecimals(num, MAX_THRESHOLD_PRICE_DECIMALS);
  if (rounded <= 0) {
    return {
      ok: false,
      value: undefined,
      error: `${label}须大于 0（最多保留 ${MAX_THRESHOLD_PRICE_DECIMALS} 位小数）`,
    };
  }
  return { ok: true, value: rounded, error: null };
}

/** 严格校验可选的涨幅达到阈值输入框（留空返回 undefined，合法范围 (0, 100]） */
export function parseOptionalChangePctAboveInput(
  raw: string,
  label: string
): ParsedValidationResult<number | undefined> {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: undefined, error: null };
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num <= 0 || num > MAX_THRESHOLD_CHANGE_PCT) {
    return {
      ok: false,
      value: undefined,
      error: `${label}须在 (0, ${MAX_THRESHOLD_CHANGE_PCT}]% 之间（请填写正数，如 3.5）`,
    };
  }
  const rounded = roundDecimals(num, 2);
  if (rounded <= 0 || rounded > MAX_THRESHOLD_CHANGE_PCT) {
    return {
      ok: false,
      value: undefined,
      error: `${label}须大于 0%`,
    };
  }
  return { ok: true, value: rounded, error: null };
}

/** 严格校验可选的跌幅达到阈值输入框（留空返回 undefined，合法范围 [-100, 0)） */
export function parseOptionalChangePctBelowInput(
  raw: string,
  label: string
): ParsedValidationResult<number | undefined> {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: undefined, error: null };
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num >= 0 || num < -MAX_THRESHOLD_CHANGE_PCT) {
    return {
      ok: false,
      value: undefined,
      error: `${label}须在 [-${MAX_THRESHOLD_CHANGE_PCT}, 0)% 之间（请填写负数，如 -3.5）`,
    };
  }
  const rounded = roundDecimals(num, 2);
  if (rounded >= 0 || rounded < -MAX_THRESHOLD_CHANGE_PCT) {
    return {
      ok: false,
      value: undefined,
      error: `${label}须小于 0%`,
    };
  }
  return { ok: true, value: rounded, error: null };
}
