import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { SettingsPanel } from '../../src/renderer/src/detail/SettingsPanel';
import { UpdateBanner } from '../../src/renderer/src/detail/UpdateBanner';
import {
  SafeMarkdownBody,
  UpdateChangelogModal,
} from '../../src/renderer/src/detail/UpdateChangelogModal';
import type { DesktopShellState, MonitorConfig, UpdateState } from '../../src/shared/types';

function makeUpdateState(overrides?: Partial<UpdateState>): UpdateState {
  return {
    currentVersion: '0.1.8',
    platform: 'win32',
    arch: 'x64',
    isDev: false,
    strategy: 'win-auto-replace',
    autoCheckOnStartup: true,
    phase: 'available',
    hasUpdate: true,
    release: {
      version: '0.1.9',
      tagName: 'v0.1.9',
      name: 'v0.1.9',
      body: '## Added\n- 支持**断点续传**与 `SHA-256` 校验\n- 详见 [Release](https://github.com/LostMoonkin/ashare-volpulse)',
      publishedAt: '2026-12-01T12:00:00Z',
      htmlUrl: 'https://github.com/LostMoonkin/ashare-volpulse/releases/tag/v0.1.9',
      asset: {
        name: 'ashare-volpulse-0.1.9-win-x64.zip',
        downloadUrl: 'https://github.com/LostMoonkin/ashare-volpulse/releases/download/v0.1.9/pkg.zip',
        size: 141_000_000,
        sha256: null,
        sha256SumsUrl: 'https://github.com/LostMoonkin/ashare-volpulse/releases/download/v0.1.9/SHA256SUMS.txt',
      },
    },
    progress: null,
    downloadedFilePath: null,
    lastCheckedAt: Date.now(),
    error: null,
    canInstall: true,
    installBlockedReason: null,
    macInstallGuidance: null,
    lastApplyFailureMessage: null,
    ...overrides,
  };
}

describe('UpdateBanner, UpdateChangelogModal and SettingsPanel update section', () => {
  it('renders UpdateBanner states for available, downloading, Windows ready and macOS ready', () => {
    const noop = vi.fn();
    const commonHandlers = {
      onOpenChangelog: noop,
      onStartDownload: noop,
      onPauseDownload: noop,
      onCancelDownload: noop,
      onApplyInstall: noop,
      onOpenDownloadFolder: noop,
      onOpenReleasePage: noop,
      onDismissLastError: noop,
    };

    const htmlAvailable = renderToStaticMarkup(
      createElement(UpdateBanner, {
        updateState: makeUpdateState({ phase: 'available' }),
        ...commonHandlers,
      })
    );
    expect(htmlAvailable).toContain('新版本 v0.1.9');
    expect(htmlAvailable).toContain('查看更新日志');
    expect(htmlAvailable).toContain('下载更新');

    const htmlDownloading = renderToStaticMarkup(
      createElement(UpdateBanner, {
        updateState: makeUpdateState({
          phase: 'downloading',
          progress: {
            receivedBytes: 50 * 1024 * 1024,
            totalBytes: 100 * 1024 * 1024,
            percent: 50,
            bytesPerSecond: 4 * 1024 * 1024,
            resumedFromBytes: 0,
          },
        }),
        ...commonHandlers,
      })
    );
    expect(htmlDownloading).toContain('50.0%');
    expect(htmlDownloading).toContain('暂停');

    const htmlWinReady = renderToStaticMarkup(
      createElement(UpdateBanner, {
        updateState: makeUpdateState({ phase: 'ready', canInstall: true }),
        ...commonHandlers,
      })
    );
    expect(htmlWinReady).toContain('立即重启更新');

    const htmlMacReady = renderToStaticMarkup(
      createElement(UpdateBanner, {
        updateState: makeUpdateState({
          platform: 'darwin',
          arch: 'arm64',
          strategy: 'mac-dmg-open',
          phase: 'ready',
          canInstall: true,
        }),
        ...commonHandlers,
      })
    );
    expect(htmlMacReady).toContain('打开安装包 (.dmg)');
  });

  it('safely renders Markdown changelog and neutralizes raw HTML or javascript: links', () => {
    const md = [
      '### 变更说明',
      '- 新增 **自动更新** 与 `Range` 续传',
      '- 合法链接：[GitHub](https://github.com/LostMoonkin/ashare-volpulse)',
      '- 恶意链接：[点我](javascript:alert(1))',
      '- 原始脚本：<script>alert("xss")</script>',
    ].join('\n');

    const html = renderToStaticMarkup(
      createElement(SafeMarkdownBody, {
        markdown: md,
        onOpenExternalUrl: vi.fn(),
      })
    );
    expect(html).toContain('<strong>自动更新</strong>');
    expect(html).toContain('<code class="changelog-inline-code">Range</code>');
    expect(html).toContain('class="changelog-link-btn"');
    expect(html).not.toContain('javascript:alert');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');

    const modalHtml = renderToStaticMarkup(
      createElement(UpdateChangelogModal, {
        updateState: makeUpdateState(),
        onClose: vi.fn(),
        onStartDownload: vi.fn(),
        onPauseDownload: vi.fn(),
        onCancelDownload: vi.fn(),
        onApplyInstall: vi.fn(),
        onOpenDownloadFolder: vi.fn(),
        onOpenExternalUrl: vi.fn(),
      })
    );
    expect(modalHtml).toContain('发现新版本 v0.1.9');
    expect(modalHtml).toContain('在 GitHub 查看');
  });

  it('renders both top update banner and update settings card in SettingsPanel', () => {
    const shell: DesktopShellState = {
      settings: {
        hudPosition: null,
        hudSize: null,
        hudOpacity: 0.9,
        uiZoomFactor: 1,
        alwaysOnTop: true,
        muted: false,
        bossKey: 'Alt+Shift+A',
        autoLaunch: false,
        hudMode: 'standard',
      },
      bossKeyStatus: { accelerator: 'Alt+Shift+A', registered: true, conflictMessage: null },
      trayStatus: { state: 'ready', available: true, attempts: 1, message: null },
      hudVisible: true,
      detailVisible: true,
      activeDetailSymbol: 'MARKET_TOTAL',
      activeDetailTab: 'settings',
      detailFocusSeq: 1,
      cleanupPromptSeq: 0,
      isDev: false,
    };
    const monitorConfig: MonitorConfig = {
      pollingIntervalSec: 3,
      baselineMode: 'prev_day',
      expandThresholdPct: 5,
      shrinkThresholdPct: -5,
      slopeWindow: 5,
      alertsEnabled: true,
      surgeSlopeThreshold: 3,
      surgeMultipleThreshold: 1.5,
      shrinkSlopeThreshold: -3,
      shrinkMultipleThreshold: 0.65,
      matchMode: 'AND',
      cooldownMinutes: 5,
      enabledCoreIndices: ['000001.SH', '399001.SZ', '399006.SZ', '000680.SH'],
      enabledOptionalIndices: [],
    };

    const defaultHtml = renderToStaticMarkup(
      createElement(SettingsPanel, {
        shell,
        monitorConfig,
        updateState: makeUpdateState(),
        bossKeyInput: 'Alt+Shift+A',
        bossKeyFeedback: shell.bossKeyStatus,
        onBossKeyInputChange: vi.fn(),
        onSaveBossKey: vi.fn(async () => {}),
        onKeepCurrentBossKey: vi.fn(async () => {}),
        onMonitorConfigUpdated: vi.fn(),
      })
    );
    expect(defaultHtml).toContain('新版本 v0.1.9');
    expect(defaultHtml).toContain('发现可用新版本');
    expect(defaultHtml).not.toContain('应用更新（GitHub Release）');

    const html = renderToStaticMarkup(
      createElement(SettingsPanel, {
        shell,
        monitorConfig,
        activeSubPage: 'system',
        updateState: makeUpdateState(),
        bossKeyInput: 'Alt+Shift+A',
        bossKeyFeedback: shell.bossKeyStatus,
        onBossKeyInputChange: vi.fn(),
        onSaveBossKey: vi.fn(async () => {}),
        onKeepCurrentBossKey: vi.fn(async () => {}),
        onMonitorConfigUpdated: vi.fn(),
      })
    );
    expect(html).toContain('新版本 v0.1.9');
    expect(html).toContain('应用更新（GitHub Release）');
    expect(html).toContain('启动时自动检查新版本');
    expect(html).toContain('检查更新');
  });
});
