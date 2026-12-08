// Lab sample tracker — static web app (GitHub Pages) + Supabase database.
// No build step: plain ES module. Demo mode runs entirely in the browser.

const CFG = window.TRACKER_CONFIG || {};
const DEMO = !CFG.supabaseUrl || !CFG.supabaseAnonKey;
const STATUSES = ['In freezer', 'Used up', 'Discarded', 'Shipped / transferred', 'Missing'];
const COLORS = { yellow: '--c-yellow', blue: '--c-blue', green: '--c-green', pink: '--c-pink', orange: '--c-orange', white: '--c-white' };
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const SAMPLE_TYPES = CFG.sampleTypes || [];

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const today = () => { const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 10); };
const fmtTime = t => { const d = new Date(t); return isNaN(d) ? '' : d.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }); };
const boxColor = b => `var(${COLORS[b?.color] || COLORS.blue})`;
const slotKey = (u, s, r, d, b) => `${u}|${s}|${r}|${d}|${b}`;
function positions(box) { const out = []; for (let r = 0; r < box.rows; r++) for (let c = 1; c <= box.cols; c++) out.push(LETTERS[r] + c); return out; }
function nullIfEmpty(v) { v = (v ?? '').toString().trim(); return v === '' ? null : v; }
function numOrNull(v) { v = nullIfEmpty(v); if (v === null) return null; const n = Number(v); return Number.isFinite(n) ? n : null; }

// ======================================================================
// Backends
// ======================================================================
function friendly(e) {
  const m = e?.message || String(e);
  if (e?.code === '23505' || /duplicate key/.test(m)) {
    if (/samples_one_per_position/.test(m)) return new Error('That position already has a sample in it (someone may have just filled it). The view has been refreshed.');
    if (/boxes_one_per_slot/.test(m)) return new Error('That slot already has a box in it.');
    if (/sample_code/.test(m)) return new Error('A sample with that ID already exists.');
    if (/box_code/.test(m)) return new Error('A box with that ID already exists.');
    if (/units_(name|code)/.test(m)) return new Error('A storage unit with that name or code already exists.');
    return new Error('That would create a duplicate.');
  }
  if (e?.code === '23503') return new Error("Can't delete it while other records still use it (e.g. a unit that still has boxes).");
  if (e?.code === '42501' || /row-level security/.test(m)) return new Error('Permission denied. Is your email on the lab members list?');
  if (/Invalid login credentials/.test(m)) return new Error('Wrong email or password.');
  return new Error(m);
}

async function makeSupabase() {
  const { createClient } = await import('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm');
  const sb = createClient(CFG.supabaseUrl, CFG.supabaseAnonKey);
  const chk = ({ data, error }) => { if (error) throw friendly(error); return data; };
  async function all(table, order) {
    let out = [], from = 0;
    for (;;) {
      const d = chk(await sb.from(table).select('*').order(order).range(from, from + 999));
      out = out.concat(d); if (d.length < 1000) break; from += 1000;
    }
    return out;
  }
  return {
    demo: false,
    async session() { const { data } = await sb.auth.getSession(); return data.session?.user ?? null; },
    async signIn(email, password) { chk(await sb.auth.signInWithPassword({ email: email.trim(), password })); return (await sb.auth.getUser()).data.user; },
    async signOut() { await sb.auth.signOut(); },
    async resetPassword(email) { chk(await sb.auth.resetPasswordForEmail(email.trim(), { redirectTo: location.origin + location.pathname })); },
    async changePassword(pw) { chk(await sb.auth.updateUser({ password: pw })); },
    onRecovery(cb) { sb.auth.onAuthStateChange(ev => { if (ev === 'PASSWORD_RECOVERY') cb(); }); },
    async isMember() { return chk(await sb.rpc('is_lab_member')); },
    async loadAll() {
      const [units, boxes, samples] = await Promise.all([all('units', 'sort_order'), all('boxes', 'box_code'), all('samples', 'sample_code')]);
      return { units, boxes, samples };
    },
    async insert(table, rows) { return chk(await sb.from(table).insert(rows).select()); },
    async update(table, id, patch) { return chk(await sb.from(table).update(patch).eq('id', id).select()); },
    async remove(table, id) { chk(await sb.from(table).delete().eq('id', id)); },
    async activity({ code, limit = 300 } = {}) {
      let q = sb.from('activity_log').select('*').order('at', { ascending: false }).limit(limit);
      if (code) q = q.eq('code', code);
      return chk(await q);
    },
    async members() { return chk(await sb.from('lab_members').select('*').order('email')); },
    async addMember(email) { chk(await sb.from('lab_members').insert({ email: email.trim().toLowerCase() })); },
    async removeMember(email) { chk(await sb.from('lab_members').delete().eq('email', email)); },
  };
}

function makeDemo() {
  const KEY = 'sample-tracker-demo-v1';
  const user = { email: 'demo.user@ubc.ca' };
  let db = null;
  try { db = JSON.parse(localStorage.getItem(KEY)); } catch { /* storage unavailable */ }
  if (!db) db = seedDemo();
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(db)); } catch { /* ignore */ } };
  const uid = () => (crypto.randomUUID ? crypto.randomUUID() : 'id' + Math.random().toString(36).slice(2) + Date.now());
  const clone = o => JSON.parse(JSON.stringify(o));
  const now = () => new Date().toISOString();
  const err = (code, message) => { const e = new Error(message); e.code = code; return e; };
  const unitCode = id => db.units.find(u => u.id === id)?.code ?? '?';
  const boxLoc = b => b.unit_id ? `${unitCode(b.unit_id)}-S${b.shelf}-R${b.rack}-D${b.drawer}-B${b.slot}` : 'not in a freezer';
  const boxCode = id => db.boxes.find(b => b.id === id)?.box_code ?? '?';
  const log = (action, entity, code, details) => db.log.unshift({ id: Date.now() + Math.random(), at: now(), actor: user.email, action, entity, code, details });

  function check(table, r, selfId) {
    const others = db[table].filter(x => x.id !== selfId);
    if (table === 'units') {
      if (others.some(x => x.name === r.name)) throw err('23505', 'duplicate key units_name');
      if (others.some(x => x.code === r.code)) throw err('23505', 'duplicate key units_code');
    }
    if (table === 'boxes') {
      if (others.some(x => x.box_code === r.box_code)) throw err('23505', 'duplicate key box_code');
      if (r.unit_id && others.some(x => x.unit_id === r.unit_id && x.shelf === r.shelf && x.rack === r.rack && x.drawer === r.drawer && x.slot === r.slot))
        throw err('23505', 'duplicate key boxes_one_per_slot');
    }
    if (table === 'samples') {
      if (others.some(x => x.sample_code === r.sample_code)) throw err('23505', 'duplicate key sample_code');
      if (r.status === 'In freezer' && others.some(x => x.status === 'In freezer' && x.box_id === r.box_id && x.position === r.position))
        throw err('23505', 'duplicate key samples_one_per_position');
    }
  }
  function logChange(table, op, o, n) {
    if (table === 'boxes') {
      if (op === 'insert') log('Added box', 'box', n.box_code, boxLoc(n));
      else if (op === 'delete') log('Deleted box', 'box', o.box_code, boxLoc(o));
      else {
        if (boxLoc(o) !== boxLoc(n)) log('Moved box', 'box', n.box_code, `${boxLoc(o)} → ${boxLoc(n)}`);
        if (['box_code', 'label', 'owner', 'project', 'color', 'rows', 'cols', 'notes'].some(k => o[k] !== n[k]))
          log('Edited box', 'box', n.box_code, o.box_code !== n.box_code ? 'renamed from ' + o.box_code : '');
      }
    }
    if (table === 'samples') {
      if (op === 'insert') log('Added', 'sample', n.sample_code, `${boxCode(n.box_id)} ${n.position ?? ''}`);
      else if (op === 'delete') log('Deleted record', 'sample', o.sample_code, 'was ' + o.status);
      else {
        if (o.status !== n.status) log(n.status === 'In freezer' ? 'Returned to freezer' : n.status, 'sample', n.sample_code, `was ${o.status} · ${boxCode(n.box_id)} ${n.position ?? ''}`);
        if (o.box_id !== n.box_id || o.position !== n.position) log('Moved', 'sample', n.sample_code, `${boxCode(o.box_id)} ${o.position ?? ''} → ${boxCode(n.box_id)} ${n.position ?? ''}`);
        if (['sample_code', 'project', 'subject_code', 'timepoint', 'sample_type', 'aliquot', 'volume_ul', 'date_stored', 'stored_by', 'notes'].some(k => (o[k] ?? null) !== (n[k] ?? null)))
          log('Edited', 'sample', n.sample_code, o.sample_code !== n.sample_code ? 'renamed from ' + o.sample_code : '');
      }
    }
  }
  const delay = () => new Promise(r => setTimeout(r, 60));
  return {
    demo: true,
    async session() { return user; },
    async signIn() { return user; }, async signOut() { localStorage.removeItem(KEY); location.reload(); },
    async isMember() { return true; },
    async loadAll() { await delay(); return clone({ units: db.units, boxes: db.boxes, samples: db.samples }); },
    async insert(table, rows) {
      await delay(); rows = Array.isArray(rows) ? rows : [rows];
      const made = [];
      const snapshot = clone(db[table]);
      try {
        for (const r0 of rows) {
          const r = { ...clone(r0), id: uid(), created_at: now(), updated_at: now(), updated_by: user.email };
          if (table === 'samples') r.status = r.status || 'In freezer';
          check(table, r, null); db[table].push(r); made.push(r);
        }
      } catch (e) { db[table] = snapshot; throw friendly(e); }
      made.forEach(r => logChange(table, 'insert', null, r)); save(); return clone(made);
    },
    async update(table, id, patch) {
      await delay();
      const i = db[table].findIndex(x => x.id === id); if (i < 0) throw new Error('Record not found — refresh and try again.');
      const o = db[table][i], n = { ...o, ...clone(patch), updated_at: now(), updated_by: user.email };
      try { check(table, n, id); } catch (e) { throw friendly(e); }
      db[table][i] = n; logChange(table, 'update', o, n); save(); return [clone(n)];
    },
    async remove(table, id) {
      await delay();
      const o = db[table].find(x => x.id === id); if (!o) return;
      if (table === 'units' && db.boxes.some(b => b.unit_id === id)) throw friendly(err('23503', 'fk'));
      if (table === 'boxes') {
        if (db.samples.some(s => s.box_id === id && s.status === 'In freezer')) throw new Error('Box still has samples in it.');
        db.samples.forEach(s => { if (s.box_id === id) s.box_id = null; });
      }
      db[table] = db[table].filter(x => x.id !== id); logChange(table, 'delete', o, null); save();
    },
    async activity({ code, limit = 300 } = {}) { await delay(); return clone(db.log.filter(l => !code || l.code === code).slice(0, limit)); },
    async members() { return [{ email: user.email }]; },
    async addMember() { throw new Error('Not available in demo mode.'); },
    async removeMember() { throw new Error('Not available in demo mode.'); },
    async changePassword() { throw new Error('Not available in demo mode.'); },
    async resetPassword() { throw new Error('Not available in demo mode.'); },
    onRecovery() {},
  };
}

function seedDemo() {
  const people = ['Shaun Castro', 'Sandra Owens', 'William Matthews', 'Jack Hunt']; // placeholder names (Faker)
  const units = [
    { id: 'u80', name: '-80 °C freezer', code: 'M80', shelves: 3, racks_per_shelf: 4, drawers_per_rack: 4, boxes_per_drawer: 8, sort_order: 1 },
    { id: 'u20', name: '-20 °C freezer', code: 'M20', shelves: 3, racks_per_shelf: 4, drawers_per_rack: 4, boxes_per_drawer: 8, sort_order: 2 },
    { id: 'u4', name: '4 °C fridge', code: 'F4', shelves: 3, racks_per_shelf: 4, drawers_per_rack: 4, boxes_per_drawer: 8, sort_order: 3 },
  ];
  const box = (id, code, label, owner, project, color, u, s, r, d, b) => ({ id, box_code: code, label, owner, project, color, rows: 9, cols: 9, unit_id: u, shelf: s, rack: r, drawer: d, slot: b, notes: '' });
  const boxes = [
    box('b1', 'B001', 'Demo biopsies — pre/post', people[0], 'Demo study A', 'yellow', 'u80', 1, 1, 1, 1),
    box('b2', 'B002', 'Demo C2C12 lysates', people[1], 'Demo study B', 'blue', 'u80', 1, 1, 1, 2),
    box('b3', 'B003', 'Demo plasma aliquots', people[2], 'Demo study A', 'pink', 'u80', 1, 1, 2, 1),
    box('b4', 'B004', 'Demo antibody aliquots', people[3], 'Lab stocks', 'green', 'u20', 1, 1, 1, 1),
  ];
  const samples = []; let n = 0;
  const add = (code, bid, pos, o) => samples.push({ id: 's' + (++n), sample_code: code, box_id: bid, position: pos, status: 'In freezer', date_stored: '2026-12-01', aliquot: null, volume_ul: null, notes: '', ...o });
  const L = 'ABCDEFGHI';
  for (let p = 1; p <= 6; p++) ['Pre', 'Post'].forEach((tp, j) => {
    const i = (p - 1) * 2 + j;
    add(`DA-P${String(p).padStart(2, '0')}-${tp.toUpperCase()}`, 'b1', L[Math.floor(i / 9)] + (i % 9 + 1),
      { project: 'Demo study A', subject_code: `P${String(p).padStart(2, '0')}`, timepoint: tp, sample_type: 'Muscle biopsy (snap-frozen)', stored_by: people[p % 4] });
  });
  for (let i = 0; i < 18; i++) add(`DB-LYS-${String(i + 1).padStart(3, '0')}`, 'b2', L[Math.floor(i / 9)] + (i % 9 + 1),
    { project: 'Demo study B', subject_code: `Well ${i % 6 + 1}`, timepoint: ['0 h', '1 h', '3 h'][Math.floor(i / 6)], sample_type: 'Cell lysate', volume_ul: 50, stored_by: people[1] });
  for (let i = 0; i < 24; i++) add(`DA-PL-${String(i + 1).padStart(3, '0')}`, 'b3', L[Math.floor(i / 9)] + (i % 9 + 1),
    { project: 'Demo study A', subject_code: `P${String(Math.floor(i / 4) + 1).padStart(2, '0')}`, timepoint: ['Pre', 'Post'][Math.floor(i / 2) % 2], aliquot: i % 2 + 1, sample_type: 'Plasma', volume_ul: 250, stored_by: people[2] });
  for (let i = 0; i < 7; i++) add(`AB-pS6-${i + 1}`, 'b4', 'A' + (i + 1), { project: 'Lab stocks', subject_code: '', timepoint: '', sample_type: 'Antibody / reagent aliquot', volume_ul: 20, stored_by: people[3] });
  samples[2].status = 'Used up';
  const log = [{ id: 1, at: '2026-12-01T18:00:00Z', actor: 'demo.user@ubc.ca', action: 'Added box', entity: 'box', code: 'B001', details: 'M80-S1-R1-D1-B1' }];
  return { units, boxes, samples, log };
}

// ======================================================================
// State
// ======================================================================
let API;
const S = { path: location.hash, user: null, units: [], boxes: [], samples: [], moving: null, highlight: null, lastLoad: 0, sideOpen: false };

function indexData() {
  S.units.sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0) || a.name.localeCompare(b.name));
  S.unitById = new Map(S.units.map(u => [u.id, u]));
  S.boxById = new Map(S.boxes.map(b => [b.id, b]));
  S.sampleById = new Map(S.samples.map(s => [s.id, s]));
  S.inBox = new Map();
  for (const s of S.samples) {
    if (s.status !== 'In freezer' || !s.box_id) continue;
    if (!S.inBox.has(s.box_id)) S.inBox.set(s.box_id, new Map());
    S.inBox.get(s.box_id).set(s.position, s);
  }
  S.slot = new Map();
  for (const b of S.boxes) if (b.unit_id) S.slot.set(slotKey(b.unit_id, b.shelf, b.rack, b.drawer, b.slot), b);
}
async function refresh() {
  const d = await API.loadAll();
  Object.assign(S, d); S.lastLoad = Date.now(); indexData();
}
const filled = boxId => S.inBox.get(boxId)?.size ?? 0;
function boxLoc(b) { if (!b?.unit_id) return 'not in a freezer'; const u = S.unitById.get(b.unit_id); return `${u?.code ?? '?'}-S${b.shelf}-R${b.rack}-D${b.drawer}-B${b.slot}`; }
function sampleLoc(s) { const b = S.boxById.get(s.box_id); if (!b) return '—'; return `${boxLoc(b)}-${s.position ?? '?'}`; }
function distinct(field, extra = []) {
  const set = new Set(extra.filter(Boolean));
  for (const s of S.samples) if (s[field]) set.add(s[field]);
  for (const b of S.boxes) if (b[field]) set.add(b[field]);
  return [...set].sort((a, b) => a.localeCompare(b));
}
function people() { const set = new Set(); S.samples.forEach(s => s.stored_by && set.add(s.stored_by)); S.boxes.forEach(b => b.owner && set.add(b.owner)); if (S.user?.email) set.add(S.user.email); return [...set].sort(); }
function nextBoxCode() {
  let max = 0; for (const b of S.boxes) { const m = /^B(\d+)$/i.exec(b.box_code); if (m) max = Math.max(max, +m[1]); }
  return 'B' + String(max + 1).padStart(3, '0');
}

// ======================================================================
// UI helpers
// ======================================================================
function toast(msg, isErr = false) {
  const t = document.createElement('div'); t.className = 'toast' + (isErr ? ' err' : ''); t.textContent = msg;
  $('#toasts').appendChild(t); setTimeout(() => t.remove(), isErr ? 7000 : 3500);
}
async function guard(fn) {
  try { await fn(); }
  catch (e) {
    console.error(e); toast(e.message || String(e), true);
    if (/already|duplicate|refresh/i.test(e.message || '')) { try { await refresh(); render(); } catch { /* ignore */ } }
  }
}
let panelBinder = null;
function openPanel(title, html, bind) {
  $('#panel-title').textContent = title; $('#panel-body').innerHTML = html;
  $('#panel').hidden = false; $('#scrim').hidden = false;
  panelBinder = bind || null; if (bind) bind($('#panel-body'));
  const first = $('#panel-body input:not([type=hidden]):not([type=radio]), #panel-body textarea'); if (first && window.innerWidth > 820) first.focus();
}
function closePanel() { $('#panel').hidden = true; $('#scrim').hidden = true; $('#panel-body').innerHTML = ''; panelBinder = null; }
function go(h) { S.path = h; try { if (location.hash !== h) location.hash = h; } catch { /* sandboxed */ } render(); }
function ask(msg) {
  return new Promise(res => {
    const wrap = document.createElement('div'); wrap.className = 'ask-wrap';
    wrap.innerHTML = `<div class="ask" role="dialog" aria-modal="true"><p>${esc(msg)}</p><div class="btn-row"><button class="btn primary" data-a="1">Yes</button><button class="btn" data-a="0">No</button></div></div>`;
    document.body.appendChild(wrap); $('.btn.primary', wrap).focus();
    const done = v => { wrap.remove(); document.removeEventListener('keydown', key, true); res(v); };
    const key = e => { if (e.key === 'Escape') { e.stopPropagation(); done(false); } };
    document.addEventListener('keydown', key, true);
    wrap.addEventListener('click', e => { const b = e.target.closest('[data-a]'); if (b) { e.stopPropagation(); done(b.dataset.a === '1'); } else if (e.target === wrap) done(false); });
  });
}
function datalist(id, vals) { return `<datalist id="${id}">${vals.map(v => `<option value="${esc(v)}">`).join('')}</datalist>`; }
function statusPill(s) { return `<span class="status ${s === 'In freezer' ? 'in' : ''}">${esc(s)}</span>`; }

// ======================================================================
// Rendering
// ======================================================================
function route() { return (S.path ?? location.hash).replace(/^#\/?/, '').split('/').filter(Boolean).map(decodeURIComponent); }

function renderTop() {
  $('#top').innerHTML = `
    <button class="icon-btn menu-toggle" data-act="toggle-side" aria-label="Menu">☰</button>
    <div class="brand" data-act="go" data-href="#/">Sample tracker <span>· ${esc(CFG.labName || '')}</span></div>
    ${DEMO ? '<span class="demo-tag" title="Not connected to a database: changes stay in this browser">DEMO</span>' : ''}
    <form id="search-form" role="search"><input type="search" id="q" placeholder="Search sample ID, subject, box, project…" value="${esc(route()[0] === 'search' ? route()[1] || '' : '')}"></form>
    <span class="spacer"></span>
    <button class="btn small" data-act="go" data-href="#/activity">Activity</button>
    <button class="btn small" data-act="export">Export</button>
    <button class="btn small" data-act="go" data-href="#/settings">Settings</button>
    <span class="who">${esc(S.user?.email || '')}</span>
    ${DEMO ? '<button class="btn small" data-act="reset-demo" title="Reset demo data">Reset demo</button>' : '<button class="btn small" data-act="sign-out">Sign out</button>'}`;
}

function renderSide() {
  const [v, a1, a2, a3] = route();
  let h = '<a class="side-link" data-act="go" data-href="#/">⌂ Overview</a>';
  for (const u of S.units) {
    const nb = S.boxes.filter(b => b.unit_id === u.id).length;
    h += `<div class="side-unit"><div class="u ${v === 'unit' && a1 === u.id ? 'active' : ''}" data-act="go" data-href="#/unit/${u.id}"><span>${esc(u.name)}</span><span class="muted small">${nb}</span></div>`;
    for (let s = 1; s <= u.shelves; s++) {
      h += `<div class="side-shelf"><span class="lbl">S${s}</span>`;
      for (let r = 1; r <= u.racks_per_shelf; r++) {
        const n = S.boxes.filter(b => b.unit_id === u.id && b.shelf === s && b.rack === r).length;
        const act = v === 'rack' && a1 === u.id && +a2 === s && +a3 === r;
        h += `<button class="chip-rack ${n ? 'has' : ''} ${act ? 'active' : ''}" data-act="go" data-href="#/rack/${u.id}/${s}/${r}" title="Shelf ${s}, rack ${r}: ${n} boxes">R${r}${n ? ' · ' + n : ''}</button>`;
      }
      h += '</div>';
    }
    h += '</div>';
  }
  const loose = S.boxes.filter(b => !b.unit_id);
  if (loose.length) h += `<a class="side-link" data-act="go" data-href="#/loose">Boxes not in a freezer (${loose.length})</a>`;
  $('#side').innerHTML = h;
}

function renderBanner() {
  const el = $('#moving-banner');
  if (!S.moving) { el.hidden = true; el.innerHTML = ''; return; }
  let txt;
  if (S.moving.type === 'sample') {
    const s = S.sampleById.get(S.moving.id);
    txt = `Moving <b>${esc(s?.sample_code)}</b>${S.moving.returning ? ' back into the freezer' : ''} — open any box and click an empty position.`;
  } else {
    const b = S.boxById.get(S.moving.id);
    txt = `Moving box <b>${esc(b?.box_code)}</b> — open any rack and click an empty slot.`;
  }
  el.innerHTML = `<span>${txt}</span><button class="btn small" data-act="cancel-move">Cancel</button>`;
  el.hidden = false;
}

function render() {
  renderTop(); renderSide(); renderBanner();
  document.body.classList.toggle('side-open', S.sideOpen);
  const [v, ...a] = route();
  const main = $('#main');
  try {
    if (v === 'unit') main.innerHTML = viewUnit(a[0]);
    else if (v === 'rack') main.innerHTML = viewRack(a[0], +a[1], +a[2]);
    else if (v === 'box') main.innerHTML = viewBox(a[0]);
    else if (v === 'search') main.innerHTML = viewSearch(a[0] || '');
    else if (v === 'loose') main.innerHTML = viewLoose();
    else if (v === 'activity') { main.innerHTML = '<div class="loading">Loading activity…</div>'; viewActivity(); }
    else if (v === 'settings') { main.innerHTML = viewSettings(); loadMembers(); }
    else { main.innerHTML = viewHome(); loadRecent(); }
  } catch (e) { console.error(e); main.innerHTML = `<div class="section">Something went wrong: ${esc(e.message)}</div>`; }
  if (S.highlight) {
    const el = $(`.cell[data-sid="${CSS.escape(S.highlight)}"]`);
    if (el) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    setTimeout(() => { S.highlight = null; }, 100);
  }
}

// ---------- Overview ----------
function viewHome() {
  let h = `<h1>Overview</h1>`;
  if (DEMO) h += `<div class="demo-note"><b>Demo mode.</b> This copy isn't connected to the lab database, so anything you change stays in this browser only. Click around freely — “Reset demo” puts the example data back.</div>`;
  h += '<div class="cards">';
  for (const u of S.units) {
    const boxes = S.boxes.filter(b => b.unit_id === u.id);
    const cap = u.shelves * u.racks_per_shelf * u.drawers_per_rack * u.boxes_per_drawer;
    const ns = boxes.reduce((t, b) => t + filled(b.id), 0);
    h += `<div class="card" data-act="go" data-href="#/unit/${u.id}">
      <div class="muted small">${esc(u.code)}</div><div style="font-weight:600;font-size:16px">${esc(u.name)}</div>
      <div class="big">${ns.toLocaleString()} <span class="muted small" style="font-weight:400">samples</span></div>
      <div class="muted small">${boxes.length} of ${cap} box slots used · ${u.shelves} shelves × ${u.racks_per_shelf} racks</div>
      <div class="bar"><div style="width:${cap ? Math.min(100, boxes.length / cap * 100) : 0}%"></div></div></div>`;
  }
  h += '</div>';
  h += `<div class="section"><div class="sec-title">Recent activity <a class="hint" data-act="go" data-href="#/activity" style="cursor:pointer">see all →</a></div><div id="recent" class="muted">Loading…</div></div>`;
  h += `<div class="section"><div class="sec-title">How to use</div><div class="muted" style="line-height:1.6">
    Pick a freezer on the left → a rack → a box. Click an empty <b>+</b> slot in a rack to add a box, or an empty position in a box to add samples (you can add a run of samples at once).
    Click a sample to edit it, move it, or mark it used up / discarded — rows are never lost, so the history stays. Use the search box to find anything.</div></div>`;
  return h;
}
async function loadRecent() {
  const el = $('#recent'); if (!el) return;
  try { const rows = await API.activity({ limit: 8 }); if ($('#recent')) $('#recent').innerHTML = rows.length ? activityTable(rows) : 'Nothing yet.'; }
  catch (e) { el.textContent = e.message; }
}

// ---------- Unit ----------
function viewUnit(id) {
  const u = S.unitById.get(id); if (!u) return '<div class="section">Storage unit not found.</div>';
  const boxes = S.boxes.filter(b => b.unit_id === u.id);
  const ns = boxes.reduce((t, b) => t + filled(b.id), 0);
  let h = `<div class="crumbs"><a data-act="go" data-href="#/">Overview</a> › ${esc(u.name)}</div><h1>${esc(u.name)}</h1>
    <div class="chips"><span class="chip">${esc(u.code)}</span><span class="chip">${u.shelves} shelves × ${u.racks_per_shelf} racks</span>
    <span class="chip">racks: ${u.drawers_per_rack} drawers × ${u.boxes_per_drawer} boxes</span><span class="chip">${boxes.length} boxes · ${ns} samples</span></div>
    <div class="section" style="margin-top:14px"><div class="sec-title">Racks <span class="hint">click a rack to open it</span></div>
    <div class="grid" style="grid-template-columns: 44px repeat(${u.racks_per_shelf}, minmax(110px,1fr))"><div></div>`;
  for (let r = 1; r <= u.racks_per_shelf; r++) h += `<div class="hdr">Rack ${r}</div>`;
  const cap = u.drawers_per_rack * u.boxes_per_drawer;
  for (let s = 1; s <= u.shelves; s++) {
    h += `<div class="rowhdr">S${s}</div>`;
    for (let r = 1; r <= u.racks_per_shelf; r++) {
      const bx = boxes.filter(b => b.shelf === s && b.rack === r);
      const n = bx.reduce((t, b) => t + filled(b.id), 0);
      h += `<div class="tile" data-act="go" data-href="#/rack/${u.id}/${s}/${r}"><div class="t">Shelf ${s} · Rack ${r}</div>
        <div class="muted small">${bx.length}/${cap} boxes · ${n} samples</div><div class="bar"><div style="width:${bx.length / cap * 100}%"></div></div></div>`;
    }
  }
  return h + '</div></div>';
}

// ---------- Rack ----------
function viewRack(uid, shelf, rack) {
  const u = S.unitById.get(uid);
  if (!u || !(shelf >= 1 && shelf <= u.shelves && rack >= 1 && rack <= u.racks_per_shelf)) return '<div class="section">Rack not found.</div>';
  const inRack = S.boxes.filter(b => b.unit_id === uid && b.shelf === shelf && b.rack === rack);
  const ns = inRack.reduce((t, b) => t + filled(b.id), 0);
  const prev = rack > 1 ? [shelf, rack - 1] : shelf > 1 ? [shelf - 1, u.racks_per_shelf] : null;
  const next = rack < u.racks_per_shelf ? [shelf, rack + 1] : shelf < u.shelves ? [shelf + 1, 1] : null;
  const movingBox = S.moving?.type === 'box';
  let h = `<div class="crumbs"><a data-act="go" data-href="#/">Overview</a> › <a data-act="go" data-href="#/unit/${uid}">${esc(u.name)}</a> › Shelf ${shelf} › Rack ${rack}</div>
    <h1>Shelf ${shelf} · Rack ${rack}</h1>
    <div class="chips"><span class="chip">${esc(u.name)} › shelf ${shelf}</span><span class="chip">${u.drawers_per_rack} drawers × ${u.boxes_per_drawer} boxes</span>
      <span class="chip">${inRack.length} boxes · ${ns} samples</span><span class="chip" style="font-family:monospace">${esc(u.code)}-S${shelf}-R${rack}</span></div>
    <div class="btn-row">
      <button class="btn small" ${prev ? `data-act="go" data-href="#/rack/${uid}/${prev[0]}/${prev[1]}"` : 'disabled'}>← Previous rack</button>
      <button class="btn small" ${next ? `data-act="go" data-href="#/rack/${uid}/${next[0]}/${next[1]}"` : 'disabled'}>Next rack →</button>
    </div>
    <div class="section"><div class="sec-title">Boxes in this rack <span class="hint">${movingBox ? 'click an empty slot to put the box there' : 'click a box to open it · click + to add a new box'}</span></div>
    <div class="grid rackgrid" style="--n:${u.boxes_per_drawer}"><div></div>`;
  for (let b = 1; b <= u.boxes_per_drawer; b++) h += `<div class="hdr">Place ${b}${b === 1 ? '<br><span style="font-weight:400">front</span>' : ''}</div>`;
  for (let d = 1; d <= u.drawers_per_rack; d++) {
    h += `<div class="rowhdr">D${d}</div>`;
    for (let s = 1; s <= u.boxes_per_drawer; s++) {
      const bx = S.slot.get(slotKey(uid, shelf, rack, d, s));
      if (bx) {
        const isMoving = movingBox && S.moving.id === bx.id;
        h += `<div class="boxtile ${isMoving ? 'moving' : ''} ${movingBox && !isMoving ? 'disabled' : ''}" style="--box-c:${boxColor(bx)}" data-act="open-box" data-id="${bx.id}" title="${esc(bx.label || '')}">
          <div class="code">${esc(bx.box_code)}</div><div class="lab">${esc(bx.label || bx.project || '')}</div>
          <div class="fill">${filled(bx.id)}/${bx.rows * bx.cols}${isMoving ? ' · moving' : ''}</div></div>`;
      } else {
        h += movingBox
          ? `<button class="slot target" data-act="place-box" data-unit="${uid}" data-shelf="${shelf}" data-rack="${rack}" data-drawer="${d}" data-slot="${s}">Put here</button>`
          : `<button class="slot" data-act="new-box" data-unit="${uid}" data-shelf="${shelf}" data-rack="${rack}" data-drawer="${d}" data-slot="${s}" aria-label="Add box at drawer ${d} place ${s}">+</button>`;
      }
    }
  }
  return h + '</div></div>';
}

// ---------- Box ----------
function viewBox(id) {
  const b = S.boxById.get(id); if (!b) return '<div class="section">Box not found (it may have been deleted).</div>';
  const u = S.unitById.get(b.unit_id);
  const occ = S.inBox.get(b.id) || new Map();
  const movingS = S.moving?.type === 'sample';
  let crumbs = `<a data-act="go" data-href="#/">Overview</a> › `;
  crumbs += u ? `<a data-act="go" data-href="#/unit/${u.id}">${esc(u.name)}</a> › <a data-act="go" data-href="#/rack/${u.id}/${b.shelf}/${b.rack}">Shelf ${b.shelf} · Rack ${b.rack}</a> › ` : `<a data-act="go" data-href="#/loose">Not in a freezer</a> › `;
  let h = `<div class="crumbs">${crumbs}${esc(b.box_code)}</div>
    <h1><span style="display:inline-block;width:14px;height:14px;border-radius:4px;background:${boxColor(b)};margin-right:8px"></span>${esc(b.box_code)} <span class="muted" style="font-weight:400;font-size:16px">${esc(b.label || '')}</span></h1>
    <div class="chips"><span class="chip" style="font-family:monospace">${esc(boxLoc(b))}</span>
      ${u ? `<span class="chip">${esc(u.name)} › S${b.shelf} › R${b.rack} › drawer ${b.drawer} › place ${b.slot}</span>` : ''}
      <span class="chip">${occ.size}/${b.rows * b.cols} used</span>
      ${b.owner ? `<span class="chip">Owner: ${esc(b.owner)}</span>` : ''}${b.project ? `<span class="chip">${esc(b.project)}</span>` : ''}</div>
    ${b.notes ? `<p class="muted">${esc(b.notes)}</p>` : ''}
    <div class="btn-row">
      <button class="btn" data-act="add-samples" data-box="${b.id}" ${occ.size >= b.rows * b.cols ? 'disabled' : ''}>+ Add samples</button>
      <button class="btn" data-act="edit-box" data-id="${b.id}">Edit box</button>
      <button class="btn" data-act="move-box" data-id="${b.id}">⇄ Move box</button>
      <button class="btn" data-act="box-list" data-id="${b.id}">List view</button>
      <button class="btn danger" data-act="delete-box" data-id="${b.id}">Delete box</button>
    </div>
    <div class="section"><div class="sec-title">Positions <span class="hint">${movingS ? 'click an empty position to put the sample there' : 'click an empty position to add samples starting there · click a sample to see or change it'}</span></div>
    <div class="boxgrid grid" style="--n:${b.cols}; --box-c:${boxColor(b)}"><div></div>`;
  for (let c = 1; c <= b.cols; c++) h += `<div class="hdr">${c}</div>`;
  for (let r = 0; r < b.rows; r++) {
    h += `<div class="rowhdr">${LETTERS[r]}</div>`;
    for (let c = 1; c <= b.cols; c++) {
      const pos = LETTERS[r] + c, s = occ.get(pos);
      if (s) {
        const isMoving = movingS && S.moving.id === s.id;
        const sub = [s.subject_code, s.timepoint].filter(Boolean).join(' · ') || s.sample_type || '';
        h += `<button class="cell full ${S.highlight === s.id ? 'hl' : ''} ${isMoving ? 'moving' : ''}" data-act="cell" data-box="${b.id}" data-pos="${pos}" data-sid="${s.id}"
          title="${esc(pos + ': ' + s.sample_code + (sub ? ' — ' + sub : '') + (s.sample_type ? ' — ' + s.sample_type : ''))}"><span class="sc">${esc(s.sample_code)}</span><span class="st">…${esc(s.sample_code.slice(-4))}</span><span class="sd">${esc(sub)}</span></button>`;
      } else {
        h += `<button class="cell empty ${movingS ? 'target' : ''}" data-act="cell" data-box="${b.id}" data-pos="${pos}" title="${pos} — empty">${movingS ? 'here' : pos}</button>`;
      }
    }
  }
  h += '</div></div>';
  const gone = S.samples.filter(s => s.box_id === b.id && s.status !== 'In freezer');
  if (gone.length) h += `<div class="section"><div class="sec-title">Previously in this box <span class="hint">used up, discarded, shipped or missing</span></div>${sampleTable(gone)}</div>`;
  return h;
}

// ---------- Search / lists ----------
function sampleTable(rows, max = 500) {
  if (!rows.length) return '<div class="muted">None.</div>';
  let h = `<div class="scroll"><table class="list"><thead><tr><th>Sample ID</th><th>Status</th><th>Location</th><th>Subject</th><th>Timepoint</th><th>Type</th><th>Project</th><th>Stored</th></tr></thead><tbody>`;
  for (const s of rows.slice(0, max)) h += `<tr class="click" data-act="open-sample" data-id="${s.id}"><td><b>${esc(s.sample_code)}</b></td><td>${statusPill(s.status)}</td>
    <td style="font-family:monospace">${esc(sampleLoc(s))}</td><td>${esc(s.subject_code)}</td><td>${esc(s.timepoint)}</td><td>${esc(s.sample_type)}</td><td>${esc(s.project)}</td><td>${esc(s.date_stored)}</td></tr>`;
  h += '</tbody></table></div>';
  if (rows.length > max) h += `<p class="muted small">Showing the first ${max} of ${rows.length}. Narrow your search.</p>`;
  return h;
}
function viewSearch(q) {
  const t = q.trim().toLowerCase();
  if (!t) return '<h1>Search</h1><p class="muted">Type in the search box at the top.</p>';
  const words = t.split(/\s+/);
  const hit = (...fields) => { const hay = fields.map(f => String(f ?? '').toLowerCase()).join(' '); return words.every(w => hay.includes(w)); };
  const boxes = S.boxes.filter(b => hit(b.box_code, b.label, b.owner, b.project, b.notes, boxLoc(b)));
  const samples = S.samples.filter(s => hit(s.sample_code, s.subject_code, s.timepoint, s.sample_type, s.project, s.notes, s.stored_by, s.status, S.boxById.get(s.box_id)?.box_code, sampleLoc(s)));
  samples.sort((a, b) => (a.status === 'In freezer' ? 0 : 1) - (b.status === 'In freezer' ? 0 : 1) || a.sample_code.localeCompare(b.sample_code, undefined, { numeric: true }));
  let h = `<h1>Search: “${esc(q)}”</h1><p class="muted">${samples.length} samples · ${boxes.length} boxes</p>`;
  if (boxes.length) {
    h += `<div class="section"><div class="sec-title">Boxes</div><div class="scroll"><table class="list"><thead><tr><th>Box</th><th>Label</th><th>Location</th><th>Used</th><th>Owner</th></tr></thead><tbody>`;
    for (const b of boxes) h += `<tr class="click" data-act="open-box" data-id="${b.id}"><td><b>${esc(b.box_code)}</b></td><td>${esc(b.label)}</td><td style="font-family:monospace">${esc(boxLoc(b))}</td><td>${filled(b.id)}/${b.rows * b.cols}</td><td>${esc(b.owner)}</td></tr>`;
    h += '</tbody></table></div></div>';
  }
  h += `<div class="section"><div class="sec-title">Samples <span class="hint">click a row to go to it</span></div>${sampleTable(samples)}</div>`;
  return h;
}
function viewLoose() {
  const loose = S.boxes.filter(b => !b.unit_id);
  let h = '<h1>Boxes not in a freezer</h1><div class="section"><div class="scroll"><table class="list"><thead><tr><th>Box</th><th>Label</th><th>Samples</th><th>Owner</th></tr></thead><tbody>';
  for (const b of loose) h += `<tr class="click" data-act="open-box" data-id="${b.id}"><td><b>${esc(b.box_code)}</b></td><td>${esc(b.label)}</td><td>${filled(b.id)}</td><td>${esc(b.owner)}</td></tr>`;
  return h + '</tbody></table></div></div>';
}

// ---------- Activity ----------
function activityTable(rows) {
  let h = `<div class="scroll"><table class="list"><thead><tr><th>When</th><th>Who</th><th>What</th><th>Item</th><th>Details</th></tr></thead><tbody>`;
  for (const r of rows) h += `<tr class="${r.code ? 'click' : ''}" ${r.code ? `data-act="open-code" data-code="${esc(r.code)}" data-entity="${esc(r.entity)}"` : ''}><td style="white-space:nowrap">${esc(fmtTime(r.at))}</td><td>${esc(r.actor)}</td><td>${esc(r.action)}</td><td><b>${esc(r.code)}</b></td><td class="muted">${esc(r.details)}</td></tr>`;
  return h + '</tbody></table></div>';
}
async function viewActivity() {
  try {
    const rows = await API.activity({ limit: 1000 });
    if (route()[0] !== 'activity') return;
    $('#main').innerHTML = `<h1>Activity</h1><p class="muted">Every add, move, edit and take-out is recorded automatically by the database. Newest first (last 1,000).</p>
      <div class="section"><div class="form" style="margin-bottom:10px"><input id="act-filter" placeholder="Filter (name, sample, action…)"></div><div id="act-table">${activityTable(rows)}</div></div>`;
    $('#act-filter').addEventListener('input', e => {
      const t = e.target.value.toLowerCase();
      $('#act-table').innerHTML = activityTable(rows.filter(r => [r.actor, r.action, r.code, r.details].join(' ').toLowerCase().includes(t)));
    });
  } catch (e) { $('#main').innerHTML = `<div class="section">${esc(e.message)}</div>`; }
}

// ---------- Settings ----------
function viewSettings() {
  let h = `<h1>Settings</h1><div class="section"><div class="sec-title">Freezers and fridges <span class="hint">layout sets how many shelves, racks, drawers and box places each one has</span></div>
    <div class="scroll"><table class="list"><thead><tr><th>Name</th><th>Code</th><th>Shelves</th><th>Racks / shelf</th><th>Drawers / rack</th><th>Boxes / drawer</th><th></th></tr></thead><tbody>`;
  const inp = (u, k, w, type = 'number') => `<input class="u-in" data-k="${k}" type="${type}" ${type === 'number' ? 'min="1" max="20"' : ''} value="${esc(u?.[k] ?? '')}" style="width:${w}px;padding:5px 7px;border-radius:6px;border:1px solid var(--line2);background:var(--panel2);color:var(--text)">`;
  for (const u of S.units) h += `<tr data-uid="${u.id}"><td>${inp(u, 'name', 150, 'text')}</td><td>${inp(u, 'code', 64, 'text')}</td><td>${inp(u, 'shelves', 60)}</td><td>${inp(u, 'racks_per_shelf', 60)}</td><td>${inp(u, 'drawers_per_rack', 60)}</td><td>${inp(u, 'boxes_per_drawer', 60)}</td>
    <td style="white-space:nowrap"><button class="btn small" data-act="save-unit" data-id="${u.id}">Save</button> <button class="btn small danger" data-act="delete-unit" data-id="${u.id}">Delete</button></td></tr>`;
  h += `<tr data-uid="new"><td>${inp(null, 'name', 150, 'text')}</td><td>${inp(null, 'code', 64, 'text')}</td><td>${inp({ shelves: 3 }, 'shelves', 60)}</td><td>${inp({ racks_per_shelf: 4 }, 'racks_per_shelf', 60)}</td><td>${inp({ drawers_per_rack: 4 }, 'drawers_per_rack', 60)}</td><td>${inp({ boxes_per_drawer: 8 }, 'boxes_per_drawer', 60)}</td>
    <td><button class="btn small primary" data-act="save-unit" data-id="new">Add</button></td></tr></tbody></table></div>
    <p class="muted small">The code is used in location labels, e.g. M80-S1-R2-D3-B5-C7 = unit M80, shelf 1, rack 2, drawer 3, place 5, position C7.</p></div>`;
  h += `<div class="section"><div class="sec-title">Lab members <span class="hint">only these emails can see or change anything</span></div><div id="members" class="muted">${DEMO ? 'Not used in demo mode.' : 'Loading…'}</div></div>`;
  if (!DEMO) h += `<div class="section"><div class="sec-title">Your password</div><form id="pw-form" class="form" style="max-width:340px"><label>New password<input type="password" name="pw" minlength="8" required autocomplete="new-password"></label><button class="btn primary" type="submit">Change password</button></form></div>`;
  return h;
}
async function loadMembers() {
  if (DEMO) return;
  const el = $('#members'); if (!el) return;
  try {
    const rows = await API.members();
    el.innerHTML = `<table class="list"><tbody>${rows.map(m => `<tr><td>${esc(m.email)}</td><td style="text-align:right">${m.email === S.user?.email?.toLowerCase() ? '<span class="muted small">you</span>' : `<button class="btn small danger" data-act="remove-member" data-email="${esc(m.email)}">Remove</button>`}</td></tr>`).join('')}</tbody></table>
      <form id="member-form" class="form" style="max-width:420px;margin-top:12px;grid-template-columns:1fr auto;align-items:end"><label>Add a lab member's email<input type="email" name="email" required placeholder="name@ubc.ca"></label><button class="btn primary" type="submit">Add</button></form>
      <p class="muted small">Adding an email here lets that person in once they have a login. Create their login in Supabase → Authentication → Users → Add user (see the setup guide).</p>`;
  } catch (e) { el.textContent = e.message; }
}

// ======================================================================
// Panels / forms
// ======================================================================
function boxForm(b, loc) {
  const isNew = !b;
  b = b || { box_code: nextBoxCode(), color: 'blue', rows: 9, cols: 9, owner: S.user?.email || '' };
  const size = `${b.rows}x${b.cols}`;
  const sizes = ['9x9', '10x10', '8x12'];
  const where = isNew ? (() => { const u = S.unitById.get(loc.unit); return `${u.name} › shelf ${loc.shelf} › rack ${loc.rack} › drawer ${loc.drawer} › place ${loc.slot}`; })() : boxLoc(b);
  return `<form id="box-form" class="form">
    <div class="note">Location: <b>${esc(where)}</b></div>
    <div class="two"><label>Box ID (write it on the box)<input name="box_code" required value="${esc(b.box_code)}"></label>
      <label>Size<select name="size">${sizes.map(s => `<option value="${s}" ${s === size ? 'selected' : ''}>${s.replace('x', ' × ')}</option>`).join('')}${sizes.includes(size) ? '' : `<option value="${size}" selected>${size.replace('x', ' × ')}</option>`}</select></label></div>
    <label>Label / description<input name="label" value="${esc(b.label)}" placeholder="e.g. Study A biopsies, P01–P12"></label>
    <div class="two"><label>Owner<input name="owner" list="dl-people" value="${esc(b.owner)}"></label><label>Project<input name="project" list="dl-proj" value="${esc(b.project)}"></label></div>
    <label>Label colour<div class="swatches">${Object.keys(COLORS).map(c => `<label><input type="radio" name="color" value="${c}" ${b.color === c ? 'checked' : ''}><span style="background:var(${COLORS[c]})" title="${c}"></span></label>`).join('')}</div></label>
    <label>Notes<input name="notes" value="${esc(b.notes)}"></label>
    <div class="btn-row"><button class="btn primary" type="submit">${isNew ? 'Add box' : 'Save'}</button><button class="btn" type="button" data-act="close-panel">Cancel</button></div>
    ${datalist('dl-people', people())}${datalist('dl-proj', distinct('project'))}</form>`;
}
function openBoxForm(id, loc) {
  const b = id ? S.boxById.get(id) : null;
  openPanel(b ? `Edit box ${b.box_code}` : 'New box', boxForm(b, loc), body => {
    $('#box-form', body).addEventListener('submit', ev => {
      ev.preventDefault();
      guard(async () => {
        const f = new FormData(ev.target);
        const [rows, cols] = f.get('size').split('x').map(Number);
        const row = { box_code: f.get('box_code').trim(), label: nullIfEmpty(f.get('label')), owner: nullIfEmpty(f.get('owner')), project: nullIfEmpty(f.get('project')),
          color: f.get('color') || 'blue', rows, cols, notes: nullIfEmpty(f.get('notes')) };
        if (!row.box_code) throw new Error('Box ID is required.');
        if (b) {
          const occ = S.inBox.get(b.id) || new Map();
          const bad = [...occ.keys()].filter(p => !positions({ rows, cols }).includes(p));
          if (bad.length) throw new Error(`Can't shrink the box: samples are in ${bad.slice(0, 5).join(', ')}${bad.length > 5 ? '…' : ''}.`);
          await API.update('boxes', b.id, row); await refresh(); closePanel(); render(); toast('Box saved.');
        } else {
          Object.assign(row, { unit_id: loc.unit, shelf: loc.shelf, rack: loc.rack, drawer: loc.drawer, slot: loc.slot });
          const [made] = await API.insert('boxes', row); await refresh(); closePanel(); go('#/box/' + made.id); toast(`Box ${row.box_code} added.`);
        }
      });
    });
  });
}

function addSamplesForm(box, startPos) {
  const occ = S.inBox.get(box.id) || new Map();
  const all = positions(box);
  const start = startPos || all.find(p => !occ.has(p)) || 'A1';
  const last = S.samples.filter(s => s.box_id === box.id).sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''))[0];
  return `<form id="add-form" class="form">
    <div class="note">Box <b>${esc(box.box_code)}</b> · starting at <b>${esc(start)}</b>, filling empty positions left to right, then down.</div>
    <input type="hidden" name="start" value="${esc(start)}">
    <label>Sample IDs — one per line (each ID must be unique; it's what goes on the tube)
      <textarea name="ids" required placeholder="e.g.\nSTUDY-P01-PRE\nSTUDY-P01-POST"></textarea></label>
    <fieldset><legend>…or generate a numbered run</legend><div class="three">
      <label>Prefix<input name="g_prefix" placeholder="LYS-"></label><label>First number<input name="g_start" value="001"></label><label>How many<input name="g_count" type="number" min="1" max="${all.length}" value="9"></label></div>
      <button class="btn small" type="button" data-gen style="margin-top:8px">Fill in IDs</button></fieldset>
    <div class="preview" id="add-preview">Enter at least one ID.</div>
    <div class="two"><label>Project<input name="project" list="dl-proj" value="${esc(last?.project ?? box.project ?? '')}"></label><label>Sample type<input name="sample_type" list="dl-types" value="${esc(last?.sample_type ?? '')}"></label></div>
    <div class="two"><label>Participant / subject code<input name="subject_code" placeholder="coded ID only"></label><label>Timepoint / condition<input name="timepoint" list="dl-tp"></label></div>
    <div class="three"><label>Aliquot #<input name="aliquot" type="number" min="1"></label><label>Volume (µL)<input name="volume_ul" type="number" min="0" step="any"></label><label>Date stored<input name="date_stored" type="date" value="${today()}"></label></div>
    <label class="check"><input type="checkbox" name="number_aliquots"> Number aliquots 1, 2, 3… down the list</label>
    <label>Stored by<input name="stored_by" list="dl-people" value="${esc(S.user?.email || '')}"></label>
    <label>Notes<input name="notes"></label>
    <div class="btn-row"><button class="btn primary" type="submit">Add samples</button><button class="btn" type="button" data-act="close-panel">Cancel</button></div>
    ${datalist('dl-proj', distinct('project'))}${datalist('dl-types', distinct('sample_type', SAMPLE_TYPES))}${datalist('dl-tp', distinct('timepoint'))}${datalist('dl-people', people())}</form>`;
}
function openAddSamples(boxId, startPos) {
  const box = S.boxById.get(boxId); if (!box) return;
  openPanel('Add samples', addSamplesForm(box, startPos), body => {
    const form = $('#add-form', body);
    const plan = () => {
      const occ = S.inBox.get(box.id) || new Map();
      const all = positions(box); const i = all.indexOf(form.start.value);
      const free = all.slice(Math.max(0, i)).filter(p => !occ.has(p));
      const ids = form.ids.value.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
      const problems = [];
      const dup = ids.filter((x, k) => ids.indexOf(x) !== k); if (dup.length) problems.push('Repeated in your list: ' + [...new Set(dup)].slice(0, 5).join(', '));
      const existing = new Set(S.samples.map(s => s.sample_code.toLowerCase()));
      const ex = ids.filter(x => existing.has(x.toLowerCase())); if (ex.length) problems.push('Already in the tracker: ' + ex.slice(0, 5).join(', ') + (ex.length > 5 ? '…' : ''));
      if (ids.length > free.length) problems.push(`${ids.length} IDs but only ${free.length} empty positions from ${form.start.value} onward.`);
      return { ids, pos: free.slice(0, ids.length), problems };
    };
    const show = () => {
      const p = plan(), el = $('#add-preview', body);
      if (!p.ids.length) { el.className = 'preview'; el.textContent = 'Enter at least one ID.'; return; }
      el.className = 'preview' + (p.problems.length ? ' err' : '');
      el.textContent = p.problems.length ? p.problems.join(' · ') : `${p.ids.length} sample${p.ids.length > 1 ? 's' : ''} → ${p.pos[0]}${p.pos.length > 1 ? ' … ' + p.pos[p.pos.length - 1] : ''}`;
    };
    form.ids.addEventListener('input', show);
    $('[data-gen]', body).addEventListener('click', () => {
      const pre = form.g_prefix.value, st = form.g_start.value.trim() || '1', n = Math.max(1, parseInt(form.g_count.value, 10) || 1);
      const start = parseInt(st, 10); if (!Number.isFinite(start)) { toast('First number must be a number.', true); return; }
      const width = /^0\d/.test(st) ? st.length : 0;
      form.ids.value = Array.from({ length: n }, (_, k) => pre + String(start + k).padStart(width, '0')).join('\n'); show();
    });
    form.addEventListener('submit', ev => {
      ev.preventDefault();
      guard(async () => {
        const p = plan(); if (!p.ids.length) throw new Error('Enter at least one sample ID.');
        if (p.problems.length) throw new Error(p.problems.join(' · '));
        const f = new FormData(form); const numbered = !!f.get('number_aliquots');
        const rows = p.ids.map((id, k) => ({
          sample_code: id, box_id: box.id, position: p.pos[k], status: 'In freezer',
          project: nullIfEmpty(f.get('project')), sample_type: nullIfEmpty(f.get('sample_type')), subject_code: nullIfEmpty(f.get('subject_code')),
          timepoint: nullIfEmpty(f.get('timepoint')), aliquot: numbered ? k + 1 : numOrNull(f.get('aliquot')), volume_ul: numOrNull(f.get('volume_ul')),
          date_stored: nullIfEmpty(f.get('date_stored')), stored_by: nullIfEmpty(f.get('stored_by')), notes: nullIfEmpty(f.get('notes')),
        }));
        await API.insert('samples', rows); await refresh(); closePanel(); render();
        toast(`Added ${rows.length} sample${rows.length > 1 ? 's' : ''} to ${box.box_code}.`);
      });
    });
  });
}

function openSample(id) {
  const s = S.sampleById.get(id); if (!s) return;
  const b = S.boxById.get(s.box_id);
  const inF = s.status === 'In freezer';
  openPanel(s.sample_code, `
    <div class="loc">${esc(sampleLoc(s))}</div>
    <dl class="kv"><dt>Status</dt><dd>${statusPill(s.status)}</dd>
      <dt>Box</dt><dd>${b ? `<a href="#/box/${b.id}" data-act="go-box" data-id="${b.id}" data-sid="${s.id}">${esc(b.box_code)}</a> ${esc(b.label || '')}` : '—'}</dd>
      <dt>Position</dt><dd>${esc(s.position)}</dd><dt>Project</dt><dd>${esc(s.project)}</dd><dt>Participant / subject</dt><dd>${esc(s.subject_code)}</dd>
      <dt>Timepoint</dt><dd>${esc(s.timepoint)}</dd><dt>Sample type</dt><dd>${esc(s.sample_type)}</dd><dt>Aliquot #</dt><dd>${esc(s.aliquot)}</dd>
      <dt>Volume (µL)</dt><dd>${esc(s.volume_ul)}</dd><dt>Date stored</dt><dd>${esc(s.date_stored)}</dd><dt>Stored by</dt><dd>${esc(s.stored_by)}</dd>
      <dt>Notes</dt><dd>${esc(s.notes)}</dd><dt>Last changed</dt><dd>${esc(fmtTime(s.updated_at))} ${s.updated_by ? 'by ' + esc(s.updated_by) : ''}</dd></dl>
    <div class="btn-row">
      <button class="btn" data-act="edit-sample" data-id="${s.id}">Edit details</button>
      ${inF ? `<button class="btn" data-act="move-sample" data-id="${s.id}">⇄ Move</button>` : `<button class="btn" data-act="return-sample" data-id="${s.id}">Put back in freezer</button>`}
    </div>
    ${inF ? `<h3>Take out</h3><div class="btn-row">${STATUSES.slice(1).map(st => `<button class="btn small" data-act="set-status" data-id="${s.id}" data-status="${esc(st)}">${esc(st)}</button>`).join('')}</div>` : ''}
    <h3>History</h3><div id="sample-hist" class="muted">Loading…</div>
    <h3>Mistake?</h3><button class="btn small danger" data-act="delete-sample" data-id="${s.id}">Delete this record</button>
    <p class="muted small">Only for entries made by mistake. For real samples, use “Take out” so the history is kept.</p>`,
  async () => {
    try { const rows = await API.activity({ code: s.sample_code, limit: 50 }); const el = $('#sample-hist'); if (el) el.innerHTML = rows.length ? activityTable(rows) : 'No history yet.'; }
    catch (e) { const el = $('#sample-hist'); if (el) el.textContent = e.message; }
  });
}
function openEditSample(id) {
  const s = S.sampleById.get(id); if (!s) return;
  openPanel(`Edit ${s.sample_code}`, `<form id="es-form" class="form">
    <label>Sample ID<input name="sample_code" required value="${esc(s.sample_code)}"></label>
    <div class="two"><label>Project<input name="project" list="dl-proj" value="${esc(s.project)}"></label><label>Sample type<input name="sample_type" list="dl-types" value="${esc(s.sample_type)}"></label></div>
    <div class="two"><label>Participant / subject code<input name="subject_code" value="${esc(s.subject_code)}"></label><label>Timepoint / condition<input name="timepoint" list="dl-tp" value="${esc(s.timepoint)}"></label></div>
    <div class="three"><label>Aliquot #<input name="aliquot" type="number" min="1" value="${esc(s.aliquot)}"></label><label>Volume (µL)<input name="volume_ul" type="number" min="0" step="any" value="${esc(s.volume_ul)}"></label><label>Date stored<input name="date_stored" type="date" value="${esc(s.date_stored)}"></label></div>
    <label>Stored by<input name="stored_by" list="dl-people" value="${esc(s.stored_by)}"></label>
    <label>Notes<input name="notes" value="${esc(s.notes)}"></label>
    <div class="btn-row"><button class="btn primary" type="submit">Save</button><button class="btn" type="button" data-act="open-sample" data-id="${s.id}">Cancel</button></div>
    ${datalist('dl-proj', distinct('project'))}${datalist('dl-types', distinct('sample_type', SAMPLE_TYPES))}${datalist('dl-tp', distinct('timepoint'))}${datalist('dl-people', people())}</form>`, body => {
    $('#es-form', body).addEventListener('submit', ev => {
      ev.preventDefault();
      guard(async () => {
        const f = new FormData(ev.target);
        const patch = { sample_code: f.get('sample_code').trim(), project: nullIfEmpty(f.get('project')), sample_type: nullIfEmpty(f.get('sample_type')),
          subject_code: nullIfEmpty(f.get('subject_code')), timepoint: nullIfEmpty(f.get('timepoint')), aliquot: numOrNull(f.get('aliquot')),
          volume_ul: numOrNull(f.get('volume_ul')), date_stored: nullIfEmpty(f.get('date_stored')), stored_by: nullIfEmpty(f.get('stored_by')), notes: nullIfEmpty(f.get('notes')) };
        if (!patch.sample_code) throw new Error('Sample ID is required.');
        await API.update('samples', s.id, patch); await refresh(); render(); openSample(s.id); toast('Saved.');
      });
    });
  });
}

// ======================================================================
// Actions
// ======================================================================
const ACTIONS = {
  'go': el => { S.sideOpen = false; closePanel(); go(el.dataset.href); },
  'toggle-side': () => { S.sideOpen = !S.sideOpen; document.body.classList.toggle('side-open', S.sideOpen); },
  'close-panel': () => closePanel(),
  'open-box': el => {
    if (S.moving?.type === 'box') { if (el.dataset.id !== S.moving.id) toast('That slot is taken — pick an empty one.', true); return; }
    closePanel(); go('#/box/' + el.dataset.id);
  },
  'go-box': (el, ev) => { ev.preventDefault(); S.highlight = el.dataset.sid; closePanel(); go('#/box/' + el.dataset.id); },
  'new-box': el => openBoxForm(null, { unit: el.dataset.unit, shelf: +el.dataset.shelf, rack: +el.dataset.rack, drawer: +el.dataset.drawer, slot: +el.dataset.slot }),
  'edit-box': el => openBoxForm(el.dataset.id),
  'box-list': el => {
    const b = S.boxById.get(el.dataset.id);
    const rows = [...(S.inBox.get(b.id) || new Map()).values()].sort((x, y) => positions(b).indexOf(x.position) - positions(b).indexOf(y.position));
    openPanel(`${b.box_code} — list`, sampleTable(rows));
  },
  'move-box': el => { S.moving = { type: 'box', id: el.dataset.id }; const b = S.boxById.get(el.dataset.id); render(); toast('Pick an empty slot in any rack.'); if (b.unit_id) go(`#/rack/${b.unit_id}/${b.shelf}/${b.rack}`); },
  'place-box': el => guard(async () => {
    const b = S.boxById.get(S.moving.id); const d = el.dataset;
    const u = S.unitById.get(d.unit);
    if (!await ask(`Move box ${b.box_code} to ${u.name}, shelf ${d.shelf}, rack ${d.rack}, drawer ${d.drawer}, place ${d.slot}?`)) return;
    await API.update('boxes', b.id, { unit_id: d.unit, shelf: +d.shelf, rack: +d.rack, drawer: +d.drawer, slot: +d.slot });
    S.moving = null; await refresh(); render(); toast(`Box ${b.box_code} moved.`);
  }),
  'delete-box': el => guard(async () => {
    const b = S.boxById.get(el.dataset.id);
    if (filled(b.id)) throw new Error(`Box ${b.box_code} still has ${filled(b.id)} samples in it. Move or take them out first.`);
    if (!await ask(`Delete box ${b.box_code}? This can't be undone (the activity log keeps a record).`)) return;
    const back = b.unit_id ? `#/rack/${b.unit_id}/${b.shelf}/${b.rack}` : '#/';
    await API.remove('boxes', b.id); await refresh(); go(back); toast('Box deleted.');
  }),
  'add-samples': el => openAddSamples(el.dataset.box),
  'cell': el => {
    const { box, pos, sid } = el.dataset;
    if (S.moving?.type === 'sample') {
      if (sid) { if (sid !== S.moving.id) toast('That position is taken — pick an empty one.', true); return; }
      return guard(async () => {
        const s = S.sampleById.get(S.moving.id), b = S.boxById.get(box);
        const patch = { box_id: box, position: pos }; if (S.moving.returning) patch.status = 'In freezer';
        await API.update('samples', s.id, patch);
        S.moving = null; S.highlight = s.id; await refresh(); render(); toast(`${s.sample_code} → ${b.box_code} ${pos}`);
      });
    }
    if (sid) openSample(sid); else openAddSamples(box, pos);
  },
  'open-sample': el => {
    const s = S.sampleById.get(el.dataset.id);
    if (s && s.status === 'In freezer' && s.box_id && route()[1] !== s.box_id) { S.highlight = s.id; go('#/box/' + s.box_id); }
    openSample(el.dataset.id);
  },
  'open-code': el => {
    const code = el.dataset.code;
    if (el.dataset.entity === 'box') { const b = S.boxes.find(x => x.box_code === code); if (b) go('#/box/' + b.id); else toast('That box no longer exists.', true); }
    else { const s = S.samples.find(x => x.sample_code === code); if (s) openSample(s.id); else toast('That sample record no longer exists (it may have been renamed or deleted).', true); }
  },
  'edit-sample': el => openEditSample(el.dataset.id),
  'move-sample': el => { S.moving = { type: 'sample', id: el.dataset.id }; closePanel(); render(); },
  'return-sample': el => guard(async () => {
    const s = S.sampleById.get(el.dataset.id); const b = S.boxById.get(s.box_id);
    const free = b && s.position && !(S.inBox.get(b.id)?.has(s.position));
    if (free && await ask(`Put ${s.sample_code} back in ${b.box_code} ${s.position}? (Choose No to pick a different spot.)`)) {
      await API.update('samples', s.id, { status: 'In freezer' }); await refresh(); closePanel(); S.highlight = s.id; go('#/box/' + b.id); toast('Back in the freezer.'); return;
    }
    S.moving = { type: 'sample', id: s.id, returning: true }; closePanel(); render(); if (b) go('#/box/' + b.id);
  }),
  'set-status': el => guard(async () => {
    const s = S.sampleById.get(el.dataset.id), st = el.dataset.status;
    if (!await ask(`Mark ${s.sample_code} as “${st}”? Its position will be freed.`)) return;
    await API.update('samples', s.id, { status: st }); await refresh(); closePanel(); render(); toast(`${s.sample_code}: ${st}`);
  }),
  'delete-sample': el => guard(async () => {
    const s = S.sampleById.get(el.dataset.id);
    if (!await ask(`Permanently delete the record for ${s.sample_code}? Use this only for entries made by mistake.`)) return;
    await API.remove('samples', s.id); await refresh(); closePanel(); render(); toast('Record deleted.');
  }),
  'cancel-move': () => { S.moving = null; render(); },
  'export': () => guard(exportXlsx),
  'sign-out': () => guard(async () => { await API.signOut(); location.hash = ''; location.reload(); }),
  'reset-demo': () => guard(async () => { if (await ask('Reset the demo data?')) API.signOut(); }),
  'save-unit': el => guard(async () => {
    const tr = el.closest('tr'); const v = {}; $$('.u-in', tr).forEach(i => { v[i.dataset.k] = i.type === 'number' ? parseInt(i.value, 10) : i.value.trim(); });
    if (!v.name || !v.code) throw new Error('Name and code are required.');
    for (const k of ['shelves', 'racks_per_shelf', 'drawers_per_rack', 'boxes_per_drawer']) if (!(v[k] >= 1 && v[k] <= 20)) throw new Error('Layout numbers must be 1–20.');
    if (el.dataset.id === 'new') { v.sort_order = S.units.length + 1; await API.insert('units', v); }
    else {
      const out = S.boxes.filter(b => b.unit_id === el.dataset.id && (b.shelf > v.shelves || b.rack > v.racks_per_shelf || b.drawer > v.drawers_per_rack || b.slot > v.boxes_per_drawer));
      if (out.length) throw new Error(`Can't shrink the layout: box${out.length > 1 ? 'es' : ''} ${out.slice(0, 5).map(b => b.box_code).join(', ')} would be outside it. Move them first.`);
      await API.update('units', el.dataset.id, v);
    }
    await refresh(); render(); toast('Saved.');
  }),
  'delete-unit': el => guard(async () => {
    const u = S.unitById.get(el.dataset.id);
    if (S.boxes.some(b => b.unit_id === u.id)) throw new Error(`${u.name} still has boxes in it.`);
    if (!await ask(`Delete ${u.name}?`)) return;
    await API.remove('units', u.id); await refresh(); render(); toast('Deleted.');
  }),
  'remove-member': el => guard(async () => {
    if (!await ask(`Remove ${el.dataset.email} from the lab members list?`)) return;
    await API.removeMember(el.dataset.email); loadMembers(); toast('Removed.');
  }),
};

document.addEventListener('click', ev => {
  const el = ev.target.closest('[data-act]'); if (!el) return;
  const fn = ACTIONS[el.dataset.act]; if (!fn) return;
  if (el.tagName === 'A') ev.preventDefault();
  fn(el, ev);
});
document.addEventListener('submit', ev => {
  if (ev.target.id === 'search-form') { ev.preventDefault(); const q = $('#q').value.trim(); S.sideOpen = false; closePanel(); go(q ? '#/search/' + encodeURIComponent(q) : '#/'); }
  if (ev.target.id === 'member-form') { ev.preventDefault(); guard(async () => { await API.addMember(new FormData(ev.target).get('email')); loadMembers(); toast('Added.'); }); }
  if (ev.target.id === 'pw-form') { ev.preventDefault(); guard(async () => { await API.changePassword(new FormData(ev.target).get('pw')); ev.target.reset(); toast('Password changed.'); }); }
});
document.addEventListener('keydown', ev => {
  if (ev.key === 'Escape') { if (!$('#panel').hidden) closePanel(); else if (S.moving) { S.moving = null; render(); } }
});
$('#scrim').addEventListener('click', closePanel);

// ======================================================================
// Export
// ======================================================================
function loadScript(src) { return new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = () => rej(new Error('Could not load ' + src)); document.head.appendChild(s); }); }
async function exportXlsx() {
  toast('Preparing export…');
  const samples = S.samples.map(s => ({ 'Sample ID': s.sample_code, Status: s.status, Location: sampleLoc(s), Box: S.boxById.get(s.box_id)?.box_code ?? '', Position: s.position ?? '',
    Project: s.project ?? '', 'Participant / subject': s.subject_code ?? '', 'Timepoint / condition': s.timepoint ?? '', 'Sample type': s.sample_type ?? '', 'Aliquot #': s.aliquot ?? '',
    'Volume (µL)': s.volume_ul ?? '', 'Date stored': s.date_stored ?? '', 'Stored by': s.stored_by ?? '', Notes: s.notes ?? '', 'Last changed': s.updated_at ?? '', 'Changed by': s.updated_by ?? '' }));
  const boxes = S.boxes.map(b => ({ 'Box ID': b.box_code, Label: b.label ?? '', Location: boxLoc(b), 'Storage unit': S.unitById.get(b.unit_id)?.name ?? '', Shelf: b.shelf ?? '', Rack: b.rack ?? '',
    Drawer: b.drawer ?? '', Place: b.slot ?? '', Size: `${b.rows}x${b.cols}`, 'Samples in box': filled(b.id), Owner: b.owner ?? '', Project: b.project ?? '', Notes: b.notes ?? '' }));
  const log = (await API.activity({ limit: 20000 })).map(r => ({ When: r.at, Who: r.actor, Action: r.action, Item: r.code, Details: r.details }));
  const name = `sample-tracker-${today()}`;
  try {
    if (!window.XLSX) await loadScript('https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js');
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(samples), 'Samples');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(boxes), 'Boxes');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(log), 'Activity');
    XLSX.writeFile(wb, name + '.xlsx');
  } catch (e) {
    console.warn(e);
    const cols = Object.keys(samples[0] || { 'Sample ID': '' });
    const csv = [cols.join(',')].concat(samples.map(r => cols.map(c => `"${String(r[c]).replace(/"/g, '""')}"`).join(','))).join('\n');
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv' })); a.download = name + '-samples.csv'; a.click();
    toast('Excel export unavailable here, so a CSV of samples was downloaded instead.');
  }
}

// ======================================================================
// Sign-in and start-up
// ======================================================================
function showLogin(msg = '') {
  $('#top').innerHTML = `<div class="brand">Sample tracker <span>· ${esc(CFG.labName || '')}</span></div>`;
  $('#side').style.display = 'none';
  $('#main').innerHTML = `<div class="login"><h1>Sign in</h1>${msg ? `<p class="muted">${esc(msg)}</p>` : ''}
    <form id="login-form" class="form"><label>Email<input type="email" name="email" required autocomplete="username"></label>
    <label>Password<input type="password" name="password" required autocomplete="current-password"></label>
    <button class="btn primary" type="submit">Sign in</button>
    <button class="btn small" type="button" id="forgot">Forgot password?</button></form></div>`;
  $('#login-form').addEventListener('submit', ev => {
    ev.preventDefault();
    guard(async () => { const f = new FormData(ev.target); S.user = await API.signIn(f.get('email'), f.get('password')); $('#side').style.display = ''; await afterLogin(); });
  });
  $('#forgot').addEventListener('click', () => guard(async () => {
    const email = $('#login-form').email.value; if (!email) throw new Error('Type your email first.');
    await API.resetPassword(email); toast('If that email has an account, a reset link is on its way.');
  }));
}
function showSetPassword() {
  $('#main').innerHTML = `<div class="login"><h1>Set a new password</h1><form id="newpw" class="form"><label>New password<input type="password" name="pw" minlength="8" required autocomplete="new-password"></label><button class="btn primary">Save</button></form></div>`;
  $('#newpw').addEventListener('submit', ev => { ev.preventDefault(); guard(async () => { await API.changePassword(new FormData(ev.target).get('pw')); toast('Password set.'); location.hash = ''; location.reload(); }); });
}
async function afterLogin() {
  if (!(await API.isMember())) {
    $('#main').innerHTML = `<div class="login"><h1>Not on the list</h1><p>You're signed in as <b>${esc(S.user?.email)}</b>, but that email isn't on this lab's members list. Ask a lab member to add it under Settings.</p><button class="btn" data-act="sign-out">Sign out</button></div>`;
    return;
  }
  await refresh(); render();
}
async function boot() {
  try {
    API = DEMO ? makeDemo() : await makeSupabase();
  } catch (e) {
    $('#main').innerHTML = `<div class="section">Couldn't load the database library (${esc(e.message)}). Check your internet connection and reload.</div>`; return;
  }
  API.onRecovery(showSetPassword);
  window.addEventListener('hashchange', () => { if (S.user && !location.hash.includes('access_token') && location.hash !== S.path) { S.path = location.hash; render(); } });
  S.user = await API.session();
  if (!S.user) return showLogin();
  if (/type=recovery/.test(location.hash)) return showSetPassword();
  try { await afterLogin(); } catch (e) { $('#main').innerHTML = `<div class="section">${esc(e.message)}</div>`; }
  // keep views fresh when several people use it
  const maybeRefresh = async () => { if (document.hidden || !S.user || Date.now() - S.lastLoad < 30000 || !$('#panel').hidden) return; try { await refresh(); render(); } catch { /* offline */ } };
  window.addEventListener('focus', maybeRefresh);
  setInterval(maybeRefresh, 60000);
}
boot();
