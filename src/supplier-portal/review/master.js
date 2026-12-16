/**
 * The review page's Item master tab: adding the quotes read on Check to the
 * supplier item master (routes/master.js).
 *
 * Each line arrives with what the master makes of it: Known (the same name is
 * already there, with its product and categories), Suggested (a close one, to
 * confirm), or New (pick a product, or name one in an existing category). A
 * buyer picks categories from the list; only an approver adds a category.
 *
 * A classic script after upload.js: it shares the top-level helpers ($, esc,
 * api, site, user, toast, hasRole, SITE_NAME).
 */

const M_FORMS = ['Not stated', 'Reel', 'Sheet'];
const M_SUPPLY = ['Not stated', 'Mill order', 'Ex-stock'];
const M_PLANTS = [['KOL', 'Kolkata'], ['AHM', 'Ahmedabad'], ['NOT_STATED', 'Not stated']];
const M_MATCH = { KNOWN: 'Known', SUGGESTED: 'Suggested', NEW: 'New', QUESTION: 'Question' };
const M_CHIP = { KNOWN: 'APPROVED', SUGGESTED: 'PENDING', NEW: 'UNAPPROVED', QUESTION: 'REJECTED' };

let mCats = null; // [{ group, category, sub, products }]
let mNames = null; // { manufacturers, products }
let mQuote = null; // the open quote: { quote, lines }
let mSeq = 0;
/** The quote page's line filter, kept while the same quote is reopened after a save or delete. */
let mLineFilt = { quoteId: null, kind: 'ALL' };
const M_LINE_KINDS = [['ALL', 'All'], ['KNOWN', 'Known'], ['SUGGESTED', 'Suggested'], ['NEW', 'New'], ['SAVED', 'In master']];
/** A line's kind for the filter: as the quote list counts it, a question is New. */
const lineKind = (l) => (l.inMaster ? 'SAVED' : ['KNOWN', 'SUGGESTED'].includes(l.match?.status) ? l.match.status : 'NEW');

const catLabel = (c) => [c.group, c.category, c.sub].filter(Boolean).join(' › ');
const prodLabel = (p) => `${p.genericName} · ${p.manufacturer} · ${catLabel(p)}`;
const opt = (v, label, sel) => `<option value="${esc(v)}"${sel ? ' selected' : ''}>${esc(label)}</option>`;

/*
 * Filter boxes a user can type in or pick from (an input with a list). Group,
 * category and sub category each work alone: "Gloss" in Sub category with the
 * others empty finds every gloss. Each box's list offers the names that fit
 * what the other two hold. The server reads them the same way
 * (models/item-master.js levelFilter): the exact name, or any name containing it.
 */
const LEVELS = ['group', 'category', 'sub'];
const lvKey = (s) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
const lvFits = (name, typed) => !lvKey(typed) || lvKey(name).includes(lvKey(typed));
const pickBox = (id, label, placeholder = 'Any', options = []) => `<label>${label}<input id="${id}" list="${id}List" placeholder="${esc(placeholder)}" autocomplete="off" spellcheck="false"><datalist id="${id}List">${options.map((o) => `<option value="${esc(o)}">`).join('')}</datalist></label>`;

/** Wire three level boxes ({ group: id, category: id, sub: id }) and fill their lists. */
function levelBoxes(ids, values, onChange) {
  const fill = () => {
    const cur = Object.fromEntries(LEVELS.map((l) => [l, $(ids[l]).value]));
    for (const l of LEVELS) {
      const fits = (mCats || []).filter((c) => LEVELS.every((o) => o === l || lvFits(c[o], cur[o])));
      const names = [...new Set(fits.map((c) => c[l]).filter(Boolean))].sort((a, b) => a.localeCompare(b));
      $(`${ids[l]}List`).innerHTML = names.map((n) => `<option value="${esc(n)}">`).join('');
    }
  };
  for (const l of LEVELS) {
    $(ids[l]).value = values[l] || '';
    $(ids[l]).oninput = () => { fill(); onChange(); };
  }
  fill();
}

async function masterTab() {
  const d = $('dash');
  d.innerHTML = `
    <section class="panel up-pane" id="mList">
      <div class="up-actions">
        <div><h2>Item master</h2>
          <span class="muted">Quotes read for ${esc(SITE_NAME[site] || site)} that are not in the master yet. Repeat items come in with their categories filled.</span></div>
        <span class="m-tools">${hasRole('APPROVER') ? '<button type="button" id="mAddCat">Add category</button>' : ''}<button type="button" class="ghost" id="mCatsBtn">Categories</button></span>
      </div>
      <div id="mQuotes"><div class="skeleton"></div></div>
    </section>
    <section class="panel up-pane" id="mOne" hidden></section>
    <section class="panel up-pane" id="mProd">
      <div class="up-actions"><div><h2>Products in the master</h2>
        <span class="muted" id="mpCount">Loading…</span></div></div>
      <div class="s-filters mp-filters">
        ${pickBox('mpGroup', 'Group', 'All groups')}
        ${pickBox('mpCat', 'Category', 'All categories')}
        ${pickBox('mpSub', 'Sub category', 'All')}
        <label class="mp-q">Name<input type="search" id="mpQ" placeholder="e.g. Pearl, Technomelt, BOPP" autocomplete="off"></label>
      </div>
      <div id="mpList"><div class="skeleton"></div></div>
    </section>`;
  $('mCatsBtn').onclick = showCategories;
  if ($('mAddCat')) $('mAddCat').onclick = () => addCategoryDlg();
  await loadMasterRefs();
  loadMasterQuotes();
  productFilters();
  loadProducts();
}

async function loadMasterRefs(force = false) {
  if (mCats && mNames && !force) return;
  [{ categories: mCats }, mNames] = await Promise.all([api('/master/categories'), api('/master/names')]);
  masterDatalists();
}

/*
 * The quotes waiting for the master, with a filter under each heading. Quote
 * and Supplier take any part of the name; each count takes Any, Some (more
 * than 0) or None. The filters stay while the tab is open.
 */
let mQuoteRows = [];
const mQFilt = { file: '', sup: '', lines: '', inMaster: '', KNOWN: '', SUGGESTED: '', NEW: '' };
const M_QCOLS = [
  ['lines', 'Lines', (q) => q.lines],
  ['inMaster', 'In master', (q) => q.inMaster],
  ['KNOWN', 'Known', (q) => q.matched?.KNOWN ?? 0, 'Lines not in the master yet whose product is known: confirm them'],
  ['SUGGESTED', 'Suggested', (q) => q.matched?.SUGGESTED ?? 0, 'Lines with a close product to confirm or change'],
  ['NEW', 'New', (q) => q.matched?.NEW ?? 0, 'Lines with no product yet: pick one or name a new one'],
];
const supName = (q) => q.supplier?.name || 'Not named';

function mQuoteFits(q) {
  const has = (text, typed) => !typed.trim() || text.toUpperCase().includes(typed.trim().toUpperCase());
  if (!has(q.fileName || '', mQFilt.file) || !has(supName(q), mQFilt.sup)) return false;
  return M_QCOLS.every(([k, , val]) => !mQFilt[k] || (mQFilt[k] === 'some' ? val(q) > 0 : val(q) === 0));
}

function mQuoteBody() {
  const rows = mQuoteRows.filter(mQuoteFits);
  $('mQBody').innerHTML = rows.length
    ? rows.map((q) => `<tr><td>${esc(q.fileName || '')}</td><td>${esc(supName(q))}</td>
      ${M_QCOLS.map(([, , val]) => `<td class="num">${val(q)}</td>`).join('')}
      <td class="m-act"><button type="button" data-q="${esc(q._id)}">Open</button>${may() ? `<button type="button" class="ghost bad" data-qdel="${esc(q._id)}" aria-label="Delete ${esc(q.fileName || 'this quote')}">Delete</button>` : ''}</td></tr>`).join('')
    : `<tr><td colspan="${M_QCOLS.length + 3}" class="muted">No quote fits these filters.</td></tr>`;
  const sum = (k) => rows.reduce((t, q) => t + (M_QCOLS.find((c) => c[0] === k)[2](q)), 0);
  $('mQCount').textContent = `${rows.length === mQuoteRows.length ? `${rows.length} quotes` : `${rows.length} of ${mQuoteRows.length} quotes`} · `
    + `${sum('KNOWN')} known, ${sum('SUGGESTED')} suggested, ${sum('NEW')} new lines to add`;
  $('mQClear').hidden = !Object.values(mQFilt).some(Boolean);
  $('mQBody').querySelectorAll('[data-q]').forEach((btn) => { btn.onclick = () => openMasterQuote(btn.dataset.q); });
  $('mQBody').querySelectorAll('[data-qdel]').forEach((btn) => {
    const q = mQuoteRows.find((x) => x._id === btn.dataset.qdel);
    const m = q.matched || {};
    btn.onclick = () => deleteQuoteDlg(q, (m.KNOWN || 0) + (m.SUGGESTED || 0) + (m.NEW || 0), loadMasterQuotes);
  });
}

async function loadMasterQuotes() {
  const mine = ++mSeq;
  const host = $('mQuotes');
  try {
    const { quotes } = await api(`/master/quotes?site=${encodeURIComponent(site)}`);
    if (mine !== mSeq || !host.isConnected) return;
    mQuoteRows = quotes;
    if (!quotes.length) { host.innerHTML = '<p class="muted">Every quote read so far is in the master.</p>'; return; }
    const sups = [...new Set(quotes.map(supName))].sort();
    const pick = (k) => `<select data-f="${k}" aria-label="Filter ${k}">${[['', 'Any'], ['some', 'Some'], ['none', 'None']]
      .map(([v, l]) => opt(v, l, mQFilt[k] === v)).join('')}</select>`;
    host.innerHTML = `<p class="muted" id="mQCount"></p>
      <div class="dt-wrap"><table class="dt m-quotes"><thead>
        <tr><th>Quote</th><th>Supplier</th>${M_QCOLS.map(([, l, , tip]) => `<th class="num"${tip ? ` title="${esc(tip)}"` : ''}>${l}</th>`).join('')}<th></th></tr>
        <tr class="dt-filter">
          <th><input type="search" data-f="file" placeholder="Any" value="${esc(mQFilt.file)}" aria-label="Filter quote"></th>
          <th><input type="search" data-f="sup" list="mQSupList" placeholder="Any" value="${esc(mQFilt.sup)}" aria-label="Filter supplier">
            <datalist id="mQSupList">${sups.map((n) => `<option value="${esc(n)}">`).join('')}</datalist></th>
          ${M_QCOLS.map(([k]) => `<th class="num">${pick(k)}</th>`).join('')}
          <th><button type="button" class="ghost" id="mQClear" hidden>Clear</button></th>
        </tr></thead><tbody id="mQBody"></tbody></table></div>`;
    host.querySelectorAll('[data-f]').forEach((el) => {
      el[el.tagName === 'SELECT' ? 'onchange' : 'oninput'] = () => { mQFilt[el.dataset.f] = el.value; mQuoteBody(); };
    });
    $('mQClear').onclick = () => {
      Object.keys(mQFilt).forEach((k) => { mQFilt[k] = ''; });
      host.querySelectorAll('[data-f]').forEach((el) => { el.value = ''; });
      mQuoteBody();
    };
    mQuoteBody();
  } catch (err) { host.innerHTML = `<p class="muted">${esc(err.message)}</p>`; }
}
async function openMasterQuote(id) {
  const one = $('mOne');
  one.hidden = false; $('mList').hidden = true; $('mProd').hidden = true;
  one.innerHTML = '<div class="skeleton"></div>';
  window.scrollTo(0, 0);
  try {
    mQuote = await api(`/master/quotes/${id}`);
    renderMasterQuote();
  } catch (err) { one.innerHTML = `<p class="muted">${esc(err.message)}</p>`; }
}

function closeMasterQuote() {
  mQuote = null;
  $('mOne').hidden = true; $('mList').hidden = false; $('mProd').hidden = false;
  loadMasterQuotes();
}

const may = () => hasRole('BUYER', 'APPROVER');

function renderMasterQuote() {
  const { quote, lines } = mQuote;
  const open = lines.filter((l) => !l.inMaster);
  const qd = quote.quoteDate ? String(quote.quoteDate).slice(0, 10) : '';
  if (mLineFilt.quoteId !== String(quote._id)) mLineFilt = { quoteId: String(quote._id), kind: 'ALL' };
  const kinds = lines.map(lineKind);
  const count = (k) => (k === 'ALL' ? lines.length : kinds.filter((x) => x === k).length);
  const one = $('mOne');
  one.innerHTML = `
    <div class="m-top">
    <div class="up-actions">
      <button type="button" class="ghost" id="mBack">← All quotes</button>
      <a href="${esc(quote.fileUrl)}" target="_blank" rel="noopener">Open the file</a>
    </div>
    <div class="up-actions"><div><h2>${esc(quote.supplier?.name || 'Supplier not named')}</h2>
      <span class="muted">${esc(quote.fileName || '')} · ${lines.length} lines, ${lines.length - open.length} in the master${quote.deletedLines ? `, ${quote.deletedLines} deleted` : ''}</span>
      ${correctedChip(quote)}</div>
      <span class="m-tools">${hasRole('APPROVER') ? '<button type="button" id="mSup">Change supplier</button>' : ''}
      ${open.length && may() ? '<button type="button" class="bad" id="mDelQ">Delete quote</button>' : ''}</span></div>
    <div class="m-kinds-bar"><div class="seg m-kinds" role="group" aria-label="Show lines">${M_LINE_KINDS.filter(([k]) => k === 'ALL' || count(k))
    .map(([k, l]) => `<button type="button" data-kind="${k}" aria-pressed="${mLineFilt.kind === k}">${l}&nbsp;<span class="muted">${count(k)}</span></button>`).join('')}</div></div>
    </div>
    ${!quote.supplier?.name && open.length ? '<p class="muted">The quote does not name its supplier. Set it before adding lines, so their rates carry it.</p>' : ''}
    ${open.length && may() ? `<div class="m-dates">
      <label class="up-field"><span class="up-label">Quote date</span><input type="date" id="mQd" value="${esc(qd)}"></label>
      <label class="up-field"><span class="up-label">Valid till <small>${quote.validTill ? `quote says “${esc(quote.validTill)}”` : 'if the quote says'}</small></span><input type="date" id="mVt" value="${esc(quote.validTillDate ? String(quote.validTillDate).slice(0, 10) : '')}"></label>
    </div>` : ''}
    <div class="m-lines">${lines.map((l, i) => (l.inMaster ? savedLine(l) : openLine(l, i)).replace('<article ', `<article data-kind="${kinds[i]}" `)).join('')}
      <p class="muted" id="mNoKind" hidden>No line of this kind.</p></div>
    ${open.length && may() ? `<div class="up-actions m-save"><span class="muted" id="mHint"></span><button type="button" class="primary" id="mSave">Add ticked lines to the master</button></div>`
    : (open.length ? '<p class="muted">Adding lines needs the BUYER or APPROVER role.</p>' : '')}`;
  $('mBack').onclick = closeMasterQuote;
  if ($('mSup')) $('mSup').onclick = () => openSupplierFix(quote, { onDone: () => openMasterQuote(quote._id) });
  if ($('mDelQ')) $('mDelQ').onclick = () => deleteQuoteDlg(quote, open.length, closeMasterQuote);
  one.querySelectorAll('.m-line[data-i]').forEach(wireLine);
  one.querySelectorAll('[data-ldel]').forEach((btn) => { btn.onclick = () => deleteLineDlg(lines[Number(btn.dataset.ldel)]); });
  if ($('mSave')) $('mSave').onclick = saveMaster;
  one.querySelectorAll('[data-kind]').forEach((b) => { if (b.tagName === 'BUTTON') b.onclick = () => showKind(b.dataset.kind); });
  showKind(count(mLineFilt.kind) ? mLineFilt.kind : 'ALL');
  measureHeader();
}

/** The site header's height, so the quote's head sticks just below it; it wraps taller on a phone. */
function measureHeader() {
  const h = document.querySelector('header');
  if (h) document.documentElement.style.setProperty('--hdr', `${getComputedStyle(h).position === 'sticky' ? h.offsetHeight : 0}px`);
}
window.addEventListener('resize', measureHeader);

/** Show one kind of line; the others stay as they are, only hidden. */
function showKind(kind) {
  mLineFilt.kind = kind;
  document.querySelectorAll('.m-kinds [data-kind]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.kind === kind)));
  let shown = 0;
  document.querySelectorAll('.m-lines article[data-kind]').forEach((a) => {
    a.hidden = kind !== 'ALL' && a.dataset.kind !== kind;
    if (!a.hidden) shown += 1;
  });
  $('mNoKind').hidden = shown > 0;
  hint();
}

function savedLine(l) {
  const r = l.inMaster;
  return `<article class="m-line done">
    <div class="m-head"><span class="chip APPROVED">In master</span><strong>${esc(l.line?.productName || '')}</strong></div>
    <div class="muted">${esc(r.product ? prodLabel(r.product) : '')}</div>
    <div class="muted">${esc([r.form !== 'Not stated' && r.form, r.gsmFrom && `${r.gsmFrom}${r.gsmTo && r.gsmTo !== r.gsmFrom ? `-${r.gsmTo}` : r.gsmTo == null ? '+' : ''} GSM`, r.rate != null && `${r.rate}${r.uom ? `/${r.uom}` : ''}`, r.plant].filter(Boolean).join(' · '))}</div>
  </article>`;
}

function openLine(l, i) {
  const m = l.match || { status: 'NEW', candidates: [] };
  const p = m.product;
  const np = m.status === 'NEW' ? m.newProduct : null; // a proposed new product
  const line = l.line || {};
  const rate = l.rate?.rate ?? (Number.isFinite(Number(line.rateText)) ? Number(line.rateText) : '');
  const uom = (l.rate?.uom || line.uom || '').toUpperCase();
  const plant = l.site || site;
  const text = `${line.productName} ${line.notes}`;
  const form = line.form || (/\bREEL\b/i.test(text) ? 'Reel' : /\bSHEET\b/i.test(text) ? 'Sheet' : 'Not stated');
  const supply = line.supply || 'Not stated';
  const choices = [...(p ? [p] : []), ...m.candidates.filter((c) => !p || c._id !== p._id)];
  const npCat = np ? mCats.findIndex((c) => c.group === np.group && c.category === np.category && (c.sub || '') === (np.sub || '')) : -1;
  const ro = may() ? '' : ' disabled';
  return `<article class="m-line" data-i="${i}">
    <div class="m-head">
      <label class="m-tick"><input type="checkbox" data-f="on"${p || np ? ' checked' : ''}${ro} aria-label="Add this line"></label>
      <span class="chip ${M_CHIP[m.status] || 'UNAPPROVED'}">${M_MATCH[m.status] || m.status}</span>
      <strong>${esc(line.productName || '')}</strong>
      <span class="muted">${esc(line.rateText || '')}</span>
      ${may() ? `<button type="button" class="ghost bad m-del" data-ldel="${i}" aria-label="Delete this line">Delete</button>` : ''}
    </div>
    ${line.notes ? `<div class="muted m-notes">${esc(line.notes)}</div>` : ''}
    <div class="m-why ${m.status === 'QUESTION' ? '' : 'muted'}">${esc(m.why || '')}</div>
    <label class="up-field"><span class="up-label">Product</span>
      <select data-f="product"${ro}>
        ${p || np ? '' : opt('', 'Choose a product…', true)}
        ${choices.map((c, k) => opt(c._id, prodLabel(c), p && k === 0)).join('')}
        <option value="__other">Another product from the master…</option>
        <option value="__new"${np ? ' selected' : ''}>A new product…</option>
      </select></label>
    <div data-other hidden><input list="mProducts" data-f="otherName" placeholder="Type to search the master" aria-label="Product from the master"></div>
    <div class="m-new" data-new${np ? '' : ' hidden'}>
      <input data-f="genericName" placeholder="Product name, e.g. ITC CYBER XL PAC" aria-label="Product name" value="${esc(np?.genericName || (line.productName || '').toUpperCase())}">
      <input list="mMakers" data-f="manufacturer" placeholder="Manufacturer" aria-label="Manufacturer" value="${esc(np?.manufacturer || line.brand || '')}">
      <select data-f="cat" aria-label="Category">${opt('', 'Category…', npCat < 0)}${mCats.map((c, k) => opt(k, catLabel(c), k === npCat)).join('')}</select>
    </div>
    <div class="m-cat muted" data-cat>${p ? esc(catLabel(p)) : ''}</div>
    <div class="m-grid">
      <label>Reel/Sheet<select data-f="form"${ro}>${M_FORMS.map((f) => opt(f, f, f === form)).join('')}</select></label>
      <label>Supply<select data-f="supply"${ro}>${M_SUPPLY.map((f) => opt(f, f, f === supply)).join('')}</select></label>
      <label>GSM from<input type="number" inputmode="numeric" data-f="gsmFrom" value="${esc(line.gsmFrom ?? '')}"${ro}></label>
      <label>GSM to<input type="number" inputmode="numeric" data-f="gsmTo" value="${esc(line.gsmTo ?? line.gsmFrom ?? '')}"${ro}></label>
      <label>Unit<input data-f="uom" value="${esc(uom)}" placeholder="KG"${ro}></label>
      <label>Rate<input type="number" inputmode="decimal" step="any" data-f="rate" value="${esc(rate)}"${ro}></label>
      <label>Plant<select data-f="plant"${ro}>${M_PLANTS.map(([v, t]) => opt(v, t, v === plant)).join('')}</select></label>
    </div>
  </article>`;
}

function wireLine(card) {
  const f = (k) => card.querySelector(`[data-f="${k}"]`);
  const sel = f('product');
  if (!sel) return;
  const sync = () => {
    card.querySelector('[data-new]').hidden = sel.value !== '__new';
    card.querySelector('[data-other]').hidden = sel.value !== '__other';
    const picked = mNames.products.find((x) => x._id === sel.value);
    card.querySelector('[data-cat]').textContent = picked ? catLabel(picked) : '';
    if (sel.value) f('on').checked = true;
    hint();
  };
  sel.onchange = sync;
  f('otherName').onchange = () => {
    const picked = mNames.products.find((x) => prodLabel(x) === f('otherName').value);
    card.querySelector('[data-cat]').textContent = picked ? catLabel(picked) : 'Pick a product from the list.';
  };
  f('on').onchange = hint;
}

function hint() {
  const h = $('mHint');
  if (!h) return;
  const ticked = [...document.querySelectorAll('.m-line[data-i]')].filter((c) => c.querySelector('[data-f="on"]').checked);
  const n = ticked.filter((c) => !c.hidden).length;
  const away = ticked.length - n;
  h.textContent = `${n} line${n === 1 ? '' : 's'} ticked${away ? ` · ${away} more in other filters, not added` : ''}`;
}

/** The ticked lines as the API takes them, or an error naming the first line that is not ready. */
function collect() {
  const out = [];
  for (const card of document.querySelectorAll('.m-line[data-i]')) {
    const f = (k) => card.querySelector(`[data-f="${k}"]`);
    if (!f('on').checked || card.hidden) continue; // only the lines the filter shows
    const l = mQuote.lines[Number(card.dataset.i)];
    const name = l.line?.productName || `line ${l.lineNo}`;
    const num = (k) => (f(k).value === '' ? null : Number(f(k).value));
    const body = {
      lineNo: l.lineNo, form: f('form').value, supply: f('supply').value, plant: f('plant').value,
      gsmFrom: num('gsmFrom'), gsmTo: num('gsmTo'), uom: f('uom').value.trim() || null, rate: num('rate'),
      quoteDate: $('mQd')?.value || null, validTill: $('mVt')?.value || null,
    };
    const v = f('product').value;
    if (v === '__new') {
      const c = mCats[Number(f('cat').value)];
      if (!f('genericName').value.trim() || !f('manufacturer').value.trim() || !c) throw new Error(`${name}: a new product needs a name, a manufacturer and a category.`);
      body.newProduct = { genericName: f('genericName').value, manufacturer: f('manufacturer').value, group: c.group, category: c.category, sub: c.sub };
    } else if (v === '__other') {
      const picked = mNames.products.find((x) => prodLabel(x) === f('otherName').value);
      if (!picked) throw new Error(`${name}: pick a product from the list.`);
      body.productId = picked._id;
    } else if (v) {
      body.productId = v;
    } else {
      throw new Error(`${name}: choose a product, or untick the line.`);
    }
    for (const k of ['gsmFrom', 'gsmTo', 'rate']) if (body[k] != null && !(body[k] > 0)) throw new Error(`${name}: ${k} must be a positive number.`);
    out.push(body);
  }
  return out;
}

async function saveMaster() {
  let lines;
  try { lines = collect(); } catch (err) { toast(err.message, true); return; }
  if (!lines.length) { toast('Tick at least one line.', true); return; }
  const b = $('mSave');
  b.disabled = true;
  try {
    const { saved } = await api(`/master/quotes/${mQuote.quote._id}/lines`, { method: 'POST', body: { lines } });
    toast(`${saved.length} line${saved.length === 1 ? '' : 's'} added to the master.`);
    await loadMasterRefs(true);
    await openMasterQuote(mQuote.quote._id);
  } catch (err) { toast(err.message, true); b.disabled = false; }
}

/* ---------- Deleting lines not in the master ---------- */

/** Ask, with an optional reason, then delete; `body` is { all: true } or { lineNos }. */
function deleteDlg({ title, text, quoteId, body, onDone }) {
  const dlg = $('supDlgBody');
  dlg.innerHTML = `<h3>${esc(title)}</h3>
    <p class="muted" style="margin:0">${text}</p>
    <label class="up-field"><span class="up-label">Why <small>optional</small></span><input id="mdN" maxlength="500" placeholder="e.g. wrong reading, duplicate, not an item we buy"></label>
    <div class="buttons"><button type="button" class="ghost" id="mdX">Cancel</button><button type="button" class="bad" id="mdGo">Delete</button></div>`;
  $('mdX').onclick = () => $('supDlg').close();
  $('mdGo').onclick = async () => {
    $('mdGo').disabled = true;
    try {
      const { deleted } = await api(`/master/quotes/${quoteId}/delete`, { method: 'POST', body: { ...body, note: $('mdN').value || null } });
      toast(`${deleted} line${deleted === 1 ? '' : 's'} deleted.`);
      $('supDlg').close();
      onDone();
    } catch (err) { toast(err.message, true); $('mdGo').disabled = false; }
  };
  if (!$('supDlg').open) $('supDlg').showModal();
  $('mdN').focus();
}

function deleteQuoteDlg(quote, openLines, onDone) {
  deleteDlg({
    title: 'Delete this quote?',
    text: `<strong>${esc(quote.fileName || 'This quote')}</strong>: its ${openLines} line${openLines === 1 ? '' : 's'} not in the master leave this list.
      Lines already in the master stay there.`,
    quoteId: quote._id, body: { all: true }, onDone,
  });
}

function deleteLineDlg(l) {
  deleteDlg({
    title: 'Delete this line?',
    text: `<strong>${esc(l.line?.productName || `Line ${l.lineNo}`)}</strong> ${esc(l.line?.rateText || '')} leaves this quote's list. It is not added to the master.`,
    quoteId: mQuote.quote._id, body: { lineNos: [l.lineNo] }, onDone: () => openMasterQuote(mQuote.quote._id),
  });
}

/* ---------- Categories ---------- */

function showCategories() {
  const groups = new Map();
  for (const c of mCats) {
    if (!groups.has(c.group)) groups.set(c.group, []);
    groups.get(c.group).push(c);
  }
  const body = $('supDlgBody');
  body.innerHTML = `<h3>Categories</h3>
    <div class="m-cats">${[...groups.entries()].map(([g, list]) => `<details><summary><strong>${esc(g)}</strong> <small>${list.length}</small></summary>
      <ul>${list.map((c) => `<li>${esc([c.category, c.sub].filter(Boolean).join(' › '))} <small>${c.products} product${c.products === 1 ? '' : 's'}</small></li>`).join('')}</ul></details>`).join('')}</div>
    <div class="buttons">${hasRole('APPROVER') ? '<button type="button" id="mCatAdd">Add category</button>' : ''}<button type="button" class="primary" id="mCatClose">Close</button></div>`;
  $('mCatClose').onclick = () => $('supDlg').close();
  if ($('mCatAdd')) $('mCatAdd').onclick = () => addCategoryDlg();
  $('supDlg').showModal();
}

function addCategoryDlg() {
  const groups = [...new Set(mCats.map((c) => c.group))];
  const body = $('supDlgBody');
  body.innerHTML = `<h3>Add a category</h3>
    <p class="muted" style="margin:0">Buyers can only pick from the list, so add one only when nothing in it fits.</p>
    <label class="up-field"><span class="up-label">Group</span><input list="mGroups" id="mcG" placeholder="e.g. Adhesive"></label>
    <datalist id="mGroups">${groups.map((g) => `<option value="${esc(g)}">`).join('')}</datalist>
    <label class="up-field"><span class="up-label">Category</span><input id="mcC" placeholder="e.g. Book Binding"></label>
    <label class="up-field"><span class="up-label">Sub category <small>optional</small></span><input id="mcS" placeholder="e.g. Main Glue - Coated Paper"></label>
    <label class="up-field"><span class="up-label">Why <small>optional</small></span><input id="mcN" maxlength="500"></label>
    <div class="buttons"><button type="button" class="ghost" id="mcX">Cancel</button><button type="button" class="primary" id="mcGo">Add</button></div>`;
  $('mcX').onclick = () => $('supDlg').close();
  $('mcGo').onclick = async () => {
    try {
      await api('/master/categories', { method: 'POST', body: { group: $('mcG').value, category: $('mcC').value, sub: $('mcS').value, note: $('mcN').value || null } });
      toast('Category added.');
      $('supDlg').close();
      await loadMasterRefs(true);
      if (mQuote) renderMasterQuote();
    } catch (err) { toast(err.message, true); }
  };
  if (!$('supDlg').open) $('supDlg').showModal();
  $('mcG').focus();
}

/* The pickers' lists, shared by every line. */
function masterDatalists() {
  if (!$('mProducts')) document.body.insertAdjacentHTML('beforeend', '<datalist id="mProducts"></datalist><datalist id="mMakers"></datalist>');
  $('mProducts').innerHTML = mNames.products.map((p) => `<option value="${esc(prodLabel(p))}">`).join('');
  $('mMakers').innerHTML = mNames.manufacturers.map((m) => `<option value="${esc(m)}">`).join('');
}

/* ---------- Products in the master ---------- */

let mpSeq = 0;
let mpTimer = null;

/** Group, category and sub category, typed or picked, each on its own; and a name. */
function productFilters() {
  const later = () => { clearTimeout(mpTimer); mpTimer = setTimeout(loadProducts, 300); };
  levelBoxes({ group: 'mpGroup', category: 'mpCat', sub: 'mpSub' }, {}, later);
  $('mpQ').oninput = later;
}

async function loadProducts() {
  const mine = ++mpSeq;
  const qs = new URLSearchParams({
    group: $('mpGroup').value.trim(), category: $('mpCat').value.trim(), sub: $('mpSub').value.trim(), q: $('mpQ').value.trim(), site,
  });
  try {
    const { products } = await api(`/master/products?${qs}`);
    if (mine !== mpSeq || !$('mpList')) return;
    renderProducts(products);
  } catch (err) { if ($('mpList')) $('mpList').innerHTML = `<p class="muted">${esc(err.message)}</p>`; }
}

const kg = (v) => (v == null ? '—' : `₹${Number(v).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`);
const mpDay = (d) => (d ? new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: '2-digit' }) : '—');

function renderProducts(rows) {
  const suppliers = rows.reduce((n, r) => n + r.rates, 0);
  $('mpCount').textContent = `${rows.length} product${rows.length === 1 ? '' : 's'}, ${suppliers} rate${suppliers === 1 ? '' : 's'} for ${SITE_NAME[site] || site} (and rates with no plant). Click a product for its rates.`;
  if (!rows.length) { $('mpList').innerHTML = '<p class="muted">No product matches.</p>'; return; }
  let last = null;
  const body = rows.map((r, i) => {
    const head = `${r.group} › ${r.category}`;
    const band = head !== last ? `<tr class="mp-band"><td colspan="5">${esc(head)}</td></tr>` : '';
    last = head;
    return `${band}<tr class="mp-row" data-p="${i}" tabindex="0">
      <td class="s-prod"><strong>${esc(r.genericName)}</strong><small>${esc(r.manufacturer)}${r.sub ? ` · ${esc(r.sub)}` : ''}</small></td>
      <td data-l="Suppliers">${r.suppliers}</td>
      <td class="num" data-l="Lowest ₹/KG"><strong>${kg(r.lowestPerKg)}</strong></td>
      <td data-l="Newest quote">${mpDay(r.newestQuote)}</td>
      <td class="s-act"><button type="button" class="ghost" data-p="${i}">Rates</button></td>
    </tr>`;
  }).join('');
  $('mpList').innerHTML = `<div class="dt-wrap"><table class="dt s-table mp-table"><thead><tr>
    <th>Product</th><th>Suppliers</th><th class="num">Lowest ₹/KG</th><th>Newest quote</th><th></th></tr></thead><tbody>${body}</tbody></table></div>`;
  const open = (i) => {
    const r = rows[Number(i)];
    store.set('spSearch', JSON.stringify({ q: r.genericName, group: r.group, category: r.category, sub: r.sub || '', plant: site, latest: true }));
    showTab('search');
    window.scrollTo(0, 0);
  };
  $('mpList').querySelectorAll('.mp-row').forEach((tr) => {
    tr.onclick = () => open(tr.dataset.p);
    tr.onkeydown = (e) => { if (e.key === 'Enter') open(tr.dataset.p); };
  });
}
