import { useEffect, useState } from 'react';
import type { FusionManualAction, FusionPositionRow, WatchlistItemRow } from '../../../shared/types';

export function FusionPositions() {
  const [items, setItems] = useState<WatchlistItemRow[]>([]);
  const [rows, setRows] = useState<FusionPositionRow[]>([]);
  const [symbol, select] = useState('');
  const [price, edit] = useState('');
  const [closing, confirm] = useState('');
  const [busy, setBusy] = useState(true);
  const [message, report] = useState('');
  const [replay, setReplay] = useState(false);

  useEffect(() => {
    let active = true;
    void Promise.all([window.api.getWatchlist(), window.api.getFusionPositions(), window.api.getMarketState()])
      .then(([list, positions, market]) => {
        if (!active) return;
        setItems(list);
        setRows(positions);
        setReplay(Boolean(market?.status.replay?.active));
        setBusy(false);
      }).catch(e => report(String(e)));
    return () => { active = false; };
  }, []);

  async function save(action: FusionManualAction) {
    setBusy(true);
    report('');
    try {
      setRows(await window.api.recordFusion(action));
      report(action.symbol + (action.kind === 'buy' ? ' 已登记买入' : ' 已登记平仓'));
      if (action.kind === 'buy') { select(''); edit(''); }
      confirm('');
    } catch (e) {
      report(String(e));
    } finally {
      setBusy(false);
    }
  }
  async function removePosition(symbol: string) { if (!window.confirm(`永久删除 ${symbol} 的手动持仓？`)) return; await window.api.deleteFusionPosition(symbol); setRows((x) => x.filter((r) => r.symbol !== symbol)); }

  const valid = Number.isFinite(Number(price)) && Number(price) > 0;
  return <div style={{ fontSize: 12, marginTop: 12 }}>
    <strong>手动研究持仓</strong>
    <p className="setting-desc">{replay ? '回放期间只读' : '按北京时间登记，仅更新本地记录，不会下单。每个标的保留最近一笔。'}</p>
    {!replay && <form className="fusion-manual" onSubmit={e => {
      e.preventDefault();
      if (!busy && symbol && valid) void save({ kind: 'buy', symbol, price: Number(price) });
    }}>
      <select aria-label="自选标的" className="text-input" value={symbol} disabled={busy}
        onChange={e => { select(e.target.value); edit(''); confirm(''); report(''); }}>
        <option value="">{items.length ? '选择自选标的' : '请先添加自选股'}</option>
        {items.map(w => <option key={w.symbol} value={w.symbol}
          disabled={rows.some(r => r.symbol === w.symbol && r.status === 'OPEN')}>
          {w.name} · {w.symbol}
        </option>)}
      </select>
      <input className="text-input" type="number" aria-label="买入价（元）" placeholder="买入价（元）"
        step="any" min="0" value={price} disabled={busy} onChange={e => edit(e.target.value)} />
      <button className="btn" disabled={busy || !symbol || !valid}>登记买入</button>
      {price && !valid && <span className="tone-warn">请输入正数</span>}
    </form>}
    <div role="status">{message}</div>
    {!busy && !rows.length && <p className="setting-desc">暂无研究持仓</p>}
    {rows.map(r => <div key={r.symbol} className="setting-row">
      <div>{r.name} · {r.symbol}　{r.status === 'OPEN' ? '持仓中' : '已平仓'}
        <div className="setting-desc">登记日 {r.entryDate}　买入价 {r.entryPrice} 元</div>
      </div>
      {!replay && r.status === 'OPEN' && (closing === r.symbol ? <div>
        <button className="btn" disabled={busy} onClick={() => confirm('')}>取消</button>
        <button className="btn btn-danger" disabled={busy}
          onClick={() => void save({ kind: 'close', symbol: r.symbol, version: r.updatedAt })}>确认平仓</button>
      </div> : <><button className="btn" disabled={busy} onClick={() => confirm(r.symbol)}>手动平仓</button><button className="btn btn-danger" disabled={busy} onClick={() => void removePosition(r.symbol)}>删除记录</button></>)}
    </div>)}
  </div>;
}
