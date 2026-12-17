'use strict';

const fs = require('fs');
const { validateAndAggregateIntraday } = require('./intraday-quality');
const { selectCompletedDailyBar } = require('./daily-quality');


/**
 * ============================================================
 *  OMXS30 SCREENER — dag/vecka  ·  kör:  node screener.js
 * ============================================================
 *  Hämtar ~13 mån dagsdata (Yahoo Finance) för OMXS30 + indexet
 *  och producerar:
 *
 *   0. MARKNADSVÄDER  — indexets eget läge (trend, RSI, 5d).
 *                       Long-setups fungerar bäst i medvind.
 *   1. MOMENTUM       — starkast relativ styrka MOT INDEX,
 *                       i trend, ej överköpt. (Fortsättnings-long)
 *   2. SQUEEZE/UTBROTT — Bollinger-banden hoptryckta nära högsta
 *                       = laddad fjäder, rörelse nära förestående.
 *   3. STUDS          — kraftigt översåld (RSI + under nedre
 *                       Bollinger) men intakt längre trend.
 *   4. SVAGAST        — i fallande trend; undvik long / short-idé.
 *
 *  Varje kandidat får en TRADE-PLAN: entry ≈ senaste, stop på
 *  1.2×ATR, mål +1% och 1R, samt R/R. Plus volym- och 52v-info.
 *
 *  FÄRSKHETSVAKT: varje ticker kontrolleras mot senaste handelsdag.
 *  Gammal (cachad) data ger retry mot andra Yahoo-värden, och om
 *  den kvarstår skrivs en ⚠-varning överst i utskriften istället
 *  för att gammal data tyst presenteras som färsk.
 *
 *  Detta är ett URVALSVERKTYG — ingen köpsignal. Du väljer,
 *  du sätter risken, och 0 trades en dag utan läge är ett beslut.
 *
 *  OBS: OMXS30-sammansättningen revideras halvårsvis — verifiera
 *  TICKERS mot Nasdaq OMX Nordic och justera vid behov.
 * ============================================================
 */

const INDEX_TICKER = '^OMX';
const { getMembersForSession, exceptionsForSession } = require('./omxs30-membership');
const { previousWeekday } = require('./data-date');
const selectedReportDay = process.env.REPORT_DATE || require('./report-date')();
// Membership follows the report/decision date (the day a new trade may be entered).
// D-1 market prices are independent; using D-1 for membership would suggest
// an ex-member on Dec 1 after official reconstitution.
const constituentAsOf = selectedReportDay;
const TICKERS = getMembersForSession(constituentAsOf);
// This is a conservative 30-stock tradeable cohort. Temporary Nov 26–30
// SKF Vertevo membership is recorded but NOT auto-ranked without OHLC/OOS proof.
const temporaryExceptions = exceptionsForSession(constituentAsOf);


/* ------------------------- config (redigera fritt) ------------------------- */
// Sätt din riskbudget per trade i kronor (det belopp du tål att förlora om stoppen nås).
// När den är satt räknar planen ut antal aktier åt dig. Lämna null för att hoppa över.
const RISK_PER_TRADE_SEK = null;   // t.ex. 300 = max ~300 kr förlust om stoppen nås
const LOG_CANDIDATES = true;       // skriver dagens kandidater till candidates-log.csv

// RAPPORTKALENDER — fyll i nästa rapportdatum per bolag (YYYY-MM-DD) en gång per kvartal.
// Hämtas från Avanza eller bolagens IR-kalender. Screenern varnar då automatiskt om en
// kandidat har rapport inom EARNINGS_WARN_DAYS — du vill sällan daytrada in i en rapport.
// Exempel: 'VOLV-B.ST': '2026-07-18'
const EARNINGS = require('./earnings-upcoming.json').dates;
const EARNINGS_WARN_DAYS = 5;

/* ------------------------- data ------------------------- */
// Räknar hur många handelsdagar (mån–fre) den senaste stapeln ligger efter.
// 0 = färsk (senaste handelsdag eller idag). Ingen helgdagskalender —
// svenska röda dagar kan ge falsklarm; hellre en varning för mycket än en för lite.
function tradingDaysBehind(lastBarDate) {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  const lastD = new Date(lastBarDate);
  lastD.setUTCHours(0, 0, 0, 0);
  let count = 0;
  while (d > lastD) {
    const dow = d.getUTCDay();
    if (dow !== 0 && dow !== 6) count++;
    d.setUTCDate(d.getUTCDate() - 1);
    if (count > 10) break; // skydd mot oändlig loop vid trasiga datum
  }
  // Senaste handelsdagens stängning är färskast möjliga när vi kör före/under dagens handel:
  // 1 vardag "efter" räknas därför som färskt (0), 2+ som gammalt.
  return Math.max(0, count - 1);
}

function expectedDataDate() {
  const report = process.env.REPORT_DATE;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(report || '')) return null;
  const d = new Date(report + 'T00:00:00Z');
  do d.setUTCDate(d.getUTCDate() - 1);
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6);
  return d.toISOString().slice(0, 10);
}

async function reconstructDailyFromIntraday(ticker, targetDate) {
  const hosts = ['query2.finance.yahoo.com', 'query1.finance.yahoo.com'];
  let lastErr;
  for (const host of hosts) {
    try {
      const url = `https://${host}/v8/finance/chart/${encodeURIComponent(ticker)}?range=5d&interval=5m&includePrePost=false&events=div%2Csplits`;
      const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const j = await res.json();
      const r = j?.chart?.result?.[0], q = r?.indicators?.quote?.[0];
      if (!r?.timestamp || !q) throw new Error('no intraday data');
      return validateAndAggregateIntraday(r.timestamp, q, targetDate, ticker);
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('intraday reconstruction failed');
}

// The shorter 1-month daily range can expose an exact D-1 candle before
// Yahoo's long historical range has refreshed. Check both hosts and accept
// ONLY a fully validated target-date 1d OHLCV bar; otherwise fail closed to
// existing intraday reconstruction (which must itself pass strict QA).
async function fetchRecentConfirmedDaily(ticker, targetDate) {
  const hosts=['query1.finance.yahoo.com','query2.finance.yahoo.com'];
  let lastErr;
  for (const host of hosts) {
    try {
      const url=`https://${host}/v8/finance/chart/${encodeURIComponent(ticker)}?range=1mo&interval=1d&events=div%2Csplit`;
      const res=await fetch(url,{headers:{'User-Agent':'Mozilla/5.0'}});
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const j=await res.json(),r=j?.chart?.result?.[0],q=r?.indicators?.quote?.[0];
      const bar=selectCompletedDailyBar(r?.timestamp,q,targetDate,ticker);
      if (!bar) throw new Error('target D-1 session missing from recent daily range');
      return bar;
    } catch (e) { lastErr=e; }
  }
  throw lastErr || new Error('recent 1d target unavailable');
}

async function fetchDaily(ticker, days = 400, tries = 3) {
  const to = Math.floor(Date.now() / 1000);
  const from = to - days * 86400;
  // Two Yahoo hosts; rotate on failure (one is often rate-limited while the other works)
  const hosts = ['query1.finance.yahoo.com', 'query2.finance.yahoo.com'];
  let lastErr;
  for (let attempt = 0; attempt < tries; attempt++) {
    const host = hosts[attempt % hosts.length];
    const url = `https://${host}/v8/finance/chart/${encodeURIComponent(ticker)}` +
                `?period1=${from}&period2=${to}&interval=1d&events=div%2Csplit`;
    try {
      const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const j = await res.json();
      const r = j?.chart?.result?.[0];
      if (!r?.timestamp) throw new Error('no data');
      const q = r.indicators.quote[0];
      const bars = [];
      for (let i = 0; i < r.timestamp.length; i++) {
        if (q.close[i] == null) continue;
        bars.push({ t: r.timestamp[i], o: q.open[i], h: q.high[i], l: q.low[i], c: q.close[i], v: q.volume[i] ?? 0 });
      }
      if (bars.length < 220) throw new Error(`only ${bars.length} bars`);

      // Source consistency: if the long 1d range lags, first try Yahoo's
      // short 1d range. Never synthesize or accept a D-2 candle as D-1.
      // Only if BOTH daily hosts fail do we try strictly validated 5m reconstruction.
      const targetDate = expectedDataDate();
      if (targetDate && !bars.some(b => new Date(b.t * 1000).toISOString().slice(0,10) === targetDate)) {
        let repaired, method;
        let dailyError;
        try {
          repaired = await fetchRecentConfirmedDaily(ticker, targetDate);
          method = 'RECENT_DAILY';
        } catch (e) {
          dailyError = e;
          try {
            repaired = await reconstructDailyFromIntraday(ticker, targetDate);
            method = 'INTRADAY';
          } catch (intradayError) {
            throw new Error(`D-1 recovery unavailable for ${ticker}: recent daily (${dailyError.message}); validated intraday (${intradayError.message})`);
          }
        }
        bars.push(repaired);
        bars.sort((a,b) => a.t - b.t);
        console.log(`REPAIRED_${method} ${ticker} ${targetDate} O=${repaired.o} H=${repaired.h} L=${repaired.l} C=${repaired.c} V=${repaired.v}`);
      }

      // --- FÄRSKHETSVAKT ---
      // Cachad/gammal serie? Behandla som fel → retry roterar till andra värden.
      // Kvarstår den på sista försöket: acceptera datan men FLAGGA den, så att
      // digesten kan varna högst upp istället för att tyst visa gammalt som nytt.
      const lastBarDate = new Date(bars[bars.length - 1].t * 1000);
      const staleDays = tradingDaysBehind(lastBarDate);
      if (staleDays > 0) {
        if (attempt < tries - 1) {
          throw new Error(`stale data: senaste stapel ${lastBarDate.toISOString().slice(0, 10)} (${staleDays} handelsdag(ar) gammal)`);
        }
        bars.staleDays = staleDays;
        bars.staleDate = lastBarDate.toISOString().slice(0, 10);
      }
      return bars;
    } catch (e) {
      lastErr = e;
      if (attempt < tries - 1) await new Promise(r => setTimeout(r, 600 * (attempt + 1))); // backoff
    }
  }
  throw lastErr;
}

/* ---------------------- indikatorer ---------------------- */
const last = a => a[a.length - 1];
function sma(xs, n, off = 0) {
  const end = xs.length - off;
  if (end < n) return null;
  let s = 0; for (let i = end - n; i < end; i++) s += xs[i];
  return s / n;
}
function rsi14(closes) {
  const n = 14;
  if (closes.length < 2 * n + 1) return null; // need warmup for Wilder's EMA
  // Seed: simple average over first n changes (warmup period)
  let avgG = 0, avgL = 0;
  const seed = closes.length - 2 * n;
  for (let i = seed; i < seed + n; i++) {
    const d = closes[i] - closes[i - 1];
    d > 0 ? avgG += d : avgL -= d;
  }
  avgG /= n; avgL /= n;
  // Wilder's EMA smoothing for the remaining n bars
  for (let i = seed + n; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    avgG = (avgG * (n - 1) + (d > 0 ? d : 0)) / n;
    avgL = (avgL * (n - 1) + (d < 0 ? -d : 0)) / n;
  }
  return avgL === 0 ? 100 : 100 - 100 / (1 + avgG / avgL);
}
function ret(closes, days) {
  if (closes.length < days + 1) return null;
  return (last(closes) / closes[closes.length - 1 - days] - 1) * 100;
}
function atr(bars, n = 14) {
  if (bars.length < n + 1) return null;
  let s = 0;
  for (let i = bars.length - n; i < bars.length; i++) {
    s += Math.max(bars[i].h - bars[i].l,
                  Math.abs(bars[i].h - bars[i - 1].c),
                  Math.abs(bars[i].l - bars[i - 1].c));
  }
  return s / n;
}
function bollinger(closes, n = 20, k = 2) {
  if (closes.length < n) return null;
  const m = sma(closes, n);
  const win = closes.slice(-n);
  const sd = Math.sqrt(win.reduce((a, b) => a + (b - m) ** 2, 0) / n);
  const upper = m + k * sd, lower = m - k * sd, c = last(closes);
  return {
    mid: m, upper, lower,
    pctB: (c - lower) / ((upper - lower) || 1),     // <0 under bandet, >1 över
    bandwidth: (upper - lower) / m * 100,            // bandbredd i %
  };
}
// Squeeze: dagens bandbredd i percentil av senaste ~6 mån bandbredder
function bandwidthPercentile(closes, lookback = 120) {
  const widths = [];
  for (let off = 0; off < lookback; off++) {
    const end = closes.length - off;
    if (end < 20) break;
    const win = closes.slice(end - 20, end);
    const m = win.reduce((a, b) => a + b, 0) / 20;
    const sd = Math.sqrt(win.reduce((a, b) => a + (b - m) ** 2, 0) / 20);
    widths.push((4 * sd) / m * 100);
  }
  if (widths.length < 30) return null;
  const today = widths[0];
  const below = widths.filter(w => w < today).length;
  return below / widths.length * 100; // låg % = ovanligt hoptryckt
}
function distToHigh(bars, days) {
  const win = bars.slice(-days);
  return (last(bars).c / Math.max(...win.map(b => b.h)) - 1) * 100;
}
function volSurge(bars, n = 20) {
  if (bars.length < n + 1) return null;
  const avg = bars.slice(-n - 1, -1).reduce((a, b) => a + b.v, 0) / n;
  const todayVol = last(bars).v;
  // Before market opens Yahoo Finance includes an empty bar with volume=0.
  // Fall back to the previous completed trading day to avoid 0.0x every morning.
  if (!todayVol) {
    if (bars.length < n + 2) return null;
    const prevAvg = bars.slice(-n - 2, -2).reduce((a, b) => a + b.v, 0) / n;
    return prevAvg ? bars[bars.length - 2].v / prevAvg : null;
  }
  return avg ? todayVol / avg : null;
}

/* ------------------------ analys ------------------------ */
function analyse(name, ticker, bars, idx) {
  const closes = bars.map(b => b.c);
  const c = last(closes);
  const a = atr(bars);
  const bb = bollinger(closes);
  // Overnight gap: today's open vs yesterday's close, in % (signal of news/event risk)
  const prev = bars[bars.length - 2];
  const todayGap = (prev && last(bars).o != null) ? (last(bars).o / prev.c - 1) * 100 : null;
  const r = {
    name, ticker, c,
    rsi: rsi14(closes),
    r5: ret(closes, 5), r21: ret(closes, 21), r63: ret(closes, 63),
    atrPct: a != null ? a / c * 100 : null, atrAbs: a,
    sma20: sma(closes, 20), sma50: sma(closes, 50), sma200: sma(closes, 200),
    pctB: bb?.pctB, bw: bb?.bandwidth, bwPct: bandwidthPercentile(closes),
    dHigh20: distToHigh(bars, 20), dHigh252: distToHigh(bars, 252),
    vol: volSurge(bars), gap: todayGap,
  };
  r.above20 = r.sma20 != null && c > r.sma20;
  r.above50 = r.sma50 != null && c > r.sma50;
  r.above200 = r.sma200 != null && c > r.sma200;
  // Relativ styrka mot index (alfa): aktiens avkastning minus indexets
  r.rs63 = (r.r63 != null && idx.r63 != null) ? r.r63 - idx.r63 : null;
  r.rs21 = (r.r21 != null && idx.r21 != null) ? r.r21 - idx.r21 : null;
  return r;
}

function zscore(rows, key) {
  const vals = rows.map(r => r[key]).filter(v => v != null && isFinite(v));
  const m = vals.reduce((a, b) => a + b, 0) / vals.length;
  const sd = Math.sqrt(vals.reduce((a, b) => a + (b - m) ** 2, 0) / vals.length) || 1;
  rows.forEach(r => r['z_' + key] = (r[key] == null || !isFinite(r[key])) ? 0 : (r[key] - m) / sd);
}

/* ---------------------- logg (grunden för Oraklet-mätningen) ---------------------- */
function logCandidates(dateStr, lists) {
  if (!LOG_CANDIDATES) return;
  const path = 'candidates-log.csv';
  const header = 'date,list,name,ticker,close,rs63,r21,rsi,pctB,atrPct,vol,dHigh20,entry,stop,target,rr,holdDays,dir\n';
  if (!fs.existsSync(path)) fs.writeFileSync(path, header);
  const f2 = v => (v == null || !isFinite(v)) ? '' : v.toFixed(2);
  const LIST_BUCKET = { momentum: 'MOMENTUM', squeeze: 'SQUEEZE', bounce: 'STUDS', weakest: 'SVAGAST' };
  const LIST_DIR    = { momentum: 'LONG',     squeeze: 'LONG',    bounce: 'LONG',  weakest: 'SHORT'   };
  let out = '';
  for (const [listName, items] of Object.entries(lists)) {
    const bucket = LIST_BUCKET[listName] ?? 'MOMENTUM';
    const dir    = LIST_DIR[listName]    ?? 'LONG';
    const { targetMult, holdDays } = BUCKET_PARAMS[bucket];
    items.forEach(r => {
      const entry      = r.c;
      const stopDist   = r.atrAbs != null ? 1.2 * r.atrAbs          : null;
      const targetDist = r.atrAbs != null ? targetMult * r.atrAbs   : null;
      const stop   = stopDist   != null ? (dir === 'LONG' ? entry - stopDist   : entry + stopDist)   : null;
      const target = targetDist != null ? (dir === 'LONG' ? entry + targetDist : entry - targetDist) : null;
      const rr     = (stopDist != null && stopDist > 0) ? targetDist / stopDist : null;
      out += `${dateStr},${listName},${r.name},${r.ticker},${f2(r.c)},${f2(r.rs63)},${f2(r.r21)},${f2(r.rsi)},${f2(r.pctB)},${f2(r.atrPct)},${f2(r.vol)},${f2(r.dHigh20)},${f2(entry)},${f2(stop)},${f2(target)},${f2(rr)},${holdDays},${dir}\n`;
    });
  }
  fs.appendFileSync(path, out);
  console.log(`\n(Loggade ${Object.values(lists).flat().length} kandidater till ${path} — fyll på utfall själv för Oraklet-mätning senare.)`);
}

/* ---------------------- trade-plan ---------------------- */
// ATR-relative targets + mandatory time barrier per bucket (Claude analysis 2026-08-12)
const BUCKET_PARAMS = {
  MOMENTUM: { targetMult: 2.0, holdDays: 10 },
  SQUEEZE:  { targetMult: 2.5, holdDays: 15 },
  STUDS:    { targetMult: 1.5, holdDays: 5  },
  SVAGAST:  { targetMult: 2.4, holdDays: 10 },
};
function plan(r, dir = 'LONG', bucket = 'MOMENTUM') {
  if (r.atrAbs == null) return '';
  const { targetMult, holdDays } = BUCKET_PARAMS[bucket] ?? BUCKET_PARAMS.MOMENTUM;
  const stopDist   = 1.2 * r.atrAbs;
  const targetDist = targetMult * r.atrAbs;
  const entry  = r.c;
  const stop   = dir === 'LONG' ? entry - stopDist   : entry + stopDist;
  const target = dir === 'LONG' ? entry + targetDist : entry - targetDist;
  const rr     = (targetDist / stopDist).toFixed(2);
  let size = '';
  if (RISK_PER_TRADE_SEK && stopDist > 0) {
    const shares = Math.floor(RISK_PER_TRADE_SEK / stopDist);
    size = ` · storlek ~${shares} st (~${(shares * entry).toFixed(0)} kr exponering vid ${RISK_PER_TRADE_SEK} kr risk)`;
  }
  const oneR = dir === 'LONG' ? entry + stopDist : entry - stopDist;
  return `      plan(${dir}): entry ~${entry.toFixed(2)} · stop ${stop.toFixed(2)} (1.2×ATR) · mål ${target.toFixed(2)} (R/R ${rr}) · 1R ${oneR.toFixed(2)} · måltyp ${targetMult}×ATR · max ${holdDays} dagar${size}`;
}

/* ------------------------- print ------------------------- */
const f = (v, d = 1, w = 6) => v == null ? '–'.padStart(w) : v.toFixed(d).padStart(w);
function daysUntilEarnings(ticker) {
  const d = EARNINGS[ticker];
  if (!d) return null;
  const asOf = process.env.REPORT_DATE || reportDate();
  const diff = Math.ceil((Date.parse(d + 'T00:00:00Z') - Date.parse(asOf + 'T00:00:00Z')) / 86400000);
  return diff;
}
function warnings(r) {
  const w = [];
  const de = daysUntilEarnings(r.ticker);
  if (de != null && de >= 0 && de <= EARNINGS_WARN_DAYS) w.push(`⚠ RAPPORT om ${de} d`);
  if (r.gap != null && Math.abs(r.gap) >= 2) w.push(`⚠ gap ${r.gap > 0 ? '+' : ''}${r.gap.toFixed(1)}%`);
  return w.length ? '   ' + w.join(' · ') : '';
}
function row(r) {
  return `${r.name.padEnd(14)}${f(r.c, 2, 9)} | RS3m ${f(r.rs63)} | 1m ${f(r.r21)}% | RSI ${f(r.rsi, 0, 4)} | %B ${f(r.pctB, 2, 5)} | ATR ${f(r.atrPct)}% | vol ${f(r.vol, 1, 4)}x | ↔20dH ${f(r.dHigh20)}%${warnings(r)}`;
}
function section(title, items, dir = 'LONG', note = '', bucket = 'MOMENTUM') {
  console.log(`\n=== ${title} ===`);
  if (note) console.log(`    ${note}`);
  if (!items.length) { console.log('    Inga kvalificerade idag.'); return; }
  items.forEach((r, i) => { console.log(`${i + 1}. ${row(r)}`); /* Historical plans remain in the research CSV only. */ });
}

/* -------------------------- main -------------------------- */
const reportDate = require('./report-date');
const { chooseCommonDataDate, ymd } = require('./data-date');
const { summarizeProfile, profileLine } = require('./earnings-profile');
const { WATCH_TICKERS, evaluateShortSqueeze, renderWatch, logWatch } = require('./short-squeeze');
const { reviewShort, shortReviewLine } = require('./short-quality');
const { qualifiesBounce } = require('./bounce-criteria');
const { screenElite, renderElite, logElite } = require('./oraklet-quality');
const REPORT_QUALITY = require('./report-quality.json');

async function main() {
  const dateStr = process.env.REPORT_DATE || reportDate();
  console.log(`\nOMXS30 SCREENER · ${dateStr}`);
  console.log('Hämtar index + 30 bolag', '');

  // Fetch all series first, then force every ranking onto the exact previous common session. Yahoo history may publish later than quotes.
  // A one-session lag is allowed by design; older data is still blocked.
  let indexBars;
  const stockBars = new Map();
  const failed = [];

  try {
    indexBars = (await fetchDaily(INDEX_TICKER)).filter(b => ymd(b.t) <= dateStr);
  } catch (e) {
    throw new Error(`DATA_NOT_READY: Kunde inte hämta OMXS30-index: ${e.message}`);
  }

  for (const [ticker] of TICKERS) {
    try {
      stockBars.set(ticker, (await fetchDaily(ticker)).filter(b => ymd(b.t) <= dateStr));
      process.stdout.write('.');
    } catch (e) {
      failed.push(`${ticker} (${e.message})`);
      process.stdout.write('x');
    }
    await new Promise(res => setTimeout(res, 250));
  }
  console.log('\n');

  if (failed.length) {
    throw new Error(`DATA_NOT_READY: Saknar prisserier: ${failed.slice(0, 8).join(', ')}${failed.length > 8 ? ` … +${failed.length - 8} till` : ''}. Ingen screening skickas.`);
  }

  let dataDate, delayed;
  try {
    ({ dataDate, delayed } = chooseCommonDataDate(
      dateStr,
      [indexBars, ...TICKERS.map(([ticker]) => stockBars.get(ticker))],
    ));
  } catch (e) {
    const latest = [
      `^OMX (${indexBars.length ? ymd(indexBars[indexBars.length - 1].t) : 'saknas'})`,
      ...TICKERS.map(([ticker, name]) => {
        const bars = stockBars.get(ticker) || [];
        return `${name} (${bars.length ? ymd(bars[bars.length - 1].t) : 'saknas'})`;
      }),
    ];
    throw new Error(`DATA_NOT_READY: ${e.message} för rapportdag ${dateStr}: ${latest.slice(0, 8).join(', ')} …`);
  }

  if (delayed) {
    console.log('⚠⚠⚠ EN HANDELSDAGS FÖRDRÖJNING ⚠⚠⚠');
    console.log(`Rapportdag: ${dateStr} · all ranking/entry/stop/mål använder gemensam stängningsdata från ${dataDate}.`);
    console.log('Detta är avsiktligt tillåtet. Jämför nivåerna mot aktuell kurs innan du tar en trade.');
    console.log('Ingen serie blandas med nyare data; hela screeningen använder samma datadag.');
    console.log('─────────────────────────────────────────────────────────────');
  } else {
    console.log(`Kursdata: ${dataDate} (färsk för rapportdagen)`);
  }

  const ib = indexBars.filter(b => ymd(b.t) <= dataDate);
  const ic = ib.map(b => b.c);
  const idx = {
    c: last(ic), r5: ret(ic, 5), r21: ret(ic, 21), r63: ret(ic, 63),
    rsi: rsi14(ic), above50: last(ic) > sma(ic, 50), above200: last(ic) > sma(ic, 200),
  };

  const rows = [];
  for (const [ticker, name] of TICKERS) {
    const bars = stockBars.get(ticker).filter(b => ymd(b.t) <= dataDate);
    rows.push(analyse(name, ticker, bars, idx));
  }

  // Marknadsväder
  if (idx.c != null) {
    const weather = idx.above50 && idx.above200 ? 'MEDVIND (index över SMA50 & SMA200 — long-setups gynnade)'
      : idx.above50 ? 'BLANDAT (över SMA50, under SMA200 — selektiv)'
      : 'MOTVIND (index under SMA50 — long kräver extra starkt case, studsar opålitliga)';
    console.log(`MARKNADSVÄDER  OMXS30 ${idx.c.toFixed(1)} | 5d ${f(idx.r5)}% | 1m ${f(idx.r21)}% | 3m ${f(idx.r63)}% | RSI ${f(idx.rsi, 0, 3)}`);
    console.log(`               → ${weather}`);
  }

  zscore(rows, 'rs63'); zscore(rows, 'rs21');

  // Dedicated evidence gate; legacy technical candidates remain WATCH-only for
  // historical continuity and compatibility with the dashboard parser.
  const elite = screenElite(rows, idx, dataDate, REPORT_QUALITY, EARNINGS);
  console.log("VECKOURVAL · AVSTÅ · Ingen verifierad positiv nettoförväntan för dessa regler på fem dagar.");
  console.log("Separat teknisk bevakning nedan. Poäng och hög planerad R/R räcker inte för veckourvalet.");
  console.log(renderElite(elite, dataDate));

  // 1. MOMENTUM — RS mot index, i trend, ej överköpt, levande volla
  rows.forEach(r => {
    r.momScore = 0.6 * r.z_rs63 + 0.4 * r.z_rs21;
    if (r.rsi != null && r.rsi > 75) r.momScore -= 0.6;
    if (r.atrPct != null && r.atrPct < 0.8) r.momScore -= 0.5;
    if (!r.above50) r.momScore -= 1.0;
  });
  const momentum = [...rows].filter(r => r.above50 && r.rsi != null && r.rsi <= 72)
    .sort((a, b) => b.momScore - a.momScore).slice(0, 3);

  // 2. SQUEEZE / UTBROTT — hoptryckta band nära 20d-högsta
  const squeeze = [...rows]
    .filter(r => r.bwPct != null && r.bwPct < 20 && r.dHigh20 > -2.5 && r.above50 && r.pctB != null && r.pctB <= 1)
    .sort((a, b) => a.bwPct - b.bwPct).slice(0, 2);

  // 3. STUDS — RSI<35 ELLER under nedre bandet, men i intakt längre trend
  const bounce = [...rows].filter(qualifiesBounce)
    .sort((a, b) => (a.pctB ?? 1) - (b.pctB ?? 1)).slice(0, 2);

  // 4. SVAGAST: only vetted short WATCH candidates reach the plan formatter.
  // The raw "weakest" universe remains observable in the audit section below.
  const shortReviewed = rows.map(r => ({ row:r, review:reviewShort(r, idx, dataDate, EARNINGS) }));
  const weakest = shortReviewed
    .filter(item => item.review.status === 'WATCH')
    .sort((a, b) => b.review.score - a.review.score)
    .slice(0, 3).map(item => item.row);

  section('1 · MOMENTUM — relativ styrka mot index (fortsättnings-long)', momentum, 'LONG',
    'Teknisk WATCH, inte entry eller fundamental kvalitetsstämpel. RSI högst 72.', 'MOMENTUM');
  section('2 · SQUEEZE — hoptryckta Bollinger nära högsta (utbrottsvakt)', squeeze, 'LONG',
    'Låg bandbredd-percentil = laddad fjäder. Invänta utbrott — jaga inte i förväg.', 'SQUEEZE');
  section('3 · STUDS — översålda i intakt trend (rekyl-long, kort horisont)', bounce, 'LONG',
    'RSI<35 eller under nedre bandet, men över SMA200 och positiv 3m.', 'STUDS');
  section('4 · SVAGAST — kvalitetssäkrade shortbevakningar', weakest, 'SHORT',
    'WATCH, INTE entry: under SMA50, svag 1m relativt index, ej översåld/gapjakt/rapportnära. Stop/mål för underliggande aktie, inte derivatet.', 'SVAGAST');
  console.log('\\n=== 4B · SHORT-KVALITET — varför kandidater filtrerades ===');
  const rawWeakest = [...rows].filter(r => !r.above50)
    .sort((a,b) => a.momScore-b.momScore).slice(0,5);
  for (const r of rawWeakest) {
    const item=shortReviewed.find(x=>x.row.ticker===r.ticker);
    console.log(shortReviewLine(r,item.review));
  }
  console.log('   Alla shortbevakningar bygger på stängningsdata; rapportdatum som saknas måste kontrolleras. Kontrollera aktuell kurs, rekyl-/brottsignal, spread, hävstång och faktisk produktstop före handel.');

  // Bevakningskategori: blankning + bekräftad teknisk vändning från D-1.
  // Bara SCA och SKF initialt. Aldrig automatisk köporder, aldrig rapportspärr.
  console.log('\n=== 5 · SHORT SQUEEZE / REVERSAL — separat observationslista ===');
  const shortSqueezeWatches = WATCH_TICKERS.map(ticker => {
    const r = rows.find(x => x.ticker === ticker);
    const bars = stockBars.get(ticker).filter(b => ymd(b.t) <= dataDate);
    return evaluateShortSqueeze(ticker, r, bars, dataDate);
  });
  for (const watch of shortSqueezeWatches) console.log(renderWatch(watch));
  console.log('   Kräver dessutom en manuellt verifierad katalysator, färsk kurs, faktisk spread och rimlig netto-R/R.');
  console.log('   Signal baserad på D-1. Ingen automatisk affär; gamla eller saknade FI-data spärrar ENBART denna kategori.');

  // Historical earnings behaviour is CONTEXT only. It never filters or ranks
  // candidates, and does not create an earnings trading restriction.
  console.log('\nRAPPORTREAKTIONER — historik, INTE köp-/säljsignal');
  let covered = 0;
  for (const [ticker] of TICKERS) {
    const profile = summarizeProfile(ticker, dataDate);
    if (!profile) continue;
    covered++;
    console.log(profileLine(profile));
  }
  console.log(`   Verifierad historik: ${covered}/${TICKERS.length} bolag; övriga saknar underlag, inte neutralt utfall.`);
  console.log('   Rapporter hanteras manuellt. Historiken är liten och visar inte sannolikheten för nästa rapport.');
  console.log('   Konsensusutfall: endast när historiska estimat och faktiskt utfall i samma mått är verifierade.');

  logCandidates(dateStr, { momentum, squeeze, bounce, weakest });
  const newElite = logElite(dateStr, dataDate, elite.qualified);
  console.log('(' + newElite + ' nya verifierade Oraklet-bevakningar i oraklet-candidates.csv.)');
  const shortLogs = logWatch(dateStr, dataDate, shortSqueezeWatches);
  console.log('('+shortLogs+' nya SCA/SKF-observationer i short-squeeze-watch.csv.)');

  if (delayed) console.log(`\n⚠ Påminnelse: kandidatnivåerna bygger på ${dataDate}; jämför mot aktuell kurs.`);

  console.log(`
─────────────────────────────────────────────────────────────
DIN DEL AV JOBBET:
 1. Bedöm rapportdatum och gap MANUELLT; rapporthistoriken spärrar inga affärer.
 2. Kandidater är INTE automatiska köp/sälj. Kräv bekräftat läge och rimlig spread.
 3. Positionsstorlek: riskera en FAST liten andel av kapitalet per trade
    (tekniska bevakningar har ingen godkänd positionsstorlek).
 4. LOGGA varje trade (setup, val, utfall). 20–30 trades är bara en första
    indikation; statistisk edge kräver större urval och realistiska kostnader.
Urvalsverktyg, inte rådgivning. Beslut och risk är dina.
─────────────────────────────────────────────────────────────`);
}

main().catch(e => { console.error('Fel:', e.message); process.exit(1); });
