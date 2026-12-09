'use strict';
const assert=require('node:assert/strict');
const {selectCompletedDailyBar,prepareDailyHistory}=require('./daily-quality');
const ts=d=>Math.floor(Date.parse(d+'T16:30:00+01:00')/1000);
const rows=['2026-11-25','2026-11-26','2026-11-27'].map(ts);
const quote={open:[90,100,105],high:[92,103,106],low:[89,98,104],close:[91,101,105],volume:[500,900,100]};
assert.deepEqual(selectCompletedDailyBar(rows,quote,'2026-11-26','ABB.ST'),{t:rows[1],o:100,h:103,l:98,c:101,v:900});
assert.equal(selectCompletedDailyBar(rows,quote,'2026-11-24','ABB.ST'),null); // do NOT take D-2
assert.equal(selectCompletedDailyBar(rows,quote,'2026-11-28','ABB.ST'),null); // do NOT take future
const invalid=structuredClone(quote);invalid.high[1]=99;
assert.throws(()=>selectCompletedDailyBar(rows,invalid,'2026-11-26','ABB.ST'),/invalid recent daily OHLCV/);
const zero=structuredClone(quote);zero.volume[1]=0;
assert.throws(()=>selectCompletedDailyBar(rows,zero,'2026-11-26','ABB.ST'),/invalid recent daily OHLCV/);
assert.equal(selectCompletedDailyBar(rows,zero,'2026-11-26','^OMX').v,0); // Index volume may be zero
const missing=structuredClone(quote);missing.close[1]=null;
assert.throws(()=>selectCompletedDailyBar(rows,missing,'2026-11-26','ABB.ST'),/invalid recent daily OHLCV/);
const duplicated=[rows[0],rows[1],rows[1]];const dupquote={open:[90,100,101],high:[92,103,104],low:[89,98,99],close:[91,101,102],volume:[500,900,1000]};
assert.throws(()=>selectCompletedDailyBar(duplicated,dupquote,'2026-11-26','ABB.ST'),/duplicate recent daily session/);
assert.throws(()=>selectCompletedDailyBar(rows,quote,'invalid','ABB.ST'),/DATA_NOT_READY/);
// Long-range path: malformed target cannot bypass recent-day validation.
const full=prepareDailyHistory(rows,quote,'2026-11-26','ABB.ST');
assert.deepEqual(full.bars.map(b=>b.t),rows.slice(0,2)); // future/partial dropped
assert.equal(full.target.c,101);
assert.equal(full.targetError,null);
for (const [sample,code] of [[invalid,'HIGH_BELOW_OPEN_CLOSE'],[zero,'VOLUME_INVALID'],[missing,'close_INVALID']]) {
  const x=prepareDailyHistory(rows,sample,'2026-11-26','ABB.ST');
  assert.equal(x.target,null);
  assert.deepEqual(x.bars.map(b=>b.t),[rows[0]]);
  assert.ok(x.targetError.includes(code));
}
const absent=prepareDailyHistory(rows,quote,'2026-11-28','ABB.ST');
assert.equal(absent.target,null);
assert.equal(absent.targetError,null);
const duplicate=prepareDailyHistory(duplicated,dupquote,'2026-11-26','ABB.ST');
assert.equal(duplicate.target,null);
assert.match(duplicate.targetError,/duplicate/);
assert.deepEqual(duplicate.bars.map(b=>b.t),[rows[0]]);
assert.equal(prepareDailyHistory(rows,zero,'2026-11-26','^OMX').target.v,0);
console.log('Recent and long-range Yahoo daily validation tests passed');
