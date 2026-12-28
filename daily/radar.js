'use strict';
const fs=require('node:fs');
const {getMembersForSession}=require('../omxs30-membership');
const {closed}=require('../data-date');
const ndx=require('./ndx.json');
const holidays={SE:closed,US:new Set(('2026-01-01 2026-01-19 2026-02-16 2026-04-03 2026-05-25 2026-06-19 2026-07-03 2026-09-07 2026-11-26 2026-12-25 '+
'2027-01-01 2027-01-18 2027-02-15 2027-03-26 2027-05-31 2027-06-18 2027-07-05 2027-09-06 2027-11-25 2027-12-24').split(' '))};
const today=()=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Stockholm'}).format(new Date());
function session(m,date){
 if(!/^202[67]-\d\d-\d\d$/.test(date))throw Error('Kontrollera handelskalender');
 return ![0,6].includes(new Date(date).getUTCDay())&&!holidays[m].has(date);
}
function previous(m,date){
 let t=Date.parse(date);
 do date=new Date(t-=86400000).toISOString().slice(0,10);while(!session(m,date));
 return date;
}
async function json(url){
 const r=await fetch(url,{headers:{'User-Agent':'Mozilla/5.0'},signal:AbortSignal.timeout(8500)});
 if(!r.ok)throw Error('HTTP '+r.status);
 return r.json();
}
function metrics(result,days){
 const values=new Map();
 result.timestamp.forEach((s,i)=>values.set(new Date(s*1000).toISOString().slice(0,10),result.indicators.quote[0].close[i]));
 const c=days.map(d=>values.get(d));
 if(!c.every(x=>Number.isFinite(x)&&x>0))throw Error('Datum eller kurs saknas');
 const close=c[0],mean=n=>c.slice(0,n).reduce((a,b)=>a+b)/n;
 return {close,sma20:mean(20),sma50:mean(50),month:100*(close/c[21]-1),quarter:100*(close/c[63]-1)};
}
async function quote(symbol,days){
 for(const host of ['query1','query2']){
  try{
   const r=await json('https://'+host+'.finance.yahoo.com/v8/finance/chart/'+encodeURIComponent(symbol)+'?range=6mo&interval=1d');
   return metrics(r.chart.result[0],days);
  }catch{}
 }
 return null;
}
function rank(rows,index){
 const seen=new Set(),top=[];
 for(const a of rows){
  if(!a||![a.close,a.sma20,a.sma50,a.month,a.quarter,index.month,index.quarter].every(Number.isFinite)||Math.min(a.close,a.sma20,a.sma50)<=0)continue;
  const rs1=a.month-index.month,rs3=a.quarter-index.quarter;
  const votes=[a.close-a.sma20,a.close-a.sma50,a.month,a.quarter,rs1,rs3].map(Math.sign);
  const sum=votes.reduce((x,y)=>x+y);
  const dir=Math.sign(sum)||Math.sign(a.close-a.sma50)||Math.sign(a.month)||Math.sign(rs3);
  if(!dir)continue;
  const agree=votes.filter(x=>x===dir).length;
  const score=dir*(0.6*rs1+0.4*rs3);
  top.push({...a,side:dir===1?'LONG':'SHORT',agree,score,rs1,rs3});
 }
 top.sort((a,b)=>b.agree-a.agree||b.score-a.score||a.ticker.localeCompare(b.ticker));
 const picks=[];
 for(const a of top){
  const company=a.ticker==='GOOGL'?'GOOG':a.ticker;
  if(seen.has(company))continue;
  seen.add(company);picks.push(a);
  if(picks.length===3)break;
 }
 return picks;
}
async function scan(m,date){
 const days=[previous(m,date)];
 while(days.length<64)days.push(previous(m,days.at(-1)));
 const members=m==='SE'?getMembersForSession(date):ndx.tickers.map(t=>[t,t]);
 const base={asOf:days[0],open:session(m,date),total:members.length,valid:0,picks:[]};
 if(m==='US'&&(date<ndx.asOf||date>=ndx.reviewBefore))return {...base,error:'Kontrollera indexmedlemmar'};
 const benchmark=m==='SE'?'^OMX':'^NDX';
 const cache=new Map();
 if(m==='US')try{
  const board=await json('https://raw.githubusercontent.com/alexgianni777-tech/edgeai/main/public/cross-asset.json');
  if(board.mode==='RESEARCH_ONLY'&&board.membership.asOf===ndx.asOf)
   for(const a of board.assets)if(a.status==='WATCH'&&a.dataDate===days[0]&&a.momentumPct)
    cache.set(a.ticker,{close:a.close,sma20:a.sma20,sma50:a.sma50,month:a.momentumPct.sessions21,quarter:a.momentumPct.sessions63});
 }catch{}
 const load=t=>cache.get(t)||quote(t,days);
 const index=await load(benchmark);
 if(!index)return {...base,error:'Indexdata saknas'};
 const rows=[];
 for(let i=0;i<members.length;i+=5){
  await Promise.all(members.slice(i,i+5).map(async ([ticker,name])=>{
   const a=await load(ticker);
   if(a)rows.push({...a,ticker,name});
  }));
  if(cache.size<90)await new Promise(r=>setTimeout(r,350));
 }
 base.valid=rows.length;
 if(rows.length<members.length*0.9)return {...base,error:'Under 90 % täckning'};
 return {...base,picks:rank(rows,index)};
}
function message(report){
 const lines=['AG Invest · '+report.date,'3 + 3 · Teknisk bevakning · inga ordersignaler'];
 for(const [m,b] of Object.entries(report.markets)){
  lines.push('',(m==='SE'?'OMXS30':'Nasdaq 100')+' · '+b.asOf+' · '+b.valid+'/'+b.total+(b.open?'':' · stängt idag'));
  if(b.error)lines.push(b.error);
  b.picks.forEach((a,i)=>lines.push((i+1)+'. '+a.name+' '+a.side+' · '+a.close.toFixed(2)+(m==='SE'?' SEK':' USD')+' · '+a.agree+'/6 · RS21 '+a.rs1.toFixed(1)+' pp'));
 }
 return lines.concat('','RS21 = 21 dagars utveckling jämfört med index. 6/6 anger samstämmighet, inte sannolikhet. Veckofiltret gäller separat.').join('\n');
}
async function main(){
 const date=today(),file='daily/'+date+'.json',sent='daily/'+date+'.sent';
 if(fs.existsSync(sent)||!['SE','US'].some(m=>session(m,date)))return;
 if(process.argv[2]==='send'){
  const report=JSON.parse(fs.readFileSync(file));
  if(report.date!==date||!report.complete)throw Error('Ofullständig rapport');
  const {TELEGRAM_TOKEN,TELEGRAM_CHAT_ID}=process.env;
  if(!TELEGRAM_TOKEN||!TELEGRAM_CHAT_ID)throw Error('Telegramkonfiguration saknas');
  const res=await fetch('https://api.telegram.org/bot'+TELEGRAM_TOKEN+'/sendMessage',{
   method:'POST',headers:{'Content-Type':'application/json'},signal:AbortSignal.timeout(20000),
   body:JSON.stringify({chat_id:TELEGRAM_CHAT_ID,text:message(report)})});
  if(!res.ok||!(await res.json()).result?.message_id)throw Error('Telegram saknar kvittens');
  fs.writeFileSync(sent,new Date().toISOString()+'\n');return;
 }
 if(fs.existsSync(file)&&JSON.parse(fs.readFileSync(file)).complete)return;
 const markets={SE:await scan('SE',date),US:await scan('US',date)};
 const report={date,markets,complete:Object.values(markets).every(b=>b.picks.length===3),mode:'WATCH_ONLY'};
 console.log(message(report));
 fs.writeFileSync(file,JSON.stringify(report,null,2)+'\n');
}
module.exports={rank,previous,session,metrics,message};
if(require.main===module)main().catch(e=>{console.error(e.message);process.exitCode=1});
