'use strict';
// Only adopt a matching COMPLETED Yahoo 1d session from the same source.
// Never extrapolate from intraday data or silently use the prior session.
function selectCompletedDailyBar(timestamps, quote, targetDate, ticker) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(targetDate) || !Array.isArray(timestamps) ||
      !quote || !Array.isArray(quote.close)) {
    throw new Error('DATA_NOT_READY: invalid recent daily response');
  }
  let found = null;
  for (let i=0; i<timestamps.length; i++) {
    const t=timestamps[i];
    if (!Number.isFinite(t)||Math.abs(t)>8.64e12) continue;
    if (new Date(t*1000).toISOString().slice(0,10)!==targetDate) continue;
    if (found) throw new Error('DATA_NOT_READY: duplicate recent daily session '+ticker);
    const o=quote.open?.[i], h=quote.high?.[i], l=quote.low?.[i], c=quote.close?.[i];
    const v=quote.volume?.[i];
    const defects = [];
    for (const [field,value] of Object.entries({open:o,high:h,low:l,close:c})) {
      if (!Number.isFinite(value)||value<=0) defects.push(field+'_INVALID');
    }
    if (!defects.length) {
      if (h<l) defects.push('HIGH_BELOW_LOW');
      if (h+1e-8<Math.max(o,c)) defects.push('HIGH_BELOW_OPEN_CLOSE');
      if (l-1e-8>Math.min(o,c)) defects.push('LOW_ABOVE_OPEN_CLOSE');
    }
    if (!Number.isFinite(v)||v<0||(ticker!=='^OMX'&&v===0)) defects.push('VOLUME_INVALID');
    if (defects.length) throw new Error('DATA_NOT_READY: invalid recent daily OHLCV '+ticker+' '+targetDate+' ['+defects.join(',')+']');
    found={t,o,h,l,c,v};
  }
  return found; // null is NOT an invitation to borrow D-2.
}
// The long history must pass the same target-date check as the recent range.
 // Never keep a malformed D-1 candle alongside a recovered one.
function prepareDailyHistory(timestamps,quote,targetDate,ticker) {
  if (!Array.isArray(timestamps)||!quote||!Array.isArray(quote.close)) throw new Error('DATA_NOT_READY: invalid long daily response');
  const bars=[];
  let target=null, targetError=null;
  try {
    target=selectCompletedDailyBar(timestamps,quote,targetDate,ticker);
  } catch(e) { targetError=e.message; }
  for (let i=0;i<timestamps.length;i++) {
    const t=timestamps[i];
    if (!Number.isFinite(t)||Math.abs(t)>8.64e12) throw new Error('DATA_NOT_READY: invalid timestamp '+ticker);
    const date=new Date(t*1000).toISOString().slice(0,10);
    if(date>=targetDate) continue; // future or partial sessions never enter the series
    if(quote.close[i]==null) continue; // preserve existing missing-history behavior
    bars.push({t,o:quote.open?.[i],h:quote.high?.[i],l:quote.low?.[i],c:quote.close[i],v:quote.volume?.[i]??0});
  }
  if(target)bars.push(target);
  bars.sort((a,b)=>a.t-b.t);
  return {bars,target,targetError};
}
module.exports={selectCompletedDailyBar,prepareDailyHistory};
