/**
 * The review page's Search tab: every rate in the supplier item master for a
 * search, from every supplier, cheapest per KG first (routes/master.js).
 *
 * Type it as you would say it - "FBB 280 gsm Kolkata", "main glue for
 * uncoated", "BOPP gloss lamination film" - or narrow it with the lists. The
 * page shows how it read the words, so a search that finds nothing says why.
 *
 * A classic script after master.js: it shares the top-level helpers ($, esc,
 * api, store, toast, loadMasterRefs, mCats).
 */

const S_PLANT = { KOL: 'Kolkata', AHM: 'Ahmedabad', NOT_STATED: 'Not stated' };
let sSeq = 0;
let sRows = []; // the rows on screen, for a correction
let sTimer = null;

async function searchTab() {
  const d = $('dash');
  const last = (() => { try { return JSON.parse(store.get('spSearch') || '{}'); } catch { return {}; } })();
  d.innerHTML = `
    <section class="panel up-pane">
      <div><h2>Search rates</h2>
        <span class="muted">Every supplier's rate for what you type, cheapest per KG first.</span></div>
      <form class="s-box" id="sForm" role="search">
        <input type="search" id="sQ" value="${esc(last.q || '')}" autocomplete="off" aria-label="Search"
          placeholder="e.g. FBB 280 gsm Kolkata · main glue for uncoated · BOPP gloss lamination film">
        <button class="primary" type="submit">Search</button>
      </form>
      <div class="s-filters">
        <label>Group<select id="sGroup"></select></label>
        <label>Category<select id="sCat"></select></label>
        <label>Sub category<select id="sSub"></select></label>
        <label>GSM<input type="number" inputmode="numeric" id="sGsm" min="1" value="${esc(last.gsm || '')}" placeholder="Any"></label>
        <label>Plant<select id="sPlant">${[['', 'Both'], ['KOL', 'Kolkata'], ['AHM', 'Ahmedabad']].map(([v, t]) => `<option value="${v}"${(last.plant || '') === v ? ' selected' : ''}>${t}</option>`).join('')}</select></label>
        <label>Reel/Sheet<select id="sForm2">${[['', 'Any'], ['Reel', 'Reel'], ['Sheet', 'Sheet']].map(([v, t]) => `<option value="${v}"${(last.form || '') === v ? ' selected' : ''}>${t}</option>`).join('')}</select></label>
        <label class="s-check"><input type="checkbox" id="sLatest"${last.latest === false ? '' : ' checked'}> Newest rate per supplier only</label>
      </div>
      <div id="sOut"><p class="muted">Type what you want to buy, or pick from the lists.</p></div>
    </section>`;
  try { await loadMasterRefs(); } catch (err) { toast(err.message, true); }
  fillCats(last);
  $('sForm').onsubmit = (e) => { e.preventDefault(); runSearch(); };
  $('sQ').oninput = () => { clearTimeout(sTimer); sTimer = setTimeout(runSearch, 400); };
  $('sGroup').onchange = () => { fillCats({ group: $('sGroup').value }); runSearch(); };
  $('sCat').onchange = () => { fillCats({ group: $('sGroup').value, category: $('sCat').value }); runSearch(); };
  for (const id of ['sSub', 'sPlant', 'sForm2', 'sLatest']) $(id).onchange = runSearch;
  $('sGsm').oninput = () => { clearTimeout(sTimer); sTimer = setTimeout(runSearch, 400); };
  if (last.q || last.group || last.gsm) runSearch();
  $('sQ').focus();
}

/** The three lists, each narrowed by the one above it. */
function fillCats({ group = '', category = '', sub = '' } = {}) {
  const cats = mCats || [];
  const uniq = (a) => [...new Set(a)].filter((x) => x !== '');
  const sel = (id, values, chosen, anyLabel) => {
    $(id).innerHTML = `<option value="">${anyLabel}</option>${values.map((v) => `<option${v === chosen ? ' selected' : ''}>${esc(v)}</option>`).join('')}`;
    $(id).disabled = !values.length;
  };
  sel('sGroup', uniq(cats.map((c) => c.group)), group, 'Any');
  sel('sCat', group ? uniq(cats.filter((c) => c.group === group).map((c) => c.category)) : [], category, 'Any');
  sel('sSub', group && category ? uniq(cats.filter((c) => c.group === group && c.category === category).map((c) => c.sub)) : [], sub, 'Any');
}

async function runSearch() {
  const p = {
    q: $('sQ').value.trim(), group: $('sGroup').value, category: $('sCat').value, sub: $('sSub').value,
    gsm: $('sGsm').value, plant: $('sPlant').value, form: $('sForm2').value, latest: $('sLatest').checked,
  };
  store.set('spSearch', JSON.stringify(p));
  const out = $('sOut');
  if (!p.q && !p.group && !p.gsm) { out.innerHTML = '<p class="muted">Type what you want to buy, or pick from the lists.</p>'; return; }
  const mine = ++sSeq;
  out.innerHTML = '<div class="skeleton"></div>';
  const qs = new URLSearchParams({ ...p, latest: p.latest ? '1' : '0' });
  try {
    const r = await api(`/master/search?${qs}`);
    if (mine !== sSeq || !out.isConnected) return;
    sRows = r.rows;
    out.innerHTML = understood(r.understood) + summary(r.summary) + results(r.rows);
    out.querySelectorAll('[data-fix]').forEach((b) => { b.onclick = () => correctRate(sRows[Number(b.dataset.fix)]); });
  } catch (err) { if (mine === sSeq) out.innerHTML = `<p class="muted">${esc(err.message)}</p>`; }
}

/** How the words were read, so a search that finds nothing says why. */
function understood(u) {
  const parts = [
    ...[u.group, u.category, u.sub].filter(Boolean).map((x) => `<span class="chip">${esc(x)}</span>`),
    ...u.words.map((w) => `<span class="chip">“${esc(w.toLowerCase())}”</span>`),
    u.gsm != null && `<span class="chip">${esc(u.gsm)} GSM</span>`,
    u.plant && `<span class="chip">${esc(S_PLANT[u.plant])} <small>and plant not stated</small></span>`,
    u.form && `<span class="chip">${esc(u.form)} <small>and not stated</small></span>`,
  ].filter(Boolean);
  return parts.length ? `<div class="s-read"><small>Looking for</small> ${parts.join(' ')}</div>` : '';
}

function summary(s) {
  if (!s.rates) return '<p class="muted">No rate in the master matches every word. Try fewer words, or pick a category from the lists.</p>';
  const kg = s.perKg;
  return `<div class="kpis s-kpis">
    <div class="panel kpi"><span class="k">Rates</span><span class="v">${s.rates}</span><span class="s">${s.olderHidden ? `${s.olderHidden} older hidden` : 'newest per supplier'}</span></div>
    <div class="panel kpi"><span class="k">Suppliers</span><span class="v">${s.suppliers}</span><span class="s">${s.products} product${s.products === 1 ? '' : 's'}</span></div>
    <div class="panel kpi"><span class="k">Lowest per KG</span><span class="v">${kg ? `₹${fmt(kg.min)}` : '—'}</span><span class="s">${kg ? `median ₹${fmt(kg.median)}` : 'no per-KG rate'}</span></div>
    <div class="panel kpi"><span class="k">Highest per KG</span><span class="v">${kg ? `₹${fmt(kg.max)}` : '—'}</span><span class="s">${kg ? `${kg.count} rate${kg.count === 1 ? '' : 's'} per KG` : ''}</span></div>
  </div>${s.gsmUnknown ? `<p class="muted s-note">${s.gsmUnknown} rate${s.gsmUnknown === 1 ? '' : 's'} marked “GSM not stated”: the quote gives no GSM, so check it covers yours.</p>` : ''}`;
}

const fmt = (v) => Number(v).toLocaleString('en-IN', { maximumFractionDigits: 2 });
const sDay = (d) => (d ? new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: '2-digit' }) : '—');
function gsmCell(r) {
  if (r.gsmUnknown) return '<span class="chip UNAPPROVED">GSM not stated</span>';
  if (r.gsmFrom == null) return esc(r.gsmText || '—');
  return `${r.gsmFrom}${r.gsmTo == null ? '+' : r.gsmTo !== r.gsmFrom ? `–${r.gsmTo}` : ''}`;
}

/** A cell that names itself on a phone, and hides there when it says nothing. */
const cell = (label, html, empty = false, cls = '') => `<td class="${cls}${empty ? ' s-empty' : ''}" data-l="${esc(label)}">${html}</td>`;

function results(rows) {
  if (!rows.length) return '';
  return `<div class="dt-wrap"><table class="dt s-table"><thead><tr>
      <th>Product</th><th>Supplier</th><th>GSM</th><th>Reel/Sheet</th><th class="num">Rate</th><th class="num">₹/KG</th><th>Plant</th><th>Quoted</th>${hasRole('APPROVER') ? '<th></th>' : ''}
    </tr></thead><tbody>
    ${rows.map((r, i) => `<tr>
      <td class="s-prod"><strong>${esc(r.product.genericName)}</strong><small>${esc(r.product.manufacturer)} · ${esc([r.product.category, r.product.sub].filter(Boolean).join(' › '))}</small></td>
      <td class="s-sup"><span>${esc(r.supplier)}</span><small title="${esc(r.description || '')}">as “${esc(r.supplierItemName)}”</small>${r.corrected ? `<small title="${esc(r.corrected.note || '')}">corrected by ${esc(r.corrected.by)}</small>` : ''}</td>
      ${cell('GSM', gsmCell(r), r.gsmFrom == null && !r.gsmUnknown && !r.gsmText)}
      ${cell('Reel/Sheet', `${esc(r.form === 'Not stated' ? '—' : r.form)}${r.supply && r.supply !== 'Not stated' ? `<small>${esc(r.supply)}</small>` : ''}`, r.form === 'Not stated' && (!r.supply || r.supply === 'Not stated'))}
      ${cell('Rate', r.rate != null ? `₹${fmt(r.rate)}${r.uom ? `<small>/${esc(r.uom)}</small>` : ''}` : `<small>${esc(r.rateText || 'no rate')}</small>`, false, 'num')}
      ${cell('₹/KG', `<strong>${r.ratePerKg != null ? `₹${fmt(r.ratePerKg)}` : '—'}</strong>`, r.ratePerKg == null, 'num s-kg')}
      ${cell('Plant', esc(S_PLANT[r.plant] || r.plant))}
      ${cell('Quoted', `${sDay(r.quoteDate)}${r.expired ? ' <span class="chip REJECTED">expired</span>' : r.validTill ? `<small>till ${sDay(r.validTill)}</small>` : ''}<small class="s-file" title="${esc(r.sourceFile || '')}">${esc(r.sourceFile || '')}</small>`)}
      ${hasRole('APPROVER') ? `<td class="s-act"><button type="button" class="ghost" data-fix="${i}">Correct</button></td>` : ''}
    </tr>`).join('')}
    </tbody></table></div>`;
}

/* ---------- An approver's correction ---------- */

const dayValue = (d) => (d ? String(d).slice(0, 10) : '');

/** Replace a wrong rate, or withdraw it. The old rate stays in the history. */
function correctRate(r) {
  const body = $('supDlgBody');
  const sel = (id, list, cur) => `<select id="${id}">${list.map(([v, t]) => opt(v, t, v === cur)).join('')}</select>`;
  body.innerHTML = `<h3>Correct this rate</h3>
    <p class="muted" style="margin:0">${esc(r.supplier)} · ${esc(r.supplierItemName)} · ${esc(r.rateText || '')}. The rate as it is now stays in the history; search shows the corrected one.</p>
    <label class="up-field"><span class="up-label">Product</span>
      <select id="cxProd">${opt('', `Keep: ${prodLabel(r.product)}`, true)}<option value="__other">Another product from the master…</option><option value="__new">A new product…</option></select></label>
    <div id="cxOther" hidden><input list="mProducts" id="cxOtherName" placeholder="Type to search the master" aria-label="Product from the master"></div>
    <div class="m-new" id="cxNew" hidden>
      <input id="cxGen" placeholder="Product name" aria-label="Product name">
      <input list="mMakers" id="cxMaker" placeholder="Manufacturer" aria-label="Manufacturer" value="${esc(r.product.manufacturer)}">
      <select id="cxCat" aria-label="Category">${opt('', 'Category…', true)}${mCats.map((c, k) => opt(k, catLabel(c))).join('')}</select>
    </div>
    <div class="m-grid cx-grid">
      <label>Reel/Sheet${sel('cxForm', M_FORMS.map((f) => [f, f]), r.form)}</label>
      <label>Supply${sel('cxSupply', M_SUPPLY.map((f) => [f, f]), r.supply)}</label>
      <label>GSM from<input type="number" id="cxGf" value="${esc(r.gsmFrom ?? '')}"></label>
      <label>GSM to<input type="number" id="cxGt" value="${esc(r.gsmTo ?? '')}"></label>
      <label>Unit<input id="cxUom" value="${esc(r.uom || '')}"></label>
      <label>Rate<input type="number" step="any" id="cxRate" value="${esc(r.rate ?? '')}"></label>
      <label>Plant${sel('cxPlant', M_PLANTS, r.plant)}</label>
      <label>Quote date<input type="date" id="cxQd" value="${esc(dayValue(r.quoteDate))}"></label>
      <label>Valid till<input type="date" id="cxVt" value="${esc(dayValue(r.validTill))}"></label>
    </div>
    <label class="up-field"><span class="up-label">Why</span><input id="cxNote" maxlength="500" placeholder="e.g. rate is per MT, not per KG"></label>
    <label class="s-check"><input type="checkbox" id="cxWithdraw"> Withdraw this rate: it is wrong and should not show in search</label>
    <div class="buttons"><button type="button" class="ghost" id="cxX">Cancel</button><button type="button" class="primary" id="cxGo">Save correction</button></div>`;
  const prod = $('cxProd');
  prod.onchange = () => { $('cxOther').hidden = prod.value !== '__other'; $('cxNew').hidden = prod.value !== '__new'; };
  $('cxX').onclick = () => $('supDlg').close();
  $('cxGo').onclick = async () => {
    const num = (id) => ($(id).value === '' ? null : Number($(id).value));
    const input = {
      form: $('cxForm').value, supply: $('cxSupply').value, gsmFrom: num('cxGf'), gsmTo: num('cxGt'),
      uom: $('cxUom').value.trim() || null, rate: num('cxRate'), plant: $('cxPlant').value,
      quoteDate: $('cxQd').value || null, validTill: $('cxVt').value || null,
      note: $('cxNote').value.trim(), withdraw: $('cxWithdraw').checked,
    };
    if (prod.value === '__other') {
      const picked = mNames.products.find((x) => prodLabel(x) === $('cxOtherName').value);
      if (!picked) { toast('Pick a product from the list.', true); return; }
      input.productId = picked._id;
    } else if (prod.value === '__new') {
      const c = mCats[Number($('cxCat').value)];
      if (!$('cxGen').value.trim() || !$('cxMaker').value.trim() || !c) { toast('A new product needs a name, a manufacturer and a category.', true); return; }
      input.newProduct = { genericName: $('cxGen').value, manufacturer: $('cxMaker').value, group: c.group, category: c.category, sub: c.sub };
    }
    if (input.note.length < 3) { toast('Say why the rate is being corrected.', true); return; }
    $('cxGo').disabled = true;
    try {
      await api(`/master/rates/${r._id}/replace`, { method: 'POST', body: input });
      $('supDlg').close();
      toast(input.withdraw ? 'Rate withdrawn.' : 'Rate corrected.');
      await loadMasterRefs(true);
      runSearch();
    } catch (err) { toast(err.message, true); $('cxGo').disabled = false; }
  };
  $('supDlg').showModal();
}
