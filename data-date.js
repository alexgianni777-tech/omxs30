'use strict';

function ymd(timestampSeconds) {
  return new Date(timestampSeconds * 1000).toISOString().slice(0, 10);
}

// Nasdaq Stockholm equity closures. Half days remain trading sessions.
const closed=new Set('2026-01-01 2026-01-06 2026-04-03 2026-04-06 2026-05-01 2026-05-14 2026-06-19 2026-12-24 2026-12-25 2026-12-31 2027-01-01 2027-01-06 2027-03-26 2027-03-29 2027-05-06 2027-06-25 2027-12-24 2027-12-31'.split(' '));
function previousWeekday(dateStr) {
  const d = new Date(dateStr + 'T00:00:00Z');
  do d.setUTCDate(d.getUTCDate() - 1);
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6 || closed.has(d.toISOString().slice(0,10)));
  return d.toISOString().slice(0, 10);
}

// Deliberate one-trading-day lag: report day D ALWAYS uses D-1 close.
// Never silently upgrade to same-day data in an evening run, and never fall
// back to D-2. Every series must contain the exact same target session.
function chooseCommonDataDate(reportDate, seriesList) {
  if (!seriesList.length || seriesList.some(bars => !bars?.length)) {
    throw new Error('Saknar prisserie');
  }

  const target = previousWeekday(reportDate);
  const hasDate = (bars, date) => bars.some(b => ymd(b.t) === date);
  if (seriesList.every(bars => hasDate(bars, target))) {
    return { dataDate: target, delayed: true };
  }

  throw new Error(`Saknar gemensam prisdag ${target} (föregående handelsdag)`);
}

module.exports = { closed, chooseCommonDataDate, previousWeekday, ymd };
