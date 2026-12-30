import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { PluginConfigForm } from '../../src/renderer/src/detail/settings/PluginConfigForm';
import { PluginImportModal } from '../../src/renderer/src/detail/settings/PluginImportModal';
import {
  PluginsSection,
  hasPluginAttentionNeeded,
  hasUnsavedPluginConfigDrafts,
} from '../../src/renderer/src/detail/settings/PluginsSection';
import type {
  PluginImportPreview,
  PluginManagerSnapshot,
} from '../../src/shared/pluginTypes';

describe('Settings PluginsSection UI', () => {
  it('renders PluginImportModal with threat model warning, SHA-256, inherited secret count, source preview, and mismatch confirmation', () => {
    const preview: PluginImportPreview = {
      previewToken: 'tok-1',
      fileName: 'feishu-webhook-forwarder.js',
      fileSizeBytes: 2048,
      sha256: 'abcdef1234567890',
      sourcePreview: 'export default { id: "community.feishu-webhook" };',
      staticMeta: {
        id: 'community.feishu-webhook',
        name: '飞书告警转发',
        version: '1.1.0',
        description: '飞书转发',
        author: 'ashare-volpulse',
        apiVersion: 1,
        detectedFormat: 'esm',
      },
      existingVersion: '1.0.0',
      inheritedSecretCount: 2,
      expiresAt: Date.now() + 300_000,
    };

    const html = renderToStaticMarkup(
      createElement(PluginImportModal, {
        preview,
        committing: false,
        mismatch: null,
        error: null,
        onConfirm: vi.fn(),
        onCancel: vi.fn(),
      })
    );
    expect(html).toContain('并非安全沙箱');
    expect(html).toContain('abcdef1234567890');
    expect(html).toContain('将继承 2 个已保存密钥');
    expect(html).toContain('确认信任并安装');

    const mismatchHtml = renderToStaticMarkup(
      createElement(PluginImportModal, {
        preview,
        committing: false,
        mismatch: {
          staticId: 'community.feishu-webhook',
          runtimeId: 'community.other',
          staticVersion: '1.1.0',
          runtimeVersion: '2.0.0',
        },
        error: 'mismatch',
        onConfirm: vi.fn(),
        onCancel: vi.fn(),
      })
    );
    expect(mismatchHtml).toContain('运行时导出与静态预览不一致');
    expect(mismatchHtml).toContain('我已核实差异，仍确认安装');
  });

  it('renders PluginsSection with MODIFIED_PENDING_CONFIRM, FAULTED banners and PluginConfigForm with perSymbol + secret password inputs', () => {
    const snapshot: PluginManagerSnapshot = {
      pluginsDir: 'C:\\Users\\demo\\AppData\\Roaming\\ashare-volpulse\\plugins',
      encryptionAvailable: true,
      worker: {
        running: true,
        pid: 12345,
        crashRestartCount: 0,
        crashLimitReached: false,
        lastCrashError: null,
      },
      plugins: [
        {
          id: 'community.vwap-t-trade',
          fileName: 'community.vwap-t-trade.mjs',
          filePath: 'C:\\demo\\community.vwap-t-trade.mjs',
          moduleFormat: 'esm',
          enabled: true,
          replayEnabled: true,
          sha256: 'aaa',
          diskSha256: 'bbb',
          installedAt: 1000,
          updatedAt: 1000,
          status: 'MODIFIED_PENDING_CONFIRM',
          manifest: {
            apiVersion: 1,
            id: 'community.vwap-t-trade',
            name: '分时均价线做T提醒',
            version: '1.0.0',
            description: '做T示例',
            author: 'ashare-volpulse',
            scope: ['watchlist'],
            supportsReplay: true,
            subscribeAlerts: 'none',
            allowAuctionSignals: false,
            scheduleIntervalSec: null,
            configSchema: {
              global: [
                { key: 'buyDevPct', label: '低吸偏离阈值 (%)', type: 'number', default: -1.5 },
                { key: 'webhookUrl', label: 'Webhook URL', type: 'secret', default: '' },
              ],
              perSymbol: [
                { key: 'costPrice', label: '持仓成本价', type: 'number', default: null, nullable: true },
              ],
            },
            hooks: {
              onInit: false,
              onDayStart: false,
              onConfigChange: false,
              onSchedule: false,
              evaluate: true,
              onAlert: false,
              onDispose: false,
            },
          },
          configValues: { global: { buyDevPct: -1.5 }, perSymbol: {} },
          secretStatuses: [{ key: 'webhookUrl', configured: true }],
          avgEvalMs: 1.25,
          lastEvalMs: 1.1,
          consecutiveFaults: 0,
          todaySignalCount: 3,
          lastError: null,
        },
      ],
    };

    expect(hasPluginAttentionNeeded(snapshot)).toBe(true);
    expect(
      hasUnsavedPluginConfigDrafts(snapshot, {
        'community.vwap-t-trade': { global: { buyDevPct: -2.0 }, perSymbol: {} },
      })
    ).toBe(true);

    const sectionHtml = renderToStaticMarkup(
      createElement(PluginsSection, {
        snapshot,
        configDrafts: {},
        watchlistRows: [
          {
            symbol: '600519.SH',
            name: '贵州茅台',
            sortOrder: 0,
            alertEnabled: true,
            customThresholdsJson: null,
          },
        ],
        onSnapshotUpdated: vi.fn(),
        onConfigDraftChange: vi.fn(),
        onConfigDraftReset: vi.fn(),
        onOpenExternalUrl: vi.fn(),
      })
    );
    expect(sectionHtml).toContain('本地已修改（待确认）');
    expect(sectionHtml).toContain('确认重新加载');
    expect(sectionHtml).toContain('重启插件进程');
    expect(sectionHtml).toContain('开发指南');

    const formHtml = renderToStaticMarkup(
      createElement(PluginConfigForm, {
        pluginId: 'community.vwap-t-trade',
        schema: snapshot.plugins[0].manifest!.configSchema!,
        draft: { global: { buyDevPct: -1.5 }, perSymbol: { '600519.SH': { costPrice: 1500 } } },
        dirty: true,
        secretStatuses: [{ key: 'webhookUrl', configured: true }],
        encryptionAvailable: true,
        watchlistRows: [
          {
            symbol: '600519.SH',
            name: '贵州茅台',
            sortOrder: 0,
            alertEnabled: true,
            customThresholdsJson: null,
          },
        ],
        saving: false,
        onDraftChange: vi.fn(),
        onSaveConfig: vi.fn(),
        onResetDraft: vi.fn(),
        onSaveSecret: vi.fn(async () => {}),
        onClearSecret: vi.fn(async () => {}),
      })
    );
    expect(formHtml).toContain('type="password"');
    expect(formHtml).toContain('已配置');
    expect(formHtml).toContain('贵州茅台');
    expect(formHtml).toContain('受管指数');
  });
});
