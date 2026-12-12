const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// Any 401 means the session ended: go back to the sign-in page and return here afterwards.
const api = async (url, opts) => {
  const res = await fetch(url, opts);
  if (res.status === 401) {
    location.replace(`/login?next=${encodeURIComponent(location.pathname + location.search)}`);
    throw new Error('Signed out');
  }
  return res;
};
const fmtW = (n) => (n == null ? '—' : `${Number(n).toFixed(3).replace(/\.?0+$/, '')} g`);

const FACETS = ['branch', 'category', 'product', 'karat', 'mfg'];
const LABEL = { branch: 'Showroom', category: 'Category', product: 'Subcategory', karat: 'Karat', mfg: 'Mfg' };
const BASIS = { nw: 'Net', gw: 'Gross' };

/* ── state (mirrored in the URL so a filtered view can be bookmarked) ── */
const params = new URLSearchParams(location.search);
const state = {
  sel: Object.fromEntries(FACETS.map((f) => [f, new Set((params.get(f) || '').split(',').filter(Boolean))])),
  q: params.get('q') || '',
  minW: params.get('minW') || '',
  maxW: params.get('maxW') || '',
  wt: params.get('wt') === 'gw' ? 'gw' : 'nw',
  sort: params.get('sort') || 'tag',
  hideMissing: params.get('photo') === 'hide-missing',
  page: 1,
  total: 0,
  loading: false,
  done: false,
  seq: 0,
};

const query = (page) => {
  const p = new URLSearchParams();
  for (const f of FACETS) if (state.sel[f].size) p.set(f, [...state.sel[f]].join(','));
  if (state.q) p.set('q', state.q);
  if (state.minW) p.set('minW', state.minW);
  if (state.maxW) p.set('maxW', state.maxW);
  if (state.wt !== 'nw') p.set('wt', state.wt);
  if (state.sort !== 'tag') p.set('sort', state.sort);
  if (state.hideMissing) p.set('photo', 'hide-missing');
  const url = p.toString();
  history.replaceState(null, '', url ? `?${url}` : location.pathname);
  if (page) p.set('page', page);
  p.set('size', 60);
  return p.toString();
};

/* ── facets ── */
const renderFacet = (name, rows) => {
  const box = $(`#f-${name}`);
  const sel = state.sel[name];
  // keep selected values visible even when their count drops to 0
  for (const v of sel) if (!rows.some((r) => r.value === v)) rows.push({ value: v, count: 0 });
  if (name === 'branch' || name === 'karat') rows.sort((a, b) => String(a.value).localeCompare(String(b.value), undefined, { numeric: true }));
  else rows.sort((a, b) => b.count - a.count || String(a.value).localeCompare(String(b.value)));

  const chipStyle = box.classList.contains('chips');
  box.innerHTML = rows.map(({ value, count }) => {
    const on = sel.has(value);
    const text = value;
    return chipStyle
      ? `<button class="chip${on ? ' on' : ''}${count ? '' : ' zero'}" data-f="${name}" data-v="${esc(value)}">${esc(text)} <small>${count}</small></button>`
      : `<label class="check" title="${esc(value)}"><input type="checkbox" data-f="${name}" data-v="${esc(value)}"${on ? ' checked' : ''}><span>${esc(text)}</span><small>${count}</small></label>`;
  }).join('') || '<span class="count">—</span>';
  filterMini(box);
};

const filterMini = (box) => {
  const input = document.querySelector(`.mini-search[data-for="${box.id}"]`);
  if (!input) return;
  const term = input.value.trim().toLowerCase();
  for (const el of box.children) el.hidden = term && !el.textContent.toLowerCase().includes(term);
};

const renderActive = () => {
  const pills = [];
  for (const f of FACETS) for (const v of state.sel[f]) pills.push(`<span class="pill">${LABEL[f]}: ${esc(v)}<button data-rm="${f}" data-v="${esc(v)}">×</button></span>`);
  if (state.minW || state.maxW) pills.push(`<span class="pill">${BASIS[state.wt]} wt ${state.minW || 0}–${state.maxW || '∞'} g<button data-rm="weight">×</button></span>`);
  if (state.q) pills.push(`<span class="pill">“${esc(state.q)}”<button data-rm="q">×</button></span>`);
  $('#active').innerHTML = pills.join('');
};

/* ── weight: ready ranges + net/gross switch ── */
const rangeOn = (r) => String(r.min) === String(state.minW || 0) && String(r.max ?? '') === String(state.maxW || '')
  && (state.minW !== '' || state.maxW !== '');
const renderWeight = (ranges) => {
  for (const b of document.querySelectorAll('[data-basis]')) b.classList.toggle('on', b.dataset.basis === state.wt);
  $('#f-weight').innerHTML = (ranges || []).map((r) => {
    const label = r.max == null ? `${r.min} g+` : `${r.min}–${r.max} g`;
    return `<button class="chip${rangeOn(r) ? ' on' : ''}${r.count ? '' : ' zero'}" data-wr="${r.min}|${r.max ?? ''}">${label} <small>${r.count}</small></button>`;
  }).join('');
};
const setWeight = (min, max) => {
  state.minW = min; state.maxW = max;
  $('#minW').value = min; $('#maxW').value = max;
};

/* ── banner: one editorial photo per category, from sunaarbystj.com ── */
const BANNERS = [
  { match: /diamond|solitaire/i, img: '/brand/cat-diamond.webp', title: 'Diamond jewellery' },
  { match: /gold plain|coin/i, img: '/brand/cat-gold.webp', title: 'Gold jewellery' },
  { match: /pjws/i, img: '/brand/cat-pjws.webp', title: 'PJWS jewellery' },
];
const renderBanner = (data) => {
  const cats = [...state.sel.category];
  const b = cats.length === 1 ? BANNERS.find((x) => x.match.test(cats[0])) : null;
  const img = b?.img || '/brand/cat-all.webp';
  const el = $('#bannerImg');
  if (el.getAttribute('src') !== img) el.setAttribute('src', img);
  const title = b ? b.title : cats.length ? cats.map((c) => c.toLowerCase()).join(' and ') : 'All jewellery';
  $('#bannerTitle').textContent = title.charAt(0).toUpperCase() + title.slice(1);
  const showrooms = state.sel.branch.size ? [...state.sel.branch].join(', ') : 'every showroom';
  $('#bannerSub').textContent = `${data.total.toLocaleString('en-IN')} pieces in ${showrooms}`;
};

/* ── cards ── */
const card = (it) => `
  <button class="card" data-branch="${esc(it.branch)}" data-tag="${esc(it.tag)}">
    <div class="thumb">
      ${it.noPhoto
        ? '<div class="noimg">No photo</div>'
        : `<img loading="lazy" src="/api/image/thumb/${encodeURIComponent(it.tag)}" alt="${esc(it.product || it.category)}">`}
      <span class="badge">${esc(it.branch)}</span>
      ${it.karat ? `<span class="badge kt">${esc(it.karat)}</span>` : ''}
    </div>
    <div class="meta">
      <div class="tag">#${esc(it.tag)}</div>
      <div class="name">${esc(it.product || it.category)}</div>
      <div class="nums"><span>NW <b>${fmtW(it.nw)}</b></span>${it.gw != null ? `<span>GW <b>${fmtW(it.gw)}</b></span>` : ''}${it.diamond ? `<span>Dia <b>${it.diamond} ct</b></span>` : ''}</div>
    </div>
  </button>`;

const wireImages = (root) => {
  for (const img of root.querySelectorAll('img:not([data-wired])')) {
    img.dataset.wired = '1';
    const ok = () => img.classList.add('ready');
    if (img.complete && img.naturalWidth) ok();
    img.addEventListener('load', ok);
    img.addEventListener('error', () => { img.replaceWith(Object.assign(document.createElement('div'), { className: 'noimg', textContent: 'No photo' })); });
  }
};

/* ── loading ── */
const load = async (reset) => {
  if (reset) { state.page = 1; state.done = false; state.seq += 1; }
  if (state.loading && !reset) return;
  if (state.done) return;
  const seq = state.seq;
  state.loading = true;
  $('#more').textContent = 'Loading…';
  try {
    const res = await api(`/api/stock?${query(state.page)}`);
    const data = await res.json();
    if (seq !== state.seq) return;
    const grid = $('#grid');
    if (reset) { grid.innerHTML = ''; window.scrollTo({ top: 0 }); }
    grid.insertAdjacentHTML('beforeend', data.items.map(card).join(''));
    wireImages(grid);
    state.total = data.total;
    state.done = data.page * data.size >= data.total;
    state.page += 1;
    $('#count').innerHTML = `<b>${data.total.toLocaleString('en-IN')}</b> pieces · ${data.totalNw.toLocaleString('en-IN')} g net · ${data.totalGw.toLocaleString('en-IN')} g gross`;
    for (const f of FACETS) renderFacet(f, data.facets[f]);
    renderWeight(data.facets.weight);
    renderBanner(data);
    $('#sub-hint').textContent = state.sel.category.size ? `· in ${[...state.sel.category].map((c) => c.toLowerCase()).join(', ')}` : '';
    renderActive();
    const empty = $('#empty');
    empty.hidden = data.total > 0;
    if (!data.total) empty.innerHTML = lastStatus?.pieces
      ? '<h3>No pieces match</h3><p>Try removing a filter.</p>'
      : `<h3>Stock is loading</h3><p>${esc(lastStatus?.error || 'JewelDB stock report takes about a minute on first load…')}</p>`;
    $('#more').textContent = state.done ? (data.total ? 'End of list' : '') : '';
  } catch (err) {
    $('#more').textContent = `Could not load stock: ${err.message}`;
  } finally {
    if (seq === state.seq) state.loading = false;
  }
};

new IntersectionObserver((entries) => {
  if (entries.some((e) => e.isIntersecting)) load(false);
}, { rootMargin: '600px' }).observe($('#more'));

/* ── status ── */
let lastStatus = null;
let lastFetchedAt = null;
const pollStatus = async () => {
  try {
    const s = await (await api('/api/status')).json();
    lastStatus = s;
    const el = $('#status');
    el.classList.toggle('err', !!s.error && !s.pieces);
    const when = s.fetchedAt ? new Date(s.fetchedAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }) : null;
    if (s.refreshing) el.innerHTML = `<span class="dot busy"></span>Fetching stock from JewelDB…${when ? ` (showing ${when})` : ''}`;
    else if (s.error && !s.pieces) el.textContent = `Error: ${s.error}`;
    else if (when) el.innerHTML = `<span class="dot"></span>${s.pieces.toLocaleString('en-IN')} pieces · updated ${when} · auto every ${s.refreshMinutes} min`;
    if (s.fetchedAt && s.fetchedAt !== lastFetchedAt) { lastFetchedAt = s.fetchedAt; load(true); }
    else if (!s.pieces) {
      $('#empty').hidden = false;
      $('#empty').innerHTML = s.refreshing || !s.error
        ? '<h3>Stock is loading</h3><p>JewelDB stock report takes about a minute on first load…</p>'
        : `<h3>Not connected to JewelDB</h3><p>${esc(s.error)}</p>`;
    }
  } catch {
    $('#status').textContent = 'Server not reachable';
  }
  clearTimeout(pollTimer);
  pollTimer = setTimeout(pollStatus, lastStatus?.refreshing || !lastStatus?.pieces ? 4000 : 30000);
};
let pollTimer;

/* ── detail ── */
const openDetail = async (branch, tag) => {
  const dlg = $('#detail');
  const it = await (await api(`/api/item/${encodeURIComponent(branch)}/${encodeURIComponent(tag)}`)).json();
  if (it.error) return;
  $('#d-branch').textContent = `${it.branch} showroom · ${it.category}`;
  $('#d-title').textContent = it.product || it.category;
  $('#d-tag').textContent = `Tag ID ${it.tag}`;
  const img = $('#d-img');
  $('#d-noimg').hidden = true;
  img.hidden = false;
  img.onerror = () => { img.hidden = true; $('#d-noimg').hidden = false; };
  img.src = `/api/image/full/${encodeURIComponent(it.tag)}`;
  const facts = [
    ['Net weight', fmtW(it.nw)], ['Gross weight', fmtW(it.gw)],
    ['Karat', it.karat || '—'], ['Diamond', it.diamond ? `${it.diamond} ct` : '—'],
    ['Mfg type', it.mfg || '—'], ['Showroom', it.branch],
  ];
  $('#d-key').innerHTML = facts.map(([k, v]) => `<div><dt>${k}</dt><dd>${esc(v)}</dd></div>`).join('');
  $('#d-raw').innerHTML = Object.entries(it.raw).map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join('');
  dlg.showModal();
};

/* ── events ── */
document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-f], [data-rm], [data-wr], [data-basis], .card, [data-close]');
  if (!t) return;
  if (t.dataset.wr != null) {
    const [min, max] = t.dataset.wr.split('|');
    t.classList.contains('on') ? setWeight('', '') : setWeight(min === '0' ? '' : min, max);
    load(true);
  } else if (t.dataset.basis) {
    if (state.wt !== t.dataset.basis) { state.wt = t.dataset.basis; load(true); }
  } else if (t.matches('.chip[data-f]')) {
    const s = state.sel[t.dataset.f];
    s.has(t.dataset.v) ? s.delete(t.dataset.v) : s.add(t.dataset.v);
    load(true);
  } else if (t.dataset.rm) {
    const f = t.dataset.rm;
    if (f === 'weight') { state.minW = state.maxW = ''; $('#minW').value = $('#maxW').value = ''; }
    else if (f === 'q') { state.q = ''; $('#q').value = ''; }
    else state.sel[f].delete(t.dataset.v);
    load(true);
  } else if (t.classList.contains('card')) {
    openDetail(t.dataset.branch, t.dataset.tag);
  } else if (t.hasAttribute('data-close')) {
    $('#detail').close();
  }
});

document.addEventListener('change', (e) => {
  const t = e.target;
  if (t.matches('input[type=checkbox][data-f]')) {
    const s = state.sel[t.dataset.f];
    t.checked ? s.add(t.dataset.v) : s.delete(t.dataset.v);
    load(true);
  }
});

$('#detail').addEventListener('click', (e) => { if (e.target === e.currentTarget) e.currentTarget.close(); });

let qTimer;
$('#q').value = state.q;
$('#q').addEventListener('input', (e) => {
  clearTimeout(qTimer);
  qTimer = setTimeout(() => { state.q = e.target.value.trim(); load(true); }, 250);
});

for (const id of ['minW', 'maxW']) {
  $(`#${id}`).value = state[id];
  $(`#${id}`).addEventListener('change', (e) => { state[id] = e.target.value; load(true); });
}

$('#sort').value = state.sort;
$('#sort').addEventListener('change', (e) => { state.sort = e.target.value; load(true); });

$('#hideMissing').checked = state.hideMissing;
$('#hideMissing').addEventListener('change', (e) => { state.hideMissing = e.target.checked; load(true); });

for (const input of document.querySelectorAll('.mini-search')) {
  input.addEventListener('input', () => filterMini($(`#${input.dataset.for}`)));
}

$('#clear').addEventListener('click', () => {
  for (const f of FACETS) state.sel[f].clear();
  state.q = state.minW = state.maxW = '';
  state.hideMissing = false;
  $('#q').value = $('#minW').value = $('#maxW').value = '';
  $('#hideMissing').checked = false;
  load(true);
});

$('#refresh').addEventListener('click', async () => {
  await api('/api/refresh', { method: 'POST' });
  setTimeout(pollStatus, 500);
});

$('#toggleFilters').addEventListener('click', () => $('#filters').classList.toggle('open'));
$('#closeFilters').addEventListener('click', () => $('#filters').classList.remove('open'));

/* ── account ── */
api('/api/me').then((r) => r.json()).then(({ user }) => {
  $('#whoami').textContent = user;
  $('#accountBtn').textContent = (user || '?').slice(0, 1).toUpperCase();
}).catch(() => {});
$('#accountBtn').addEventListener('click', (e) => {
  const menu = $('#accountMenu');
  menu.hidden = !menu.hidden;
  e.currentTarget.setAttribute('aria-expanded', String(!menu.hidden));
});
document.addEventListener('click', (e) => {
  if (!e.target.closest('.account')) { $('#accountMenu').hidden = true; $('#accountBtn').setAttribute('aria-expanded', 'false'); }
});
$('#logout').addEventListener('click', async () => {
  await fetch('/api/logout', { method: 'POST' });
  location.replace('/login');
});

pollStatus();
load(true);
