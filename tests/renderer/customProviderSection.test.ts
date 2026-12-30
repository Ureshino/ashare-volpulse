import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  CustomProviderSection,
  hasUnsavedCustomProviderDraft,
  toCustomProviderDraft,
} from '../../src/renderer/src/detail/settings/CustomProviderSection';
import { resolveSettingsNavIndicators } from '../../src/renderer/src/detail/settings/settingsNavigation';
import { formatProviderLabel } from '../../src/renderer/src/utils/format';
import type { CustomHttpProviderConfig } from '../../src/shared/types';

function makeConfig(overrides?: Partial<CustomHttpProviderConfig>): CustomHttpProviderConfig {
  return {
    enabled: false,
    displayName: '自定义源',
    baseUrl: '',
    timeoutMs: 5000,
    capabilities: { snapshots: true, intraday: true, calendar: true, search: false },
    cybScopeGroup: 'custom',
    ...overrides,
  };
}

describe('CustomProviderSection & formatProviderLabel', () => {
  it('detects unsaved form draft changes and lights up system subpage indicator', () => {
    const saved = makeConfig();
    const draft = toCustomProviderDraft(saved);
    expect(hasUnsavedCustomProviderDraft(saved, draft)).toBe(false);
    expect(
      resolveSettingsNavIndicators({
        monitorDirty: false,
        thresholdsDirty: false,
        customProviderDirty: false,
        bossKeyConflict: false,
        hasUpdate: true,
      }).system
    ).toEqual({ tone: 'accent', label: '发现可用新版本' });

    const dirtyDraft = { ...draft, baseUrl: 'http://127.0.0.1:18080' };
    expect(hasUnsavedCustomProviderDraft(saved, dirtyDraft)).toBe(true);
    expect(
      resolveSettingsNavIndicators({
        monitorDirty: false,
        thresholdsDirty: false,
        customProviderDirty: true,
        bossKeyConflict: false,
        hasUpdate: true,
      }).system
    ).toEqual({ tone: 'warn', label: '自定义数据源有未保存草稿' });

    expect(hasUnsavedCustomProviderDraft(saved, { ...draft, timeoutMs: ' 5000 ' })).toBe(false);
    expect(
      hasUnsavedCustomProviderDraft(saved, {
        ...draft,
        capabilities: { ...draft.capabilities, search: true },
      })
    ).toBe(true);
  });

  it('renders public configuration card with protocol docs button, password token input, and no secret echo', () => {
    const cfg = makeConfig({
      enabled: true,
      displayName: '本地桥接',
      baseUrl: 'http://127.0.0.1:18080',
    });
    const html = renderToStaticMarkup(
      createElement(CustomProviderSection, {
        config: cfg,
        draft: toCustomProviderDraft(cfg),
        tokenStatus: { configured: true, encryptionAvailable: true },
        onDraftChange: () => {},
        onConfigSaved: () => {},
        onTokenStatusChange: () => {},
      })
    );
    expect(html).toContain('自定义 HTTP 数据源');
    expect(html).toContain('查看协议文档');
    expect(html).toContain('已启用');
    expect(html).toContain('本地桥接');
    expect(html).toContain('http://127.0.0.1:18080');
    expect(html).toContain('type="password"');
    expect(html).toContain('已配置');
    expect(html).toContain('连接测试');
    expect(html).toContain('保存配置');
  });

  it('formats provider labels cleanly while preserving builtin ids', () => {
    expect(formatProviderLabel('custom', '本地私有源')).toBe('本地私有源');
    expect(formatProviderLabel('custom', '   ')).toBe('自定义源');
    expect(formatProviderLabel('custom', null)).toBe('自定义源');
    expect(formatProviderLabel('tencent', 'ignored')).toBe('tencent');
    expect(formatProviderLabel('sina')).toBe('sina');
    expect(formatProviderLabel(null)).toBe('—');
    expect(formatProviderLabel(undefined)).toBe('—');
  });
});
