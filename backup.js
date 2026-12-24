'use strict';
/* Backup and restore. A backup is an ordinary .zip file: the EPUB files, plus reader-backup.json with everything else.
   Restoring only ever adds: nothing already in the app is deleted or replaced by something older. */

const BACKUP_JSON = 'reader-backup.json';
const DAY = 864e5;
let lastBackup = local.get('backup') || {}; // { at: when the last one was saved, later: don't remind before this time }

/* ---- Reading and writing .zip files, one book at a time so a big library doesn't fill the phone's memory ---- */
const CRC = Uint32Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xEDB88320 ^ (n >>> 1) : n >>> 1; return n; });
function crc32(bytes) {
  let c = -1;
  for (let i = 0; i < bytes.length; i++) c = CRC[(c ^ bytes[i]) & 255] ^ (c >>> 8);
  return ~c >>> 0;
}
class ZipWriter {
  parts = []; index = []; size = 0;
  add(name, bytes) {
    const path = new TextEncoder().encode(name), d = new Date();
    const head = new DataView(new ArrayBuffer(26)); // the fields shared by both kinds of zip header
    head.setUint16(0, 20, true); head.setUint16(2, 0x800, true); // names are UTF-8
    head.setUint16(6, d.getHours() << 11 | d.getMinutes() << 5 | d.getSeconds() >> 1, true);
    head.setUint16(8, (d.getFullYear() - 1980) << 9 | (d.getMonth() + 1) << 5 | d.getDate(), true);
    head.setUint32(10, crc32(bytes), true); head.setUint32(14, bytes.length, true); head.setUint32(18, bytes.length, true);
    head.setUint16(22, path.length, true);
    const tail = new DataView(new ArrayBuffer(14)); tail.setUint32(10, this.size, true);
    this.index.push(Uint8Array.of(0x50, 0x4B, 1, 2, 20, 0), head.buffer, tail.buffer, path);
    this.parts.push(new Blob([Uint8Array.of(0x50, 0x4B, 3, 4), head.buffer, path, bytes]));
    this.size += 30 + path.length + bytes.length;
    if (this.size > 0xF0000000) throw new BookError('Your library is too big for one backup file.');
  }
  finish() {
    const index = new Blob(this.index), end = new DataView(new ArrayBuffer(22)), n = this.parts.length;
    end.setUint32(0, 0x06054B50, true); end.setUint16(8, n, true); end.setUint16(10, n, true);
    end.setUint32(12, index.size, true); end.setUint32(16, this.size, true);
    return new Blob([...this.parts, index, end.buffer], { type: 'application/zip' });
  }
}
const NOT_BACKUP = "This isn't a backup from this app, or the file is damaged.";
async function readZip(file) {
  const view = async (from, to) => new DataView(await file.slice(from, to).arrayBuffer());
  const from = Math.max(0, file.size - 65557), tail = await view(from, file.size);
  let e = tail.byteLength - 22;
  while (e >= 0 && tail.getUint32(e, true) !== 0x06054B50) e--;
  if (e < 0) throw new BookError(NOT_BACKUP);
  const start = tail.getUint32(e + 16, true), index = await view(start, start + tail.getUint32(e + 12, true)), files = new Map();
  for (let i = 0; i + 46 <= index.byteLength && index.getUint32(i, true) === 0x02014B50;) {
    const u16 = n => index.getUint16(i + n, true), u32 = n => index.getUint32(i + n, true), len = u16(28);
    files.set(new TextDecoder().decode(new Uint8Array(index.buffer, i + 46, len)), { method: u16(10), crc: u32(16), size: u32(20), at: u32(42) });
    i += 46 + len + u16(30) + u16(32);
  }
  return {
    names: [...files.keys()],
    async read(name) {
      const f = files.get(name);
      if (!f) return null;
      const head = await view(f.at, f.at + 30), data = f.at + 30 + head.getUint16(26, true) + head.getUint16(28, true);
      let blob = file.slice(data, data + f.size);
      if (f.method) blob = new Response(blob.stream().pipeThrough(new DecompressionStream('deflate-raw'))); // zipped again on a computer
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (crc32(bytes) !== f.crc) throw new BookError(NOT_BACKUP);
      return bytes;
    }
  };
}

/* ---- Making a backup ---- */
async function makeBackup(progress) {
  const zip = new ZipWriter(), list = [], used = new Set();
  for (const [i, b] of books.entries()) {
    progress(i + 1, books.length);
    const buffer = await db.file(b.id);
    if (!buffer) continue;
    const base = b.title.replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').replace(/^[. ]+/, '').slice(0, 80).trim() || 'Book';
    let name = `books/${base}.epub`;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `books/${base} ${n}.epub`;
    used.add(name.toLowerCase());
    zip.add(name, new Uint8Array(buffer));
    list.push({ ...b, file: name });
  }
  zip.add(BACKUP_JSON, new TextEncoder().encode(JSON.stringify({ app: 'my-reader', version: 1, made: Date.now(), books: list, shelves, sorts, orders, view, log, goals, settings })));
  return { file: new File([zip.finish()], `My Reader backup ${dayKey()}.zip`, { type: 'application/zip' }), at: Date.now(), missing: books.length - list.length };
}

/* ---- Restoring ---- */
const text = (v, max = 1e5) => typeof v === 'string' ? v.slice(0, max) : '';
const num = v => Number.isFinite(v) ? v : null;
const isId = v => typeof v === 'string' && /^[0-9a-f]{32}$/.test(v);
const isKey = v => typeof v === 'string' && /^\w{1,40}$/.test(v) && !(v in {});
const list = v => Array.isArray(v) ? v.filter(x => x && typeof x === 'object') : [];
// Only what the app itself writes is let back in, so an altered file can't put anything odd in the library.
function cleanBook(b) {
  const marks = list(b.marks).filter(m => isKey(m.id) && ['bookmark', 'highlight'].includes(m.type) && Number.isInteger(m.ch)).map(m => ({
    id: m.id, type: m.type, ch: m.ch, off: num(m.off), frac: num(m.frac) || 0, text: text(m.text), label: text(m.label, 500), made: num(m.made) || 0,
    ...(m.type === 'highlight' && { len: num(m.len) || 1, note: text(m.note), color: COLORS.includes(m.color) ? m.color : 'yellow' }) }));
  const p = b.place;
  return {
    id: b.id, title: text(b.title, 1000) || 'Untitled', author: text(b.author, 1000), cover: /^data:image\/[\w.+-]+;base64,/.test(b.cover) ? b.cover : null,
    ...(b.orig && typeof b.orig === 'object' && { orig: { title: text(b.orig.title, 1000) || 'Untitled', author: text(b.orig.author, 1000) } }),
    size: num(b.size) || 0, added: num(b.added) || Date.now(), opened: num(b.opened), finished: num(b.finished), marks,
    place: p && Number.isInteger(p.ch) ? { ...p, ch: p.ch, off: num(p.off), frac: num(p.frac) || 0, total: num(p.total) || 0 } : null,
    shelves: Array.isArray(b.shelves) ? b.shelves.filter(isKey) : [],
    ...(b.chars && typeof b.chars === 'object' && Object.values(b.chars).every(n => n === null || Number.isFinite(n)) && { chars: b.chars })
  };
}
async function restoreBackup(file, progress) {
  const zip = await readZip(file);
  const where = zip.names.find(n => n === BACKUP_JSON || (n.endsWith('/' + BACKUP_JSON) && !n.startsWith('__MACOSX')));
  let data;
  try { data = JSON.parse(new TextDecoder().decode(await zip.read(where))); } catch { throw new BookError(NOT_BACKUP); }
  if (data?.app !== 'my-reader') throw new BookError(NOT_BACKUP);
  if (data.version > 1) throw new BookError('This backup is from a newer version of the app. Close the app, open it twice, and try again.');
  const top = where.slice(0, -BACKUP_JSON.length), fresh = !books.length;

  // Shelves: match by name, so restoring twice doesn't make copies.
  const same = {};
  for (const s of list(data.shelves)) {
    if (!isKey(s.id) || !text(s.name).trim()) continue;
    const have = shelves.find(x => x.id === s.id) || shelves.find(x => plain(x.name) === plain(s.name));
    if (!have) shelves.push({ id: s.id, name: text(s.name, 40) });
    same[s.id] = have?.id || s.id;
  }
  saveShelves();

  const wanted = list(data.books).filter(b => isId(b.id)), result = { added: 0, updated: 0, failed: 0, full: false };
  for (const [i, raw] of wanted.entries()) {
    progress(i + 1, wanted.length);
    const b = cleanBook(raw), have = books.find(x => x.id === b.id);
    b.shelves = [...new Set(b.shelves.map(id => same[id]).filter(Boolean))];
    try {
      if (have) {
        const next = { ...have, shelves: [...new Set([...(have.shelves || []), ...b.shelves])], finished: have.finished || b.finished,
          marks: [...(have.marks || []), ...b.marks.filter(m => !(have.marks || []).some(x => x.id === m.id))] };
        if (b.place && (!have.place || (b.opened || 0) > (have.opened || 0))) { next.place = b.place; next.opened = b.opened; }
        await db.save(next); Object.assign(have, next); result.updated++;
      } else {
        const bytes = await zip.read(top + text(raw.file));
        if (!bytes) { result.failed++; continue; }
        await db.add(b, bytes.buffer); books.push(b); result.added++;
      }
    } catch (e) {
      console.error(e); result.failed++;
      if (e?.name === 'QuotaExceededError') { result.full = true; result.failed += wanted.length - i - 1; break; }
    }
  }

  // History: for a day and book found in both, keep the larger figure rather than adding them together.
  for (const [day, on] of Object.entries(data.log?.days || {})) {
    if (!/^\d{4}-\d\d-\d\d$/.test(day)) continue;
    for (const [id, n] of Object.entries(on || {})) {
      if (!isId(id) || !Array.isArray(n)) continue;
      const have = (log.days[day] ??= {})[id] || [0, 0];
      log.days[day][id] = [0, 1].map(k => Math.max(have[k], num(n[k]) || 0));
    }
  }
  for (const [id, name] of Object.entries(data.log?.names || {})) if (isId(id)) log.names[id] ??= text(name, 1000);
  for (const f of list(data.log?.finished)) if (isId(f.id) && num(f.at) && !log.finished.some(x => x.id === f.id)) log.finished.push({ id: f.id, at: f.at });
  saveLog();

  const home = id => id === 'library' ? id : same[id];
  for (const [id, how] of Object.entries(data.sorts || {})) if (home(id) && SORT_NAMES[how]) sorts[home(id)] ??= how;
  for (const [id, ids] of Object.entries(data.orders || {})) if (home(id) && Array.isArray(ids)) orders[home(id)] ??= ids.filter(isId);
  local.set('sorts', sorts); local.set('orders', orders);
  for (const k in goals) goals[k] ||= clamp(num(data.goals?.[k]) || 0, 0, 1000);
  local.set('goals', goals);
  if (fresh) { // an empty app also takes on the look you had
    for (const k of RADIO_SETTINGS) if (document.querySelector(`input[name=${k}][value="${text(data.settings?.[k]).replace(/\W/g, '')}"]`)) settings[k] = data.settings[k];
    settings.size = clamp(num(data.settings?.size) || 19, 13, 38);
    local.set('settings', settings);
    view = data.view === 'list' ? 'list' : 'grid'; local.set('view', view);
    applyTheme(); showSettings();
  }
  drawShelf();
  return result;
}

/* ---- The Backup sheet ---- */
let ready = null, working = false;
const longDate = t => new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' });
const say = t => { $('bk-status').textContent = t; };
const size = n => n < 1e6 ? 'less than 1 MB' : `${Math.round(n / 1e6).toLocaleString()} MB`;
function drawBackup() {
  const { at, later } = lastBackup;
  $('backup-open').hidden = !books.length;
  $('bk-when').textContent = at ? dayKey(new Date(at)) === dayKey() ? 'Today' : longDate(at) : 'None yet';
  $('bk-last').textContent = at ? `Last backup: ${longDate(at)}` : "You haven't made a backup yet.";
  $('bk-make').hidden = !books.length;
  $('bk-make').textContent = ready ? `Save backup file (${size(ready.file.size)})` : 'Back up now';
  $('bk-make').disabled = $('bk-restore').disabled = working;

  // Remind a week after the first book, then monthly, but only if there's something new to lose.
  const first = Math.min(...books.map(b => b.added)), changed = books.some(b => Math.max(b.added, b.opened || 0) > at);
  const due = at ? changed && Date.now() - at > 30 * DAY : Date.now() - first > 7 * DAY;
  $('remind').hidden = !books.length || !due || Date.now() < (later || 0);
  $('remind-text').textContent = at ? `Your last backup was on ${longDate(at)}. Anything newer exists only on this phone.` : 'Your books, highlights and notes exist only on this phone. A backup keeps them safe if you lose it or delete the app.';
}
const noteBackup = change => { Object.assign(lastBackup, change); local.set('backup', lastBackup); drawBackup(); };
$('remind-later').onclick = () => noteBackup({ later: Date.now() + 14 * DAY });
$('remind-now').onclick = $('backup-open').onclick = $('empty-restore').onclick = () => { if (!working) { ready = null; say(''); } drawBackup(); $('backup').showModal(); };
$('backup').addEventListener('close', () => { if (!working) { ready = null; drawBackup(); } }); // lets go of the big file

async function saveReady() {
  const { file, at } = ready;
  try {
    if (!await sendFile(file)) return; // the share sheet was closed without choosing anything
    ready = null; noteBackup({ at, later: 0 });
    say('Backup saved. If you put it on this phone only, copy it to iCloud Drive or a computer as well.');
  } catch (e) {
    console.error(e); say('Your backup is ready. Tap Save backup file to choose where it goes.');
  }
}
$('bk-make').onclick = async () => {
  if (ready) return saveReady();
  working = true; drawBackup();
  try {
    ready = await makeBackup((n, all) => say(`Preparing book ${n} of ${all}`));
    say('Your backup is ready. Tap Save backup file, then choose Save to Files.' + (ready.missing ? ` ${count(ready.missing, 'book')} couldn't be included because the file is missing.` : ''));
  } catch (e) { console.error(e); say(e instanceof BookError ? e.message : "The backup couldn't be made. Close the app, open it again and retry."); }
  working = false; drawBackup();
};
$('bk-restore').onclick = () => $('bk-file').click();
$('bk-file').onchange = async () => {
  const [file] = $('bk-file').files; $('bk-file').value = '';
  if (!file) return;
  working = true; ready = null; drawBackup(); say('Reading the backup');
  try {
    const r = await restoreBackup(file, (n, all) => say(`Restoring book ${n} of ${all}`));
    say([r.added && `${count(r.added, 'book')} restored.`, r.updated && `${count(r.updated, 'book')} already here, with anything missing added back.`,
      r.failed && `${count(r.failed, 'book')} couldn't be restored${r.full ? ' because the phone is out of space' : ''}.`].filter(Boolean).join(' ') || 'This backup has no books in it.');
    navigator.storage?.persist?.().catch(() => {});
  } catch (e) { console.error(e); say(e instanceof BookError ? e.message : "The backup couldn't be read. Nothing was deleted."); }
  working = false; drawBackup();
};
