'use strict';
/* Bookmarks, highlights and notes. They are kept inside each book's record as book.marks:
   { id, type: 'bookmark' | 'highlight', ch, off, len, frac, text, label, color, note, made }
   "off" counts characters from the start of the chapter, so marks stay put when text size changes. */

const COLORS = ['yellow', 'green', 'blue', 'pink'];
const marksOf = type => (reading?.book.marks || []).filter(m => m.type === type);
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
function saveMarks(marks) {
  reading.book.marks = marks;
  db.save(reading.book).catch(e => { console.error(e); toast("That couldn't be saved. The phone may be out of space."); });
  paintMarks(); drawRibbon();
}
const chapterName = () => reading.epub.toc[currentToc()]?.label || reading.book.title;

/* ---- Turning character counts into places on the page, and back ---- */
function textOf(part, from, to) {
  let out = '', last = null;
  for (const { n, at } of part.nodes) {
    if (at >= to) break;
    if (at + n.length <= from) continue;
    const block = n.parentElement.closest('p,div,h1,h2,h3,h4,h5,h6,li,td,th,dt,dd,blockquote,pre,section');
    if (last && block !== last) out += ' '; // a new paragraph
    out += n.data.slice(Math.max(0, from - at), to - at); last = block;
  }
  return out.replace(/\s+/g, ' ').trim();
}
function rangeOf(part, off, len) {
  const at = pos => { const x = part.nodes.findLast(n => n.at <= pos); return x && [x.n, Math.min(pos - x.at, x.n.length)]; };
  const a = at(off), b = at(off + len - 1);
  if (!a || !b) return null;
  const range = document.createRange();
  range.setStart(...a); range.setEnd(b[0], Math.min(b[1] + 1, b[0].length));
  return range;
}
function offsetAt(part, node, offset) {
  const hit = part.nodes.find(x => x.n === node);
  if (hit) return hit.at + offset;
  const point = document.createRange();
  point.setStart(node, offset); point.collapse(true);
  const next = part.nodes.find(x => point.comparePoint(x.n, 0) >= 0);
  return next ? next.at : part.total;
}

/* ---- Bookmarks ---- */
function bookmarkHere() {
  const r = reading;
  return marksOf('bookmark').find(m => m.ch === r.loc.ch && (Number.isInteger(m.off) ? isOnPage(m.off) : r.loc.off === null && Math.abs(m.frac - r.loc.frac) < 0.01));
}
function drawRibbon() {
  const on = !!(reading?.loc && bookmarkHere());
  $('ribbon').hidden = !on;
  $('mark').setAttribute('aria-pressed', on);
  $('mark').setAttribute('aria-label', on ? 'Remove bookmark from this page' : 'Bookmark this page');
}
$('mark').onclick = () => {
  const r = reading, have = bookmarkHere();
  if (have) { saveMarks(r.book.marks.filter(m => m !== have)); toast('Bookmark removed', 1500); return; }
  const { ch, off, frac } = r.loc;
  saveMarks([...(r.book.marks || []), { id: newId(), type: 'bookmark', ch, off, frac, made: Date.now(), label: chapterName(),
    text: off === null ? 'Picture page' : textOf(r.part, off, off + 120) }]);
  toast('Page bookmarked', 1500);
};

/* ---- Showing highlights (needs iOS 17.2 or later) ---- */
function paintMarks() {
  if (!window.Highlight || !CSS.highlights) return;
  const sets = Object.fromEntries([...COLORS, 'note'].map(c => [c, []]));
  for (const m of marksOf('highlight')) {
    const part = reading.parts.find(p => p.ch === m.ch), range = part && rangeOf(part, m.off, m.len);
    if (!range) continue;
    sets[m.color].push(range);
    if (m.note) sets.note.push(range);
  }
  for (const [name, ranges] of Object.entries(sets)) CSS.highlights.set('hl-' + name, new Highlight(...ranges));
}
function markAt(x, y) {
  return marksOf('highlight').findLast(m => {
    const part = reading.parts.find(p => p.ch === m.ch), range = part && rangeOf(part, m.off, m.len);
    return range && [...range.getClientRects()].some(b => x >= b.left - 3 && x <= b.right + 3 && y >= b.top - 3 && y <= b.bottom + 3);
  });
}

/* ---- Selecting text ---- */
let selected = null, lastSelected = 0;
function liveSelection() {
  const s = document.getSelection(), roots = reading.parts.map(p => p.root);
  let found = null;
  if (s?.getComposedRanges) {
    // Safari 17 took the roots as plain arguments; newer versions take an options object.
    for (const args of [[{ shadowRoots: roots }], roots]) {
      try { const g = s.getComposedRanges(...args)[0]; if (g && roots.some(x => x.contains(g.startContainer))) { found = g; break; } } catch { /* try the other form */ }
    }
  } else for (const root of roots) { const g = root.getSelection?.(); if (g?.rangeCount) found = g.getRangeAt(0); }
  if (!found) return null;
  const part = reading.parts.find(p => p.root.contains(found.startContainer));
  if (!part) return null;
  const from = offsetAt(part, found.startContainer, found.startOffset);
  const to = part.root.contains(found.endContainer) ? offsetAt(part, found.endContainer, found.endOffset) : part.total;
  const text = to > from ? textOf(part, from, to) : '';
  return text ? { ch: part.ch, off: from, len: to - from, text } : null;
}
document.addEventListener('selectionchange', () => {
  if (!reading) return;
  const now = document.activeElement?.closest?.('dialog') ? null : liveSelection();
  if (now) { selected = now; lastSelected = Date.now(); hideBars(); $('selbar').hidden = false; }
  else if (selected) { lastSelected = Date.now(); selected = null; $('selbar').hidden = true; }
});
// A tap that only clears a selection shouldn't also turn the page.
const selectionBusy = () => !!selected || Date.now() - lastSelected < 400;
function dropSelection() { selected = null; $('selbar').hidden = true; document.getSelection()?.removeAllRanges(); }

function addHighlight(color) {
  const s = selected;
  if (!s) return null;
  const mark = { id: newId(), type: 'highlight', ...s, color, note: '', made: Date.now(), label: chapterName() };
  local.set('color', color);
  dropSelection();
  saveMarks([...(reading.book.marks || []), mark]);
  return mark;
}
// ---- Dictionary look-up (needs internet; nothing is stored or sent but the word) ----
function renderDefs(data) {
  const entry = Array.isArray(data) ? data[0] : null, out = [];
  const phon = entry?.phonetic || entry?.phonetics?.find(p => p.text)?.text;
  if (phon) out.push(el('p', { className: 'dict-phon', textContent: phon }));
  for (const m of entry?.meanings || []) {
    if (m.partOfSpeech) out.push(el('h3', { textContent: m.partOfSpeech }));
    const ol = el('ol');
    for (const d of (m.definitions || []).slice(0, 4)) {
      const li = el('li', {}, el('span', { textContent: d.definition || '' }));
      if (d.example) li.append(el('em', { textContent: '“' + d.example + '”' }));
      ol.append(li);
    }
    if (ol.children.length) out.push(ol);
  }
  return out;
}
async function lookUp(text) {
  const word = (text || '').trim().split(/\s+/)[0].replace(/^[^\p{L}]+|[^\p{L}'\u2019-]+$/gu, '').toLowerCase();
  $('dict-word').textContent = word || (text || '').trim();
  $('dict-body').replaceChildren();
  $('dict-status').textContent = '';
  if (!$('dict').open) $('dict').showModal();
  if (!word) { $('dict-status').textContent = 'Select a word to look up.'; return; }
  $('dict-status').textContent = 'Looking up\u2026';
  try {
    const res = await fetch('https://api.dictionaryapi.dev/api/v2/entries/en/' + encodeURIComponent(word), { headers: { Accept: 'application/json' } });
    if (res.status === 404) { $('dict-status').textContent = `No dictionary entry for “${word}”.`; return; }
    if (!res.ok) throw new Error('status ' + res.status);
    const defs = renderDefs(await res.json());
    $('dict-body').replaceChildren(...defs);
    $('dict-status').textContent = defs.length ? '' : `No definition found for “${word}”.`;
  } catch (e) {
    console.error(e);
    $('dict-status').textContent = navigator.onLine === false
      ? "You're offline. Looking up a word needs the internet."
      : "The dictionary couldn't be reached. Check your connection and try again.";
  }
}
$('sel-look').onclick = () => { if (selected) lookUp(selected.text); };
$('note-look').onclick = () => { if (editing) lookUp(editing.text); };
$('selbar').addEventListener('pointerdown', e => e.preventDefault()); // keeps the words selected while a button is pressed
for (const b of $('selbar').querySelectorAll('[data-color]')) b.onclick = () => addHighlight(b.dataset.color);
$('sel-note').onclick = () => { const m = addHighlight(local.get('color') || 'yellow'); if (m) { openNote(m); $('note-text').focus(); } };

/* ---- One highlight and its note ---- */
let editing = null, color = 'yellow';
function pickColor(c) {
  color = c;
  for (const b of $('note-colors').children) b.setAttribute('aria-pressed', b.dataset.color === c);
  $('note-quote').style.background = `var(--hl-${c})`;
}
function openNote(m) {
  editing = m;
  $('note-quote').textContent = m.text; $('note-text').value = m.note;
  pickColor(m.color);
  $('note').showModal();
}
for (const b of $('note-colors').children) b.onclick = () => pickColor(b.dataset.color);
// Saved however the sheet is closed, so a note is never lost by tapping outside it.
$('note').addEventListener('close', () => {
  if (!editing || !reading) return;
  Object.assign(editing, { note: $('note-text').value.trim(), color });
  editing = null; saveMarks(reading.book.marks);
  if ($('marks').open) listMarks();
});
$('note-save').onclick = () => $('note').close();
$('note-delete').onclick = async () => {
  const m = editing;
  if (m.note && !await confirmBox('Delete this highlight?', 'Its note will be deleted too.', 'Delete')) return;
  editing = null; $('note').close();
  saveMarks(reading.book.marks.filter(x => x !== m));
  if ($('marks').open) listMarks();
};

/* ---- Sending a book's highlights and notes as text ---- */
function notesText(b) {
  const marks = (b.marks || []).filter(m => m.type === 'highlight').sort((x, y) => x.ch - y.ch || x.off - y.off), out = [b.title];
  if (b.author) out.push(b.author);
  let chapter = null;
  for (const m of marks) {
    if (m.label !== chapter) { chapter = m.label; out.push('', '', chapter.toUpperCase()); }
    out.push('', `“${m.text}”`);
    if (m.note) out.push(`Note: ${m.note}`);
  }
  return out.join('\n');
}
async function sendNotes(b, button) {
  const words = notesText(b), label = 'Send highlights and notes';
  try {
    if (navigator.share) { await navigator.share({ text: words }); return; }
    await navigator.clipboard.writeText(words); button.textContent = 'Copied';
  } catch (e) {
    if (e.name === 'AbortError') return; // closed without choosing
    console.error(e); button.textContent = "That couldn't be sent. Try again.";
  }
  setTimeout(() => { button.textContent = label; }, 2500);
}
$('marks-send').onclick = () => sendNotes(reading.book, $('marks-send'));

/* ---- The list ---- */
function listMarks() {
  const type = document.querySelector('input[name=marks]:checked').value;
  const list = marksOf(type).sort((a, b) => a.ch - b.ch || (a.off ?? 0) - (b.off ?? 0) || a.frac - b.frac);
  $('marks-none').textContent = list.length ? '' : type === 'bookmark'
    ? 'No bookmarks yet. Tap the middle of a page, then the ribbon at the top right.'
    : 'No highlights yet. Press and hold on a word, stretch the selection, then pick a colour or add a note.';
  $('marks-send').hidden = type === 'bookmark' || !list.length;
  $('marks-list').replaceChildren(...list.map(m => {
    const words = el('q', { textContent: m.text });
    if (m.color) words.style.background = `var(--hl-${m.color})`;
    const go1 = el('button', { type: 'button', className: 'go', onclick: () => { $('marks').close(); go(m.ch, { off: m.off, frac: m.frac || 0, lead: m.type === 'highlight' }); } },
      el('small', { textContent: `${m.label} · ${new Date(m.made).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}` }), words);
    if (m.note) go1.append(el('p', { textContent: m.note }));
    const second = m.type === 'bookmark'
      ? el('button', { type: 'button', className: 'del', textContent: '×', onclick: () => { saveMarks(reading.book.marks.filter(x => x !== m)); listMarks(); } })
      : el('button', { type: 'button', className: 'del', textContent: 'Edit', onclick: () => openNote(m) });
    if (m.type === 'bookmark') second.setAttribute('aria-label', 'Remove bookmark');
    return el('li', {}, go1, second);
  }));
}
for (const i of document.querySelectorAll('input[name=marks]')) i.onchange = listMarks;
$('open-marks').onclick = () => { hideBars(); listMarks(); $('marks').showModal(); };
