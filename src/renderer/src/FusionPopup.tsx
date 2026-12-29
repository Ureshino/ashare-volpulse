import { useEffect, useState } from 'react';
import type { AlertDispatchPayload } from '../../shared/types';

export function FusionPopup() {
  const [event, setEvent] = useState<AlertDispatchPayload | null>(null);
  useEffect(() => window.api.onAlertTriggered((next) => {
    if (next.eventType === 'FUSION_BUY' || next.eventType === 'FUSION_SELL') setEvent(next);
  }), []);
  useEffect(() => { if (!event) return; const t = window.setTimeout(() => setEvent(null), 25_000); return () => window.clearTimeout(t); }, [event]);
  if (!event) return null;
  const buy = event.eventType === 'FUSION_BUY';
  return <div className={`fusion-popup ${buy ? 'buy' : 'sell'}`} role="alert">
    <div className="fusion-popup-head"><strong>{buy ? '📈 Fusion 买入候选' : '📉 Fusion 卖出候选'}</strong><button type="button" onClick={() => setEvent(null)}>×</button></div>
    <div className="fusion-popup-symbol">{event.name} · {event.symbol}</div>
    <div className="fusion-popup-reason">{event.fusionMeta?.ruleSummary ?? event.message}</div>
    <div className="fusion-popup-meta">{event.fusionMeta?.invalidation ?? '仅作研究提醒，不执行下单'}</div>
  </div>;
}
