'use strict';

/**
 * notify.js — kör ett av skripten och skickar utskriften till Telegram.
 * Anrop:  node notify.js <skript>
 *   t.ex. node notify.js omxs30-screener.js
 *         node notify.js omxs30-backtest.js
 *         node notify.js omxs30-evaluate.js
 *
 * Hemligheter via miljövariabler (GitHub Secrets):
 *   TELEGRAM_TOKEN, TELEGRAM_CHAT_ID
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { formatScreenerReport, splitTelegramChunks } = require('./report-format');

const TOKEN = process.env.TELEGRAM_TOKEN;
const CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const script = process.argv[2] || 'omxs30-screener.js';

const ALLOWED = ['omxs30-screener.js', 'omxs30-backtest.js', 'omxs30-evaluate.js'];
if (!ALLOWED.includes(script)) {
  console.error('Okänt skript:', script, '— tillåtna:', ALLOWED.join(', '));
  process.exit(1);
}

async function sendTelegram(text) {
  if (!TOKEN || !CHAT_ID) {
    throw new Error('Saknar TELEGRAM_TOKEN / TELEGRAM_CHAT_ID');
  }
  const header = `📊 ${script.replace('omxs30-', '').replace('.js', '').toUpperCase()} · ${process.env.REPORT_DATE || new Date().toISOString().slice(0, 10)}\n`;
  const full = header + text;
  const chunks = splitTelegramChunks(full);
  let confirmed=0;
  for (const chunk of chunks) {
    const res = await fetch(`https://api.telegram.org/bot${TOKEN}/sendMessage`, {
      method: 'POST', signal: AbortSignal.timeout(20000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: CHAT_ID, text: '```\n' + chunk + '\n```', parse_mode: 'Markdown' }),
    });
    if (!res.ok) throw new Error('Telegram HTTP ' + res.status);
    let body;
    try { body = await res.json(); } catch { throw new Error('Telegram-svaret var inte giltig JSON'); }
    if (!body || body.ok !== true || !body.result?.message_id) {
      throw new Error('Telegram bekräftade inte meddelandet');
    }
    console.log('Telegram bekräftade del '+(++confirmed)+'/'+chunks.length);
    await new Promise(r => setTimeout(r, 1100));
  }
}

// Sites reads EdgeAI's published snapshot directly. Never forward a report or
// a secret to the retired dashboard. EdgeAI data cannot block the daily digest.
async function edgeSummary(date) {
  const expected = require('./data-date').previousWeekday(date);
  try {
    const res = await fetch('https://alexgianni777-tech.github.io/edgeai/data.json', {
      signal: AbortSignal.timeout(6000), redirect:'error',cache:'no-store'
    });
    if(!res.ok) throw Error('HTTP '+res.status);
    const data=await res.json(), m=data.markets?.SE;
    if(data.demo===false && m?.dataAsOf===expected && m.indexSnapshot?.asOf===expected &&
       data.publication?.SE?.current===true && m.dataStatus==='CURRENT' && Array.isArray(m.setups)){
      return 'EdgeAI · '+expected+' · '+m.setups.length+' veckobevakningar · inga automatiska order.';
    }
  } catch { console.warn('EdgeAI-status saknas för '+expected); }
  return 'EdgeAI · väntar på verifierade data för '+expected+'. Veckourval pausat.';
}

    (async () => {
      const isScreener = script === 'omxs30-screener.js';
      const date = process.env.REPORT_DATE || new Date().toISOString().slice(0, 10);
      const reportPath = path.join('report-outputs', date + '.txt');
      const pendingPath = path.join('dashboard-pending', date);

      if (isScreener && fs.existsSync(path.join('sent-reports',date))) {
        if (fs.existsSync(pendingPath)) fs.unlinkSync(pendingPath);
        console.log('Telegram redan kvitterat för '+date+'. Äldre dashboard avvecklad.');
        return;
      }
      if (isScreener && process.env.DASHBOARD_ONLY === 'true') throw Error('Leveransmarkör saknas');
      let output;
      try {
        output = execFileSync('node', [script], { encoding: 'utf8', timeout: 180000 });
      } catch (e) {
        // Do not send partial plans or import failed output to the dashboard.
        const details = String(e.stderr || e.message || 'Okänt fel').trim().slice(0, 600);
        // Yahoo may publish the completed daily bars hours after a scheduled run,
        // and GitHub can start even the primary schedule late. All scheduled runs
        // wait quietly for incomplete data; only the final retry raises an alert.
        if (isScreener && details.includes('DATA_NOT_READY:')) {
          console.log('Dagskurser saknas ännu för ' + date + '; återförsök senare. ' + details);
          process.exitCode = 75;
          return;
        }
        const alert = '⚠️ OMXS30-SCREENER STOPPAD — ' + date +
          '\nIngen handelslista skickades. Kontrollera dagskurserna.\n' + details;
        console.error(alert);
        try {
          if (process.env.RETRY !== '1') await sendTelegram(alert);
        } catch (telegramError) {
          console.error('Kunde inte skicka felmeddelande till Telegram:', telegramError.message);
        }
        process.exitCode = 1;
        return;
      }

      let text = (isScreener ? formatScreenerReport(output) : output).trim() || '(tom utskrift)';
      if (isScreener) {
        text = (await edgeSummary(date))+'\n'+text;
        fs.mkdirSync('report-outputs', { recursive: true });
        fs.writeFileSync(reportPath, text);
      }
      await sendTelegram(text);

      console.log('Klart:', script);
    })().catch(error => {
      console.error('Notifier-fel:', error.message);
      process.exitCode = 1;
    });
    