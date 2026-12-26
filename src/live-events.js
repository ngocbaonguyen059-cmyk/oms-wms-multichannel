export function watchWarehouse({warehouseId, userId, after=0, onChange, onStatus, onAccessLost}) {
  const url=`/api/v1/warehouses/${encodeURIComponent(warehouseId)}/events?after=${after}&user=${encodeURIComponent(userId)}`;
  const source=new EventSource(url);
  let timer, closed=false, lastCursor=after;
  const changed=event=>{
    const id=Number(event.lastEventId);
    if (event.type==='warehouse' && id<=lastCursor) return;
    lastCursor=id;
    clearTimeout(timer);
    timer=setTimeout(()=>{ if(!closed) onChange(lastCursor); },120);
  };
  source.addEventListener('warehouse',changed);
  source.addEventListener('reset',changed);
  source.addEventListener('ready',()=>onStatus?.('connected'));
  source.addEventListener('error',()=>onStatus?.('reconnecting'));
  source.addEventListener('access-lost',()=>{source.close(); onAccessLost?.();});
  return ()=>{closed=true;clearTimeout(timer);source.close();};
}
