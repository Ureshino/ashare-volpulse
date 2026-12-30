import { afterEach, describe, expect, it } from 'vitest';
import { AppDatabase } from '../../src/main/storage/database';
import {
  WatchlistService,
  parseWatchlistAlertOverride,
  parseWatchlistThresholdRules,
} from '../../src/main/storage/watchlistService';

const openDbs: AppDatabase[] = [];

function createMemoryDb(): AppDatabase {
  const db = new AppDatabase(':memory:');
  openDbs.push(db);
  return db;
}

afterEach(() => {
  while (openDbs.length > 0) {
    openDbs.pop()?.close();
  }
});

describe('WatchlistService', () => {
  it('supports add, deduplication, reorder, per-symbol alert toggle, custom thresholds, and delete', () => {
    const db = createMemoryDb();
    const service = new WatchlistService(db);

    service.add({ symbol: '600519.sh', name: '贵州茅台' });
    service.add({ symbol: '300750.SZ', name: '宁德时代' });
    service.add({ symbol: '002594.sz', name: '比亚迪' });

    // 重复添加应更新名称而不产生重复项
    let rows = service.add({ symbol: '600519.SH', name: '贵州茅台(龙头)' });
    expect(rows.map((r) => [r.symbol, r.name, r.sortOrder])).toEqual([
      ['600519.SH', '贵州茅台(龙头)', 0],
      ['300750.SZ', '宁德时代', 1],
      ['002594.SZ', '比亚迪', 2],
    ]);

    // 拖拽排序：比亚迪 -> 宁德时代 -> 贵州茅台
    rows = service.reorder(['002594.SZ', '300750.SZ', '600519.SH']);
    expect(rows.map((r) => [r.symbol, r.sortOrder])).toEqual([
      ['002594.SZ', 0],
      ['300750.SZ', 1],
      ['600519.SH', 2],
    ]);

    // 单股关闭提醒 + 设置自定义阈值
    rows = service.update({
      symbol: '300750.SZ',
      alertEnabled: false,
      customThresholds: {
        slopeWindow: 3,
        surgeSlopeThreshold: 2.0,
        surgeMultipleThreshold: 1.8,
        matchMode: 'OR',
        cooldownMinutes: 10,
      },
    });
    const catl = rows.find((r) => r.symbol === '300750.SZ')!;
    expect(catl.alertEnabled).toBe(false);
    expect(JSON.parse(catl.customThresholdsJson!)).toEqual({
      slopeWindow: 3,
      surgeSlopeThreshold: 2,
      surgeMultipleThreshold: 1.8,
      matchMode: 'OR',
      cooldownMinutes: 10,
    });

    // 清除自定义阈值恢复跟随全局
    rows = service.update({ symbol: '300750.SZ', customThresholds: null });
    expect(rows.find((r) => r.symbol === '300750.SZ')?.customThresholdsJson).toBeNull();

    // 删除中间项后重新紧凑排序
    rows = service.remove('300750.SZ');
    expect(rows.map((r) => [r.symbol, r.sortOrder])).toEqual([
      ['002594.SZ', 0],
      ['600519.SH', 1],
    ]);

    // 模拟重启重新读取持久化一致
    const reloaded = new WatchlistService(db).list();
    expect(reloaded.map((r) => r.symbol)).toEqual(['002594.SZ', '600519.SH']);
  });

  it('rejects invalid non-SH/SZ symbols and monitored core indices', () => {
    const db = createMemoryDb();
    const service = new WatchlistService(db);
    expect(() => service.add({ symbol: '830799.BJ', name: '北证测试' })).toThrow();
    expect(() => service.add({ symbol: 'INVALID', name: '无效代码' })).toThrow();

    // 五大基础固定监控指数（含科创综指与深证综指）严禁重复加入自选股
    for (const idx of ['000001.SH', '399001.SZ', '399006.SZ', '000680.SH', '399106.SZ']) {
      expect(() => service.add({ symbol: idx, name: '核心指数' })).toThrow(/核心大盘指数/);
    }

    // 四大可选扩展指数引导至设置中开启，避免与展示配置重复
    for (const idx of ['000016.SH', '000300.SH', '000852.SH', '000688.SH']) {
      expect(() => service.add({ symbol: idx, name: '扩展指数' })).toThrow(/指数展示配置/);
    }
  });

  it('supports adding SH/SZ exchange ETFs and LOFs such as 588170.SH and 159915.SZ', () => {
    const db = createMemoryDb();
    const service = new WatchlistService(db);

    service.add({ symbol: '588170.SH', name: '科创半导体ETF华夏' });
    const rows = service.add({ symbol: '159915.sz', name: '创业板ETF易方达' });
    expect(rows.map((r) => [r.symbol, r.name])).toEqual([
      ['588170.SH', '科创半导体ETF华夏'],
      ['159915.SZ', '创业板ETF易方达'],
    ]);
  });

  it('sanitizes dirty, null, out-of-range, and unexposed fields in parseWatchlistAlertOverride', () => {
    const dirtyJson = JSON.stringify({
      enabled: true, // 不允许覆盖 item.alertEnabled
      coldStartMinutes: 0, // 未开放字段，必须丢弃防止绕过冷启动保护
      slopeWindow: 7, // 非法窗口（仅支持 3/5/10），必须忽略
      surgeSlopeThreshold: null, // null 绝不能传入引擎（防止 slope >= null 误报）
      surgeMultipleThreshold: 999, // 越界值钳制至 20
      shrinkSlopeThreshold: 'bad-type', // 非法类型忽略
      shrinkMultipleThreshold: 0.01, // 越界值钳制至 0.05
      matchMode: 'INVALID', // 非法枚举忽略
      cooldownMinutes: -5, // 越界值钳制至 1
    });

    const parsed = parseWatchlistAlertOverride({
      alertEnabled: false,
      customThresholdsJson: dirtyJson,
    });

    expect(parsed).toEqual({
      enabled: false,
      surgeMultipleThreshold: 20,
      shrinkMultipleThreshold: 0.05,
      cooldownMinutes: 1,
    });
    expect('surgeSlopeThreshold' in parsed).toBe(false);
    expect('coldStartMinutes' in parsed).toBe(false);
    expect('slopeWindow' in parsed).toBe(false);

    // 畸形 JSON 或数组 JSON 安全回退仅保留单股开关
    expect(
      parseWatchlistAlertOverride({ alertEnabled: true, customThresholdsJson: '{broken' })
    ).toEqual({ enabled: true });
    expect(
      parseWatchlistAlertOverride({ alertEnabled: true, customThresholdsJson: '[1,2,3]' })
    ).toEqual({ enabled: true });
  });

  it('persists 4-decimal price and changePct thresholds while keeping AlertEngine SymbolAlertOverride unpolluted', () => {
    const db = createMemoryDb();
    const service = new WatchlistService(db);
    service.add({ symbol: '588170.SH', name: '科创半导体ETF' });

    const rows = service.update({
      symbol: '588170.SH',
      customThresholds: {
        slopeWindow: 3,
        surgeSlopeThreshold: 2.5,
        priceAbove: 3.856,
        priceBelow: 0.6225,
        changePctAbove: 4.5,
        changePctBelow: -3.2,
      },
    });
    const etf = rows.find((r) => r.symbol === '588170.SH')!;

    // AlertEngine 急缩放覆写绝不包含 priceAbove/priceBelow/changePctAbove/changePctBelow
    const slopeOverride = parseWatchlistAlertOverride(etf);
    expect(slopeOverride).toEqual({
      enabled: true,
      slopeWindow: 3,
      surgeSlopeThreshold: 2.5,
    });
    expect('priceAbove' in slopeOverride).toBe(false);
    expect('changePctAbove' in slopeOverride).toBe(false);

    // 阈值规则解析保留最多 4 位小数（兼容 ETF 3 位小数）
    const thresholdRules = parseWatchlistThresholdRules(etf);
    expect(thresholdRules).toEqual({
      priceAbove: 3.856,
      priceBelow: 0.6225,
      changePctAbove: 4.5,
      changePctBelow: -3.2,
    });

    // 非法价格（0 / 负数）与非法涨跌幅被清洗忽略，不写入无效规则
    const cleanedRows = service.update({
      symbol: '588170.SH',
      customThresholds: {
        priceAbove: 0,
        priceBelow: -1.2,
        changePctAbove: -5,
        changePctBelow: 3,
      },
    });
    expect(cleanedRows.find((r) => r.symbol === '588170.SH')?.customThresholdsJson).toBeNull();
  });
});
