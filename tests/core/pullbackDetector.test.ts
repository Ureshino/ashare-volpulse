import { describe, expect, it } from 'vitest';
import {
  PULLBACK_TOUCH_TOLERANCE,
  evaluatePullback,
  findPullbackTouch,
  formatPullbackMessage,
  hasCrossedAboveMa55Today,
  pullbackPeriodLabel,
} from '../../src/core/pullbackDetector';
import type { KlineBarRow } from '../../src/shared/kline';

/** 造一根 K 线；默认按「收盘 100、MA55 也是 100」这种便于推理的整数价位 */
function bar(time: string, overrides: Partial<KlineBarRow> = {}): KlineBarRow {
  return {
    time,
    open: 100,
    close: 100,
    high: 100,
    low: 100,
    volume: 1000,
    amount: 100_000,
    ...overrides,
  };
}

/**
 * 造一段 55 根「收盘恒为 base」的历史（用于把 MA55 钉死在 base），
 * 之后追加 extra 根。时间戳自动按序号递增（分钟级别，跨日无所谓，只用于排序）。
 */
function flatHistory(base: number, count = 55): KlineBarRow[] {
  const rows: KlineBarRow[] = [];
  for (let i = 0; i < count; i += 1) {
    const day = String(Math.floor(i / 240) + 1).padStart(2, '0');
    const minute = i % 240;
    const hh = String(9 + Math.floor((minute + 31) / 60)).padStart(2, '0');
    const mm = String((minute + 31) % 60).padStart(2, '0');
    rows.push(bar(`2026-11-${day} ${hh}:${mm}`, { open: base, close: base, high: base, low: base }));
  }
  return rows;
}

const TODAY = '2026-11-27';

/** 今日 5 分钟 K：先收在 MA55 上方（制造「今日已上穿」前提） */
function today5BarsAbove(base: number): KlineBarRow[] {
  return flatHistory(base, 55).concat([
    bar(`${TODAY} 09:35`, { open: base, close: base + 1, high: base + 1.2, low: base }),
    bar(`${TODAY} 09:40`, { open: base + 1, close: base + 1.5, high: base + 1.6, low: base + 0.9 }),
  ]);
}

/** 今日 5 分钟 K：全程在 MA55 下方（不满足「今日已上穿」） */
function today5BarsBelow(base: number): KlineBarRow[] {
  return flatHistory(base, 55).concat([
    bar(`${TODAY} 09:35`, { open: base, close: base - 1, high: base - 0.2, low: base - 1.2 }),
    bar(`${TODAY} 09:40`, { open: base - 1, close: base - 0.8, high: base - 0.5, low: base - 1.1 }),
  ]);
}

/**
 * 今日 15/30 分钟 K：历史把 MA55 钉在 base，今日先在上方，随后一根最低价触及 base（回踩），
 * 再下一根收盘站回 base 上方（止跌）。
 */
function todayMinuteBarsWithPullback(base: number): KlineBarRow[] {
  return flatHistory(base, 55).concat([
    bar(`${TODAY} 10:00`, { open: base, close: base + 0.6, high: base + 0.8, low: base + 0.2 }),
    // 回踩：最低价落到 base * 1.001（在 0.3% 容差内）
    bar(`${TODAY} 10:15`, {
      open: base + 0.5,
      close: base + 0.1,
      high: base + 0.5,
      low: base * 1.001,
    }),
    // 止跌：下一根收盘站回 base 上方
    bar(`${TODAY} 10:30`, { open: base + 0.1, close: base + 0.4, high: base + 0.5, low: base + 0.05 }),
  ]);
}

describe('findPullbackTouch', () => {
  it('识别「最低价触及 MA55 上方 0.3% 内 + 下一根收盘站回」的 15 分钟回踩', () => {
    const bars = todayMinuteBarsWithPullback(100);
    const touch = findPullbackTouch(bars, 'm15', TODAY);
    expect(touch).not.toBeNull();
    expect(touch?.period).toBe('m15');
    expect(touch?.barTime).toBe(`${TODAY} 10:15`);
    // 注意：55 根窗口里含今天几根高于 base 的 K 线，所以 MA55 会略高于 base（约 100.013），
    // 这里只断言「贴着 base」，不把 MA55 钉死成整数。
    expect(touch?.ma55).toBeGreaterThan(99.9);
    expect(touch?.ma55).toBeLessThan(100.1);
    expect(touch?.low).toBeCloseTo(100.1, 3);
    expect(touch?.confirmClose).toBeCloseTo(100.4, 3);
  });

  it('最低价远离 MA55（超过容差）不算触及', () => {
    const base = 100;
    const bars = flatHistory(base, 55).concat([
      bar(`${TODAY} 10:00`, { open: 101, close: 101.5, high: 101.8, low: 100.9 }),
      // 最低价 100.9 → 高出 MA55 的 0.9%，超过 0.3% 容差
      bar(`${TODAY} 10:15`, { open: 101.4, close: 101.2, high: 101.5, low: 100.9 }),
      bar(`${TODAY} 10:30`, { open: 101.2, close: 101.6, high: 101.8, low: 101.1 }),
    ]);
    expect(findPullbackTouch(bars, 'm15', TODAY)).toBeNull();
  });

  it('允许小幅假跌破（最低价略低于 MA55，仍在 2% 内）', () => {
    const base = 100;
    const bars = flatHistory(base, 55).concat([
      bar(`${TODAY} 10:00`, { open: 100.5, close: 100.4, high: 100.7, low: 100.2 }),
      // 最低价 99.4 → 低于 MA55 约 0.6%，属假跌破
      bar(`${TODAY} 10:15`, { open: 100.3, close: 99.8, high: 100.4, low: 99.4 }),
      bar(`${TODAY} 10:30`, { open: 99.9, close: 100.3, high: 100.5, low: 99.9 }),
    ]);
    const touch = findPullbackTouch(bars, 'm15', TODAY);
    expect(touch).not.toBeNull();
    expect(touch?.barTime).toBe(`${TODAY} 10:15`);
  });

  it('暴跌穿透支撑（最低价低于 MA55 超过 2%）不算回踩到位', () => {
    const base = 100;
    const bars = flatHistory(base, 55).concat([
      bar(`${TODAY} 10:00`, { open: 100.5, close: 100.4, high: 100.7, low: 100.2 }),
      // 最低价 92 → 击穿 MA55 达 8%，是暴跌而不是回踩
      bar(`${TODAY} 10:15`, { open: 99, close: 93, high: 99.2, low: 92 }),
      bar(`${TODAY} 10:30`, { open: 93.5, close: 101, high: 101.5, low: 93.2 }),
    ]);
    expect(findPullbackTouch(bars, 'm15', TODAY)).toBeNull();
  });

  it('触及后下一根收盘仍在 MA55 下方（继续下跌）不算止跌', () => {
    const base = 100;
    const bars = flatHistory(base, 55).concat([
      bar(`${TODAY} 10:00`, { open: 100.5, close: 100.4, high: 100.7, low: 100.2 }),
      bar(`${TODAY} 10:15`, { open: 100.2, close: 99.8, high: 100.3, low: 99.9 }),
      // 下一根收盘 99.5 < MA55(100) → 没有站回，不算止跌
      bar(`${TODAY} 10:30`, { open: 99.8, close: 99.5, high: 99.9, low: 99.3 }),
    ]);
    expect(findPullbackTouch(bars, 'm15', TODAY)).toBeNull();
  });

  it('只认当日 K 线：昨日形态即使满足条件也不触发', () => {
    const base = 100;
    const bars = flatHistory(base, 55).concat([
      bar('2026-11-26 10:00', { open: 100.5, close: 100.4, high: 100.7, low: 100.2 }),
      bar('2026-11-26 10:15', { open: 100.4, close: 100.1, high: 100.5, low: 100.05 }),
      bar('2026-11-26 10:30', { open: 100.1, close: 100.4, high: 100.5, low: 100.0 }),
    ]);
    expect(findPullbackTouch(bars, 'm15', TODAY)).toBeNull();
  });

  it('K 线不足两根时返回 null（无法确认下一根）', () => {
    expect(findPullbackTouch([], 'm15', TODAY)).toBeNull();
    expect(findPullbackTouch([bar(`${TODAY} 10:15`)], 'm15', TODAY)).toBeNull();
  });

  it('MA55 样本不足（少于 55 根）时该点无值，不触发', () => {
    const bars = [
      bar(`${TODAY} 10:00`, { low: 100 }),
      bar(`${TODAY} 10:15`, { low: 100 }),
      bar(`${TODAY} 10:30`, { low: 100 }),
    ];
    expect(findPullbackTouch(bars, 'm15', TODAY)).toBeNull();
  });
});

describe('hasCrossedAboveMa55Today', () => {
  it('当日有收盘价高于自身 MA55 → true', () => {
    expect(hasCrossedAboveMa55Today(today5BarsAbove(100), TODAY)).toBe(true);
  });

  it('当日在 MA55 下方运行 → false', () => {
    expect(hasCrossedAboveMa55Today(today5BarsBelow(100), TODAY)).toBe(false);
  });

  it('空序列 → false', () => {
    expect(hasCrossedAboveMa55Today([], TODAY)).toBe(false);
  });
});

describe('evaluatePullback', () => {
  const base = 100;

  it('前提成立 + 15/30 分钟均回踩止跌 → 触发并列出两个周期', () => {
    const result = evaluatePullback({
      bars5: today5BarsAbove(base),
      bars15: todayMinuteBarsWithPullback(base),
      bars30: todayMinuteBarsWithPullback(base),
      tradeDate: TODAY,
    });
    expect(result.triggered).toBe(true);
    expect(result.reason).toBeNull();
    expect(result.touches.map((t) => t.period)).toEqual(['m15', 'm30']);
  });

  it('只有 15 分钟满足时只报 15 分钟', () => {
    const flat30 = flatHistory(base, 55).concat([
      bar(`${TODAY} 10:00`, { open: 101, close: 101.5, high: 101.8, low: 100.9 }),
      bar(`${TODAY} 10:30`, { open: 101.5, close: 101.6, high: 101.8, low: 101.4 }),
    ]);
    const result = evaluatePullback({
      bars5: today5BarsAbove(base),
      bars15: todayMinuteBarsWithPullback(base),
      bars30: flat30,
      tradeDate: TODAY,
    });
    expect(result.triggered).toBe(true);
    expect(result.touches.map((t) => t.period)).toEqual(['m15']);
  });

  it('今日尚未上穿 5 分钟 MA55 → 不触发，并给出原因', () => {
    const result = evaluatePullback({
      bars5: today5BarsBelow(base),
      bars15: todayMinuteBarsWithPullback(base),
      bars30: todayMinuteBarsWithPullback(base),
      tradeDate: TODAY,
    });
    expect(result.triggered).toBe(false);
    expect(result.touches).toEqual([]);
    expect(result.reason).toBe('当日尚未上穿过 5 分钟 MA55');
  });

  it('15/30 分钟均无数据 → 不触发，并给出原因', () => {
    const result = evaluatePullback({
      bars5: today5BarsAbove(base),
      bars15: [],
      bars30: [],
      tradeDate: TODAY,
    });
    expect(result.triggered).toBe(false);
    expect(result.reason).toBe('15/30 分钟 K 线均无数据');
  });

  it('5 分钟 K 无数据 → 不触发，并给出原因', () => {
    const result = evaluatePullback({
      bars5: [],
      bars15: todayMinuteBarsWithPullback(base),
      bars30: todayMinuteBarsWithPullback(base),
      tradeDate: TODAY,
    });
    expect(result.triggered).toBe(false);
    expect(result.reason).toBe('当日 5 分钟 K 线无数据');
  });

  it('缺少交易日 → 不触发', () => {
    const result = evaluatePullback({
      bars5: today5BarsAbove(base),
      bars15: todayMinuteBarsWithPullback(base),
      bars30: todayMinuteBarsWithPullback(base),
      tradeDate: '',
    });
    expect(result.triggered).toBe(false);
    expect(result.reason).toBe('缺少当前交易日');
  });

  it('前提成立但当日无回踩形态 → 不触发', () => {
    const alwaysAbove = flatHistory(base, 55).concat([
      bar(`${TODAY} 10:00`, { open: base, close: base + 2, high: base + 2.2, low: base + 1.5 }),
      bar(`${TODAY} 10:15`, { open: base + 2, close: base + 2.5, high: base + 2.7, low: base + 1.9 }),
    ]);
    const result = evaluatePullback({
      bars5: today5BarsAbove(base),
      bars15: alwaysAbove,
      bars30: alwaysAbove,
      tradeDate: TODAY,
    });
    expect(result.triggered).toBe(false);
    expect(result.reason).toBe('当日未出现回落至 MA55 且止跌的形态');
  });
});

describe('labels and message', () => {
  it('周期标签', () => {
    expect(pullbackPeriodLabel('m15')).toBe('15 分钟');
    expect(pullbackPeriodLabel('m30')).toBe('30 分钟');
  });

  it('容差常量为 0.3%', () => {
    expect(PULLBACK_TOUCH_TOLERANCE).toBe(0.003);
  });

  it('告警文案包含标的、周期与 MA55 偏差', () => {
    const msg = formatPullbackMessage('浦发银行', [
      { period: 'm15', barTime: `${TODAY} 10:15`, ma55: 10, low: 10.01, confirmClose: 10.05 },
    ]);
    expect(msg).toContain('浦发银行当日回踩到位');
    expect(msg).toContain('15 分钟回踩 MA55');
    expect(msg).toContain('10.00');
    expect(msg).toContain('0.10%');
  });

  it('无命中时文案退回标的名称，不编造内容', () => {
    expect(formatPullbackMessage('浦发银行', [])).toBe('浦发银行');
  });
});
