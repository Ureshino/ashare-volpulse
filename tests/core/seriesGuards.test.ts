import { describe, expect, it } from 'vitest';
import {
  getCybScopeGroup,
  hasCybCrossSourceMismatch,
  resolveActiveCybScopeGroup,
} from '../../src/shared/seriesGuards';

describe('seriesGuards custom CYB scope group', () => {
  it('maps custom source to isolated custom group by default and respects explicit override', () => {
    expect(getCybScopeGroup('tencent')).toBe('tx_sina');
    expect(getCybScopeGroup('sina')).toBe('tx_sina');
    expect(getCybScopeGroup('eastmoney')).toBe('em_hithink');
    expect(getCybScopeGroup('hithink')).toBe('em_hithink');
    expect(getCybScopeGroup('custom')).toBe('custom');
    expect(getCybScopeGroup('custom', 'tx_sina')).toBe('tx_sina');
    expect(getCybScopeGroup('custom', 'em_hithink')).toBe('em_hithink');
    expect(getCybScopeGroup('unknown')).toBeNull();
  });

  it('flags cross-source mismatch between custom and tx_sina when isolated, and allows when mapped', () => {
    expect(
      hasCybCrossSourceMismatch({
        symbol: '399006.SZ',
        prevBars: [{ source: 'tencent' }],
        todayBars: [{ source: 'custom' }],
        liveSnap: { source: 'custom' },
      })
    ).toBe(true);

    expect(
      hasCybCrossSourceMismatch({
        symbol: '399006.SZ',
        prevBars: [{ source: 'tencent' }],
        todayBars: [{ source: 'custom' }],
        liveSnap: { source: 'custom' },
        customCybScopeGroup: 'tx_sina',
      })
    ).toBe(false);

    expect(
      resolveActiveCybScopeGroup({
        symbol: '399006.SZ',
        todayBars: [{ source: 'custom' }],
        liveSnap: { source: 'tencent' },
      })
    ).toEqual({ group: null, conflict: true });

    expect(
      resolveActiveCybScopeGroup({
        symbol: '399006.SZ',
        todayBars: [{ source: 'custom' }],
        liveSnap: { source: 'tencent' },
        customCybScopeGroup: 'tx_sina',
      })
    ).toEqual({ group: 'tx_sina', conflict: false });
  });
});
