'use strict';
/* The app: library shelf, reading screen, saved place and settings. */

const $ = id => document.getElementById(id);
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

/* ---- Small saved values (settings). Some browsers refuse storage, so never let that break the app. ---- */
const local = {
  get(k) { try { return JSON.parse(localStorage.getItem('reader.' + k)); } catch { return null; } },
  set(k, v) { try { localStorage.setItem('reader.' + k, JSON.stringify(v)); } catch { /* not saved */ } }
};

/* ---- The library database, kept on this device only ---- */
const db = {
  conn: null, memory: null,
  open() {
    if (!this.conn) this.conn = new Promise((ok, no) => {
      const req = indexedDB.open('reader', 1);
      req.onupgradeneeded = () => {
        req.result.createObjectStore('books', { keyPath: 'id' }); // title, author, cover, saved place
        req.result.createObjectStore('files');                    // the EPUB files themselves
      };
      req.onsuccess = () => { req.result.onclose = () => { this.conn = null; }; ok(req.result); };
      req.onerror = () => no(req.error);
    });
    return this.conn;
  },
  async run(stores, mode, work) {
    const attempt = async () => {
      const d = await this.open();
      return new Promise((ok, no) => {
        const tx = d.transaction(stores, mode);
        const req = work(tx);
        tx.oncomplete = () => ok(req?.result);
        tx.onabort = tx.onerror = () => no(tx.error || new Error('Storage failed'));
      });
    };
    try { return await attempt(); } catch (e) {
      if (e?.name === 'QuotaExceededError') throw e;
      this.conn = null;  // iOS sometimes drops the connection while the app is in the background
      return attempt();
    }
  },
  async start() {
    try { await this.run(['books'], 'readonly', t => t.objectStore('books').count()); }
    catch { this.memory = { books: new Map(), files: new Map() }; }
  },
  async all() { return this.memory ? [...this.memory.books.values()] : this.run(['books'], 'readonly', t => t.objectStore('books').getAll()); },
  async file(id) { return this.memory ? this.memory.files.get(id) : this.run(['files'], 'readonly', t => t.objectStore('files').get(id)); },
  async add(book, file) {
    if (this.memory) { this.memory.books.set(book.id, book); this.memory.files.set(book.id, file); return; }
    await this.run(['books', 'files'], 'readwrite', t => { t.objectStore('files').put(file, book.id); return t.objectStore('books').put(book); });
  },
  async save(book) {
    if (this.memory) return;
    await this.run(['books'], 'readwrite', t => t.objectStore('books').put(book));
  },
  async remove(id) {
    if (this.memory) { this.memory.books.delete(id); this.memory.files.delete(id); return; }
    await this.run(['books', 'files'], 'readwrite', t => { t.objectStore('files').delete(id); return t.objectStore('books').delete(id); });
  }
};

/* ---- Messages ---- */
let toastTimer;
function toast(text, ms = 3500) {
  $('toast').textContent = text; $('toast').classList.add('on');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => $('toast').classList.remove('on'), ms);
}
function busy(text) { $('busy').hidden = !text; $('busy-text').textContent = text || ''; }
function confirmBox(title, text) {
  $('ask-h').textContent = title; $('ask-p').textContent = text;
  $('ask').returnValue = ''; $('ask').showModal();
  return new Promise(ok => $('ask').addEventListener('close', () => ok($('ask').returnValue === 'yes'), { once: true }));
}
$('ask-yes').onclick = () => $('ask').close('yes');
$('ask-no').onclick = () => $('ask').close('');
for (const d of document.querySelectorAll('dialog')) d.addEventListener('click', e => { if (e.target === d || e.target.closest('[data-close]')) d.close(); });

/* ---- Settings ---- */
const settings = Object.assign({ theme: 'auto', font: 'serif', flow: 'pages', size: 19 }, local.get('settings'));
const darkQuery = matchMedia('(prefers-color-scheme: dark)');
function applyTheme() {
  const t = settings.theme === 'auto' ? (darkQuery.matches ? 'dark' : 'light') : settings.theme;
  document.documentElement.dataset.theme = t;
  document.querySelector('meta[name=theme-color]')?.setAttribute('content', { light: '#ffffff', sepia: '#f3e7d0', dark: '#121513' }[t]);
}
darkQuery.addEventListener('change', applyTheme);
function showSettings() {
  for (const name of ['theme', 'font', 'flow']) document.querySelector(`input[name=${name}][value=${settings[name]}]`).checked = true;
  $('size').textContent = Math.round(settings.size / 19 * 100) + '%';
  $('smaller').disabled = settings.size <= 13; $('bigger').disabled = settings.size >= 38;
}
function changeSetting(name, value) {
  settings[name] = value; local.set('settings', settings);
  showSettings(); applyTheme();
  if (name !== 'theme') relayout();
}
$('settings').addEventListener('change', e => { if (e.target.name) changeSetting(e.target.name, e.target.value); });
$('smaller').onclick = () => changeSetting('size', clamp(settings.size - (settings.size > 24 ? 2 : 1), 13, 38));
$('bigger').onclick = () => changeSetting('size', clamp(settings.size + (settings.size >= 24 ? 2 : 1), 13, 38));

/* ---- Library ---- */
let books = [];
const COVER_COLORS = ['#1f5c4a', '#7a3140', '#2f4a7a', '#6b4a1f', '#53407a', '#33565e'];
const percent = b => Math.round((b.place?.total || 0) * 100);

function el(tag, props = {}, ...kids) { const n = Object.assign(document.createElement(tag), props); n.append(...kids); return n; }

function drawShelf() {
  books.sort((a, b) => (b.opened || b.added) - (a.opened || a.added));
  $('empty').hidden = books.length > 0;
  $('shelf').replaceChildren(...books.map(b => {
    let cover;
    if (b.cover) cover = el('span', { className: 'cover' }, el('img', { src: b.cover, alt: '' }));
    else {
      cover = el('span', { className: 'cover plain' }, el('span', { textContent: b.title.slice(0, 90) }), el('small', { textContent: b.author }));
      cover.style.background = COVER_COLORS[parseInt(b.id.slice(0, 4), 16) % COVER_COLORS.length];
    }
    const open = el('button', { className: 'book', type: 'button', onclick: () => openBook(b) }, cover);
    open.setAttribute('aria-label', `Read ${b.title}`);
    const more = el('button', { type: 'button', textContent: '×', onclick: () => removeBook(b) });
    more.setAttribute('aria-label', `Remove ${b.title}`);
    const status = !b.place ? 'New' : percent(b) >= 100 ? 'Finished' : percent(b) + '%';
    return el('li', {}, open, el('div', { className: 'meta' },
      el('div', {}, el('b', { textContent: b.title }), el('span', { textContent: status })), more));
  }));
}

async function removeBook(b) {
  if (!await confirmBox(`Remove “${b.title}”?`, 'The book and your place in it will be deleted from this app. Your original file is not touched.')) return;
  try { await db.remove(b.id); books = books.filter(x => x !== b); drawShelf(); }
  catch { toast("The book couldn't be removed. Close the app, open it again and retry."); }
}

async function makeId(buffer) {
  if (!crypto.subtle) return Array.from(crypto.getRandomValues(new Uint8Array(16)), x => x.toString(16).padStart(2, '0')).join('');
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', buffer)).slice(0, 16), x => x.toString(16).padStart(2, '0')).join('');
}

async function importBook(name, buffer) {
  const id = await makeId(buffer);
  const have = books.find(b => b.id === id);
  if (have) return { book: have, again: true };
  const epub = await Epub.open(buffer);
  const book = { id, title: epub.title, author: epub.author, cover: await epub.cover(), size: buffer.byteLength, added: Date.now(), place: null };
  await db.add(book, buffer);
  books.push(book);
  return { book };
}

async function importFiles(files) {
  const problems = []; let added = 0, again = 0;
  for (const f of files) {
    busy(`Adding ${f.name}`);
    try { (await importBook(f.name, await f.arrayBuffer())).again ? again++ : added++; }
    catch (e) {
      console.error(e);
      problems.push(`${f.name}: ` + (e instanceof BookError ? e.message
        : e?.name === 'QuotaExceededError' ? "There isn't enough storage space left for this book."
        : "This book couldn't be added."));
    }
  }
  busy(''); drawShelf();
  navigator.storage?.persist?.().catch(() => {}); // ask the phone not to clear the library
  if (problems.length) toast(problems.join('\n'), 8000);
  else if (again && !added) toast('That book is already in your library.');
}

$('add').onclick = () => $('file').click();
$('file').onchange = async () => { const list = [...$('file').files]; $('file').value = ''; if (list.length) await importFiles(list); };
addEventListener('dragover', e => e.preventDefault());
addEventListener('drop', e => { e.preventDefault(); if (!reading && e.dataTransfer.files.length) importFiles([...e.dataTransfer.files]); });
$('sample').onclick = async () => {
  busy('Opening the sample');
  try {
    const res = await fetch('sample.epub');
    if (!res.ok) throw new Error('missing');
    const { book } = await importBook('sample', await res.arrayBuffer());
    busy(''); drawShelf(); await openBook(book);
  } catch (e) { console.error(e); busy(''); toast("The sample couldn't be loaded. Check your connection and try again."); }
};

/* ---- Reading screen ---- */
const pageEl = $('page');
const root = pageEl.attachShadow({ mode: 'open' }); // keeps each book's styling away from the app's buttons
let reading = null; // { book, epub, ch, urls, nodes, total, pages, page, loc }

const READER_CSS = `
#flow{position:relative;color:var(--ink);font-size:var(--fs);line-height:1.55;font-family:var(--ff);overflow-wrap:break-word;-webkit-hyphens:auto;hyphens:auto}
#flow.pages{height:var(--h);column-width:var(--w);column-gap:calc(var(--pad) * 2);column-fill:auto;padding:0 var(--pad)}
#flow.scroll{padding:8px var(--pad) 40px}
#flow *{max-width:100%;box-sizing:border-box} #flow .wide *{max-width:none}
#end{display:block;height:0}
#wide{position:absolute;top:0;height:1px;width:1px;visibility:hidden}
p,li{orphans:2;widows:2}
a{color:var(--accent)} a:not([href]){color:inherit;text-decoration:none}
img,svg,video{max-height:var(--h)!important;height:auto;object-fit:contain;break-inside:avoid}
svg{width:100%} audio{width:100%}
h1,h2,h3,h4{line-height:1.25;break-after:avoid;-webkit-hyphens:none;hyphens:none;text-wrap:balance}
pre{white-space:pre-wrap;font-size:.85em} table{border-collapse:collapse;font-size:.9em} .wide{overflow-x:auto;overscroll-behavior-x:contain} font{color:inherit}
hr{border:0;border-top:1px solid var(--line);margin:1.5em 20%}
.turn{display:flex;justify-content:center;padding:24px 0}
.turn button{font:16px -apple-system,system-ui,sans-serif;color:var(--accent);background:var(--panel);border:0;border-radius:10px;min-height:44px;padding:0 20px}
`;
const isPaged = () => settings.flow === 'pages';

async function openBook(book) {
  busy('Opening ' + book.title);
  local.set('opening', book.id); // if the phone gives up on a huge book, don't reopen it automatically
  try {
    const buffer = await db.file(book.id);
    if (!buffer) throw new BookError("This book's file is missing. Remove it and add it again.");
    const epub = await Epub.open(buffer);
    reading = { book, epub, ch: -1, urls: [], page: 0, pages: 1 };
    $('bar-title').textContent = book.title;
    $('library').hidden = true; $('reader').hidden = false; $('bars').hidden = true;
    fillToc();
    const p = book.place;
    await showChapter(clamp(p?.ch || 0, 0, epub.spine.length - 1), p || { frac: 0 });
    book.opened = Date.now();
    local.set('last', book.id);
    savePlace(true);
    pageEl.focus({ preventScroll: true });
  } catch (e) {
    console.error(e); closeBook();
    toast(e instanceof BookError ? e.message : "This book couldn't be opened.", 6000);
  }
  local.set('opening', null); busy('');
}

function closeBook() {
  if (reading) { savePlace(true); reading.urls.forEach(URL.revokeObjectURL); }
  reading = null; root.replaceChildren(); local.set('last', null);
  $('reader').hidden = true; $('library').hidden = false;
  drawShelf();
}
$('back').onclick = closeBook;

let showing = 0;
// where: { off, frac } a saved place, { hash } a link target, or { end: true } the last page
async function showChapter(ch, where) {
  const r = reading, ticket = ++showing;
  const part = await r.epub.chapter(ch);
  if (ticket !== showing || r !== reading) { part.urls.forEach(URL.revokeObjectURL); return; }
  cancelAnimationFrame(anim);
  const old = r.urls; r.urls = part.urls; r.ch = ch; r.loc = null;

  const flow = el('div', { id: 'flow' }, part.body);
  flow.lang = part.body.lang || r.epub.lang || '';
  if (!isPaged()) {
    const turn = (label, act) => { const d = el('div', { className: 'turn' }); d.append(el('button', { type: 'button', textContent: label, onclick: act })); return d; };
    if (ch > 0) flow.prepend(turn('Previous section', () => go(ch - 1, { end: true })));
    if (ch < r.epub.spine.length - 1) flow.append(turn('Next section', () => go(ch + 1, { frac: 0 })));
  }
  flow.append(el('span', { id: 'end' }), el('span', { id: 'wide' }));
  root.replaceChildren(el('style', { textContent: part.css }), el('style', { textContent: READER_CSS }), flow);
  old.forEach(URL.revokeObjectURL);

  // Pictures change how much fits on a page, so wait for them, but not forever.
  const pics = [...flow.querySelectorAll('img')].filter(i => !i.complete);
  if (pics.length) await Promise.race([
    Promise.all(pics.map(i => new Promise(ok => { i.onload = i.onerror = ok; }))),
    new Promise(ok => setTimeout(ok, 4000))]);
  if (ticket !== showing || r !== reading) return;

  // Tables wider than the page get their own sideways scroll instead of being cut off.
  for (const t of part.body.querySelectorAll('table')) if (!t.parentElement.closest('table')) {
    const box = el('div', { className: 'wide' }); t.replaceWith(box); box.append(t);
  }

  r.nodes = []; r.total = 0;
  const walker = document.createTreeWalker(part.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const n = walker.currentNode;
    if (n.data.trim()) { r.nodes.push({ n, at: r.total }); r.total += n.length; }
  }
  measure();
  place(where);
  remember(where.off);
  settle(ticket);
}

// Browsers can shift lines slightly just after a chapter appears (late hyphenation or pictures). Re-fit once if so.
function settle(ticket) {
  setTimeout(() => {
    const r = reading;
    if (!r?.loc || ticket !== showing || touch || !isPaged()) return;
    const { page, pages, loc } = r;
    measure();
    if (r.pages === pages && (loc.off === null || Math.floor((posOf(loc.off) + 1) / r.W) === page)) return;
    place(page === pages - 1 ? { end: true } : loc);
    remember(loc.off);
  }, 500);
}
const go = (ch, where) => showChapter(ch, where).catch(e => { console.error(e); toast("That section couldn't be opened."); });

function measure() {
  const flow = root.getElementById('flow'), r = reading;
  const W = pageEl.clientWidth, H = pageEl.clientHeight;
  const pad = Math.floor(Math.max(24, (W - 680) / 2));
  pageEl.classList.toggle('scroll', !isPaged());
  flow.className = isPaged() ? 'pages' : 'scroll';
  const set = (k, v) => flow.style.setProperty(k, v);
  set('--fs', settings.size + 'px'); set('--h', H + 'px'); set('--pad', pad + 'px'); set('--w', W - pad * 2 + 'px');
  set('--ff', settings.font === 'serif' ? 'ui-serif,Georgia,"Times New Roman",serif' : '-apple-system,system-ui,"Segoe UI",sans-serif');
  r.W = W; r.H = H;
  const wide = root.getElementById('wide');
  wide.style.left = '0px';
  if (isPaged()) {
    pageEl.scrollTop = 0;
    const end = root.getElementById('end').getBoundingClientRect().left - flow.getBoundingClientRect().left;
    r.pages = Math.max(1, Math.floor(end / W) + 1, Math.round(flow.scrollWidth / W));
    wide.style.left = r.pages * W - 1 + 'px'; // lets the last page scroll fully into view
  } else r.pages = Math.max(1, Math.ceil(pageEl.scrollHeight / H));
}

/* Your place is stored as "the Nth character of the chapter", so it survives changes of text size or screen. */
function posOf(off) {
  const r = reading, nodes = r.nodes;
  let lo = 0, hi = nodes.length - 1;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; nodes[m].at <= off ? lo = m : hi = m - 1; }
  const range = document.createRange(), box = pageEl.getBoundingClientRect();
  for (let i = lo, c = off - (nodes[lo]?.at || 0), tries = 0; i < nodes.length && tries < 200; i++, c = 0)
    for (; c < nodes[i].n.length && tries < 200; c++, tries++) {
      if (/\s/.test(nodes[i].n.data[c])) continue;
      range.setStart(nodes[i].n, c); range.setEnd(nodes[i].n, c + 1);
      const b = range.getClientRects()[0];
      if (b && (b.width || b.height)) return isPaged() ? b.left - box.left + pageEl.scrollLeft : b.top - box.top + pageEl.scrollTop;
    }
  return null;
}
function firstVisible() {
  const r = reading, start = isPaged() ? r.page * r.W : pageEl.scrollTop;
  if (!r.total) return null;
  let lo = 0, hi = r.total - 1;
  while (lo < hi) {
    const m = (lo + hi) >> 1, p = posOf(m);
    if (p === null || p >= start - 1) hi = m; else lo = m + 1;
  }
  return isOnPage(lo) ? lo : null; // null on a page that is only a picture
}
function isOnPage(off) {
  const r = reading, p = off < r.total ? posOf(off) : null, start = isPaged() ? r.page * r.W : pageEl.scrollTop;
  return p !== null && p >= start - 1 && p < start + (isPaged() ? r.W : r.H);
}
const fraction = () => {
  const r = reading;
  if (isPaged()) return r.page / r.pages;
  const max = pageEl.scrollHeight - r.H;
  return max > 0 ? clamp(pageEl.scrollTop / pageEl.scrollHeight, 0, 1) : 0;
};
const atEnd = () => isPaged() ? reading.page >= reading.pages - 1 : pageEl.scrollTop + reading.H >= pageEl.scrollHeight - 60;

function place(where) {
  const r = reading;
  let pos = null;
  if (where.hash) {
    const t = root.querySelector(`[id="${CSS.escape(where.hash)}"],[name="${CSS.escape(where.hash)}"]`);
    if (t) {
      const b = t.getClientRects()[0] || t.getBoundingClientRect(), box = pageEl.getBoundingClientRect();
      pos = isPaged() ? b.left - box.left + pageEl.scrollLeft : b.top - box.top + pageEl.scrollTop - 12;
    }
  } else if (Number.isInteger(where.off)) pos = posOf(clamp(where.off, 0, Math.max(0, r.total - 1)));
  if (isPaged()) {
    const page = where.end ? r.pages - 1 : pos !== null ? Math.floor((pos + 1) / r.W) : Math.floor((where.frac || 0) * r.pages + 1e-6);
    r.page = clamp(page, 0, r.pages - 1);
    pageEl.scrollLeft = r.page * r.W;
  } else {
    pageEl.scrollLeft = 0;
    pageEl.scrollTop = where.end ? pageEl.scrollHeight : pos !== null ? pos : (where.frac || 0) * pageEl.scrollHeight;
  }
}

// Note where we are now, refresh the footer, and save shortly after.
let saveTimer;
// anchor: the exact character we came from. Kept if it is on this page, so reopening never creeps backwards.
function remember(anchor) {
  const r = reading;
  if (!r || r.ch < 0) return;
  const s = r.epub.starts, last = r.ch === r.epub.spine.length - 1 && atEnd();
  r.loc = { ch: r.ch, off: Number.isInteger(anchor) && isOnPage(anchor) ? anchor : firstVisible(), frac: fraction() };
  r.loc.total = last ? 1 : s[r.ch] + (s[r.ch + 1] - s[r.ch]) * r.loc.frac;
  drawFoot();
  clearTimeout(saveTimer); saveTimer = setTimeout(savePlace, 400);
}
function savePlace(quiet) {
  clearTimeout(saveTimer);
  if (!reading?.loc) return;
  reading.book.place = reading.loc;
  db.save(reading.book).catch(e => { console.error(e); if (quiet !== true) toast("Your place couldn't be saved. The phone may be out of space."); });
}
addEventListener('pagehide', () => savePlace(true));
document.addEventListener('visibilitychange', () => { if (document.hidden) savePlace(true); });

function currentToc() {
  const r = reading;
  let best = -1;
  r.epub.toc.forEach((t, i) => {
    if (t.ch > r.ch) return;
    if (t.ch === r.ch && t.hash && isPaged()) {
      const e = root.querySelector(`[id="${CSS.escape(t.hash)}"]`);
      if (e && e.getBoundingClientRect().left - pageEl.getBoundingClientRect().left + pageEl.scrollLeft >= (r.page + 1) * r.W) return;
    }
    if (best < 0 || t.ch >= r.epub.toc[best].ch) best = i;
  });
  return best;
}
function drawFoot() {
  const r = reading, pc = Math.round(r.loc.total * 100) + '%';
  $('foot-ch').textContent = r.epub.toc[currentToc()]?.label || r.book.title;
  $('foot-pg').textContent = isPaged() ? `${r.page + 1} of ${r.pages} · ${pc}` : pc;
  if (document.activeElement !== $('seek') || $('bars').hidden) $('seek').value = r.loc.total * 1000;
  $('seek-label').textContent = pc;
}

/* Re-fit the page after a change of size, font, or phone rotation, keeping the same words in view. */
function relayout() {
  const r = reading;
  if (!r || r.ch < 0 || !r.loc) return;
  const keep = r.loc;
  if (isPaged() === !!root.querySelector('.turn')) { go(r.ch, keep); return; } // switching between pages and scroll
  measure(); place(keep);
  remember(keep.off);
}
let sizeTimer;
new ResizeObserver(() => {
  clearTimeout(sizeTimer);
  sizeTimer = setTimeout(() => { if (reading?.W && (reading.W !== pageEl.clientWidth || reading.H !== pageEl.clientHeight)) relayout(); }, 120);
}).observe(pageEl);

/* ---- Turning pages ---- */
let anim = 0;
function slideTo(page) {
  const r = reading, from = pageEl.scrollLeft, to = page * r.W;
  r.page = page;
  cancelAnimationFrame(anim);
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) pageEl.scrollLeft = to;
  else {
    const t0 = performance.now();
    const step = now => {
      const t = clamp((now - t0) / 220, 0, 1);
      pageEl.scrollLeft = from + (to - from) * (1 - (1 - t) ** 3);
      if (t < 1) anim = requestAnimationFrame(step);
    };
    anim = requestAnimationFrame(step);
  }
  remember();
}
let turning = false;
async function turn(dir) {
  const r = reading;
  if (!r || turning) return;
  if (isPaged() && r.page + dir >= 0 && r.page + dir < r.pages) return slideTo(r.page + dir);
  const ch = r.ch + dir;
  if (isPaged()) slideTo(r.page);
  if (ch < 0) return;
  if (ch >= r.epub.spine.length) return toast("You've reached the end of the book.");
  turning = true;
  await go(ch, dir < 0 ? { end: true } : { frac: 0 });
  turning = false;
}

let touch = null;
pageEl.addEventListener('touchstart', e => {
  const inWide = e.composedPath().some(n => n.className === 'wide' && n.scrollWidth > n.clientWidth + 2);
  touch = e.touches.length === 1 && isPaged() && !inWide ? { x: e.touches[0].clientX, y: e.touches[0].clientY, t: Date.now(), dx: 0, on: false } : null;
}, { passive: true });
pageEl.addEventListener('touchmove', e => {
  if (!touch || !reading) return;
  const dx = e.touches[0].clientX - touch.x, dy = e.touches[0].clientY - touch.y;
  if (!touch.on) {
    if (Date.now() - touch.t > 450) { touch = null; return; } // a long press means selecting text
    if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
    if (Math.abs(dy) > Math.abs(dx)) { touch = null; return; }
    touch.on = true; cancelAnimationFrame(anim);
  }
  if (e.cancelable) e.preventDefault();
  touch.dx = dx;
  pageEl.scrollLeft = reading.page * reading.W - dx;
}, { passive: false });
const letGo = e => {
  if (!touch?.on || !reading) { touch = null; return; }
  const quick = Date.now() - touch.t < 300, dx = touch.dx;
  touch = null;
  if (e.type === 'touchend' && Math.abs(dx) > (quick ? 24 : reading.W * 0.3)) turn(dx < 0 ? 1 : -1);
  else slideTo(reading.page);
};
pageEl.addEventListener('touchend', letGo);
pageEl.addEventListener('touchcancel', letGo);

pageEl.addEventListener('click', e => {
  const link = e.composedPath().find(n => n.localName === 'a' && n.hasAttribute?.('href'));
  if (link) {
    if (link.dataset.ch !== undefined) { e.preventDefault(); go(+link.dataset.ch, { hash: link.dataset.hash }); }
    return;
  }
  if (e.composedPath().some(n => /^(button|audio|video)$/.test(n.localName))) return;
  if (document.getSelection()?.type === 'Range') return;
  if (!$('bars').hidden) { $('bars').hidden = true; return; }
  const x = e.clientX / innerWidth;
  if (isPaged() && x < 0.28) turn(-1);
  else if (isPaged() && x > 0.72) turn(1);
  else $('bars').hidden = false;
});
let scrollTimer;
pageEl.addEventListener('scroll', () => {
  if (!reading || isPaged()) return;
  clearTimeout(scrollTimer); scrollTimer = setTimeout(() => remember(), 150);
}, { passive: true });
addEventListener('keydown', e => {
  if (!reading || document.querySelector('dialog[open]') || e.target.tagName === 'INPUT') return;
  if (e.key === 'ArrowRight' || e.key === 'PageDown') turn(1);
  else if (e.key === 'ArrowLeft' || e.key === 'PageUp') turn(-1);
  else if (e.key === 'Escape') $('bars').hidden = !$('bars').hidden;
});

$('seek').oninput = () => { $('seek-label').textContent = Math.round($('seek').value / 10) + '%'; };
$('seek').onchange = () => {
  const s = reading.epub.starts, at = clamp($('seek').value / 1000, 0, 0.9999);
  let ch = 0;
  while (ch < reading.epub.spine.length - 1 && s[ch + 1] <= at) ch++;
  $('seek').blur();
  go(ch, $('seek').value >= 1000 ? { end: true } : { frac: (at - s[ch]) / (s[ch + 1] - s[ch] || 1) });
};

function fillToc() {
  $('toc-list').replaceChildren(...reading.epub.toc.map(t => {
    const b = el('button', { type: 'button', textContent: t.label, onclick: () => { $('toc').close(); $('bars').hidden = true; go(t.ch, { hash: t.hash, frac: 0 }); } });
    b.style.paddingLeft = Math.min(t.depth, 4) * 18 + 'px';
    return el('li', {}, b);
  }));
}
$('open-toc').onclick = () => {
  const now = currentToc();
  [...$('toc-list').querySelectorAll('button')].forEach((b, i) => i === now ? b.setAttribute('aria-current', 'true') : b.removeAttribute('aria-current'));
  $('toc').showModal();
  $('toc-list').querySelector('[aria-current]')?.scrollIntoView({ block: 'center' });
};
$('open-set').onclick = () => { $('bars').hidden = true; $('settings').showModal(); };

/* ---- Start ---- */
(async () => {
  applyTheme(); showSettings();
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) navigator.serviceWorker.register('sw.js').catch(e => console.warn('Offline mode unavailable', e));

  const installed = navigator.standalone || matchMedia('(display-mode: standalone)').matches;
  const isIos = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  $('install').hidden = !!installed || !isIos || !!local.get('hideInstall') || !!window.READER_PREVIEW;
  $('install-close').onclick = () => { $('install').hidden = true; local.set('hideInstall', true); };

  await db.start();
  $('nosave').hidden = !db.memory;
  books = await db.all();
  drawShelf();
  const crashed = local.get('opening');
  local.set('opening', null);
  const last = books.find(b => b.id === local.get('last'));
  if (last && last.id !== crashed) openBook(last); // iOS closes background apps, so go straight back to the page
})();
