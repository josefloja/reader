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
// Opens the share sheet, or downloads the file where there isn't one. Returns false if the person backed out.
async function sendFile(file) {
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return true; }
    catch (e) { if (e.name === 'AbortError') return false; throw e; }
  }
  const a = el('a', { href: URL.createObjectURL(file), download: file.name });
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  return true;
}
function busy(text) { $('busy').hidden = !text; $('busy-text').textContent = text || ''; }
function confirmBox(title, text, yes) {
  $('ask-yes').textContent = yes;
  $('ask-h').textContent = title; $('ask-p').textContent = text;
  $('ask').returnValue = ''; $('ask').showModal();
  return new Promise(ok => $('ask').addEventListener('close', () => ok($('ask').returnValue === 'yes'), { once: true }));
}
$('ask-yes').onclick = () => $('ask').close('yes');
$('ask-no').onclick = () => $('ask').close('');
for (const d of document.querySelectorAll('dialog')) d.addEventListener('click', e => { if (e.target === d || e.target.closest('[data-close]')) d.close(); });

/* ---- Settings ---- */
// Reading fonts. "file" ones come with the app (see style.css); the rest are already on every iPhone.
const FONTS = {
  serif: { label: 'New York', css: 'ui-serif,Georgia,"Times New Roman",serif' },
  georgia: { label: 'Georgia', css: 'Georgia,Gelasio,serif' },
  literata: { label: 'Literata', css: 'Literata,Georgia,serif', file: 'Literata' },
  palatino: { label: 'Palatino', css: 'Palatino,"Palatino Linotype","Book Antiqua",serif' },
  carlito: { label: 'Carlito', css: 'Carlito,Calibri,sans-serif', file: 'Carlito' },
  sans: { label: 'San Francisco', css: '-apple-system,system-ui,"Segoe UI",sans-serif' },
  atkinson: { label: 'Atkinson', css: '"Atkinson Hyperlegible",sans-serif', file: 'Atkinson Hyperlegible' },
  dyslexic: { label: 'OpenDyslexic', css: 'OpenDyslexic,sans-serif', file: 'OpenDyslexic' }
};
// Fit pages only once the font has arrived, or the page breaks would be measured with the wrong letters.
async function fontReady() {
  const { file } = FONTS[settings.font];
  if (!file || !document.fonts) return;
  await Promise.race([
    Promise.all(['', 'bold ', 'italic ', 'italic bold '].map(s => document.fonts.load(`${s}16px "${file}"`))),
    new Promise(ok => setTimeout(ok, 4000))]).catch(() => {});
}
const settings = Object.assign({ theme: 'auto', font: 'serif', flow: 'pages', size: 19, line: 'normal', margin: 'normal' }, local.get('settings'));
if (!FONTS[settings.font]) settings.font = 'serif';
const RADIO_SETTINGS = ['theme', 'font', 'flow', 'line', 'margin'];
const LINES = { tight: 1.35, normal: 1.55, loose: 1.85 };
const MARGINS = { narrow: [14, 760], normal: [24, 680], wide: [44, 540] }; // smallest side margin, widest column of text
const sideMargin = W => Math.floor(Math.max(MARGINS[settings.margin][0], (W - MARGINS[settings.margin][1]) / 2));
const darkQuery = matchMedia('(prefers-color-scheme: dark)');
function applyTheme() {
  const t = settings.theme === 'auto' ? (darkQuery.matches ? 'dark' : 'light') : settings.theme;
  document.documentElement.dataset.theme = t;
  document.querySelector('meta[name=theme-color]')?.setAttribute('content', getComputedStyle(document.documentElement).getPropertyValue('--bg').trim());
  tintStatusBar();
}
// iOS 26 ignores theme-color. It colours the bar with the time and battery from a strip fixed to the top of the
// screen, and keeps the old colour if the only thing there fills the screen, as a book or an open sheet does.
// It looks again when a fixed element is added, so the strip is put back after every change of theme.
function tintStatusBar() {
  ($('settings').open ? $('settings') : $('reader')).insertBefore($('tint'), $('settings').open ? null : $('foot'));
}
$('settings').addEventListener('close', tintStatusBar);
darkQuery.addEventListener('change', applyTheme);
for (const [key, f] of Object.entries(FONTS)) {
  const name = Object.assign(document.createElement('span'), { textContent: f.label });
  name.style.fontFamily = f.css;
  const label = document.createElement('label');
  label.append(Object.assign(document.createElement('input'), { type: 'radio', name: 'font', value: key }), name);
  $('fonts').append(label);
}
function showSettings() {
  for (const name of RADIO_SETTINGS) document.querySelector(`input[name=${name}][value=${settings[name]}]`).checked = true;
  $('size').textContent = Math.round(settings.size / 19 * 100) + '%';
  $('smaller').disabled = settings.size <= 13; $('bigger').disabled = settings.size >= 38;
}
async function changeSetting(name, value) {
  settings[name] = value; local.set('settings', settings);
  showSettings(); applyTheme();
  if (name === 'font') { await fontReady(); if (settings.font !== value) return; } // another font was picked meanwhile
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

/* Shelves: a list of { id, name }. Each book remembers the ids of the shelves it is on. */
let shelves = local.get('shelves') || [];
let shelf = local.get('shelf'); // the shelf being shown, or null for Library, which holds every book
const saveShelves = () => local.set('shelves', shelves);
const plain = s => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase(); // so "bronte" finds "Brontë"

/* Sorting. The Library tab and every shelf each remember their own choice. */
const sorts = local.get('sorts') || {}, orders = local.get('orders') || {};
let view = local.get('view') || 'grid', arranging = false;
const tabKey = () => shelf || 'library';
const byText = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true }).compare;
const titleKey = b => b.title.replace(/^(the|an?)\s+/i, '');
const authorKey = b => b.author.split(', ')[0].split(' ').pop() + ' ' + b.author; // by last name
const recent = b => b.opened || b.added;
const SORTS = {
  read: (a, b) => recent(b) - recent(a),
  added: (a, b) => b.added - a.added,
  title: (a, b) => byText(titleKey(a), titleKey(b)),
  author: (a, b) => !a.author - !b.author || byText(authorKey(a), authorKey(b)) || byText(titleKey(a), titleKey(b)),
  progress: (a, b) => !!a.finished - !!b.finished || (b.place?.total || 0) - (a.place?.total || 0) || recent(b) - recent(a),
  custom: (a, b) => { // books not placed yet come first, newest at the top
    const o = orders[tabKey()] || [], i = o.indexOf(a.id), j = o.indexOf(b.id);
    return i < 0 || j < 0 ? (i < 0 ? -1 : 0) - (j < 0 ? -1 : 0) || b.added - a.added : i - j;
  }
};
const SORT_NAMES = { read: 'Recently read', added: 'Recently added', title: 'Title', author: 'Author', progress: 'Reading progress', custom: 'My own order' };
function sortShelf() {
  const how = SORTS[sorts[tabKey()]] ? sorts[tabKey()] : 'read';
  $('sort-name').textContent = SORT_NAMES[how];
  $('sort-open').setAttribute('aria-label', 'Sort by: ' + SORT_NAMES[how]);
  for (const b of $('sort-list').children) b.setAttribute('aria-pressed', b.dataset.sort === how);
  $('view').hidden = !books.length;
  $('arrange').hidden = how !== 'custom';
  if (how !== 'custom') arranging = false;
  $('arrange').textContent = arranging ? 'Done' : 'Rearrange';
  $('layout').hidden = arranging;
  $('arrange').setAttribute('aria-pressed', arranging);
  $('layout-icon').setAttribute('d', view === 'grid' ? 'M4 6h16M4 12h16M4 18h16' : 'M4 4h6v7H4zM14 4h6v7h-6zM4 15h6v5H4zM14 15h6v5h-6z');
  $('layout').setAttribute('aria-label', view === 'grid' ? 'Show as a list' : 'Show as covers');
  $('shelf').classList.toggle('list', view === 'list' || arranging);
  $('shelf').classList.toggle('arranging', arranging);
  $('shelf').append(...[...$('shelf').children].sort((a, b) => SORTS[how](a.book, b.book)));
}
const saveOrder = () => { orders[tabKey()] = [...$('shelf').children].map(li => li.book.id); local.set('orders', orders); };
function setSort(how) {
  if (how === 'custom' && !orders[tabKey()]) saveOrder(); // start from the order on screen
  sorts[tabKey()] = how; local.set('sorts', sorts);
  arranging = how === 'custom';
  sortShelf();
}
for (const how in SORT_NAMES) {
  const b = document.createElement('button');
  b.type = 'button'; b.dataset.sort = how; b.textContent = SORT_NAMES[how];
  b.onclick = () => { $('sorting').close(); setSort(how); };
  $('sort-list').append(b);
}
$('sort-open').onclick = () => $('sorting').showModal();
$('arrange').onclick = () => { arranging = !arranging; sortShelf(); };
$('layout').onclick = () => { view = view === 'grid' ? 'list' : 'grid'; local.set('view', view); sortShelf(); };

// Dragging moves the neighbours past the held book, so the finger never loses its grip on it.
function shiftBook(li, dir) {
  let other = li;
  do other = dir < 0 ? other.previousElementSibling : other.nextElementSibling; while (other?.hidden);
  if (!other) return false;
  if (dir < 0) li.after(other); else li.before(other);
  return true;
}
function gripFor(li) {
  const g = el('button', { type: 'button', className: 'grip', textContent: '≡' });
  g.setAttribute('aria-label', `Move ${li.book.title}. Drag, or use the up and down arrow keys.`);
  g.onpointerdown = e => { g.setPointerCapture(e.pointerId); li.classList.add('held'); };
  g.onpointermove = e => {
    if (!li.classList.contains('held')) return;
    if (e.clientY < 90) scrollBy(0, -12); else if (e.clientY > innerHeight - 90) scrollBy(0, 12);
    for (let n = 0; n < 200; n++) {
      const box = li.getBoundingClientRect();
      if (!(e.clientY < box.top ? shiftBook(li, -1) : e.clientY > box.bottom ? shiftBook(li, 1) : false)) break;
    }
  };
  g.onpointerup = g.onpointercancel = () => { li.classList.remove('held'); saveOrder(); };
  g.onkeydown = e => { const d = { ArrowUp: -1, ArrowDown: 1 }[e.key]; if (d) { e.preventDefault(); if (shiftBook(li, d)) saveOrder(); } };
  return g;
}

function drawShelf() {
  $('empty').hidden = books.length > 0;
  $('find').hidden = !books.length;
  $('shelf').replaceChildren(...books.map(b => {
    let cover;
    if (b.cover) cover = el('span', { className: 'cover' }, el('img', { src: b.cover, alt: '' }));
    else {
      cover = el('span', { className: 'cover plain' }, el('span', { textContent: b.title.slice(0, 90) }), el('small', { textContent: b.author }));
      cover.style.background = COVER_COLORS[parseInt(b.id.slice(0, 4), 16) % COVER_COLORS.length];
    }
    const open = el('button', { className: 'book', type: 'button', onclick: () => openBook(b) }, cover);
    open.setAttribute('aria-label', `Read ${b.title}`);
    const more = el('button', { type: 'button', textContent: '•••', onclick: () => bookMenu(b) });
    more.setAttribute('aria-label', `Shelves and options for ${b.title}`);
    more.className = 'opts';
    const done = b.finished || percent(b) >= 100, status = done ? 'Finished' : !b.place ? 'New' : percent(b) + '%';
    const prog = el('span', { className: 'track prog' }, el('i'));
    prog.firstChild.style.width = (done ? 100 : percent(b)) + '%';
    const li = el('li', {}, open);
    li.book = b;
    li.append(el('div', { className: 'meta' }, el('div', {}, el('b', { textContent: b.title }),
      el('span', { className: 'author', textContent: b.author }), el('span', { textContent: status }), prog), more, gripFor(li)));
    return li;
  }));
  drawShelfNames(); drawGoalStrip();
  window.drawBackup?.(); // from backup.js
}

function drawShelfNames() {
  if (!shelves.some(s => s.id === shelf)) shelf = null;
  const chip = (label, id) => {
    const b = el('button', { type: 'button', textContent: label, onclick: () => { shelf = id; arranging = false; local.set('shelf', id); drawShelfNames(); } });
    b.setAttribute('aria-pressed', shelf === id);
    return b;
  };
  $('shelves').replaceChildren(chip('Library', null), ...shelves.map(s => chip(s.name, s.id)),
    el('button', { type: 'button', className: 'new', textContent: '+ New shelf', onclick: async () => { const s = await newShelf(); if (s) { shelf = s.id; local.set('shelf', shelf); drawShelfNames(); } } }));
  $('shelf-edit').hidden = shelf === null;
  $('shelves').querySelector('[aria-pressed=true]').scrollIntoView({ block: 'nearest', inline: 'nearest' });
  sortShelf(); filterShelf();
}

function filterShelf() {
  const words = plain($('find').value).split(/\s+/).filter(Boolean);
  let shown = 0;
  for (const li of $('shelf').children) {
    const b = li.book, text = plain(b.title + ' ' + b.author);
    li.hidden = !((shelf === null || b.shelves?.includes(shelf)) && words.every(w => text.includes(w)));
    if (!li.hidden) shown++;
  }
  $('none').hidden = shown > 0 || !books.length;
  $('none').textContent = !words.length ? 'This shelf is empty. Go to Library, tap ••• under a book, and tick this shelf.'
    : `No books ${shelf === null ? 'in your library' : 'on this shelf'} match “${$('find').value.trim()}”.`;
}
$('find').oninput = filterShelf;
$('find').onkeydown = e => { if (e.key === 'Enter') $('find').blur(); };

function askName(title, value = '') {
  $('name-h').textContent = title; $('name-in').value = value;
  $('name').returnValue = ''; $('name').showModal(); $('name-in').select();
  return new Promise(ok => $('name').addEventListener('close', () => ok($('name').returnValue), { once: true }));
}
$('name-form').onsubmit = e => {
  e.preventDefault();
  const name = $('name-in').value.trim();
  if (name) $('name').close(name); else $('name-in').focus();
};
$('name-no').onclick = () => $('name').close('');

async function newShelf() {
  const name = await askName('New shelf');
  if (!name) return null;
  if (plain(name) === 'library') { toast('Library is already there, and every book is on it.'); return null; }
  const have = shelves.find(s => plain(s.name) === plain(name));
  if (have) { toast(`You already have a shelf called ${have.name}.`); return have; }
  const s = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), name };
  shelves.push(s); saveShelves();
  return s;
}
$('shelf-rename').onclick = async () => {
  const s = shelves.find(x => x.id === shelf), name = await askName('Rename shelf', s.name);
  if (!name) return;
  if (plain(name) === 'library' || shelves.some(x => x !== s && plain(x.name) === plain(name))) { toast('Another shelf already has that name.'); return; }
  s.name = name; saveShelves(); drawShelfNames();
};
$('shelf-delete').onclick = async () => {
  const s = shelves.find(x => x.id === shelf);
  if (!await confirmBox(`Delete the shelf “${s.name}”?`, 'The books on it stay in your library.', 'Delete')) return;
  for (const b of books) if (b.shelves?.includes(s.id)) { b.shelves = b.shelves.filter(id => id !== s.id); saveBook(b); }
  shelves = shelves.filter(x => x !== s); saveShelves(); drawShelfNames();
};
const saveBook = b => db.save(b).catch(e => { console.error(e); toast("That change couldn't be saved. The phone may be out of space."); });

// One sheet does two jobs: choosing shelves for books just added, and changing them later from •••.
let menuBooks = [];
function bookMenu(b) { openMenu([b], b.title, 'Shelves this book is on', false); }

/* Renaming a book. The book's own name is remembered in book.orig, so you can always put it back. */
let renaming = null;
function openRename(b) {
  renaming = b;
  $('rn-title').value = b.title; $('rn-author').value = b.author || '';
  $('rn-reset').hidden = !(b.orig && (b.orig.title !== b.title || (b.orig.author || '') !== (b.author || '')));
  $('rename').showModal(); $('rn-title').focus(); $('rn-title').select();
}
$('bm-rename').onclick = () => { $('book-menu').close(); openRename(menuBooks[0]); };
$('rn-reset').onclick = () => { if (renaming?.orig) { $('rn-title').value = renaming.orig.title; $('rn-author').value = renaming.orig.author || ''; $('rn-reset').hidden = true; } };
$('rn-cancel').onclick = () => $('rename').close();
$('rename-form').onsubmit = e => {
  e.preventDefault();
  const b = renaming, title = $('rn-title').value.trim(), author = $('rn-author').value.trim();
  if (!b || !title) { $('rn-title').focus(); return; }
  if (!b.orig) b.orig = { title: b.title, author: b.author || '' };
  b.title = title; b.author = author;
  if (b.orig.title === title && (b.orig.author || '') === author) delete b.orig; // back to the book's own name
  $('rename').close(); renaming = null;
  saveBook(b); keepName(b); drawShelf();
  if ($('book-menu').open) { $('bm-h').textContent = b.title; drawBookInfo(b); }
  toast('Renamed', 1500);
};
function addedMenu(list) {
  openMenu(list, list.length === 1 ? `Added “${list[0].title}”` : `Added ${list.length} books`,
    `${list.length === 1 ? "It's" : "They're"} in your Library. Tick any other shelves you'd like too.`, true);
}
function openMenu(list, title, note, justAdded) {
  menuBooks = list;
  $('bm-h').textContent = title; $('bm-note').textContent = note;
  $('bm-remove').hidden = $('bm-finish').hidden = $('bm-info').hidden = justAdded;
  $('bm-rename').hidden = justAdded;
  $('bm-send').hidden = justAdded || !list[0].marks?.some(m => m.type === 'highlight');
  $('bm-send').onclick = () => sendNotes(list[0], $('bm-send'));
  if (!justAdded) drawBookInfo(list[0]);
  drawMenuShelves();
  $('book-menu').showModal();
}
function drawMenuShelves() {
  const library = el('label', {}, el('span', {}, 'Library', el('small', { textContent: 'Every book is always here' })),
    el('input', { type: 'checkbox', checked: true, disabled: true }));
  $('bm-shelves').replaceChildren(library, ...shelves.map(s => {
    const box = el('input', { type: 'checkbox', checked: menuBooks.every(b => b.shelves?.includes(s.id)), onchange: () => putOnShelf(s.id, box.checked) });
    return el('label', {}, el('span', { textContent: s.name }), box);
  }));
}
function putOnShelf(id, on) {
  for (const b of menuBooks) {
    b.shelves = (b.shelves || []).filter(x => x !== id);
    if (on) b.shelves.push(id);
    saveBook(b);
  }
  filterShelf();
}
$('bm-new').onclick = async () => {
  const s = await newShelf();
  if (s) { putOnShelf(s.id, true); drawMenuShelves(); drawShelfNames(); }
};
$('bm-remove').onclick = () => { $('book-menu').close(); removeBook(menuBooks[0]); };

async function removeBook(b) {
  if (!await confirmBox(`Remove “${b.title}”?`, 'The book and your place in it will be deleted from this app, along with its bookmarks, highlights and notes. Your original file is not touched.', 'Remove')) return;
  keepName(b); // so reading history still knows its title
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
  const book = { id, title: epub.title, author: epub.author, cover: await epub.cover(), size: buffer.byteLength, added: Date.now(), place: null, shelves: shelf ? [shelf] : [] }; // new books go on the shelf you're looking at
  await db.add(book, buffer);
  books.push(book);
  return { book };
}

async function importFiles(files) {
  const problems = [], added = []; let again = 0;
  for (const f of files) {
    busy(`Adding ${f.name}`);
    try { const got = await importBook(f.name, await f.arrayBuffer()); if (got.again) again++; else added.push(got.book); }
    catch (e) {
      console.error(e);
      problems.push(`${f.name}: ` + (e instanceof BookError ? e.message
        : e?.name === 'QuotaExceededError' ? "There isn't enough storage space left for this book."
        : "This book couldn't be added."));
    }
  }
  busy(''); drawShelf();
  navigator.storage?.persist?.().catch(() => {}); // ask the phone not to clear the library
  if (added.length) addedMenu(added);
  if (problems.length) toast(problems.join('\n'), 8000);
  else if (again && !added.length) toast(again === 1 ? 'That book is already in your Library.' : 'Those books are already in your Library.');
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
/* reading: { book, epub, parts, part, page, pages, loc, W, H, paged }
   A "part" is one chapter on screen. Turning pages shows one part at a time; scrolling joins several into one long column.
   Each part sits in its own shadow root, so a book's styling can't touch the app's buttons or other chapters. */
let reading = null;

const READER_CSS = `
:host{display:flow-root;overflow-anchor:none}
#flow{position:relative;color:var(--ink);font-size:var(--fs);line-height:var(--lh);font-family:var(--ff);overflow-wrap:break-word;-webkit-hyphens:auto;hyphens:auto}
#flow.spaced :is(p,li,dd,dt,blockquote,div){line-height:inherit!important} /* your choice beats the book's own */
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
::highlight(hl-yellow){background-color:var(--hl-yellow)} ::highlight(hl-green){background-color:var(--hl-green)}
::highlight(hl-blue){background-color:var(--hl-blue)} ::highlight(hl-pink){background-color:var(--hl-pink)}
::highlight(hl-note){text-decoration:underline;text-decoration-color:var(--accent);text-decoration-thickness:2px}
::highlight(found){background-color:var(--accent);color:var(--on)}
`;
const isPaged = () => settings.flow === 'pages';

async function openBook(book) {
  busy('Opening ' + book.title);
  local.set('opening', book.id); // if the phone gives up on a huge book, don't reopen it automatically
  try {
    const buffer = await db.file(book.id);
    if (!buffer) throw new BookError("This book's file is missing. Remove it and add it again.");
    const epub = await Epub.open(buffer);
    reading = { book, epub, parts: [], part: null, page: 0, pages: 1 };
    $('library').hidden = true; $('reader').hidden = false; hideBars(); dropSelection();
    fillToc(); clearSearch();
    const p = book.place;
    await showChapter(clamp(p?.ch || 0, 0, epub.spine.length - 1), p || { frac: 0 });
    book.opened = Date.now(); keepName(book); tick();
    local.set('last', book.id);
    savePlace(true);
    pageEl.focus({ preventScroll: true });
    countText(reading);
  } catch (e) {
    console.error(e); closeBook();
    toast(e instanceof BookError ? e.message : "This book couldn't be opened.", 6000);
  }
  local.set('opening', null); busy('');
}

function closeBook() {
  if (reading) { tick(true); savePlace(true); reading.parts.forEach(dropPart); }
  reading = null; pageEl.replaceChildren(); local.set('last', null);
  $('reader').hidden = true; $('library').hidden = false;
  drawShelf();
}
$('back').onclick = closeBook;

function dropPart(part) { part.host.remove(); part.urls.forEach(u => URL.revokeObjectURL(u)); }

// Prepares one chapter, ready to be put on screen.
async function makePart(epub, ch) {
  const { css, body, urls } = await epub.chapter(ch);
  // Tables wider than the page get their own sideways scroll instead of being cut off.
  for (const t of body.querySelectorAll('table')) if (!t.parentElement.closest('table')) {
    const box = el('div', { className: 'wide' }); t.replaceWith(box); box.append(t);
  }
  // Pictures change how much fits on a page, so wait for them, but not forever.
  body.querySelectorAll('img[loading]').forEach(i => i.removeAttribute('loading'));
  const pics = [...body.querySelectorAll('img')].filter(i => !i.complete);
  if (pics.length) await Promise.race([
    Promise.all(pics.map(i => new Promise(ok => { i.onload = i.onerror = ok; }))),
    new Promise(ok => setTimeout(ok, 4000))]);

  const flow = el('div', { id: 'flow', className: (isPaged() ? 'pages' : 'scroll') + (settings.line === 'normal' ? '' : ' spaced') }, body, el('span', { id: 'end' }), el('span', { id: 'wide' }));
  flow.lang = body.lang || epub.lang || '';
  const host = el('div'), root = host.attachShadow({ mode: 'open' });
  root.append(el('style', { textContent: css }), el('style', { textContent: READER_CSS }), flow);

  return { ch, host, root, flow, urls, ...textNodes(body) };
}

let showing = 0;
// where: { off, frac } a saved place, { off, found } a search result of that length, { hash } a link target, or { end: true } the last page
async function showChapter(ch, where) {
  const r = reading, ticket = ++showing;
  const [part] = await Promise.all([makePart(r.epub, ch), fontReady()]);
  if (ticket !== showing || r !== reading) { dropPart(part); return; }
  cancelAnimationFrame(anim);
  r.parts.forEach(dropPart);
  r.parts = [part]; r.part = part; r.loc = null; r.paged = isPaged();
  pageEl.replaceChildren(part.host);
  dropSelection();
  measure();
  place(where);
  if (!r.paged) {
    filling = ticket; // keeps fill() from adding the same chapters at the same time
    try { await fillBelow(r, ticket); } finally { if (filling === ticket) filling = 0; } // a short chapter can only reach the top of the screen once more text follows it
    if (ticket !== showing || r !== reading) return;
    place(where);
  }
  if (where.found) markFound(where);
  r.seen = null; r.turned = !!r.crossed; // a jump isn't reading
  remember(where.off);
  paintMarks();
  if (r.paged) settle(ticket); else fill();
}
const go = (ch, where) => showChapter(ch, where).catch(e => { console.error(e); toast("That chapter couldn't be opened."); });

/* ---- Continuous scrolling: chapters are added ahead of you and behind you, and far-away ones are let go ---- */
let lastScroll = 0, fingers = 0, filling = 0;
const stillHere = (r, ticket) => r === reading && ticket === showing && !isPaged();

async function neighbour(r, ch) {
  try { return await makePart(r.epub, ch); }
  catch (e) { // one damaged chapter shouldn't stop the reader from scrolling past it
    console.error(e);
    const host = el('div'), root = host.attachShadow({ mode: 'open' });
    const flow = el('div', { id: 'flow', className: 'scroll' }, el('p', { textContent: "This part of the book couldn't be opened." }));
    root.append(el('style', { textContent: READER_CSS }), flow);
    return { ch, host, root, flow, urls: [], nodes: [], total: 0 };
  }
}
// iPhones stutter if the page is moved while a finger or a flick is still scrolling it, so wait for a pause.
async function untilStill(r, ticket) {
  while (stillHere(r, ticket) && (fingers || performance.now() - lastScroll < 150)) {
    await new Promise(ok => setTimeout(ok, 50));
    await fillBelow(r, ticket); // keep the text ahead coming meanwhile
  }
}
// Changes what is above the reader without the words on screen moving.
function keepSteady(r, change) {
  const before = r.part.host.getBoundingClientRect().top;
  change();
  const shift = r.part.host.getBoundingClientRect().top - before;
  if (shift) pageEl.scrollTop += shift;
}
async function fillBelow(r, ticket) {
  while (stillHere(r, ticket) && pageEl.scrollHeight - pageEl.scrollTop - r.H < r.H * 2.5) {
    const ch = r.parts.at(-1).ch + 1;
    if (ch >= r.epub.spine.length) return;
    const part = await neighbour(r, ch);
    if (!stillHere(r, ticket)) return dropPart(part);
    r.parts.push(part); pageEl.append(part.host); paintMarks();
  }
}
async function fill() {
  const r = reading, ticket = showing;
  if (!r || isPaged() || filling === ticket) return;
  filling = ticket;
  try {
    await fillBelow(r, ticket);
    while (stillHere(r, ticket) && r.parts[0].ch > 0 && pageEl.scrollTop < r.H * 1.5) {
      const part = await neighbour(r, r.parts[0].ch - 1);
      await untilStill(r, ticket);
      if (!stillHere(r, ticket)) return dropPart(part);
      keepSteady(r, () => { r.parts.unshift(part); pageEl.prepend(part.host); });
      paintMarks();
    }
    // Let go of chapters more than eight screens away, to stay light on memory.
    const far = r.H * 8, top = pageEl.getBoundingClientRect().top;
    const isFar = p => { const b = p.host.getBoundingClientRect(); return p !== r.part && (b.bottom < top - far || b.top > top + r.H + far); };
    if (stillHere(r, ticket) && (isFar(r.parts[0]) || isFar(r.parts.at(-1)))) {
      await untilStill(r, ticket);
      if (!stillHere(r, ticket)) return;
      r.part = partAtTop();
      while (isFar(r.parts.at(-1))) dropPart(r.parts.pop());
      while (isFar(r.parts[0])) keepSteady(r, () => dropPart(r.parts.shift()));
      paintMarks();
    }
  } finally { if (filling === ticket) filling = 0; }
}
const partTop = part => part.host.getBoundingClientRect().top - pageEl.getBoundingClientRect().top + pageEl.scrollTop;
const partAtTop = () => reading.parts.findLast(p => partTop(p) <= pageEl.scrollTop + 40) || reading.parts[0];

// Browsers can shift lines slightly just after a chapter appears (late hyphenation or pictures). Re-fit once if so.
function settle(ticket) {
  setTimeout(() => {
    const r = reading;
    if (!r?.loc || ticket !== showing || touch || !isPaged()) return;
    const { page, pages, loc } = r;
    measure();
    if (r.pages === pages && (loc.off === null || Math.floor((posOf(loc.off) + 1) / r.W) === page)) return;
    place(page === pages - 1 ? { end: true } : loc);
    r.seen = null;
    remember(loc.off);
  }, 500);
}

function measure() {
  const r = reading, W = pageEl.clientWidth, H = pageEl.clientHeight;
  const pad = sideMargin(W);
  pageEl.classList.toggle('scroll', !isPaged());
  const set = (k, v) => pageEl.style.setProperty(k, v);
  set('--fs', settings.size + 'px'); set('--h', H + 'px'); set('--pad', pad + 'px'); set('--w', W - pad * 2 + 'px');
  set('--ff', FONTS[settings.font].css); set('--lh', LINES[settings.line]);
  for (const p of r.parts) p.flow.classList.toggle('spaced', settings.line !== 'normal');
  r.W = W; r.H = H;
  const look = [W, H, settings.size, settings.font, settings.flow, settings.line, settings.margin].join();
  if (r.look !== look) { r.look = look; r.known = {}; } // page counts from the old layout no longer hold
  if (!isPaged()) return;
  const { flow, root } = r.part, wide = root.getElementById('wide');
  wide.style.left = '0px';
  pageEl.scrollTop = 0;
  const end = root.getElementById('end').getBoundingClientRect().left - flow.getBoundingClientRect().left;
  r.pages = Math.max(1, Math.floor(end / W) + 1, Math.round(flow.scrollWidth / W));
  r.known[r.part.ch] = r.pages;
  wide.style.left = r.pages * W - 1 + 'px'; // lets the last page scroll fully into view
}

/* Your place is stored as "the Nth character of the chapter", so it survives changes of text size or screen. */
function posOf(off) {
  const { nodes } = reading.part;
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
  if (!r.part.total) return null;
  let lo = 0, hi = r.part.total - 1;
  while (lo < hi) {
    const m = (lo + hi) >> 1, p = posOf(m);
    if (p === null || p >= start - 1) hi = m; else lo = m + 1;
  }
  return isOnPage(lo) ? lo : null; // null on a page that is only a picture
}
function isOnPage(off) {
  const r = reading, p = off < r.part.total ? posOf(off) : null, start = isPaged() ? r.page * r.W : pageEl.scrollTop;
  return p !== null && p >= start - 1 && p < start + (isPaged() ? r.W : r.H);
}
const fraction = () => {
  const r = reading;
  if (isPaged()) return r.page / r.pages;
  return clamp((pageEl.scrollTop - partTop(r.part)) / (r.part.host.offsetHeight || 1), 0, 1);
};
const atEnd = () => isPaged() ? reading.page >= reading.pages - 1 : pageEl.scrollTop + reading.H >= pageEl.scrollHeight - 60;

function place(where) {
  const r = reading, { root, host } = r.part;
  let pos = null;
  if (where.hash) {
    const t = root.querySelector(`[id="${CSS.escape(where.hash)}"],[name="${CSS.escape(where.hash)}"]`);
    if (t) {
      const b = t.getClientRects()[0] || t.getBoundingClientRect(), box = pageEl.getBoundingClientRect();
      pos = isPaged() ? b.left - box.left + pageEl.scrollLeft : b.top - box.top + pageEl.scrollTop - 12;
    }
  } else if (Number.isInteger(where.off)) pos = posOf(clamp(where.off, 0, Math.max(0, r.part.total - 1)));
  if (isPaged()) {
    const page = where.end ? r.pages - 1 : pos !== null ? Math.floor((pos + 1) / r.W) : Math.floor((where.frac || 0) * r.pages + 1e-6);
    r.page = clamp(page, 0, r.pages - 1);
    pageEl.scrollLeft = r.page * r.W;
  } else {
    pageEl.scrollLeft = 0;
    const top = partTop(r.part), tall = host.offsetHeight;
    pageEl.scrollTop = where.end ? top + tall - r.H : pos !== null ? pos - (where.found || where.lead ? r.H * 0.25 : 0) : top + (where.frac || 0) * tall;
  }
}

// Note where we are now, refresh the footer, and save shortly after.
let saveTimer;
// anchor: the exact character we came from. Kept if it is on this page, so reopening never creeps backwards.
function remember(anchor) {
  const r = reading;
  if (!r?.part) return;
  if (!isPaged()) {
    const now = partAtTop();
    if (now !== r.part) { r.part = now; anchor = null; }
  }
  const { ch } = r.part, s = r.epub.starts, last = r.parts.at(-1).ch === r.epub.spine.length - 1 && atEnd();
  r.loc = { ch, off: Number.isInteger(anchor) && isOnPage(anchor) ? anchor : firstVisible(), frac: fraction() };
  r.loc.total = last ? 1 : s[ch] + (s[ch + 1] - s[ch]) * r.loc.frac;
  r.at = bookPages();
  countPages(r);
  if (last && r.turned) markFinished(r.book);
  tick();
  drawFoot(); drawRibbon();
  clearTimeout(saveTimer); saveTimer = setTimeout(savePlace, 400);
}
function savePlace(quiet) {
  clearTimeout(saveTimer);
  if (!reading?.loc) return;
  reading.book.place = reading.loc;
  db.save(reading.book).catch(e => { console.error(e); if (quiet !== true) toast("Your place couldn't be saved. The phone may be out of space."); });
}
addEventListener('pagehide', () => { tick(true); savePlace(true); });
document.addEventListener('visibilitychange', () => { if (document.hidden) { tick(true); savePlace(true); } else tick(); });

function currentToc() {
  const r = reading;
  let best = -1;
  r.epub.toc.forEach((t, i) => {
    if (t.ch > r.part.ch) return;
    if (t.ch === r.part.ch && t.hash) {
      const b = r.part.root.querySelector(`[id="${CSS.escape(t.hash)}"]`)?.getBoundingClientRect(), box = pageEl.getBoundingClientRect();
      if (b && (isPaged() ? b.left - box.left + pageEl.scrollLeft >= (r.page + 1) * r.W : b.top > box.top + 40)) return; // not reached yet
    }
    if (best < 0 || t.ch >= r.epub.toc[best].ch) best = i;
  });
  return best;
}
/* ---- Page numbers for the whole book ----
   Only chapters that have been on screen are measured. The rest are worked out from how much text they hold. */
const textIn = (r, ch) => r.book.chars?.[ch] ?? r.epub.sizes[ch] * 0.8;
function charsPerPage(r) {
  const w = r.W - 2 * sideMargin(r.W), guess = (w / (settings.size * 0.47)) * (r.H / (settings.size * LINES[settings.line])) * 0.9;
  let text = guess * 4, pages = 4;
  for (const [ch, n] of Object.entries(r.known)) if (n > 2) { text += textIn(r, ch); pages += n - 0.5; }
  return text / pages;
}
function bookPages() {
  const r = reading, { ch } = r.part;
  if (!isPaged()) for (const p of r.parts) r.known[p.ch] = Math.max(1, Math.ceil(p.host.offsetHeight / r.H));
  const per = charsPerPage(r), counts = r.epub.spine.map((_, i) => r.known[i] || Math.max(1, Math.ceil(textIn(r, i) / per)));
  const sum = (a, b) => counts.slice(a, b).reduce((x, y) => x + y, 0);
  const inCh = isPaged() ? r.page : clamp(Math.floor((pageEl.scrollTop - partTop(r.part)) / r.H + 0.05), 0, counts[ch] - 1);
  // Pages left before the next entry in the table of contents
  const i = currentToc(), next = r.epub.toc.slice(i + 1).find(t => t.ch > ch || (t.ch === ch && t.hash));
  let left = (next ? sum(ch, next.ch) : sum(ch)) - inCh - 1;
  if (next?.ch === ch) {
    const b = r.part.root.querySelector(`[id="${CSS.escape(next.hash)}"]`)?.getBoundingClientRect(), box = pageEl.getBoundingClientRect();
    left = !b ? counts[ch] - inCh - 1 : isPaged() ? Math.floor((b.left - box.left + pageEl.scrollLeft) / r.W) - r.page - (b.top < box.top + 60 ? 1 : 0)
      : Math.ceil((b.top - box.top) / r.H) - 1;
  }
  return { counts, inCh, ch, page: sum(0, ch) + inCh + 1, total: sum(0), left: Math.max(0, left) };
}
// Counts each chapter's text once per book, in small steps, so page numbers settle down.
async function countText(r) {
  if (r.book.chars?.length === r.epub.spine.length) return;
  const chars = [];
  for (let ch = 0; ch < r.epub.spine.length; ch++) {
    chars.push((await r.epub.plainText(ch).catch(() => '')).length);
    await new Promise(ok => setTimeout(ok, 15));
    if (r !== reading) return;
  }
  r.book.chars = chars;
  if (r.loc) { r.at = bookPages(); drawFoot(); savePlace(true); }
}

function drawFoot() {
  const r = reading, { page, total, left } = r.at, pc = Math.round(r.loc.total * 100) + '%';
  $('foot-ch').textContent = r.epub.toc[currentToc()]?.label || r.book.title;
  $('foot-pg').textContent = `${page} of ${total}`;
  $('left').textContent = left === 0 ? 'Last page of chapter' : left === 1 ? '1 page left in chapter' : `${left} pages left in chapter`;
  $('toc-pc').textContent = pc; $('toc-fill').style.width = r.loc.total * 100 + '%';
  $('pg').textContent = page; $('pg-all').textContent = total;
  $('seek').value = r.loc.total * 1000; $('seek').style.setProperty('--p', r.loc.total * 100 + '%');
}
function showBars() { $('bars').hidden = false; $('foot').style.visibility = 'hidden'; drawFoot(); }
function hideBars() { $('bars').hidden = true; $('foot').style.visibility = ''; }
$('bars-close').onclick = hideBars;

/* Re-fit the page after a change of size, font, or phone rotation, keeping the same words in view. */
function relayout() {
  const r = reading;
  if (!r?.loc) return;
  const keep = r.loc;
  if (isPaged() !== r.paged) { go(keep.ch, keep); return; } // switching between pages and scroll
  measure(); place(keep);
  r.seen = null;
  remember(keep.off);
  fill();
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
  r.turned = true;
  if (!isPaged()) return pageEl.scrollBy({ top: dir * r.H * 0.9, behavior: 'smooth' });
  if (isPaged() && r.page + dir >= 0 && r.page + dir < r.pages) return slideTo(r.page + dir);
  const ch = r.part.ch + dir;
  slideTo(r.page);
  if (ch < 0) return;
  if (ch >= r.epub.spine.length) return toast("You've reached the end of the book.");
  turning = true; r.crossed = dir > 0;
  await go(ch, dir < 0 ? { end: true } : { frac: 0 });
  turning = false;
}

let touch = null;
for (const type of ['touchstart', 'touchend', 'touchcancel']) pageEl.addEventListener(type, e => { fingers = e.touches.length; }, { passive: true });
pageEl.addEventListener('touchstart', e => {
  const inWide = e.composedPath().some(n => n.className === 'wide' && n.scrollWidth > n.clientWidth + 2);
  touch = e.touches.length === 1 && isPaged() && !inWide && !selected ? { x: e.touches[0].clientX, y: e.touches[0].clientY, t: Date.now(), dx: 0, on: false } : null;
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
  if (selectionBusy()) return;
  if (!$('bars').hidden) { hideBars(); return; }
  const hit = markAt(e.clientX, e.clientY);
  if (hit) { openNote(hit); return; }
  const x = e.clientX / innerWidth;
  if (isPaged() && x < 0.28) turn(-1);
  else if (isPaged() && x > 0.72) turn(1);
  else showBars();
});
pageEl.addEventListener('wheel', () => { if (reading) reading.turned = true; }, { passive: true });
let scrollTimer;
pageEl.addEventListener('scroll', () => {
  if (!reading) return;
  if (isPaged()) { // selecting text near an edge can nudge the page sideways; put it back
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(() => { if (reading && isPaged() && !touch && !selected && Math.abs(pageEl.scrollLeft - reading.page * reading.W) > 1) slideTo(reading.page); }, 400);
    return;
  }
  lastScroll = performance.now();
  fill();
  if (fingers) reading.turned = true;
  clearTimeout(scrollTimer); scrollTimer = setTimeout(() => remember(), 150);
}, { passive: true });
addEventListener('keydown', e => {
  if (!reading || document.querySelector('dialog[open]') || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
  if (e.key === 'ArrowRight' || e.key === 'PageDown') turn(1);
  else if (e.key === 'ArrowLeft' || e.key === 'PageUp') turn(-1);
  else if (e.key === 'Escape') $('bars').hidden ? showBars() : hideBars();
});

// Where a slider position falls: which chapter, and how far into it.
function seekTarget() {
  const s = reading.epub.starts, at = clamp($('seek').value / 1000, 0, 0.9999);
  let ch = 0;
  while (ch < reading.epub.spine.length - 1 && s[ch + 1] <= at) ch++;
  return { ch, frac: (at - s[ch]) / (s[ch + 1] - s[ch] || 1) };
}
$('seek').oninput = () => { // while dragging, show the page and chapter you would land on
  const { ch, frac } = seekTarget(), { counts } = reading.at, pc = $('seek').value / 10;
  $('seek').style.setProperty('--p', pc + '%');
  $('pg').textContent = counts.slice(0, ch).reduce((a, b) => a + b, 0) + Math.floor(frac * counts[ch]) + 1;
  $('toc-pc').textContent = Math.round(pc) + '%'; $('toc-fill').style.width = pc + '%';
  $('left').textContent = reading.epub.toc.findLast(t => t.ch <= ch)?.label || reading.book.title;
};
$('seek').onchange = () => {
  const { ch, frac } = seekTarget();
  $('seek').blur();
  go(ch, $('seek').value >= 1000 ? { end: true } : { frac });
};

function fillToc() {
  $('toc-list').replaceChildren(...reading.epub.toc.map(t => {
    const b = el('button', { type: 'button', textContent: t.label, onclick: () => { $('toc').close(); hideBars(); go(t.ch, { hash: t.hash, frac: 0 }); } });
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
/* ---- Search inside the open book ---- */
let searching = 0;
$('open-search').onclick = () => { hideBars(); $('search').showModal(); if (!$('search-list').children.length) $('search-q').focus(); };
$('search').addEventListener('close', () => { searching++; }); // stop looking once the sheet is closed
$('search-form').onsubmit = async e => {
  e.preventDefault();
  const r = reading, ticket = ++searching, q = $('search-q').value.trim(), MAX = 200;
  $('search-list').replaceChildren(); $('search-status').textContent = '';
  if (!q) return;
  $('search-q').blur();
  // Treat curly and straight quotes alike, and any run of spaces or line breaks as one space.
  const pattern = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/['‘’]/g, "['‘’]").replace(/["“”]/g, '["“”]').replace(/\s+/g, '\\s+');
  let count = 0;
  for (let ch = 0; ch < r.epub.spine.length && count < MAX; ch++) {
    $('search-status').textContent = `Searching… ${count} found so far`;
    const text = await r.epub.plainText(ch).catch(() => '');
    if (ticket !== searching || r !== reading) return;
    const label = r.epub.toc.findLast(t => t.ch <= ch)?.label || r.book.title;
    for (const m of text.matchAll(new RegExp(pattern, 'giu'))) {
      const at = m.index, end = at + m[0].length;
      const before = text.slice(Math.max(0, at - 45), at).replace(/^\S*\s/, at > 45 ? '…' : '$&'), after = text.slice(end, end + 70).replace(/\s\S*$/, '…');
      $('search-list').append(el('li', {}, el('button', { type: 'button', onclick: () => { $('search').close(); go(ch, { off: at, found: m[0].length }); } },
        el('small', { textContent: label }), before, el('mark', { textContent: m[0] }), after)));
      if (++count >= MAX) break;
    }
  }
  $('search-status').textContent = !count ? `“${q}” isn't in this book.` : count >= MAX ? `Showing the first ${MAX} results` : count === 1 ? '1 result' : `${count} results`;
};
function clearSearch() { searching++; $('search-q').value = ''; $('search-list').replaceChildren(); $('search-status').textContent = ''; }

// Tints the found words for a few seconds (needs iOS 17.2 or later; older phones just jump to the page).
let markTimer;
function markFound({ off, found }) {
  if (!window.Highlight || !CSS.highlights) return;
  const range = rangeOf(reading.part, off, found);
  if (!range) return;
  CSS.highlights.set('found', Object.assign(new Highlight(range), { priority: 9 }));
  clearTimeout(markTimer); markTimer = setTimeout(() => CSS.highlights.delete('found'), 6000);
}

$('open-set').onclick = () => { hideBars(); $('settings').showModal(); };

/* ---- Start ---- */
addEventListener('DOMContentLoaded', async () => { // once notes.js and stats.js are in place too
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
});
