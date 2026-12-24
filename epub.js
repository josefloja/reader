'use strict';
/* Opens an EPUB file: unzips it, finds the reading order, and prepares clean chapters. */

class BookError extends Error {}

const XLINK = 'http://www.w3.org/1999/xlink';
const byTag = (node, name) => [...node.getElementsByTagNameNS('*', name)];
const safeDecode = s => { try { return decodeURIComponent(s); } catch { return s; } };

// "OEBPS/text/ch1.xhtml" + "../img/a.png#x" -> { path: "OEBPS/img/a.png", hash: "x" }
function resolvePath(base, href) {
  const url = new URL(href, 'http://book/' + base.split('/').map(encodeURIComponent).join('/'));
  if (url.host !== 'book' || url.protocol !== 'http:') return null;
  return { path: safeDecode(url.pathname.slice(1)), hash: safeDecode(url.hash.slice(1)) };
}

function decodeText(bytes) {
  let enc = 'utf-8';
  if (bytes[0] === 0xFF && bytes[1] === 0xFE) enc = 'utf-16le';
  else if (bytes[0] === 0xFE && bytes[1] === 0xFF) enc = 'utf-16be';
  else {
    const m = /^[^>]*encoding=["']([\w-]+)["']/.exec(String.fromCharCode(...bytes.slice(0, 120)));
    if (m) enc = m[1];
  }
  try { return new TextDecoder(enc).decode(bytes); } catch { return new TextDecoder().decode(bytes); }
}

function parseXml(text) {
  // Named entities such as &nbsp; are legal in books but break strict XML parsing.
  const fixed = text.replace(/&([a-zA-Z][a-zA-Z0-9]*);/g, (all, name) => {
    if (/^(amp|lt|gt|quot|apos)$/.test(name)) return all;
    const ch = new DOMParser().parseFromString(all, 'text/html').documentElement.textContent;
    return ch === all ? '&amp;' + name + ';' : ch;
  });
  return new DOMParser().parseFromString(fixed.replace(/^\s+/, ''), 'application/xml');
}

function parsePage(text) {
  const doc = parseXml(text);
  if (!doc.getElementsByTagName('parsererror').length && byTag(doc, 'body').length) return doc;
  // Sloppy markup: fall back to the forgiving HTML parser, which misreads <title/> and <script/>.
  const html = text.replace(/<(title|script|style|a|div|span|p|i|b|em)\b([^>]*)\/>/gi, '<$1$2></$1>');
  return new DOMParser().parseFromString(html, 'text/html');
}

/* ---- Making a book's own styling fit the reader's size, font and theme settings ---- */

const DROP = ['color', 'background', 'background-color', 'background-image', 'position', 'overflow', 'overflow-x', 'overflow-y',
  'writing-mode', '-webkit-writing-mode', '-epub-writing-mode', 'columns', 'column-count', 'column-width',
  '-webkit-text-fill-color', 'min-width', 'min-height', 'user-select', '-webkit-user-select', 'content-visibility'];
const BODY_DROP = ['margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left', 'padding', 'padding-top', 'padding-right',
  'padding-bottom', 'padding-left', 'width', 'height', 'max-width', 'max-height', 'line-height', 'display'];
const toPx = v => {
  const m = /^([\d.]+)(px|pt|rem)$/.exec(v.trim());
  return m ? m[1] * { px: 1, pt: 4 / 3, rem: 16 }[m[2]] : null;
};

function tameStyle(style, isBody) {
  for (const p of DROP) style.removeProperty(p);
  if (isBody) for (const p of BODY_DROP) style.removeProperty(p);
  const size = toPx(style.fontSize || '');
  if (size !== null) {
    if (isBody) style.removeProperty('font-size');
    else style.setProperty('font-size', `calc(var(--fs) * ${(size / 16).toFixed(3)})`);
  }
  if (toPx(style.lineHeight || '') !== null) style.removeProperty('line-height');
  if (style.fontFamily && !/mono|courier/i.test(style.fontFamily)) style.removeProperty('font-family');
  for (const p of [...style]) if (/url\(/i.test(style.getPropertyValue(p))) style.removeProperty(p);
}

function tameCss(text) {
  let sheet;
  try { sheet = new CSSStyleSheet(); sheet.replaceSync(text.replace(/@import[^;]+;/gi, '')); } catch { return ''; }
  const walk = rules => [...rules].map(rule => {
    if (rule.selectorText !== undefined && rule.style) {
      const isBody = /(^|[\s,>])(html|body|:root)\s*(,|$)/i.test(rule.selectorText);
      tameStyle(rule.style, isBody);
      const sel = rule.selectorText
        .replace(/\b(html|:root)\s*>?\s*body\b/gi, 'body')
        .replace(/(^|[\s,>+~(])(html|body|:root)(?![\w-])/gi, '$1.epub-body');
      return rule.style.length ? `${sel}{${rule.style.cssText}}` : '';
    }
    if (rule.media && rule.cssRules) return `@media ${rule.media.mediaText}{${walk(rule.cssRules)}}`;
    return ''; // book fonts and other special rules are left out
  }).join('\n');
  return walk(sheet.cssRules);
}

/* ---- The book ---- */

function stripUnsafe(src) {
  for (const name of ['script', 'iframe', 'object', 'embed', 'style', 'link', 'meta', 'base', 'form', 'frame', 'animate', 'set', 'foreignObject'])
    for (const el of byTag(src, name)) {
      if (/^(form|object|foreignObject)$/.test(name)) el.replaceWith(...el.childNodes); // keep the readable text inside
      else el.remove();
    }
}

// The pieces of text in a chapter. Saved places and search results both count characters along these.
function textNodes(body) {
  const nodes = [], walker = body.ownerDocument.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  let total = 0;
  while (walker.nextNode()) {
    const n = walker.currentNode;
    if (n.data.trim()) { nodes.push({ n, at: total }); total += n.length; }
  }
  return { nodes, total };
}

class Epub {
  static async open(buffer) {
    const book = new Epub();
    try { book.zip = await JSZip.loadAsync(buffer); }
    catch { throw new BookError("This file isn't a readable EPUB. It may be damaged or a different kind of file."); }
    book.names = new Map(Object.keys(book.zip.files).map(n => [n.toLowerCase(), n]));
    await book.checkProtection();
    await book.readPackage();
    return book;
  }

  entry(path) { return this.zip.file(path) || this.zip.file(this.names.get(path.toLowerCase()) || '\0'); }
  async text(path) {
    const f = this.entry(path);
    return f ? decodeText(await f.async('uint8array')) : null;
  }

  async checkProtection() {
    const enc = await this.text('META-INF/encryption.xml');
    if (!enc) return;
    // Scrambled fonts are harmless. Anything else means the text itself is locked.
    const locked = byTag(parseXml(enc), 'EncryptedData').some(d => {
      const alg = byTag(d, 'EncryptionMethod')[0]?.getAttribute('Algorithm') || '';
      return !/idpf\.org\/2008\/embedding|ns\.adobe\.com\/pdf\/enc#RC/.test(alg);
    });
    if (locked) throw new BookError('This book has copy protection (DRM), so only the store app it came from can open it.');
  }

  async readPackage() {
    const container = await this.text('META-INF/container.xml');
    const opfPath = container && byTag(parseXml(container), 'rootfile')[0]?.getAttribute('full-path');
    const opfText = opfPath && await this.text(opfPath);
    if (!opfText) throw new BookError("This file doesn't have the parts an EPUB needs, so it can't be opened.");
    const opf = parseXml(opfText);
    const meta = name => byTag(opf, name)[0]?.textContent.replace(/\s+/g, ' ').trim() || '';
    this.title = meta('title') || 'Untitled book';
    this.author = byTag(opf, 'creator').map(e => e.textContent.replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 3).join(', ');
    this.lang = meta('language');

    this.items = new Map();
    const byId = new Map();
    for (const el of byTag(opf, 'item')) {
      const where = resolvePath(opfPath, el.getAttribute('href') || '');
      if (!where) continue;
      const item = { path: where.path, type: el.getAttribute('media-type') || '', props: (el.getAttribute('properties') || '').split(/\s+/) };
      this.items.set(item.path, item);
      byId.set(el.getAttribute('id'), item);
    }
    this.spine = byTag(opf, 'itemref').map(r => byId.get(r.getAttribute('idref')))
      .filter(i => i && /html|xml/.test(i.type) && this.entry(i.path));
    if (!this.spine.length) throw new BookError('No readable chapters were found in this book.');
    this.index = new Map(this.spine.map((s, i) => [s.path, i]));

    // Chapter lengths let the app show a whole-book percentage without laying every chapter out.
    const sizes = this.spine.map(s => this.entry(s.path)._data?.uncompressedSize || 5000);
    this.sizes = sizes;
    const total = sizes.reduce((a, b) => a + b, 0);
    let sum = 0;
    this.starts = sizes.map(s => { const at = sum / total; sum += s; return at; });
    this.starts.push(1);

    const coverId = byTag(opf, 'meta').find(m => m.getAttribute('name') === 'cover')?.getAttribute('content');
    this.coverItem = [...this.items.values()].find(i => i.props.includes('cover-image')) || byId.get(coverId);
    const ncx = byId.get(byTag(opf, 'spine')[0]?.getAttribute('toc')) || [...this.items.values()].find(i => /ncx/.test(i.type));
    const nav = [...this.items.values()].find(i => i.props.includes('nav'));
    this.toc = [];
    try { if (nav) await this.readNav(nav.path); } catch { /* try the older format */ }
    try { if (!this.toc.length && ncx) await this.readNcx(ncx.path); } catch { /* fall through */ }
    if (!this.toc.length) this.toc = this.spine.map((s, i) => ({ label: `Section ${i + 1}`, depth: 0, ch: i, hash: '' }));
  }

  addToc(base, label, href, depth) {
    const where = href && resolvePath(base, href);
    const ch = where ? this.index.get(where.path) : undefined;
    label = (label || '').replace(/\s+/g, ' ').trim();
    if (ch !== undefined && label) this.toc.push({ label, depth, ch, hash: where.hash });
  }
  async readNav(path) {
    const doc = parsePage(await this.text(path));
    const navs = byTag(doc, 'nav');
    const nav = navs.find(n => /\btoc\b/.test(n.getAttribute('epub:type') || n.getAttribute('role') || '')) || navs[0];
    const kids = (el, tag) => [...el.children].filter(c => c.localName === tag);
    const walk = (ol, depth) => {
      for (const li of kids(ol, 'li')) {
        const a = kids(li, 'a')[0];
        if (a) this.addToc(path, a.textContent, a.getAttribute('href'), depth);
        for (const sub of kids(li, 'ol')) walk(sub, depth + 1);
      }
    };
    if (nav) for (const ol of kids(nav, 'ol')) walk(ol, 0);
  }
  async readNcx(path) {
    const doc = parseXml(await this.text(path));
    const walk = (el, depth) => {
      for (const p of [...el.children].filter(c => c.localName === 'navPoint')) {
        const label = [...p.children].find(c => c.localName === 'navLabel')?.textContent;
        this.addToc(path, label, [...p.children].find(c => c.localName === 'content')?.getAttribute('src'), depth);
        walk(p, depth + 1);
      }
    };
    walk(byTag(doc, 'navMap')[0], 0);
  }

  async blob(path) {
    const f = this.entry(path);
    if (!f) return null;
    const ext = path.split('.').pop().toLowerCase();
    const type = this.items.get(path)?.type || { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', svg: 'image/svg+xml', webp: 'image/webp' }[ext] || '';
    return new Blob([await f.async('arraybuffer')], { type });
  }

  // Small cover picture for the library, so the shelf stays light on memory.
  async cover() {
    if (!this.coverItem || !/^image\//.test(this.coverItem.type)) return null;
    const blob = await this.blob(this.coverItem.path);
    if (!blob) return null;
    const url = URL.createObjectURL(blob);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      const w = 360, h = Math.round(w * (img.naturalHeight / img.naturalWidth || 1.5));
      const c = document.createElement('canvas');
      c.width = w; c.height = Math.min(h, 900);
      const g = c.getContext('2d');
      g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
      g.drawImage(img, 0, 0, w, h);
      return c.toDataURL('image/jpeg', 0.82);
    } catch { return null; } finally { URL.revokeObjectURL(url); }
  }

  // Just the words of a chapter, for searching without loading its pictures.
  async plainText(i) {
    const doc = parsePage(await this.text(this.spine[i].path));
    const src = byTag(doc, 'body')[0] || doc.documentElement;
    stripUnsafe(src);
    return textNodes(src).nodes.map(x => x.n.data).join('');
  }

  // Returns { css, body, urls }: one chapter with scripts removed and pictures attached.
  async chapter(i) {
    const { path } = this.spine[i];
    const doc = parsePage(await this.text(path));
    const urls = [];
    let css = '';
    for (const el of [...byTag(doc, 'link'), ...byTag(doc, 'style')]) {
      if (el.localName === 'style') { css += tameCss(el.textContent); continue; }
      if (!/stylesheet/i.test(el.getAttribute('rel') || '') || /alternate/i.test(el.getAttribute('rel'))) continue;
      const where = resolvePath(path, el.getAttribute('href') || '');
      const text = where && await this.text(where.path);
      if (text) css += tameCss(text);
    }

    const src = byTag(doc, 'body')[0] || doc.documentElement;
    stripUnsafe(src);

    const body = document.createElement('div');
    body.className = 'epub-body ' + (src.getAttribute('class') || '');
    if (src.id) body.id = src.id;
    for (const n of [...src.childNodes]) body.append(document.importNode(n, true));

    const loaded = new Map();
    const attach = async href => {
      const where = resolvePath(path, href);
      if (!where) return null;
      if (!loaded.has(where.path)) {
        const blob = await this.blob(where.path);
        const url = blob && URL.createObjectURL(blob);
        if (url) urls.push(url);
        loaded.set(where.path, url);
      }
      return loaded.get(where.path);
    };
    for (const el of body.querySelectorAll('*')) {
      for (const a of [...el.attributes]) if (/^on/i.test(a.name) || a.name === 'srcset') el.removeAttribute(a.name);
      if (el.hasAttribute('style') && el.style) tameStyle(el.style, false);
      const tag = el.localName;
      if (tag === 'a') {
        const href = el.getAttribute('href') || el.getAttributeNS(XLINK, 'href');
        el.removeAttribute('href'); el.removeAttributeNS(XLINK, 'href'); el.removeAttribute('target');
        if (!href) continue;
        const where = (() => { try { return resolvePath(path, href); } catch { return null; } })();
        if (where && this.index.has(where.path)) {
          el.dataset.ch = this.index.get(where.path); el.dataset.hash = where.hash; el.setAttribute('href', '#');
        } else if (/^(https?|mailto):/i.test(href)) {
          el.setAttribute('href', href); el.setAttribute('target', '_blank'); el.setAttribute('rel', 'noopener noreferrer');
        }
        continue;
      }
      for (const [name, ns] of [['src', null], ['poster', null], ['href', null], ['href', XLINK]]) {
        const val = el.getAttributeNS(ns, name);
        if (!val || (name === 'href' && val.startsWith('#'))) continue;
        el.removeAttributeNS(ns, name);
        if (name === 'href' && tag !== 'image') continue;
        const url = /^data:image\//i.test(val) ? val : await attach(val).catch(() => null);
        if (url) el.setAttribute(name, url);
      }
      if (tag === 'audio' || tag === 'video') { el.removeAttribute('autoplay'); el.setAttribute('controls', ''); el.setAttribute('playsinline', ''); }
    }
    return { css, body, urls };
  }
}
