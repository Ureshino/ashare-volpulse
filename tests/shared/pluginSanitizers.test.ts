import { describe, expect, it } from 'vitest';
import {
  deepFreeze,
  extractSecretFieldKeys,
  isSafeColor,
  mergePluginBadges,
  mergePluginOverlays,
  redactSecretValues,
  sanitizeConfigSchema,
  sanitizeConfigValues,
  sanitizeEvaluateResult,
  validatePluginId,
  validatePluginManifest,
} from '../../src/shared/pluginSanitizers';

describe('pluginSanitizers', () => {
  it('validates pluginId strictly including double-dot, edge punctuation, and Windows reserved device names', () => {
    expect(validatePluginId('community.vwap-t-trade').valid).toBe(true);
    expect(validatePluginId('a_1').valid).toBe(true);
    expect(validatePluginId('ab').valid).toBe(false); // < 3 chars
    expect(validatePluginId('a'.repeat(65)).valid).toBe(false); // > 64 chars
    expect(validatePluginId('Upper.Case').valid).toBe(false);
    expect(validatePluginId('a..b').valid).toBe(false);
    expect(validatePluginId('.leading').valid).toBe(false);
    expect(validatePluginId('trailing.').valid).toBe(false);
    expect(validatePluginId('trailing-').valid).toBe(false);
    expect(validatePluginId('con').valid).toBe(false);
    expect(validatePluginId('con.v1').valid).toBe(false);
    expect(validatePluginId('nul.plugin').valid).toBe(false);
    expect(validatePluginId('com1').valid).toBe(false);
    expect(validatePluginId('lpt9.test').valid).toBe(false);
    expect(validatePluginId('prn.123').valid).toBe(false);
    expect(validatePluginId('aux.foo').valid).toBe(false);
    expect(validatePluginId('console.v1').valid).toBe(true);
  });

  it('rejects unsafe color injection strings and accepts strict hex/rgb/rgba', () => {
    expect(isSafeColor('#fff')).toBe(true);
    expect(isSafeColor('#f85149')).toBe(true);
    expect(isSafeColor('#f85149cc')).toBe(true);
    expect(isSafeColor('rgb(248, 81, 73)')).toBe(true);
    expect(isSafeColor('rgba(63, 185, 80, 0.45)')).toBe(true);
    expect(isSafeColor('rgb(300, 0, 0)')).toBe(false);
    expect(isSafeColor('rgba(0, 0, 0, 1.5)')).toBe(false);
    expect(isSafeColor('red; background:url(javascript:alert(1))')).toBe(false);
    expect(isSafeColor('<script>alert(1)</script>')).toBe(false);
  });

  it('validates manifest fields and hook types', () => {
    const ok = validatePluginManifest({
      apiVersion: 1,
      id: 'community.demo',
      name: '示例插件',
      version: '1.0.0',
      description: '测试描述',
      scope: ['watchlist', 'market_total'],
      supportsReplay: true,
      subscribeAlerts: 'self',
      allowAuctionSignals: true,
      scheduleIntervalSec: 10,
      evaluate: () => ({}),
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.manifest.hooks.evaluate).toBe(true);
      expect(ok.manifest.hooks.onAlert).toBe(false);
      expect(ok.manifest.allowAuctionSignals).toBe(true);
    }

    expect(
      validatePluginManifest({
        apiVersion: 2,
        id: 'community.demo',
        name: 'bad',
        version: '1.0.0',
        description: 'bad',
      }).ok
    ).toBe(false);

    expect(
      validatePluginManifest({
        apiVersion: 1,
        id: 'community.demo',
        name: 'bad',
        version: '1.0.0',
        description: 'bad',
        scheduleIntervalSec: 2,
      }).ok
    ).toBe(false);

    expect(
      validatePluginManifest({
        apiVersion: 1,
        id: 'community.demo',
        name: 'bad',
        version: '1.0.0',
        description: 'bad',
        evaluate: 'not-a-function',
      }).ok
    ).toBe(false);
  });

  it('strips secret fields from non-sensitive config JSON and clamps number/select fields', () => {
    const schema = sanitizeConfigSchema({
      global: [
        { key: 'buyDevPct', label: '低吸', type: 'number', default: -1.5, min: -9, max: -0.2 },
        { key: 'webhookUrl', label: 'Webhook', type: 'secret', default: '' },
        {
          key: 'mode',
          label: '模式',
          type: 'select',
          default: 'fast',
          options: [
            { value: 'fast', label: '快' },
            { value: 'slow', label: '慢' },
          ],
        },
      ],
      perSymbol: [
        { key: 'costPrice', label: '成本', type: 'number', default: null, min: 0, nullable: true },
        { key: 'leakedSecret', label: '不应存在', type: 'secret', default: '' },
      ],
    });

    expect(extractSecretFieldKeys(schema)).toEqual(['webhookUrl']);
    expect(schema?.perSymbol?.some((f) => f.type === 'secret')).toBe(false);

    const sanitized = sanitizeConfigValues(schema, {
      global: {
        buyDevPct: -99,
        webhookUrl: 'https://secret.example/hook',
        mode: 'invalid',
      },
      perSymbol: {
        '600519.sh': { costPrice: 1520.5, leakedSecret: 'should-drop' },
      },
    });

    expect(sanitized.global).toEqual({ buyDevPct: -9, mode: 'fast' });
    expect('webhookUrl' in sanitized.global).toBe(false);
    expect(sanitized.perSymbol['600519.SH']).toEqual({ costPrice: 1520.5 });
  });

  it('sanitizes evaluate results without zero-filling missing data and enforces per-plugin and global quotas', () => {
    const manyLines = Array.from({ length: 8 }, (_, idx) => ({
      id: `line_${idx}`,
      name: `曲线${idx}`,
      axis: 'price',
      color: idx === 0 ? 'javascript:bad' : '#f59e0b',
      width: 10,
      data: [null, 10.5, Number.NaN, undefined, 11.2],
      repaintable: idx === 1,
    }));

    const res = sanitizeEvaluateResult('plugin.a', '插件A', {
      signals: [
        {
          symbol: '600519.sh',
          signalKey: 'BUY_1',
          tone: 'up',
          tag: '低吸信号超过十二个字会被截断',
          message: '触发低吸',
          cooldownMinutes: 999,
          chartMarker: { label: 'T买超级长', shape: 'triangleUp', color: '#f85149' },
        },
      ],
      overlays: {
        '600519.SH': {
          lines: manyLines,
          priceLines: Array.from({ length: 12 }, (_, idx) => ({
            id: `p_${idx}`,
            label: `价位${idx}`,
            value: 1500 + idx,
          })),
          markers: Array.from({ length: 45 }, (_, idx) => ({
            minuteIndex: idx,
            label: `M${idx}`,
          })),
        },
      },
      badges: {
        '600519.SH': [
          { text: '胶囊一', tone: 'up' },
          { text: '胶囊二', tone: 'down' },
          { text: '胶囊三超限', tone: 'warn' },
        ],
      },
    });

    expect(res.signals).toHaveLength(1);
    expect(res.signals[0].symbol).toBe('600519.SH');
    expect(res.signals[0].cooldownMinutes).toBe(240);
    expect(res.signals[0].tag.length).toBeLessThanOrEqual(12);
    expect(res.signals[0].chartMarker?.label.length).toBeLessThanOrEqual(6);

    const ov = res.overlays['600519.SH'];
    expect(ov.lines).toHaveLength(6);
    expect(ov.lines[0].seriesKey).toBe('plugin:plugin.a:line_0');
    expect(ov.lines[0].color).toBe('#58a6ff'); // fallback from unsafe color
    expect(ov.lines[0].width).toBe(4);
    expect(ov.lines[0].data).toHaveLength(241);
    // 缺失与 NaN 严格保持 null，绝不补零
    expect(ov.lines[0].data.slice(0, 6)).toEqual([null, 10.5, null, null, 11.2, null]);
    expect(ov.lines[0].repaintable).toBe(false);
    expect(ov.lines[1].repaintable).toBe(true);
    expect(ov.priceLines).toHaveLength(10);
    expect(ov.markers).toHaveLength(40);
    expect(res.badges['600519.SH']).toHaveLength(2);

    // 跨插件全局硬上限：单图 <= 12 线，单标的 HUD <= 3 胶囊
    const resB = sanitizeEvaluateResult('plugin.b', '插件B', {
      overlays: { '600519.SH': { lines: manyLines } },
      badges: {
        '600519.SH': [
          { text: 'B1', tone: 'accent' },
          { text: 'B2', tone: 'neutral' },
        ],
      },
    });
    const resC = sanitizeEvaluateResult('plugin.c', '插件C', {
      overlays: { '600519.SH': { lines: manyLines } },
    });

    const mergedOv = mergePluginOverlays([res.overlays, resB.overlays, resC.overlays]);
    expect(mergedOv.bySymbol['600519.SH'].lines).toHaveLength(12);
    expect(mergedOv.warnings.length).toBeGreaterThan(0);

    const mergedBadges = mergePluginBadges([res.badges, resB.badges]);
    expect(mergedBadges.bySymbol['600519.SH'].map((b) => b.text)).toEqual([
      '胶囊一',
      '胶囊二',
      'B1',
    ]);
    expect(mergedBadges.warnings.length).toBeGreaterThan(0);
  });

  it('redacts configured secret values longest-first and deep-freezes DTO objects', () => {
    const redacted = redactSecretValues(
      'POST https://open.feishu.cn/hook/abc-123-supersecret failed with token abc-123',
      {
        shortTok: 'abc-123',
        webhook: 'https://open.feishu.cn/hook/abc-123-supersecret',
        empty: null,
      }
    );
    expect(redacted).toBe('POST [REDACTED] failed with token [REDACTED]');

    const dto = deepFreeze({ nested: { list: [{ a: 1 }] } });
    expect(Object.isFrozen(dto)).toBe(true);
    expect(Object.isFrozen(dto.nested.list[0])).toBe(true);
  });
});
