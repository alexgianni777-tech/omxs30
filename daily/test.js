const assert=require('node:assert/strict');
const {previous,session,rank,metrics,message}=require('./radar');
assert.equal(previous('SE','2026-12-28'),'2026-12-23');
assert.equal(previous('US','2026-12-28'),'2026-12-24');
assert.equal(previous('SE','2027-01-04'),'2026-12-30');
assert.equal(previous('US','2027-01-04'),'2026-12-31');
assert(!session('US','2026-12-25'));
const idx={month:0,quarter:0};
const up={close:12,sma20:10,sma50:9,month:7,quarter:12};
const rows=['GOOG','GOOGL','X','A'].map(ticker=>({...up,ticker,name:ticker}));
rows.push({ticker:'Z',name:'Z',close:3,sma20:6,sma50:7,month:-12,quarter:-20});
const picks=rank(rows,idx);
assert.equal(picks.length,3);
assert.equal(picks[0].side,'SHORT');
assert.equal(picks[1].side,'LONG');
assert.equal(rank(rows.slice(0,2),idx).length,1);
assert.deepEqual(rank(rows.reverse(),idx),picks);
assert.deepEqual(rank([{...up,close:null}],idx),[]);
assert.throws(()=>metrics({timestamp:[]},['2026-12-24']));
const b={picks,open:true,asOf:'2026-12-23',valid:30,total:30};
assert.equal(message({date:'2026-12-28',markets:{SE:b,US:b}}).match(/LONG|SHORT/g).length,6);


// Regression fixtures: no network call, no actual Telegram message.
const {scan,completeReport}=require('./radar');
(async()=>{
 const markets=['SE','US'];
 const current=(market,date,picks)=>({open:session(market,date),asOf:previous(market,date),total:30,valid:30,picks});
 const make=(date,marketData)=>({date,markets:marketData,mode:'WATCH_ONLY'});
 const targets=rank(rows.map(a=>({...a,weeklyVol:0.03})),idx);
 for(const date of ['2026-12-31','2027-01-06']){
  const calls=[];
  const quotes=async(t,days)=>{
   calls.push(t);
   assert.equal(days[0],previous('US',date));
   if(t==='^NDX')return {...idx,close:10,sma20:10,sma50:10,weeklyVol:.02};
   if(t==='^OMX'||t.endsWith('.ST'))throw Error('Closed market must not be queried');
   return {...up,weeklyVol:.03};
  };
  const noPause=async()=>{};
  const se=await scan('SE',date,quotes,noPause);
  assert.deepEqual(se,{asOf:previous('SE',date),open:false,total:0,valid:0,picks:[]});
  assert.equal(calls.length,0);
  const us=await scan('US',date,quotes,noPause);
  assert.equal(us.picks.length,3);
  assert.equal(us.asOf,date==='2026-12-31'?'2026-12-30':'2027-01-05');
  const report=make(date,{SE:se,US:us});
  assert(completeReport(report,date));
  assert.equal(message(report).match(/LONG|SHORT/g).length,3);
  assert.match(message(report),/Sverige · Stängt idag/);
  const staleClosed={...report,markets:{...report.markets,SE:{...se,picks:targets}}};
  assert(!completeReport(staleClosed,date));
  assert.equal(message(staleClosed).match(/LONG|SHORT/g).length,3);
  const missingUS={...report,markets:{SE:se,US:{...us,error:'Indexdata saknas',picks:[]}}};
  assert(!completeReport(missingUS,date));
 }
 const date='2026-12-30';
 const se=current('SE',date,targets),us=current('US',date,targets);
 assert(completeReport(make(date,{SE:se,US:us}),date));
 assert(!completeReport(make(date,{SE:se,US:{...us,picks:[],error:'Indexdata saknas'}}),date));
 assert(!completeReport(make(date,{SE:se,US:{...us,asOf:'2026-12-28'}}),date));
 assert(!completeReport(make(date,{SE:se,US:{...us,picks:us.picks.map(p=>({...p,target:null}))}}),date));
 const closed='2027-01-01';
 assert(!completeReport(make(closed,Object.fromEntries(markets.map(m=>[m,current(m,closed,[])]))),closed));
 console.log('Split-market holidays, no closed-market quote calls, complete/partial/closed reports and no phantom Swedish picks passed.');
})().catch(e=>{console.error(e);process.exitCode=1});
