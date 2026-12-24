'use strict';
/* Reading time, goals, stats and history. Everything stays on this device.
   log.days["2026-12-24"][bookId] = [seconds, pages]; log.names keeps titles of books since removed. */

const log = Object.assign({ days: {}, names: {}, finished: [] }, local.get('log'));
const goals = Object.assign({ minutes: 0, pages: 0, books: 0 }, local.get('goals'));
const saveLog = () => local.set('log', log);
const dayKey = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const daysAgo = n => { const d = new Date(); d.setHours(12, 0, 0, 0); d.setDate(d.getDate() - n); return d; };
function keepName(b) { log.names[b.id] = b.title; saveLog(); }

function entry(id) { return (log.days[dayKey()] ??= {})[id] ??= [0, 0]; }

/* Time counts from one page turn, scroll or tap to the next. A gap longer than three minutes counts as three,
   so leaving the phone on a page doesn't add hours. It stops when the app is closed or in the background. */
let lastTick = null;
function tick(stop) {
  const now = Date.now();
  if (lastTick && reading) { entry(reading.book.id)[0] += Math.min(180, (now - lastTick) / 1000); saveLog(); }
  lastTick = stop || !reading ? null : now;
}
// Counts pages read by moving forward. Jumps from Contents, search or the slider don't count.
function countPages(r) {
  const { ch, inCh } = r.at, was = r.seen;
  r.seen = { ch, inCh };
  if (!was && r.crossed) entry(r.book.id)[1]++; // turned from one chapter into the next
  r.crossed = false;
  if (!r.turned || !was) return;
  const n = ch === was.ch ? inCh - was.inCh : ch === was.ch + 1 ? 1 + inCh : 0;
  if (n > 0 && n <= 5) entry(r.book.id)[1] += n;
}
function markFinished(b) {
  if (b.finished) return;
  b.finished = Date.now(); keepName(b);
  log.finished.push({ id: b.id, at: b.finished }); saveLog();
  if (reading) toast(`You've finished ${b.title}`);
}

/* ---- Adding things up ---- */
const dayTotal = key => Object.values(log.days[key] || {}).reduce((t, [s, p]) => [t[0] + s, t[1] + p], [0, 0]);
const readOn = key => dayTotal(key)[0] >= 60; // a day counts once you've read for a minute
function streaks() {
  let now = 0, best = 0, run = 0, prev = null;
  for (let i = readOn(dayKey()) ? 0 : 1; readOn(dayKey(daysAgo(i))); i++) now++;
  for (const key of Object.keys(log.days).filter(readOn).sort()) {
    const [y, m, d] = key.split('-').map(Number), n = Math.round(Date.UTC(y, m - 1, d) / 864e5);
    run = prev === n - 1 ? run + 1 : 1; prev = n; best = Math.max(best, run);
  }
  return { now, best };
}
const finishedThisMonth = () => log.finished.filter(f => dayKey(new Date(f.at)).slice(0, 7) === dayKey().slice(0, 7)).length;
const mins = s => Math.floor(s / 60);
const time = s => { const m = mins(s); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} hr${m % 60 ? ` ${m % 60} min` : ''}`; };
const count = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`;

/* ---- On the library page and in a book's ••• menu ---- */
function drawGoalStrip() {
  const [s, p] = dayTotal(dayKey()), g = goals.minutes ? [mins(s), goals.minutes, 'min'] : goals.pages ? [p, goals.pages, 'pages'] : null;
  $('gs-text').textContent = g ? `${g[0]} of ${g[1]} ${g[2]} today` : `${time(s)} read today`;
  $('gs-track').hidden = !g;
  if (g) $('gs-track').firstChild.style.width = Math.min(100, g[0] / g[1] * 100) + '%';
}
function drawBookInfo(b) {
  let s = 0, p = 0;
  for (const d of Object.values(log.days)) if (d[b.id]) { s += d[b.id][0]; p += d[b.id][1]; }
  const n = type => (b.marks || []).filter(m => m.type === type).length;
  $('bm-info').textContent = [s >= 60 && `${time(s)} read`, p && count(p, 'page'), n('bookmark') && count(n('bookmark'), 'bookmark'), n('highlight') && count(n('highlight'), 'highlight'),
    b.finished && `finished ${new Date(b.finished).toLocaleDateString()}`].filter(Boolean).join(' · ');
  $('bm-finish').textContent = b.finished ? 'Mark as not finished' : 'Mark as finished';
  $('bm-finish').onclick = () => {
    if (b.finished) { log.finished = log.finished.filter(f => f.id !== b.id); saveLog(); b.finished = null; } else markFinished(b);
    saveBook(b); drawBookInfo(b); drawShelf();
  };
}

/* ---- The stats page ---- */
let shownDays = 14;
$('goal-strip').onclick = () => { shownDays = 14; $('library').hidden = true; $('stats').hidden = false; drawStats(); scrollTo(0, 0); };
$('stats-back').onclick = () => { $('stats').hidden = true; $('library').hidden = false; drawGoalStrip(); };
const figure = (value, label) => el('div', {}, el('b', { textContent: value }), el('span', { textContent: label }));

function drawStats() {
  const [s, p] = dayTotal(dayKey());
  $('st-today').replaceChildren(figure(time(s), 'reading time'), figure(p.toLocaleString(), p === 1 ? 'page' : 'pages'));
  const rows = [['minutes', mins(s), 'minutes today'], ['pages', p, 'pages today'], ['books', finishedThisMonth(), 'books this month']].filter(([k]) => goals[k]);
  $('st-goals').replaceChildren(...(rows.length ? rows.map(([k, n, label]) => {
    const bar = el('span', { className: 'track' }, el('i'));
    bar.firstChild.style.width = Math.min(100, n / goals[k] * 100) + '%';
    return el('div', { className: 'goal' }, el('div', {}, el('span', { textContent: `${n} of ${goals[k]} ${label}` }), el('span', { textContent: n >= goals[k] ? 'Goal met' : '' })), bar);
  }) : [el('p', { className: 'label', textContent: 'No goals yet. Tap Set goals to choose minutes or pages a day, or books a month.' })]));
  drawWeek();

  let allS = 0, allP = 0;
  for (const key of Object.keys(log.days)) { const [a, b] = dayTotal(key); allS += a; allP += b; }
  const { now, best } = streaks();
  $('st-all').replaceChildren(figure(time(allS), 'reading time'), figure(allP.toLocaleString(), 'pages read'), figure(log.finished.length, log.finished.length === 1 ? 'book finished' : 'books finished'),
    figure(count(now, 'day'), 'current streak'), figure(count(best, 'day'), 'longest streak'));
  drawHistory();
}

function drawWeek() {
  const week = [6, 5, 4, 3, 2, 1, 0].map(n => { const d = daysAgo(n), [s, p] = dayTotal(dayKey(d)); return { d, m: mins(s), p, today: n === 0 }; });
  const most = Math.max(...week.map(x => x.m)), top = Math.max(most, goals.minutes, 10) * 1.15;
  const say = x => `${x.today ? 'Today' : x.d.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'short' })}: ${x.m} min, ${count(x.p, 'page')}`;
  const chart = el('div', { className: 'week' });
  if (goals.minutes) {
    const line = el('span', { className: 'line' });
    line.style.top = (1 - goals.minutes / top) * 100 + '%'; chart.append(line);
  }
  const bars = week.map(x => {
    const bar = el('i'); bar.style.height = x.m / top * 100 + '%';
    const b = el('button', { type: 'button', onclick: () => { for (const y of bars) y.setAttribute('aria-pressed', y === b); $('st-day').textContent = say(x); } },
      x.m && (x.today || x.m === most) ? `${x.m}` : '', bar);
    b.setAttribute('aria-label', say(x)); b.setAttribute('aria-pressed', x.today);
    b.onpointerenter = e => { if (e.pointerType === 'mouse') $('st-day').textContent = say(x); };
    return b;
  });
  chart.append(...bars);
  $('st-week').replaceChildren(chart, el('div', { className: 'days' }, ...week.map(x => el('span', { textContent: x.d.toLocaleDateString(undefined, { weekday: 'short' }) }))),
    ...(goals.minutes ? [el('p', { className: 'label', textContent: `Minutes read. The dashed line is your ${goals.minutes}-minute goal.` })] : [el('p', { className: 'label', textContent: 'Minutes read' })]));
  $('st-day').textContent = say(week[6]);
}

function drawHistory() {
  const keys = Object.keys(log.days).filter(k => dayTotal(k)[0] >= 30 || dayTotal(k)[1]).sort().reverse();
  const out = [];
  for (const key of keys.slice(0, shownDays)) {
    const [y, m, d] = key.split('-').map(Number), date = new Date(y, m - 1, d, 12);
    out.push(el('h3', { textContent: key === dayKey() ? 'Today' : key === dayKey(daysAgo(1)) ? 'Yesterday'
      : date.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', ...(y !== new Date().getFullYear() && { year: 'numeric' }) }) }));
    for (const [id, [s, p]] of Object.entries(log.days[key]).sort((a, b) => b[1][0] - a[1][0])) {
      if (s < 30 && !p) continue;
      const b = books.find(x => x.id === id), done = log.finished.some(f => f.id === id && dayKey(new Date(f.at)) === key);
      const row = el('button', { type: 'button', disabled: !b, onclick: () => { $('stats').hidden = true; openBook(b); } }, b?.title || log.names[id] || 'Removed book',
        el('small', { textContent: [s < 60 ? 'under a minute' : time(s), p && count(p, 'page'), done && 'finished', !b && 'no longer in your Library'].filter(Boolean).join(' · ') }));
      out.push(row);
    }
  }
  $('st-history').replaceChildren(...(out.length ? out : [el('p', { className: 'label', textContent: 'Your reading will show up here, day by day, starting from now.' })]));
  $('st-more').hidden = keys.length <= shownDays;
  $('st-clear').hidden = !keys.length;
}
$('st-more').onclick = () => { shownDays += 30; drawHistory(); };
$('st-clear').onclick = async () => {
  if (!await confirmBox('Clear reading history?', 'Your reading times, streaks and finished-book counts will be deleted. Books, places, bookmarks and notes stay.', 'Clear')) return;
  log.days = {}; log.finished = []; log.names = {}; saveLog(); drawStats();
};

/* ---- Goals ---- */
const GOALS = [['minutes', 'Minutes a day', 5, 600], ['pages', 'Pages a day', 5, 1000], ['books', 'Books a month', 1, 100]];
function drawGoals() {
  $('goal-rows').replaceChildren(...GOALS.map(([k, label, step, max]) => {
    const set = n => { goals[k] = clamp(n, 0, max); local.set('goals', goals); value.textContent = goals[k] || 'Off'; less.disabled = !goals[k]; };
    const less = el('button', { type: 'button', textContent: '−', onclick: () => set(goals[k] - step) }), more = el('button', { type: 'button', textContent: '+', onclick: () => set(goals[k] + step) }), value = el('output');
    less.setAttribute('aria-label', `Fewer ${label.toLowerCase()}`); more.setAttribute('aria-label', `More ${label.toLowerCase()}`);
    set(goals[k]);
    return el('div', { className: 'row' }, el('span', { textContent: label }), el('div', { className: 'step' }, less, value, more));
  }));
}
$('set-goals').onclick = () => { drawGoals(); $('goals').showModal(); };
$('goals').addEventListener('close', drawStats);
