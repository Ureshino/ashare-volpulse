import { expect, it } from 'vitest';
import { parseTencentIntradayResponse } from '../../src/main/providers/tencentProvider';
it('腾讯科创板分时量按股解析', () => {
  const symbol = '688502.SH';
  const [day] = parseTencentIntradayResponse({ data: { sh688502: { data: [
    { date: '20261230', data: ['0931 420.88 40570 17064173.00','0932 419.88 53096 22342339.00'] }
  ] } } }, symbol);
  expect(day.bars[0].cumVolume).toBe(40570);
});
