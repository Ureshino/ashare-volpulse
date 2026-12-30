export type SettingsSubPage = 'monitor' | 'thresholds' | 'desktop' | 'plugins' | 'system';

export const DEFAULT_SETTINGS_SUBPAGE: SettingsSubPage = 'monitor';

export interface SettingsSubPageMeta {
  readonly id: SettingsSubPage;
  readonly label: string;
  readonly desc: string;
}

export const SETTINGS_SUBPAGES: readonly SettingsSubPageMeta[] = [
  {
    id: 'monitor',
    label: '行情与监控',
    desc: '指数展示与急缩放参数',
  },
  {
    id: 'thresholds',
    label: '阈值提醒',
    desc: '两市成交额与指数价位',
  },
  {
    id: 'desktop',
    label: '外观与窗口',
    desc: '悬浮窗、缩放与老板键',
  },
  {
    id: 'plugins',
    label: '插件扩展',
    desc: '单文件 JS 策略与外发',
  },
  {
    id: 'system',
    label: '数据与系统',
    desc: 'API Key、存储与更新',
  },
] as const;

export interface SettingsNavIndicator {
  readonly tone: 'warn' | 'accent';
  readonly label: string;
}

export function resolveSettingsNavIndicators(input: {
  monitorDirty: boolean;
  thresholdsDirty: boolean;
  customProviderDirty?: boolean;
  pluginsDirty?: boolean;
  pluginsAttention?: boolean;
  bossKeyConflict: boolean;
  hasUpdate: boolean;
}): Record<SettingsSubPage, SettingsNavIndicator | null> {
  return {
    monitor: input.monitorDirty
      ? { tone: 'warn', label: '监控参数有未保存草稿' }
      : null,
    thresholds: input.thresholdsDirty
      ? { tone: 'warn', label: '阈值规则有未保存草稿' }
      : null,
    desktop: input.bossKeyConflict
      ? { tone: 'warn', label: '全局老板键存在冲突' }
      : null,
    plugins: input.pluginsAttention
      ? { tone: 'warn', label: '插件存在熔断或本地待确认修改' }
      : input.pluginsDirty
        ? { tone: 'warn', label: '插件配置有未保存草稿' }
        : null,
    system: input.customProviderDirty
      ? { tone: 'warn', label: '自定义数据源有未保存草稿' }
      : input.hasUpdate
        ? { tone: 'accent', label: '发现可用新版本' }
        : null,
  };
}

export function resolveNextSettingsSubPageByKey(
  current: SettingsSubPage,
  key: string
): SettingsSubPage | null {
  const index = SETTINGS_SUBPAGES.findIndex((item) => item.id === current);
  if (index === -1) return null;

  switch (key) {
    case 'ArrowDown':
    case 'ArrowRight':
      return SETTINGS_SUBPAGES[(index + 1) % SETTINGS_SUBPAGES.length].id;
    case 'ArrowUp':
    case 'ArrowLeft':
      return SETTINGS_SUBPAGES[(index - 1 + SETTINGS_SUBPAGES.length) % SETTINGS_SUBPAGES.length].id;
    case 'Home':
      return SETTINGS_SUBPAGES[0].id;
    case 'End':
      return SETTINGS_SUBPAGES[SETTINGS_SUBPAGES.length - 1].id;
    default:
      return null;
  }
}

export function resolveSettingsSubPageOnCleanupPrompt(
  current: SettingsSubPage,
  cleanupPromptSeq: number,
  lastHandledSeq: number
): SettingsSubPage {
  return cleanupPromptSeq > lastHandledSeq ? 'system' : current;
}
