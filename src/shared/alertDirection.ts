import type { AlertDirection } from './types';

/**
 * 告警方向的统一展示文案与配色语义。
 *
 * 三种方向：
 * - SURGE：快速放量（红 / 涨）
 * - SHRINK：快速缩量（绿 / 跌）
 * - PULLBACK：当日回踩到位（蓝 / 中性提示，不与红涨绿跌的涨跌语义冲突）
 *
 * 放在 shared 层是因为主进程（系统通知）与渲染进程（事件流、HUD）都要用同一套文案，
 * 避免「急缩」之类的误标在某一侧漏改。
 */

export interface AlertDirectionMeta {
  /** 完整文案，如「快速放量」 */
  label: string;
  /** 两字短文案，HUD 横幅用，如「急放」 */
  shortLabel: string;
  /** 事件流行 / 徽章的样式后缀 */
  tone: 'surge' | 'shrink' | 'pullback';
  /** 事件流徽章类名 */
  badgeClass: string;
}

const ALERT_DIRECTION_META: Record<AlertDirection, AlertDirectionMeta> = {
  SURGE: { label: '快速放量', shortLabel: '急放', tone: 'surge', badgeClass: 'badge-up' },
  SHRINK: { label: '快速缩量', shortLabel: '急缩', tone: 'shrink', badgeClass: 'badge-down' },
  PULLBACK: { label: '当日回踩到位', shortLabel: '回踩', tone: 'pullback', badgeClass: 'badge-flat' },
};

const UNKNOWN_DIRECTION_META: AlertDirectionMeta = {
  label: '未知方向',
  shortLabel: '异动',
  tone: 'pullback',
  badgeClass: 'badge-muted',
};

export function getAlertDirectionMeta(direction: AlertDirection): AlertDirectionMeta {
  // 历史库里可能存有早期版本写入的非法值，兜底成中性样式，绝不默认标成「急放」
  return ALERT_DIRECTION_META[direction] ?? UNKNOWN_DIRECTION_META;
}

export function getAlertDirectionLabel(direction: AlertDirection): string {
  return getAlertDirectionMeta(direction).label;
}

export function getAlertDirectionShortLabel(direction: AlertDirection): string {
  return getAlertDirectionMeta(direction).shortLabel;
}
