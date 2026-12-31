// Lab sample tracker — static web app (GitHub Pages) + Supabase database.
// No build step: plain ES module. Demo mode runs entirely in the browser.

const CFG = window.TRACKER_CONFIG || {};
const DEMO = !CFG.supabaseUrl || !CFG.supabaseAnonKey;
const STATUSES = ['In freezer', 'Used up', 'Discarded', 'Shipped / transferred', 'Missing'];
const COLORS = { yellow: '--c-yellow', blue: '--c-blue', green: '--c-green', pink: '--c-pink', orange: '--c-orange', white: '--c-white' };
const KINDS = ['Antibody', 'Chemical', 'Stock / buffer', 'Media / supplement', 'Kit', 'Other'];
const STOCK = ['In stock', 'Running low', 'Ordered', 'Finished'];
const MYCO = ['Not tested', 'Negative', 'Positive'];
const LOW_VIALS = 2; // a batch with this many vials or fewer is flagged "Low"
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
    if (/reagent_code/.test(m)) return new Error('That reagent ID is already used. The list has been refreshed, so try again.');
    if (/batch_code/.test(m)) return new Error('A cell batch with that ID already exists.');
    if (/storage_places/.test(m)) return new Error('That location is already on the list (capitals, spaces and punctuation are ignored).');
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
      // null = the table isn't there yet (update-2 script not run); the rest of the app keeps working
      const optional = async (table, order) => {
        const { error } = await sb.from(table).select('id').limit(1);
        if (error && ['PGRST205', '42P01'].includes(error.code)) return null;
        return all(table, order);
      };
      const [units, boxes, samples, reagents, batches, places] = await Promise.all([all('units', 'sort_order'), all('boxes', 'box_code'), all('samples', 'sample_code'),
        optional('reagents', 'reagent_code'), optional('cell_batches', 'batch_code'), optional('storage_places', 'name')]);
      const probe = reagents ? (await sb.from('reagents').select(NEW_FIELDS.join(',')).limit(1)).error : null;
      return { units, boxes, samples, reagents: reagents || [], cell_batches: batches || [], storage_places: places || [], needsUpdate4: !places, needsUpdate: !reagents || !batches, needsUpdate3: probe?.code === '42703' };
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
  const KEY = 'sample-tracker-demo-v6';
  const user = { email: 'demo.user@ubc.ca' };
  let db = null;
  try { db = JSON.parse(localStorage.getItem(KEY)); } catch { /* storage unavailable */ }
  if (!db) db = seedDemo();
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(db)); } catch { /* ignore */ } };
  const uid = () => (crypto.randomUUID ? crypto.randomUUID() : 'id' + Math.random().toString(36).slice(2) + Date.now());
  const clone = o => JSON.parse(JSON.stringify(o));
  const now = () => new Date().toISOString();
  const err = (code, message) => { const e = new Error(message); e.code = code; return e; };
  const boxLoc = b => b.unit_id ? locCode(db.units.find(u => u.id === b.unit_id), b) : 'not in a freezer';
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
    if (table === 'reagents' && others.some(x => x.reagent_code === r.reagent_code)) throw err('23505', 'duplicate key reagent_code');
    if (table === 'cell_batches' && others.some(x => x.batch_code === r.batch_code)) throw err('23505', 'duplicate key batch_code');
    if (table === 'storage_places' && others.some(x => placeKey(x.name) === placeKey(r.name))) throw err('23505', 'duplicate key storage_places_one_name');
    if (table === 'samples') {
      if (others.some(x => x.sample_code === r.sample_code)) throw err('23505', 'duplicate key sample_code');
      if (r.status === 'In freezer' && others.some(x => x.status === 'In freezer' && x.box_id === r.box_id && x.position === r.position))
        throw err('23505', 'duplicate key samples_one_per_position');
    }
  }
  function logChange(table, op, o, n) {
    if (table === 'reagents' || table === 'cell_batches') {
      const ent = table === 'reagents' ? 'reagent' : 'cell batch', x = n || o;
      const code = x.reagent_code || x.batch_code, label = x.name || x.cell_line;
      if (op !== 'update') return log(`${op === 'insert' ? 'Added' : 'Deleted'} ${ent}`, ent, code, label);
      const ch = Object.keys(n).filter(k => !['updated_at', 'updated_by'].includes(k) && (o[k] ?? null) !== (n[k] ?? null))
        .map(k => `${k.replace(/_/g, ' ')}: ${o[k] ?? '(blank)'} → ${n[k] ?? '(blank)'}`);
      if (ch.length) log(`Edited ${ent}`, ent, code, `${label} · ${ch.join('; ')}`);
      return;
    }
    if (table === 'storage_places') {
      if (op === 'update' && o.name !== n.name) db.reagents.forEach(x => { if (x.location === o.name) x.location = n.name; });
      if (op !== 'update' || o.name !== n.name) log({ insert: 'Added', update: 'Renamed', delete: 'Deleted' }[op] + ' location', 'location', null, op === 'update' ? `${o.name} → ${n.name}` : (n || o).name);
      return;
    }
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
    async loadAll() { await delay(); return clone({ units: db.units, boxes: db.boxes, samples: db.samples, reagents: db.reagents, cell_batches: db.cell_batches, storage_places: db.storage_places, needsUpdate4: false, needsUpdate: false, needsUpdate3: false }); },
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
      if (table === 'cell_batches' && db.samples.some(x => x.cell_batch_id === id)) throw friendly(err('23503', 'fk'));
      if (table === 'storage_places' && db.reagents.some(x => x.location === o.name && x.status !== 'Finished')) throw new Error(`Reagents are still kept in "${o.name}". Move them first.`);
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
    { id: 'u20', name: '-20 °C freezer', code: 'M20', shelves: 3, racks_per_shelf: 1, drawers_per_rack: 1, boxes_per_drawer: 8, sort_order: 2 },
    { id: 'u4', name: '4 °C fridge', code: 'F4', shelves: 4, racks_per_shelf: 1, drawers_per_rack: 1, boxes_per_drawer: 8, sort_order: 3 },
    { id: 'udw', name: 'Cell dewar', code: 'DW', shelves: 1, racks_per_shelf: 4, drawers_per_rack: 10, boxes_per_drawer: 1, sort_order: 10, kind: 'dewar' },
  ];
  const box = (id, code, label, owner, project, color, u, s, r, d, b) => ({ id, box_code: code, label, owner, project, color, rows: 9, cols: 9, unit_id: u, shelf: s, rack: r, drawer: d, slot: b, notes: '' });
  const boxes = [
    box('b1', 'B001', 'Demo biopsies — pre/post', people[0], 'Demo study A', 'yellow', 'u80', 1, 1, 1, 1),
    box('b2', 'B002', 'Demo C2C12 lysates', people[1], 'Demo study B', 'blue', 'u80', 1, 1, 1, 2),
    box('b3', 'B003', 'Demo plasma aliquots', people[2], 'Demo study A', 'pink', 'u80', 1, 1, 2, 1),
    box('b4', 'B004', 'Demo antibody aliquots', people[3], 'Lab stocks', 'green', 'u20', 1, 1, 1, 1),
    box('b5', 'B005', 'Demo C2C12 bank', people[1], 'Cell bank', 'orange', 'udw', 1, 1, 1, 1),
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
  const batch = (id, line, passage, on, myco, tested) => ({ id, batch_code: `${line}-P${passage}-${on.replace(/-/g, '')}`, cell_line: line, passage, frozen_on: on, frozen_by: people[1], cells_per_vial: '1 million', medium: 'Demo freezing medium', source: 'Demo', myco_result: myco, myco_tested_on: tested, notes: '' });
  const cell_batches = [batch('c1', 'C2C12', 4, '2026-09-14', 'Negative', '2026-09-20'), batch('c2', 'C2C12', 7, '2026-11-02', 'Not tested', null)];
  for (let i = 0; i < 2; i++) add(`${cell_batches[0].batch_code}-0${i + 1}`, 'b5', 'A' + (i + 1), { sample_type: 'Cell vial', cell_batch_id: 'c1', stored_by: people[1], date_stored: '2026-09-14' });
  for (let i = 0; i < 6; i++) add(`${cell_batches[1].batch_code}-0${i + 1}`, 'b5', 'B' + (i + 1), { sample_type: 'Cell vial', cell_batch_id: 'c2', stored_by: people[1], date_stored: '2026-11-02' });
  const reagents = [
    { id: 'r1', reagent_code: 'AB001', name: 'Demo anti-target A', kind: 'Antibody', ab_role: 'Primary', supplier: 'Demo supplier', catalog_no: 'AB-100', lot_no: '12', storage: '-20 °C', location: 'M20-S1-R1-D1-B1-A1', amount: '100 µL', status: 'In stock', date_received: '2026-09-28', date_opened: '2026-10-05', expiry_date: '2027-10-01', target: 'Target A', host: 'Rabbit', clonality: 'Polyclonal', conjugate: 'Unconjugated', wb_dilution: '1:1000', if_dilution: '1:200', diluent: 'Demo antibody buffer', band_kda: '32', validated_in: 'Demo tissue', how_to_use: 'Example text: keep on ice while in use.\nSpin briefly before opening.\nReturn to the freezer straight away.' },
    { id: 'r4', reagent_code: 'AB002', name: 'Demo anti-target A', kind: 'Antibody', ab_role: 'Primary', supplier: 'Demo supplier', catalog_no: 'AB-100', lot_no: '15', storage: '-20 °C', location: 'M20-S1-R1-D1-B1-A2', amount: '100 µL', status: 'In stock', date_received: '2026-12-01', expiry_date: '2028-02-01', target: 'Target A', host: 'Rabbit', wb_dilution: '1:1000' },
    { id: 'r5', reagent_code: 'AB003', name: 'Demo anti-rabbit HRP', kind: 'Antibody', ab_role: 'Secondary', supplier: 'Demo supplier', catalog_no: 'AB-900', lot_no: '3', storage: '4 °C', location: 'Fridge door', amount: '1 mL', status: 'In stock', date_opened: '2026-11-01', expiry_date: '2027-08-01', target: 'Rabbit IgG', host: 'Goat', conjugate: 'HRP', wb_dilution: '1:5000 to 1:10000' },
    { id: 'r2', reagent_code: 'R001', name: 'Demo protease inhibitor', kind: 'Chemical', form: 'Tablet', supplier: 'Demo supplier', catalog_no: 'PI-20', lot_no: '7', storage: '4 °C', location: 'F4-S2', amount: '3 tablets', status: 'Running low', expiry_date: '2027-03-01', how_to_use: 'Example text: add one tablet to 10 mL of buffer just before use.' },
    { id: 'r3', reagent_code: 'R002', name: 'Demo wash buffer', kind: 'Stock / buffer', form: '10x solution', storage: 'RT', amount: '500 mL', status: 'In stock', expiry_date: '2026-11-30', recipe_ref: 'Recipe master document, section 1' },
  ];
  const storage_places = ['Chemical shelf 1', 'Chemical shelf 2', 'Flammables cabinet', 'Fridge door'].map((name, i) => ({ id: 'pl' + (i + 1), name }));
  const log = [{ id: 1, at: '2026-12-01T18:00:00Z', actor: 'demo.user@ubc.ca', action: 'Added box', entity: 'box', code: 'B001', details: 'M80-S1-R1-D1-B1' }];
  return { units, boxes, samples, reagents, cell_batches, storage_places, log };
}

// ======================================================================
// State
// ======================================================================
let API;
const S = { path: location.hash, user: null, units: [], boxes: [], samples: [], reagents: [], cell_batches: [], storage_places: [], rf: { q: '', kind: '', done: false, flag: '' }, moving: null, highlight: null, lastLoad: 0, sideOpen: false };

function indexData() {
  for (const x of S.reagents) x.storage = matchTemp(x.storage) || x.storage;
  S.units.sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0) || a.name.localeCompare(b.name));
  S.unitById = new Map(S.units.map(u => [u.id, u]));
  S.boxById = new Map(S.boxes.map(b => [b.id, b]));
  S.sampleById = new Map(S.samples.map(s => [s.id, s]));
  S.batchById = new Map(S.cell_batches.map(c => [c.id, c]));
  S.vials = new Map(S.cell_batches.map(c => [c.id, []]));
  for (const s of S.samples) if (s.cell_batch_id) S.vials.get(s.cell_batch_id)?.push(s);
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
const isDewar = u => u?.kind === 'dewar' && u.shelves === 1 && u.boxes_per_drawer === 1; // racks of stacked boxes, no shelves
const isPlain = u => !!u && !isDewar(u) && u.racks_per_shelf === 1 && u.drawers_per_rack === 1; // ordinary shelves, no racks
// Reagents kept on a shelf, loose or in a box there
const onShelf = (u, s) => { const c = `${u.code}-S${s}`.toUpperCase(); return S.reagents.filter(x => { const l = String(x.location || '').toUpperCase(); return x.status !== 'Finished' && (l === c || l.startsWith(c + '-')); }); };
const looseOn = (u, s) => onShelf(u, s).filter(x => x.location.length === `${u.code}-S${s}`.length).length; // not in a box
const many = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
function locCode(u, b) { return isDewar(u) ? `${u.code}-R${b.rack}-B${b.drawer}` : `${u?.code ?? '?'}-S${b.shelf}-R${b.rack}-D${b.drawer}-B${b.slot}`; }
function placeText(u, l) { return `${u.name} › ` + (isDewar(u) ? `rack ${l.rack} › box ${l.drawer}` : isPlain(u) ? `shelf ${l.shelf} › place ${l.slot}` : `shelf ${l.shelf} › rack ${l.rack} › row ${l.drawer} › place ${l.slot}`); }
function rackName(u, shelf, rack) { return isDewar(u) ? `Rack ${rack}` : isPlain(u) ? `Shelf ${shelf}` : `Shelf ${shelf} · Rack ${rack}`; }
function boxLoc(b) { return b?.unit_id ? locCode(S.unitById.get(b.unit_id), b) : 'not in a freezer'; }
const vialsLeft = id => (S.vials.get(id) || []).filter(v => v.status === 'In freezer');
// Cell vials show their batch's cell line and passage where other samples show subject and timepoint
const passageText = c => c.passage == null ? '' : 'P' + c.passage;
const subj = s => S.batchById.get(s.cell_batch_id)?.cell_line ?? s.subject_code ?? '';
const tpt = s => { const c = S.batchById.get(s.cell_batch_id); return c ? passageText(c) : s.timepoint ?? ''; };
function sampleLoc(s) { const b = S.boxById.get(s.box_id); if (!b) return '—'; return `${boxLoc(b)}-${s.position ?? '?'}`; }
function distinct(field, extra = []) {
  const set = new Set(extra.filter(Boolean));
  for (const s of S.samples) if (s[field]) set.add(s[field]);
  for (const b of S.boxes) if (b[field]) set.add(b[field]);
  return [...set].sort((a, b) => a.localeCompare(b));
}
function people() { const set = new Set(); S.samples.forEach(s => s.stored_by && set.add(s.stored_by)); S.boxes.forEach(b => b.owner && set.add(b.owner)); S.reagents.forEach(x => x.owner && set.add(x.owner)); S.cell_batches.forEach(c => c.frozen_by && set.add(c.frozen_by)); if (S.user?.email) set.add(S.user.email); return [...set].sort(); }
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
function openPanel(title, html, bind, centred = false) {
  $('#panel').classList.toggle('centred', centred); $('#panel').scrollTop = 0; $('#panel-body').scrollTop = 0;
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
    <form id="search-form" role="search"><input type="search" id="q" placeholder="Search samples, boxes, reagents, cells…" value="${esc(route()[0] === 'search' ? route()[1] || '' : '')}"></form>
    <span class="spacer"></span>
    <button class="btn small" data-act="go" data-href="#/reagents">Reagents</button>
    <button class="btn small" data-act="go" data-href="#/cells">Cell bank</button>
    <button class="btn small" data-act="go" data-href="#/activity">Activity</button>
    <button class="btn small" data-act="export">Export</button>
    <button class="btn small" data-act="go" data-href="#/settings">Settings</button>
    <span class="who">${esc(S.user?.email || '')}</span>
    ${DEMO ? '<button class="btn small" data-act="reset-demo" title="Reset demo data">Reset demo</button>' : '<button class="btn small" data-act="sign-out">Sign out</button>'}`;
}

function renderSide() {
  const [v, a1, a2, a3] = route();
  let h = '<a class="side-link" data-act="go" data-href="#/">⌂ Overview</a>';
  h += `<a class="side-link" data-act="go" data-href="#/reagents">Reagents &amp; antibodies</a><a class="side-link" data-act="go" data-href="#/cells" style="margin-bottom:10px">Cell bank</a>`;
  for (const u of S.units) {
    let nb = S.boxes.filter(b => b.unit_id === u.id).length; if (isPlain(u)) for (let s = 1; s <= u.shelves; s++) nb += looseOn(u, s);
    h += `<div class="side-unit"><div class="u ${v === 'unit' && a1 === u.id ? 'active' : ''}" data-act="go" data-href="#/unit/${u.id}"><span>${esc(u.name)}</span><span class="muted small">${nb}</span></div>`;
    for (let s = 1; s <= u.shelves; s++) {
      h += `<div class="side-shelf"><span class="lbl">${isDewar(u) || isPlain(u) ? '' : 'S' + s}</span>`;
      for (let r = 1; r <= u.racks_per_shelf; r++) {
        const n = S.boxes.filter(b => b.unit_id === u.id && b.shelf === s && b.rack === r).length + (isPlain(u) ? looseOn(u, s) : 0);
        const act = v === 'rack' && a1 === u.id && +a2 === s && +a3 === r;
        h += `<button class="chip-rack ${n ? 'has' : ''} ${act ? 'active' : ''}" data-act="go" data-href="#/rack/${u.id}/${s}/${r}" title="${rackName(u, s, r)}: ${n} ${isPlain(u) ? 'reagents and boxes' : 'boxes'}">${isPlain(u) ? 'Shelf ' + s : 'R' + r}${n ? ' · ' + n : ''}</button>`;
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
    else if (v === 'log') { main.innerHTML = viewLog(a[0], a[1]); bindLog(a[0]); }
    else if (v === 'put' || v === 'take') main.innerHTML = viewPick(v);
    else if (v === 'reagents') { main.innerHTML = viewReagents(); bindReagents(); }
    else if (v === 'cells') main.innerHTML = viewCells();
    else if (v === 'batch') main.innerHTML = viewBatch(a[0]);
    else if (v === 'activity') { main.innerHTML = '<div class="loading">Loading activity…</div>'; viewActivity(); }
    else if (v === 'settings') { main.innerHTML = viewSettings(); bindPlaces(); loadMembers(); }
    else { main.innerHTML = viewHome(); loadRecent(); }
  } catch (e) { console.error(e); main.innerHTML = `<div class="section">Something went wrong: ${esc(e.message)}</div>`; }
  if (S.highlight) {
    const el = $(`.cell[data-sid="${CSS.escape(S.highlight)}"]`);
    if (el) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    setTimeout(() => { S.highlight = null; }, 100);
  }
}

// ---------- Overview ----------
// The big buttons at the top of the home page: everything someone might come here to log
function viewStart() {
  const dewar = S.units.find(isDewar), cold = S.units.filter(u => !isDewar(u));
  const b = (label, sub, attrs, main) => `<button class="start-btn${main ? ' main' : ''}" ${attrs}><b>${label}</b><span>${sub}</span></button>`;
  const to = href => `data-act="go" data-href="${esc(href)}"`;
  const group = (title, cls, btns) => `<section class="start-group ${cls}"><h2>${title}</h2><div>${btns.join('')}</div></section>`;
  return `<h1>What do you want to log?</h1><div class="start">${[
    cold.length ? group('Samples', 'g-samples', [b('Put samples in', 'Pick a freezer, then a box', to('#/put'), 1), b('Take samples out', 'Find, move or mark used up', to('#/take'))]) : '',
    S.needsUpdate ? '' : group('Reagents &amp; antibodies', 'g-reagents', [b('Add a reagent', 'Chemical, buffer, media or kit', 'data-act="new-reagent" data-kind="Chemical"', 1), b('Add an antibody', 'Primary or secondary', 'data-act="new-reagent" data-kind="Antibody"', 1), b('Update a reagent', 'Opened, running low or finished', to('#/reagents'))]),
    S.needsUpdate ? '' : group('Cells', 'g-cells', [b('Freeze cells', 'Record a new freeze-down', 'data-act="new-batch"', 1), b('Thaw a vial', 'Find it and mark it thawed', to(dewar ? '#/log/' + encodeURIComponent(dewar.code) : '#/cells'))]),
  ].join('')}</div>`;
}
function viewHome() {
  let h = viewStart();
  if (DEMO) h += `<div class="demo-note"><b>Demo mode.</b> This copy isn't connected to the lab database, so anything you change stays in this browser only. Click around freely — “Reset demo” puts the example data back.</div>`;
  h += '<h2 class="home-h2">Browse what\'s stored</h2><div class="cards">';
  for (const u of S.units) {
    const boxes = S.boxes.filter(b => b.unit_id === u.id);
    const cap = u.shelves * u.racks_per_shelf * u.drawers_per_rack * u.boxes_per_drawer;
    const ns = boxes.reduce((t, b) => t + filled(b.id), 0);
    h += `<div class="card" data-act="go" data-href="#/unit/${u.id}">
      <div class="muted small">${esc(u.code)}</div><div style="font-weight:600;font-size:16px">${esc(u.name)}</div>
      <div class="big">${ns.toLocaleString()} <span class="muted small" style="font-weight:400">samples</span></div>
      <div class="muted small">${isPlain(u) ? many(Array.from({ length: u.shelves }, (_, i) => onShelf(u, i + 1).length).reduce((a, b) => a + b, 0), 'reagent') + ' · ' : ''}${boxes.length} of ${cap} box slots used · ${isPlain(u) ? many(u.shelves, 'shelf').replace('shelfs', 'shelves') : isDewar(u) ? `${u.racks_per_shelf} racks × ${u.drawers_per_rack} boxes` : `${u.shelves} shelves × ${u.racks_per_shelf} racks`}</div>
      <div class="bar"><div style="width:${cap ? Math.min(100, boxes.length / cap * 100) : 0}%"></div></div></div>`;
  }
  h += '</div>' + viewAlerts();
  h += `<div class="section"><div class="sec-title">Recent activity <a class="hint" data-act="go" data-href="#/activity" style="cursor:pointer">see all →</a></div><div id="recent" class="muted">Loading…</div></div>`;
  h += `<div class="section"><div class="sec-title">How to use</div><div class="muted" style="line-height:1.6">
    Use the big buttons at the top to log something, or browse: pick a freezer → a rack or shelf → a box. Click an empty <b>+</b> slot to add a box, or an empty position in a box to add samples (you can add a run of samples at once).
    Click a sample to edit it, move it, or mark it used up / discarded — rows are never lost, so the history stays. Use the search box to find anything.</div></div>`;
  return h;
}
async function loadRecent() {
  const el = $('#recent'); if (!el) return;
  try { const rows = await API.activity({ limit: 8 }); if ($('#recent')) $('#recent').innerHTML = rows.length ? activityTable(rows) : 'Nothing yet.'; }
  catch (e) { el.textContent = e.message; }
}

// ---------- Scan page: what a QR code on a freezer opens (#/log/M80) ----------
const unitByCode = code => S.units.find(u => u.code.toLowerCase() === String(code || '').toLowerCase());
const inUnit = (u, b) => b?.unit_id === u.id;
const freeSpots = b => b.rows * b.cols - filled(b.id);
function viewPick(mode) {
  return `<h1>${mode === 'put' ? 'Where are the samples going?' : 'Where are the samples now?'}</h1><div class="scan">${S.units.filter(u => !isDewar(u)).map(x => `<button class="btn big" data-act="go" data-href="#/log/${encodeURIComponent(x.code)}${mode === 'put' ? '/put' : ''}">${esc(x.name)}</button>`).join('')}</div>
    ${mode === 'put' ? '' : '<p class="muted">Not sure? Use the search box at the top to look everywhere.</p>'}`;
}
function viewLog(code, mode) {
  const u = unitByCode(code);
  if (!u) return `<h1>Which one are you at?</h1><p class="muted">${code ? `“${esc(code)}” doesn't match a storage unit. ` : ''}Choose it here.</p><div class="scan">${S.units.map(x => `<button class="btn big" data-act="go" data-href="#/log/${encodeURIComponent(x.code)}">${esc(x.name)}</button>`).join('')}</div>`;
  const dewar = isDewar(u);
  const boxes = S.boxes.filter(b => inUnit(u, b) && freeSpots(b) > 0).sort((a, b) => a.box_code.localeCompare(b.box_code, undefined, { numeric: true }));
  const find = `<div class="section"><div class="sec-title">${dewar ? 'Find or thaw a vial' : 'Find or take something out'}</div>
      <input type="search" id="log-q" autocomplete="off" placeholder="${dewar ? 'Cell line, passage or vial ID' : 'Sample ID, participant, box or reagent'}" aria-label="Find in ${esc(u.name)}"><div id="log-hits" class="scan" aria-live="polite"></div></div>`;
  const put = `<div class="section"><div class="sec-title">${dewar ? 'Put vials in' : 'Put samples in'}</div>${dewar
      ? `<div class="scan"><button class="btn primary big" data-act="new-batch">+ Record a freeze-down</button><button class="btn big" data-act="go" data-href="#/cells">Add vials to an existing batch</button></div>`
      : `<p class="muted" style="margin:0 0 10px">${boxes.length ? 'Which box are they going in?' : 'There are no boxes with space here yet. Add one first.'}</p>${boxes.length > 8 ? '<input type="search" id="log-box-q" autocomplete="off" placeholder="Filter boxes" aria-label="Filter boxes" style="margin-bottom:10px">' : ''}
        <div class="scan" id="log-boxes">${boxes.map(b => `<button class="scan-row" data-act="log-box" data-id="${b.id}"><b>${esc(b.box_code)}</b> ${esc(b.label || '')}<span>${esc(placeText(u, b).split(' › ').slice(1).join(' › '))} · ${freeSpots(b)} free</span></button>`).join('')}</div>`}</div>`;
  return `<h1>${esc(u.name)}</h1>
    ${mode === 'put' ? put + find : find + put}
    <div class="scan"><button class="btn big" data-act="go" data-href="#/unit/${u.id}">Add a box, or see all racks</button><button class="btn big" data-act="go" data-href="#/reagents">Reagents &amp; antibodies</button></div>`;
}
function bindLog(code) {
  const u = unitByCode(code), q = $('#log-q'); if (!u || !q) return;
  const has = (words, ...f) => { const t = f.map(x => String(x ?? '').toLowerCase()).join(' '); return words.every(w => t.includes(w)); };
  const row = (act, id, title, sub) => `<button class="scan-row" data-act="${act}" data-id="${id}"><b>${esc(title)}</b><span>${esc(sub)}</span></button>`;
  q.addEventListener('input', () => {
    const words = q.value.toLowerCase().split(/\s+/).filter(Boolean), out = $('#log-hits'); if (!words.length) { out.innerHTML = ''; return; }
    const boxes = S.boxes.filter(b => inUnit(u, b) && has(words, b.box_code, b.label, b.owner, b.project)).map(b => row('open-box', b.id, `Box ${b.box_code}`, [b.label, boxLoc(b)].filter(Boolean).join(' · ')));
    const samples = S.samples.filter(s => s.status === 'In freezer' && inUnit(u, S.boxById.get(s.box_id)) && has(words, s.sample_code, subj(s), tpt(s), s.sample_type, s.project, S.boxById.get(s.box_id)?.box_code))
      .sort((a, b) => a.sample_code.localeCompare(b.sample_code, undefined, { numeric: true })).map(s => row('open-sample', s.id, s.sample_code, [subj(s), tpt(s), sampleLoc(s)].filter(Boolean).join(' · ')));
    const reagents = S.reagents.filter(x => active(x) && String(x.location || '').toUpperCase().startsWith(u.code.toUpperCase() + '-') && has(words, x.reagent_code, x.name, x.target, x.supplier)).map(x => row('open-reagent', x.id, `${x.reagent_code} · ${x.name}`, x.location));
    const all = [...boxes, ...reagents, ...samples], href = '#/search/' + encodeURIComponent(q.value);
    out.innerHTML = all.length ? all.slice(0, 25).join('') + (all.length > 25 ? `<p class="muted small">Showing 25 of ${all.length}. Type more to narrow it down.</p>` : '') : `<p class="muted">Nothing in this unit matches. <a href="${href}" data-act="go" data-href="${href}">Search everywhere</a></p>`;
  });
  $('#log-box-q')?.addEventListener('input', e => { const w = e.target.value.toLowerCase().split(/\s+/).filter(Boolean); $$('#log-boxes .scan-row').forEach(x => { x.hidden = !has(w, x.textContent); }); });
}

// ---------- Unit ----------
function viewUnit(id) {
  const u = S.unitById.get(id); if (!u) return '<div class="section">Storage unit not found.</div>';
  const boxes = S.boxes.filter(b => b.unit_id === u.id);
  const ns = boxes.reduce((t, b) => t + filled(b.id), 0);
  let h = `<div class="crumbs"><a data-act="go" data-href="#/">Overview</a> › ${esc(u.name)}</div><h1>${esc(u.name)}</h1>
    <div class="chips"><span class="chip">${esc(u.code)}</span>${isDewar(u) ? `<span class="chip">${u.racks_per_shelf} racks × ${u.drawers_per_rack} boxes</span>` : isPlain(u) ? `<span class="chip">${u.shelves === 1 ? '1 shelf' : u.shelves + ' shelves'}</span>` : `<span class="chip">${u.shelves} shelves × ${u.racks_per_shelf} racks</span>
    <span class="chip">racks: ${u.drawers_per_rack} rows × ${u.boxes_per_drawer} boxes</span>`}<span class="chip">${boxes.length} boxes · ${ns} samples</span></div>
    <div class="section" style="margin-top:14px"><div class="sec-title">${isPlain(u) ? 'Shelves <span class="hint">click a shelf to see what\'s on it</span>' : 'Racks <span class="hint">click a rack to open it</span>'}</div>
    <div class="grid" style="grid-template-columns: 44px repeat(${u.racks_per_shelf}, minmax(110px,1fr))"><div></div>`;
  if (isPlain(u)) h += '<div></div>'; else for (let r = 1; r <= u.racks_per_shelf; r++) h += `<div class="hdr">Rack ${r}</div>`;
  const cap = u.drawers_per_rack * u.boxes_per_drawer;
  for (let s = 1; s <= u.shelves; s++) {
    h += `<div class="rowhdr">${isDewar(u) ? '' : 'S' + s}</div>`;
    for (let r = 1; r <= u.racks_per_shelf; r++) {
      const bx = boxes.filter(b => b.shelf === s && b.rack === r);
      const n = bx.reduce((t, b) => t + filled(b.id), 0);
      h += `<div class="tile" data-act="go" data-href="#/rack/${u.id}/${s}/${r}"><div class="t">${rackName(u, s, r)}</div>
        <div class="muted small">${isPlain(u) ? many(onShelf(u, s).length, 'reagent') + ' · ' : ''}${bx.length}/${cap} boxes · ${n} samples</div><div class="bar"><div style="width:${bx.length / cap * 100}%"></div></div></div>`;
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
  let h = `<div class="crumbs"><a data-act="go" data-href="#/">Overview</a> › <a data-act="go" data-href="#/unit/${uid}">${esc(u.name)}</a> › ${rackName(u, shelf, rack)}</div>
    <h1>${rackName(u, shelf, rack)}</h1>
    <div class="chips"><span class="chip">${esc(u.name)}${isDewar(u) || isPlain(u) ? '' : ` › shelf ${shelf}`}</span><span class="chip">${isPlain(u) ? `room for ${u.boxes_per_drawer} boxes` : isDewar(u) ? `${u.drawers_per_rack} boxes` : `${u.drawers_per_rack} rows × ${u.boxes_per_drawer} boxes`}</span>
      <span class="chip">${inRack.length} boxes · ${ns} samples</span><span class="chip" style="font-family:monospace">${esc(u.code)}${isDewar(u) ? '' : `-S${shelf}`}${isPlain(u) ? '' : `-R${rack}`}</span></div>
    <div class="btn-row">
      <button class="btn small" ${prev ? `data-act="go" data-href="#/rack/${uid}/${prev[0]}/${prev[1]}"` : 'disabled'}>← Previous ${isPlain(u) ? 'shelf' : 'rack'}</button>
      <button class="btn small" ${next ? `data-act="go" data-href="#/rack/${uid}/${next[0]}/${next[1]}"` : 'disabled'}>Next ${isPlain(u) ? 'shelf' : 'rack'} →</button>
    </div>
    ${isPlain(u) ? `<div class="section"><div class="sec-title">Reagents on this shelf <span class="hint">click one for details</span></div>${reagentTable(onShelf(u, shelf).sort((a, b) => a.name.localeCompare(b.name)))}</div>` : ''}
    <div class="section"><div class="sec-title">Boxes ${isPlain(u) ? 'on this shelf' : 'in this rack'} <span class="hint">${movingBox ? 'click an empty slot to put the box there' : 'click a box to open it · click + to add a new box'}</span></div>
    <div class="grid rackgrid ${isDewar(u) ? 'stack' : ''}" style="--n:${u.boxes_per_drawer}">${isDewar(u) ? '' : '<div></div>'}`;
  if (!isDewar(u)) for (let b = 1; b <= u.boxes_per_drawer; b++) h += `<div class="hdr">Place ${b}${b === 1 ? '<br><span style="font-weight:400">front</span>' : ''}</div>`;
  for (let d = 1; d <= u.drawers_per_rack; d++) {
    h += `<div class="rowhdr">${isPlain(u) ? '' : `${isDewar(u) ? 'Box' : 'Row'} ${d}`}${isDewar(u) && d === 1 ? '<br>(top)' : ''}</div>`;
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
          : `<button class="slot" data-act="new-box" data-unit="${uid}" data-shelf="${shelf}" data-rack="${rack}" data-drawer="${d}" data-slot="${s}" aria-label="Add box at ${isDewar(u) ? `position ${d}` : isPlain(u) ? `place ${s}` : `row ${d} place ${s}`}">+</button>`;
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
  crumbs += u ? `<a data-act="go" data-href="#/unit/${u.id}">${esc(u.name)}</a> › <a data-act="go" data-href="#/rack/${u.id}/${b.shelf}/${b.rack}">${rackName(u, b.shelf, b.rack)}</a> › ` : `<a data-act="go" data-href="#/loose">Not in a freezer</a> › `;
  let h = `<div class="crumbs">${crumbs}${esc(b.box_code)}</div>
    <h1><span style="display:inline-block;width:14px;height:14px;border-radius:4px;background:${boxColor(b)};margin-right:8px"></span>${esc(b.box_code)} <span class="muted" style="font-weight:400;font-size:16px">${esc(b.label || '')}</span></h1>
    <div class="chips"><span class="chip" style="font-family:monospace">${esc(boxLoc(b))}</span>
      ${u ? `<span class="chip">${esc(placeText(u, b))}</span>` : ''}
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
        const sub = [subj(s), tpt(s)].filter(Boolean).join(' · ') || s.sample_type || '';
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
    <td style="font-family:monospace">${esc(sampleLoc(s))}</td><td>${esc(subj(s))}</td><td>${esc(tpt(s))}</td><td>${esc(s.sample_type)}</td><td>${esc(s.project)}</td><td>${esc(s.date_stored)}</td></tr>`;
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
  const samples = S.samples.filter(s => hit(s.sample_code, subj(s), tpt(s), s.sample_type, s.project, s.notes, s.stored_by, s.status, S.boxById.get(s.box_id)?.box_code, sampleLoc(s)));
  samples.sort((a, b) => (a.status === 'In freezer' ? 0 : 1) - (b.status === 'In freezer' ? 0 : 1) || a.sample_code.localeCompare(b.sample_code, undefined, { numeric: true }));
  const reagents = S.reagents.filter(x => hit(...REAGENT_FIELDS.map(k => x[k]))), batches = S.cell_batches.filter(c => hit(c.batch_code, c.cell_line, passageText(c), c.frozen_by, c.source, c.notes));
  let h = `<h1>Search: “${esc(q)}”</h1><p class="muted">${samples.length} samples · ${boxes.length} boxes · ${reagents.length} reagents · ${batches.length} cell batches</p>`;
  if (reagents.length) h += `<div class="section"><div class="sec-title">Reagents &amp; antibodies</div>${reagentTable(reagents)}</div>`;
  if (batches.length) h += `<div class="section"><div class="sec-title">Cell bank</div>${batchTable(batches)}</div>`;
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
function viewPlaces() {
  if (S.needsUpdate) return '';
  if (S.needsUpdate4) return `<div class="section"><div class="sec-title">Reagent locations</div>${UPDATE_NOTE_4}</div>`;
  const inUse = n => S.reagents.filter(x => active(x) && x.location === n).length, off = offList(S.reagents.filter(active));
  return `<div class="section" id="places"><div class="sec-title">Reagent locations <span class="hint">the choices offered when someone adds a reagent</span></div>
    <p class="muted small" style="margin-top:0">Add places like cupboards, bench shelves and the fridge door. Freezer and fridge shelves and tracked boxes are offered automatically. Renaming a place updates every reagent kept there.</p>
    <div class="places">${[...S.storage_places].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })).map(p => `<div class="place-row"><input value="${esc(p.name)}" aria-label="Location name"><span class="muted small">${inUse(p.name)} in use</span><button class="btn small" data-act="rename-place" data-id="${p.id}">Rename</button><button class="btn small danger" data-act="delete-place" data-id="${p.id}">Delete</button></div>`).join('') || '<p class="muted">None yet.</p>'}
      <form class="place-row" id="place-new"><input placeholder="e.g. Chemical shelf 1" aria-label="New location name" required><button class="btn small primary" type="submit">Add</button></form></div>
    ${off.length ? `<div class="note" style="margin-top:14px"><b>Some reagents use a location that isn't on the list.</b> Choose what each one should be.</div><div class="places">${off.map((o, i) => `<div class="place-row"><span><b>${esc(o.text)}</b> <span class="muted">${o.rows.length} item${o.rows.length > 1 ? 's' : ''}</span></span>${placeChoice(o, i)}<button class="btn small" data-act="fix-place" data-i="${i}">Apply</button></div>`).join('')}</div>` : ''}</div>`;
}
function bindPlaces() {
  $('#place-new')?.addEventListener('submit', ev => { ev.preventDefault(); const name = $('input', ev.target).value.trim(); guard(async () => {
    if (!placeKey(name)) throw new Error('Type a name first.');
    if (matchLocation(name)) throw new Error(`That's already on the list as “${joinLocation(matchLocation(name))}”.`);
    await API.insert('storage_places', { name }); await refresh(); render(); $('#place-new input')?.focus(); toast('Location added.');
  }); });
}
const PLACE_ACTIONS = {
  'rename-place': el => guard(async () => {
    const p = S.storage_places.find(y => y.id === el.dataset.id), name = $('input', el.closest('.place-row')).value.trim();
    if (!placeKey(name)) throw new Error('Type a name first.');
    if (name === p.name) return toast('Edit the name first, then click Rename.');
    const have = matchLocation(name); if (have && have.base !== p.name) throw new Error(`That's already on the list as “${joinLocation(have)}”.`);
    await API.update('storage_places', p.id, { name }); await refresh(); render(); toast('Renamed.');
  }),
  'delete-place': el => guard(async () => {
    const p = S.storage_places.find(y => y.id === el.dataset.id); if (!await ask(`Remove “${p.name}” from the list?`)) return;
    await API.remove('storage_places', p.id); await refresh(); render(); toast('Location removed.');
  }),
  'fix-place': el => guard(async () => {
    const o = offList(S.reagents.filter(active))[+el.dataset.i], choice = $('select', el.closest('.place-row')).value; if (!choice) throw new Error('Choose a location first.');
    const loc = await resolvePlace(choice, o.text);
    for (const x of o.rows) if (x.location !== loc) await API.update('reagents', x.id, { location: loc });
    await refresh(); render(); toast(`Updated ${o.rows.length} reagent${o.rows.length > 1 ? 's' : ''}.`);
  }),
};
function viewSettings() {
  let h = `<h1>Settings</h1><div class="section"><div class="sec-title">Freezers and fridges <span class="hint">layout sets how many shelves, racks, rows and box places each one has</span></div>
    <div class="scroll"><table class="list"><thead><tr><th>Name</th><th>Code</th><th>Shelves</th><th>Racks / shelf</th><th>Rows / rack</th><th>Boxes / row</th><th></th></tr></thead><tbody>`;
  const inp = (u, k, w, type = 'number') => `<input class="u-in" data-k="${k}" type="${type}" ${type === 'number' ? 'min="1" max="20"' : ''} value="${esc(u?.[k] ?? '')}" style="width:${w}px;padding:5px 7px;border-radius:6px;border:1px solid var(--line2);background:var(--panel2);color:var(--text)">`;
  for (const u of S.units) h += `<tr data-uid="${u.id}"><td>${inp(u, 'name', 150, 'text')}</td><td>${inp(u, 'code', 64, 'text')}</td><td>${inp(u, 'shelves', 60)}</td><td>${inp(u, 'racks_per_shelf', 60)}</td><td>${inp(u, 'drawers_per_rack', 60)}</td><td>${inp(u, 'boxes_per_drawer', 60)}</td>
    <td style="white-space:nowrap"><button class="btn small" data-act="save-unit" data-id="${u.id}">Save</button> <button class="btn small danger" data-act="delete-unit" data-id="${u.id}">Delete</button></td></tr>`;
  h += `<tr data-uid="new"><td>${inp(null, 'name', 150, 'text')}</td><td>${inp(null, 'code', 64, 'text')}</td><td>${inp({ shelves: 3 }, 'shelves', 60)}</td><td>${inp({ racks_per_shelf: 4 }, 'racks_per_shelf', 60)}</td><td>${inp({ drawers_per_rack: 4 }, 'drawers_per_rack', 60)}</td><td>${inp({ boxes_per_drawer: 8 }, 'boxes_per_drawer', 60)}</td>
    <td><button class="btn small primary" data-act="save-unit" data-id="new">Add</button></td></tr></tbody></table></div>
    <p class="muted small">The code is used in location labels, e.g. M80-S1-R2-D3-B5-C7 = unit M80, shelf 1, rack 2, row 3 (D3), place 5, position C7. QR code signs use it too, so if you change a code, reprint that sign. <b>For a fridge or freezer with ordinary shelves and no racks, set Racks / shelf and Rows / rack to 1.</b></p></div>`;
  h += viewPlaces();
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
  const where = isNew ? (() => { const u = S.unitById.get(loc.unit); return `${placeText(u, loc)}`; })() : boxLoc(b);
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
  const inF = s.status === 'In freezer', cb = S.batchById.get(s.cell_batch_id);
  openPanel(s.sample_code, `
    <div class="loc">${esc(sampleLoc(s))}</div>
    <dl class="kv"><dt>Status</dt><dd>${statusPill(s.status)}</dd>
      <dt>Box</dt><dd>${b ? `<a href="#/box/${b.id}" data-act="go-box" data-id="${b.id}" data-sid="${s.id}">${esc(b.box_code)}</a> ${esc(b.label || '')}` : '—'}</dd>
      <dt>Position</dt><dd>${esc(s.position)}</dd>${cb ? `<dt>Cell batch</dt><dd><a href="#/batch/${cb.id}" data-act="go" data-href="#/batch/${cb.id}">${esc(cb.batch_code)}</a></dd><dt>Cell line</dt><dd>${esc(cb.cell_line)} ${esc(passageText(cb))}</dd><dt>Mycoplasma</dt><dd>${mycoPill(cb)}</dd>`
      : `<dt>Project</dt><dd>${esc(s.project)}</dd><dt>Participant / subject</dt><dd>${esc(s.subject_code)}</dd>
      <dt>Timepoint</dt><dd>${esc(s.timepoint)}</dd>`}<dt>Sample type</dt><dd>${esc(s.sample_type)}</dd><dt>Aliquot #</dt><dd>${esc(s.aliquot)}</dd>
      <dt>Volume (µL)</dt><dd>${esc(s.volume_ul)}</dd><dt>Date stored</dt><dd>${esc(s.date_stored)}</dd><dt>Stored by</dt><dd>${esc(s.stored_by)}</dd>
      <dt>Notes</dt><dd>${esc(s.notes)}</dd><dt>Last changed</dt><dd>${esc(fmtTime(s.updated_at))} ${s.updated_by ? 'by ' + esc(s.updated_by) : ''}</dd></dl>
    <div class="btn-row">
      <button class="btn" data-act="edit-sample" data-id="${s.id}">Edit details</button>
      ${inF ? `<button class="btn" data-act="move-sample" data-id="${s.id}">⇄ Move</button>` : `<button class="btn" data-act="return-sample" data-id="${s.id}">Put back in freezer</button>`}
    </div>
    ${inF ? `<h3>Take out</h3><div class="btn-row">${STATUSES.slice(1).map(st => `<button class="btn small" data-act="set-status" data-id="${s.id}" data-status="${esc(st)}">${cb && st === 'Used up' ? 'Thawed' : esc(st)}</button>`).join('')}</div>` : ''}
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
// Reagents & antibodies
// ======================================================================
const REAGENT_LABELS = { reagent_code: 'Reagent ID', name: 'Name', kind: 'Type', status: 'Status', location: 'Location', storage: 'Storage temperature', amount: 'Amount', form: 'Form / concentration',
  supplier: 'Supplier', catalog_no: 'Catalogue #', lot_no: 'Lot #', date_received: 'Date received', date_opened: 'Date opened', expiry_date: 'Expiry date',
  how_to_use: 'How to use it', recipe_ref: 'Recipe', product_url: 'Product page or datasheet',
  ab_role: 'Primary or secondary', target: 'Target', host: 'Host species', wb_dilution: 'Western blot dilution', if_dilution: 'Immunofluorescence dilution', dilution: 'Other dilutions', diluent: 'Dilute in',
  band_kda: 'Expected band (kDa)', conjugate: 'Conjugate', clonality: 'Clonality', validated_in: 'Works in (tested by us)', rrid: 'RRID',
  hazards: 'Hazards and protection', used_in: 'Used in', owner: 'Who to ask', notes: 'Notes' };
const REAGENT_FIELDS = Object.keys(REAGENT_LABELS);
const NEW_FIELDS = ['how_to_use', 'recipe_ref', 'product_url', 'ab_role', 'wb_dilution', 'if_dilution', 'diluent', 'band_kda', 'rrid']; // added by update 3
const AB_FIELDS = ['ab_role', 'target', 'host', 'wb_dilution', 'if_dilution', 'dilution', 'diluent', 'band_kda', 'conjugate', 'clonality', 'validated_in', 'rrid'];
const hasField = k => !S.needsUpdate3 || !NEW_FIELDS.includes(k);
const savable = row => Object.fromEntries(Object.entries(row).filter(([k]) => hasField(k)));
const DATE_FIELDS = ['date_received', 'date_opened', 'expiry_date'];
const UPDATE_NOTE = `<div class="demo-note"><b>One setup step left.</b> The database needs updating before this page works. In Supabase, open SQL Editor, paste in <b>supabase/update-2-reagents-and-cell-bank.sql</b> from the GitHub repository and click Run. Then reload this page.</div>`;

const UPDATE_NOTE_4 = `<div class="demo-note"><b>One setup step left.</b> To choose reagent locations from a fixed list, open SQL Editor in Supabase, paste in <b>supabase/update-4-fixed-locations.sql</b> from the GitHub repository and click Run. Then reload this page. Until then, locations can still be typed in.</div>`;
const UPDATE_NOTE_3 = `<div class="demo-note"><b>One setup step left.</b> To add dilutions, how-to-use notes and links, open SQL Editor in Supabase, paste in <b>supabase/update-3-reagent-guidance.sql</b> from the GitHub repository and click Run. Then reload this page. Everything else works in the meantime.</div>`;

const daysTo = d => d ? Math.round((new Date(d + 'T00:00') - new Date(today() + 'T00:00')) / 864e5) : null;
const active = x => x.status !== 'Finished';
const isExpired = x => active(x) && x.expiry_date && daysTo(x.expiry_date) < 0;
const isExpiring = x => active(x) && x.expiry_date && daysTo(x.expiry_date) >= 0 && daysTo(x.expiry_date) <= 60;
function stockPill(x) { return `<span class="status ${{ 'In stock': 'in', 'Running low': 'warn' }[x.status] || ''}">${esc(x.status)}</span>`; }
function expiryCell(x) { return esc(x.expiry_date) + (isExpired(x) ? ' <span class="status bad">Expired</span>' : isExpiring(x) ? ' <span class="status warn">Soon</span>' : ''); }
function mycoPill(c) { return `<span class="status ${{ Negative: 'in', Positive: 'bad' }[c.myco_result] || 'warn'}">${esc(c.myco_result)}</span>${c.myco_tested_on ? ' ' + esc(c.myco_tested_on) : ''}`; }
// Antibodies are numbered AB001, AB002…; everything else R001, R002…
const codePrefix = kind => kind === 'Antibody' ? 'AB' : 'R';
function nextReagentCode(kind, taken = new Set()) {
  const pre = codePrefix(kind), re = new RegExp(`^${pre}(\\d+)$`, 'i');
  const max = [...S.reagents.map(x => x.reagent_code), ...taken].reduce((m, c) => Math.max(m, +(re.exec(c)?.[1] || 0)), 0);
  return pre + String(max + 1).padStart(3, '0');
}
const valuesOf = (rows, k, extra = []) => [...new Set([...extra, ...rows.map(x => x[k])].filter(Boolean))].sort((a, b) => String(a).localeCompare(String(b)));

function viewAlerts() {
  const low = S.reagents.filter(x => x.status === 'Running low').length, exp = S.reagents.filter(isExpired).length, soon = S.reagents.filter(isExpiring).length;
  const cells = S.cell_batches.filter(c => { const n = vialsLeft(c.id).length; return n > 0 && n <= LOW_VIALS; }).length;
  const items = [[low, 'reagents running low', 'reagents', 'low'], [exp, 'reagents expired', 'reagents', 'expired'], [soon, 'reagents expiring within 60 days', 'reagents', 'soon'], [cells, `cell batches with ${LOW_VIALS} vials or fewer`, 'cells']].filter(i => i[0]);
  if (!items.length) return '';
  return `<div class="section"><div class="sec-title">Needs attention</div><div class="chips">${items.map(([n, t, to, flag]) => `<button class="btn small" ${flag ? `data-act="reagent-flag" data-flag="${flag}"` : `data-act="go" data-href="#/${to}"`}><b>${n}</b> ${t}</button>`).join('')}</div></div>`;
}

function reagentTable(rows) {
  if (!rows.length) return '<div class="muted">None to show.</div>';
  let h = `<div class="scroll"><table class="list"><thead><tr><th>ID</th><th>Name</th><th>Type</th><th>Status</th><th>Location</th><th>Supplier · cat. #</th><th>Lot</th><th>Expiry</th></tr></thead><tbody>`;
  for (const x of rows) h += `<tr class="click" data-act="open-reagent" data-id="${x.id}"><td>${esc(x.reagent_code)}</td><td><b>${esc(x.name)}</b>${x.dilution ? `<div class="muted small">${esc(x.dilution)}</div>` : ''}</td><td>${esc(x.kind)}</td><td>${stockPill(x)}</td>
    <td>${esc(x.location)}</td><td>${esc([x.supplier, x.catalog_no].filter(Boolean).join(' · '))}</td><td>${esc(x.lot_no)}</td><td>${expiryCell(x)}</td></tr>`;
  return h + '</tbody></table></div>';
}
const dilutionOf = x => x.wb_dilution || x.if_dilution || x.dilution;
// The essentials a new person needs before they can use something
function missingInfo(x) {
  const need = { location: 'location', storage: 'storage temperature', ...(x.kind === 'Antibody' ? { target: 'target', host: 'host species' } : {}) };
  const out = Object.keys(need).filter(k => !x[k]).map(k => need[k]);
  if (x.kind === 'Antibody' && !dilutionOf(x)) out.push('a dilution');
  return out;
}
const FLAGS = { low: ['Running low', x => x.status === 'Running low'], expired: ['Expired', isExpired], soon: ['Expiring soon', isExpiring], missing: ['Missing info', x => active(x) && missingInfo(x).length > 0] };
function filteredReagents() {
  const f = S.rf, words = f.q.toLowerCase().split(/\s+/).filter(Boolean);
  return S.reagents.filter(x => (f.done || active(x)) && (!f.kind || x.kind === f.kind) && (!f.flag || FLAGS[f.flag][1](x)) && words.every(w => REAGENT_FIELDS.some(k => String(x[k] ?? '').toLowerCase().includes(w))))
    .sort((a, b) => a.name.localeCompare(b.name) || a.reagent_code.localeCompare(b.reagent_code));
}
function antibodyTable(rows) {
  if (!rows.length) return '<div class="muted">None to show.</div>';
  let h = `<div class="scroll"><table class="list"><thead><tr><th>Antibody</th><th>Role</th><th>Target</th><th>Host</th><th>Western</th><th>IF</th><th>Status</th><th>Location</th><th>Lot</th><th>ID</th></tr></thead><tbody>`;
  for (const x of rows) h += `<tr class="click" data-act="open-reagent" data-id="${x.id}"><td><b>${esc(x.name)}</b></td><td>${esc(x.ab_role)}</td><td>${esc(x.target)}</td><td>${esc(x.host)}</td><td>${esc(x.wb_dilution || x.dilution)}</td><td>${esc(x.if_dilution)}</td>
    <td>${stockPill(x)}${isExpired(x) ? ' <span class="status bad">Expired</span>' : ''}</td><td>${esc(x.location)}</td><td>${esc(x.lot_no)}</td><td>${esc(x.reagent_code)}</td></tr>`;
  return h + '</tbody></table></div>';
}
const HELP = `<details class="section help"><summary>New here? How to use this page</summary>
  <ol><li><b>Find it.</b> Type a name, target or supplier in the filter box, then click the row.</li>
    <li><b>Check it.</b> The panel shows where it is, how to use it, and a warning if it's expired. Match the ID on the container (R012, or AB012 for an antibody) to the one on screen.</li>
    <li><b>Opening a new one?</b> Click <b>I just opened it</b> so everyone knows its age.</li>
    <li><b>Getting low?</b> Click <b>Running low</b> while there's still some left. If you use the last of it, click <b>Finished</b>.</li>
    <li><b>Not sure?</b> Ask the person listed under “Who to ask” before you use it. For anything hazardous, read its safety data sheet first.</li></ol>
  <dl><dt>Primary and secondary antibodies</dt><dd>The primary binds your protein. The secondary binds the primary and carries the signal, such as HRP or a fluorescent dye.</dd>
    <dt>Host species</dt><dd>The animal the antibody was made in. A rabbit primary needs an anti-rabbit secondary.</dd>
    <dt>Dilution, such as 1:1000</dt><dd>One part antibody in 1000 parts total. For 5 mL at 1:1000, use 5 µL of antibody.</dd>
    <dt>Lot number</dt><dd>The manufacturer's batch, printed on the label. Lots can behave differently, so record it in your notes and avoid switching lots partway through a study.</dd>
    <dt>Catalogue number</dt><dd>The supplier's product code. You need it to reorder exactly the same thing.</dd>
    <dt>RRID</dt><dd>A unique ID for an antibody. Many journals ask for it in the methods section.</dd></dl></details>`;
function viewReagents() {
  if (S.needsUpdate) return '<h1>Reagents &amp; antibodies</h1>' + UPDATE_NOTE;
  const f = S.rf, act = S.reagents.filter(active), n = k => act.filter(x => x.kind === k).length;
  const plural = { Antibody: 'Antibodies', Chemical: 'Chemicals', 'Stock / buffer': 'Stocks & buffers', 'Media / supplement': 'Media & supplements', Kit: 'Kits' };
  const tab = (k, label, c) => `<button class="btn small" data-act="reagent-tab" data-kind="${esc(k)}" aria-pressed="${f.kind === k}">${esc(label)} (${c})</button>`;
  return `<h1>Reagents &amp; antibodies</h1>${S.needsUpdate3 ? UPDATE_NOTE_3 : S.needsUpdate4 ? UPDATE_NOTE_4 : ''}${HELP}
    <div class="btn-row" style="align-items:center"><button class="btn primary big" data-act="new-reagent" data-kind="Chemical">+ Add reagent</button><button class="btn primary big" data-act="new-reagent" data-kind="Antibody">+ Add antibody</button><button class="btn" data-act="import-reagents">Import from Excel…</button></div>
    <div class="section"><div class="tabs">${tab('', 'All', act.length)}${valuesOf(S.reagents, 'kind', KINDS).sort((a, b) => (KINDS.indexOf(a) + 99) % 99 - (KINDS.indexOf(b) + 99) % 99).filter(k => n(k) || f.kind === k).map(k => tab(k, plural[k] || k, n(k))).join('')}</div>
      <div class="filters"><input type="text" id="rf-q" placeholder="Filter by name, target, supplier, lot, location…" aria-label="Filter reagents" value="${esc(f.q)}">
      <select id="rf-flag" aria-label="Show only"><option value="">Everything</option>${Object.entries(FLAGS).map(([k, [label, test]]) => `<option value="${k}" ${f.flag === k ? 'selected' : ''}>${label} (${act.filter(test).length})</option>`).join('')}</select>
      <label><input type="checkbox" id="rf-done" ${f.done ? 'checked' : ''}> Show finished</label></div>
      <div id="rf-table"></div></div>`;
}
function bindReagents() {
  if (!$('#rf-table')) return;
  const draw = () => { const rows = filteredReagents(); $('#rf-table').innerHTML = `<p class="muted small">${rows.length} shown · click a row for details</p>` + (S.rf.kind === 'Antibody' ? antibodyTable : reagentTable)(rows); };
  $('#rf-q').addEventListener('input', e => { S.rf.q = e.target.value; draw(); });
  $('#rf-flag').addEventListener('change', e => { S.rf.flag = e.target.value; draw(); });
  $('#rf-done').addEventListener('change', e => { S.rf.done = e.target.checked; draw(); });
  draw();
}
function loadHistory(code) {
  return async () => {
    let html; try { const rows = await API.activity({ code, limit: 50 }); html = rows.length ? activityTable(rows) : 'No history yet.'; } catch (e) { html = esc(e.message); }
    const el = $('#stock-hist'); if (el && el.dataset.code === code) el.innerHTML = html;
  };
}
// Turns a code such as M20-S1-R1-D2-B3-A4 into words, and finds the box if there is one
function readLocation(code) {
  const c = String(code || '').trim().toUpperCase();
  for (const u of S.units) {
    const pre = u.code.toUpperCase() + '-'; if (!c.startsWith(pre)) continue;
    const sh = !isDewar(u) && /^S(\d+)$/.exec(c.slice(pre.length)); if (sh) return { text: `${u.name} › shelf ${+sh[1]}` };
    const m = (isDewar(u) ? /^R(\d+)-B(\d+)(?:-([A-Z]\d+))?$/ : /^S(\d+)-R(\d+)-D(\d+)-B(\d+)(?:-([A-Z]\d+))?$/).exec(c.slice(pre.length)); if (!m) continue;
    const l = isDewar(u) ? { shelf: 1, rack: +m[1], drawer: +m[2], slot: 1, pos: m[3] } : { shelf: +m[1], rack: +m[2], drawer: +m[3], slot: +m[4], pos: m[5] };
    return { text: placeText(u, l) + (l.pos ? ` › position ${l.pos}` : ''), box: S.slot.get(slotKey(u.id, l.shelf, l.rack, l.drawer, l.slot)) };
  }
  return null;
}
// Storage temperatures are a fixed list: [saved value, what the form shows]
const TEMPS = [['RT', 'RT (room temperature)'], ['4 °C', '4 °C (fridge)'], ['-20 °C', '-20 °C'], ['-80 °C', '-80 °C'], ['Liquid nitrogen', 'Liquid nitrogen']];
// Recognises common ways of writing them, such as "-20C", "2-8 °C" or "room temp". Returns null if unsure.
function matchTemp(v) {
  const t = String(v ?? '').toLowerCase().replace(/[\u2010-\u2015\u2212]/g, '-').replace(/degrees?|deg|celsius|[\s°º˚.]/g, '').replace(/(\d)c/g, '$1').replace(/(\d)to(?=\+?\d)/, '$1-').replace(/\+/g, '');
  return /^(rt|roomtemp(erature)?|ambient|15-25|20-25)$/.test(t) ? 'RT' : /^(4|2-8|fridge)$/.test(t) ? '4 °C' : t === '-20' ? '-20 °C' : t === '-80' ? '-80 °C' : /^(ln2?|liquidnitrogen|-196)$/.test(t) ? 'Liquid nitrogen' : null;
}
// Reagent locations come from a fixed list: places named in Settings, freezer and fridge shelves, and tracked boxes
const placeKey = v => String(v ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
function locationGroups() {
  const num = (a, b) => a.localeCompare(b, undefined, { numeric: true });
  return [
    ['Lab locations', S.storage_places.map(p => [p.name, p.name]).sort((a, b) => num(a[0], b[0]))],
    ['Freezer and fridge shelves', S.units.filter(u => !isDewar(u)).flatMap(u => Array.from({ length: u.shelves }, (_, i) => [`${u.code}-S${i + 1}`, `${u.name} › shelf ${i + 1}`]))],
    ['Tracked boxes', S.boxes.filter(b => b.unit_id).sort((a, b) => num(a.box_code, b.box_code)).map(b => [boxLoc(b), `${b.box_code} · ${b.label || 'no label'} · ${boxLoc(b)}`])],
  ].filter(g => g[1].length);
}
// Finds typed text on the list, ignoring capitals and punctuation. Returns { base, pos } or null.
function matchLocation(text) {
  const key = placeKey(text); if (!key) return null;
  for (const [, opts] of locationGroups()) for (const [v] of opts) if (placeKey(v) === key) return { base: v, pos: '' };
  const cut = /^(.+)-([A-Z]\d+)$/i.exec(String(text).trim()), box = cut && S.boxes.find(b => b.unit_id && placeKey(boxLoc(b)) === placeKey(cut[1]));
  const pos = cut?.[2].toUpperCase(); return box && positions(box).includes(pos) ? { base: boxLoc(box), pos } : null;
}
const joinLocation = l => l.base + (l.pos ? '-' + l.pos : '');
const locationOptions = (cur = '') => locationGroups().map(([g, opts]) => `<optgroup label="${g}">${opts.map(([v, t]) => `<option value="${esc(v)}" ${v === cur ? 'selected' : ''}>${esc(t)}</option>`).join('')}</optgroup>`).join('');
// Location text used by reagents but not on the list, grouped so that near-identical spellings are dealt with together
function offList(rows) {
  const out = new Map();
  for (const x of rows) if (x.location && !matchLocation(x.location)) { const k = placeKey(x.location) || x.location; if (!out.has(k)) out.set(k, { text: x.location, rows: [] }); out.get(k).rows.push(x); }
  return [...out.values()];
}
const placeChoice = (o, i, blank) => `<select data-off="${i}" aria-label="Location to use for ${esc(o.text)}"><option value="">Choose…</option><option value="new">Add “${esc(o.text)}” to the list</option>${blank ? '<option value="blank">Leave blank for now</option>' : ''}${locationOptions().replaceAll('value="', 'value="use:')}</select>`;
async function resolvePlace(choice, text) { // returns the location to save
  if (choice === 'blank') return null;
  if (choice !== 'new') return choice.slice(4);
  const have = matchLocation(text); if (have) return joinLocation(have);
  await API.insert('storage_places', { name: text.trim() }); return text.trim();
}
const sameProduct = (a, b) => a.name.trim().toLowerCase() === b.name.trim().toLowerCase() && (a.catalog_no || '').trim().toLowerCase() === (b.catalog_no || '').trim().toLowerCase();
// Which bottle to use first: already open, then soonest to expire, then oldest
function lotsOf(x) {
  const usable = S.reagents.filter(y => sameProduct(x, y) && ['In stock', 'Running low'].includes(y.status) && !isExpired(y));
  return usable.sort((a, b) => !!b.date_opened - !!a.date_opened || (a.expiry_date || '9999').localeCompare(b.expiry_date || '9999') || (a.date_received || '9999').localeCompare(b.date_received || '9999') || a.reagent_code.localeCompare(b.reagent_code));
}
function secondariesFor(x) {
  if (x.kind !== 'Antibody' || x.ab_role !== 'Primary' || !x.host) return [];
  const host = x.host.trim().toLowerCase().replace(/[^a-z0-9 ]/g, ''); if (!host) return [];
  const re = new RegExp(`\\b${host}\\b`);
  return S.reagents.filter(y => y.kind === 'Antibody' && y.ab_role === 'Secondary' && ['In stock', 'Running low'].includes(y.status) && !isExpired(y) && re.test(String(y.target || '').toLowerCase()));
}
function dilutionsOf(x) { // [{ use, factor }]
  const out = [];
  for (const [k, use] of [['wb_dilution', 'Western blot'], ['if_dilution', 'Immunofluorescence'], ['dilution', 'Other']])
    for (const m of String(x[k] || '').matchAll(/\b1\s*:\s*(\d[\d,]*)/g)) { const n = +m[1].replace(/,/g, ''); if (n > 0 && !out.some(o => o.use === use && o.factor === n)) out.push({ use, factor: n }); }
  return out;
}
const linkOrText = v => /^https?:\/\/\S+$/i.test(v) ? `<a href="${esc(v)}" target="_blank" rel="noopener noreferrer">Open link ↗</a>` : esc(v);
const reagentLink = (y, extra = '') => `<li><a href="#" data-act="open-reagent" data-id="${y.id}">${esc(y.reagent_code)} · ${esc(y.name)}</a> <span class="muted">${esc([y.lot_no && 'lot ' + y.lot_no, y.location, ...[].concat(extra)].filter(Boolean).join(' · '))}</span></li>`;

function openReagent(id) {
  const x = S.reagents.find(y => y.id === id); if (!x) return;
  const loc = readLocation(x.location), lots = lotsOf(x), first = lots[0], sec = secondariesFor(x), dil = dilutionsOf(x), miss = active(x) ? missingInfo(x) : [];
  const usable = ['In stock', 'Running low'].includes(x.status);
  const why = !usable || !first || first.id === x.id ? '' : first.date_opened && !x.date_opened ? "it's already open"
    : (first.expiry_date || '9999') < (x.expiry_date || '9999') ? 'it expires sooner' : (first.date_received || '9999') < (x.date_received || '9999') ? "it's been here longer" : '';
  const kv = keys => { const rows = keys.filter(k => (x[k] ?? '') !== ''); return rows.length ? `<dl class="kv">${rows.map(k => `<dt>${REAGENT_LABELS[k]}</dt><dd>${k === 'expiry_date' ? expiryCell(x) : ['product_url', 'recipe_ref'].includes(k) ? linkOrText(x[k]) : esc(x[k])}</dd>`).join('')}</dl>` : ''; };
  const block = (title, html) => html ? `<h3>${title}</h3>${html}` : '';
  openPanel(`${x.reagent_code} · ${x.name}`, `
    ${isExpired(x) ? `<div class="alert bad"><b>Expired ${esc(x.expiry_date)}.</b> Check with ${esc(x.owner || 'a senior lab member')} before using it.</div>` : ''}
    ${x.status === 'Finished' ? '<div class="alert">This one is finished. It is kept here for its lot number.</div>' : x.status === 'Ordered' ? '<div class="alert">This has been ordered but hasn\'t arrived yet.</div>' : ''}
    ${why ? `<div class="alert">Use <a href="#" data-act="open-reagent" data-id="${first.id}"><b>${esc(first.reagent_code)}</b>${first.lot_no ? ` (lot ${esc(first.lot_no)})` : ''}</a> first: ${why}. If your study has been using a particular lot, stay with that one.</div>` : ''}
    <div class="find"><div class="muted small">Where to find it</div><div class="where">${esc(loc ? loc.text : x.location || 'No location entered yet')}</div>${loc ? `<div class="code">${esc(x.location)}</div>` : ''}
      ${x.storage ? `<div>Keep at <b>${esc(x.storage)}</b></div>` : ''}${loc?.box ? `<div style="margin-top:8px"><button class="btn small" data-act="open-box" data-id="${loc.box.id}">Open box ${esc(loc.box.box_code)}</button></div>` : ''}</div>
    <p style="margin:0 0 12px">${stockPill(x)} ${esc(x.amount || '')}</p>
    ${x.hazards ? `<div class="alert bad"><b>Hazards and protection:</b> ${esc(x.hazards)}</div>` : ''}
    ${block('How to use it', (x.how_to_use ? `<p class="howto">${esc(x.how_to_use)}</p>` : '') + (x.kind === 'Antibody' ? kv(['wb_dilution', 'if_dilution', 'dilution', 'diluent', 'band_kda', 'validated_in']) : '') + kv(['form', 'recipe_ref', 'used_in', 'product_url']))}
    ${dil.length ? `<h3>Dilution calculator</h3><div class="calc"><label for="calc-vol">Final volume</label><input id="calc-vol" type="number" min="0" step="any" value="5"> mL</div><div id="calc-out" aria-live="polite"></div>` : ''}
    ${block('Matching secondaries in stock', sec.length ? `<ul>${sec.map(y => reagentLink(y, [y.conjugate, y.wb_dilution && 'WB ' + y.wb_dilution, y.if_dilution && 'IF ' + y.if_dilution])).join('')}</ul>` : '')}
    ${active(x) ? `<h3>Tell the lab</h3><div class="btn-row">${x.date_opened || !usable ? '' : `<button class="btn small" data-act="reagent-opened" data-id="${x.id}">I just opened it</button>`}${STOCK.filter(st => st !== x.status).map(st => `<button class="btn small" data-act="reagent-status" data-id="${x.id}" data-status="${st}">${st}</button>`).join('')}</div>` : `<div class="btn-row"><button class="btn small" data-act="reagent-status" data-id="${x.id}" data-status="In stock">Put back in stock</button></div>`}
    ${miss.length ? `<div class="alert">Missing ${esc(miss.join(', '))}. If you know it, <a href="#" data-act="edit-reagent" data-id="${x.id}">fill it in</a>.</div>` : ''}
    ${block('Details', kv(['kind', 'ab_role', 'target', 'host', 'conjugate', 'clonality', 'supplier', 'catalog_no', 'lot_no', 'rrid', 'date_received', 'date_opened', 'expiry_date', 'owner', 'notes']))}
    ${block('Other lots', (l => l.length ? `<ul>${l.map(y => reagentLink(y, y.status)).join('')}</ul>` : '')(S.reagents.filter(y => y.id !== x.id && sameProduct(x, y))))}
    <div class="btn-row"><button class="btn" data-act="edit-reagent" data-id="${x.id}">Edit details</button><button class="btn" data-act="copy-reagent" data-id="${x.id}">Add a new lot</button></div>
    <details><summary>History</summary><p class="muted small">Last changed ${esc(fmtTime(x.updated_at))} ${x.updated_by ? 'by ' + esc(x.updated_by) : ''}</p><div id="stock-hist" data-code="${esc(x.reagent_code)}" class="muted">Loading…</div></details>
    <details style="margin-top:10px"><summary>Entered by mistake?</summary><p class="muted small">Only delete an entry that should never have existed. When something runs out, mark it Finished so the lot number is kept.</p><button class="btn small danger" data-act="delete-reagent" data-id="${x.id}">Delete this record</button></details>`, body => {
    const vol = $('#calc-vol', body);
    if (vol) {
      const fmt = n => n.toLocaleString(undefined, { maximumSignificantDigits: 3 });
      const calc = () => { const v = parseFloat(vol.value); $('#calc-out', body).innerHTML = v > 0 ? `<ul>${dil.map(d => { const ul = v * 1000 / d.factor; return `<li>${esc(d.use)}, 1:${d.factor}: <b>${fmt(ul)} µL</b> of antibody${ul < 1 ? ' <span class="muted">(hard to pipette accurately, so make a larger volume or dilute in two steps)</span>' : ''}</li>`; }).join('')}</ul><p class="muted small">Top up to ${fmt(v)} mL with ${esc(x.diluent || 'your antibody buffer')}.</p>` : '<p class="muted small">Enter a volume above 0.</p>'; };
      vol.addEventListener('input', calc); calc();
    }
    loadHistory(x.reagent_code)();
  });
}
function openReagentForm(x, title) {
  const isNew = !x.id;
  const LISTS = { supplier: 1, location: 1, owner: 1, host: 1, clonality: 1, conjugate: 1, diluent: 1 };
  const PH = { location: 'choose a box below, or type a place', wb_dilution: 'e.g. 1:1000', if_dilution: 'e.g. 1:200', dilution: 'e.g. IHC 1:100', diluent: 'e.g. 5% BSA in TBST', band_kda: 'e.g. 32', validated_in: 'e.g. human muscle, C2C12', amount: 'e.g. 100 µL', form: 'e.g. powder, 1 M solution',
    target: 'protein, or e.g. Rabbit IgG', recipe_ref: 'recipe name, or a link to it', product_url: 'https://…', hazards: 'e.g. toxic: gloves and fume hood', used_in: 'e.g. RIPA buffer', rrid: 'e.g. AB_123456' };
  const temps = () => `<label>${REAGENT_LABELS.storage}<select name="storage"><option value="">Not set</option>${x.storage && !matchTemp(x.storage) ? `<option value="${esc(x.storage)}" selected>${esc(x.storage)} (not on the list)</option>` : ''}${TEMPS.map(([v, t]) => `<option value="${v}" ${matchTemp(x.storage) === v ? 'selected' : ''}>${t}</option>`).join('')}</select></label>`;
  const field = k => k === 'storage' ? temps() : !hasField(k) ? '' : `<label>${REAGENT_LABELS[k]}<input name="${k}" ${DATE_FIELDS.includes(k) ? 'type="date"' : ''} ${LISTS[k] ? `list="rl-${k}"` : ''} placeholder="${esc(PH[k] || '')}" value="${esc(x[k])}"></label>`;
  const two = (a, b) => `<div class="two">${field(a)}${field(b)}</div>`;
  const sel = (k, opts) => !hasField(k) ? '' : `<label>${REAGENT_LABELS[k]}<select name="${k}">${valuesOf([x], k).filter(v => !opts.includes(v)).concat(opts).map(o => `<option value="${esc(o)}" ${(x[k] || '') === o ? 'selected' : ''}>${esc(o || 'Not set')}</option>`).join('')}</select></label>`;
  const boxes = S.boxes.filter(b => b.unit_id).sort((a, b) => a.box_code.localeCompare(b.box_code, undefined, { numeric: true }));
  const at = matchLocation(x.location), off = x.location && !at;
  const locationFields = `<div class="two"><label>Location<select name="location"><option value="">Not set</option>${off ? `<option value="${esc(x.location)}" selected>${esc(x.location)} (not on the list)</option>` : ''}${locationOptions(at?.base)}</select></label>${field('storage')}</div>
      <label id="rg-pos-wrap" hidden>Position in the box<select id="rg-pos"></select></label><p class="hint" style="margin:0">Location not listed? Save without one, then add it under Settings → Reagent locations.</p>`;
  openPanel(title, `<form id="rg-form" class="form"><p class="hint" style="margin:0">Only the name is required. Fill in what you know, and anyone can add the rest later.</p>
    <fieldset><legend>The basics</legend><div class="form"><label>Name<input name="name" required value="${esc(x.name)}"></label>
      <div class="three"><label>ID (write on container)<input name="reagent_code" required value="${esc(x.reagent_code)}"></label>${sel('kind', KINDS)}${sel('status', STOCK)}</div>
      ${S.needsUpdate4 ? `${two('location', 'storage')}${boxes.length ? `<label>Kept in a tracked box?<select id="rg-box"><option value="">Choose a box to fill in the location…</option>${boxes.map(b => `<option value="${esc(boxLoc(b))}">${esc(`${b.box_code} · ${b.label || 'no label'} · ${boxLoc(b)}`)}</option>`).join('')}</select></label>` : ''}` : locationFields}
      ${two('amount', 'expiry_date')}</div></fieldset>
    <fieldset id="ab-fields" ${x.kind === 'Antibody' ? '' : 'hidden'}><legend>Antibody details</legend><div class="form"><div class="two">${sel('ab_role', ['', 'Primary', 'Secondary'])}${field('target')}</div>${two('host', 'conjugate')}${two('wb_dilution', 'if_dilution')}${two('dilution', 'diluent')}${two('band_kda', 'validated_in')}${two('clonality', 'rrid')}</div></fieldset>
    <fieldset><legend>Help for the next person</legend><div class="form">${hasField('how_to_use') ? `<label>${REAGENT_LABELS.how_to_use}<textarea class="prose" name="how_to_use" placeholder="What would you tell someone using this for the first time?">${esc(x.how_to_use)}</textarea></label>` : ''}${two('recipe_ref', 'product_url')}${two('hazards', 'owner')}</div></fieldset>
    <fieldset><legend>For reordering and records</legend><div class="form">${two('supplier', 'catalog_no')}${two('lot_no', 'form')}${two('date_received', 'date_opened')}${two('used_in', 'notes')}</div></fieldset>
    <div class="btn-row"><button class="btn primary" type="submit">${isNew ? 'Add' : 'Save'}</button><button class="btn" type="button" ${isNew ? 'data-act="close-panel"' : `data-act="open-reagent" data-id="${x.id}"`}>Cancel</button></div>
    ${['supplier', 'location', 'diluent'].map(k => datalist('rl-' + k, valuesOf(S.reagents, k))).join('')}${datalist('rl-owner', people())}
    ${datalist('rl-host', valuesOf(S.reagents, 'host', ['Rabbit', 'Mouse', 'Goat', 'Rat', 'Donkey']))}${datalist('rl-clonality', ['Monoclonal', 'Polyclonal'])}${datalist('rl-conjugate', valuesOf(S.reagents, 'conjugate', ['Unconjugated', 'HRP']))}</form>`, body => {
    const form = $('#rg-form', body);
    let suggested = x.reagent_code;
    form.elements.kind.addEventListener('change', e => {
      $('#ab-fields', body).hidden = e.target.value !== 'Antibody';
      const id = form.elements.reagent_code; if (isNew && id.value === suggested) id.value = suggested = nextReagentCode(e.target.value);
    });
    $('#rg-box', body)?.addEventListener('change', e => { if (e.target.value) form.elements.location.value = e.target.value; });
    const where = form.elements.location, pos = $('#rg-pos', body);
    const showPos = keep => {
      const b = S.boxes.find(y => y.unit_id && boxLoc(y) === where.value); $('#rg-pos-wrap', body).hidden = !b;
      pos.innerHTML = '<option value="">Not set</option>' + (b ? positions(b).map(p => `<option ${p === keep ? 'selected' : ''}>${p}</option>`).join('') : '');
    };
    if (pos) { showPos(at?.pos); where.addEventListener('change', () => showPos('')); }
    form.addEventListener('submit', ev => {
      ev.preventDefault();
      guard(async () => {
        const f = new FormData(form), row = savable(Object.fromEntries(REAGENT_FIELDS.map(k => [k, nullIfEmpty(f.get(k))])));
        if (pos?.value && row.location) row.location += '-' + pos.value;
        if (!row.name || !row.reagent_code) throw new Error('Name and ID are required.');
        if (row.product_url && !/^https?:\/\//i.test(row.product_url)) throw new Error('The product page needs to be a full link starting with https://');
        if (row.kind !== 'Antibody' && 'ab_role' in row) row.ab_role = null;
        const [saved] = isNew ? await API.insert('reagents', row) : await API.update('reagents', x.id, row);
        await refresh(); render(); openReagent(saved.id); toast(isNew ? `${row.reagent_code} added. Write that ID on the container.` : 'Saved.');
      });
    });
  }, true);
}

// ---------- Import from a spreadsheet ----------
const IMPORT_ALIASES = {
  reagent_code: ['reagent id', 'id'], name: ['item', 'name', 'reagent', 'reagent name', 'antibody', 'product', 'description'], kind: ['type', 'category', 'kind'], status: ['status', 'stock status'],
  location: ['location', 'location code', 'storage location'], storage: ['storage temp', 'storage temperature', 'storage', 'storage condition', 'temperature', 'temp'],
  amount: ['amount', 'quantity', 'qty', 'size', 'volume'], form: ['form', 'form concentration', 'concentration'], supplier: ['supplier', 'vendor', 'company', 'manufacturer', 'brand'],
  catalog_no: ['catalogue', 'catalog', 'catalogue number', 'catalog number', 'catalogue no', 'catalog no', 'cat', 'cat no', 'product number'], lot_no: ['lot', 'lot number', 'lot no', 'batch'],
  date_received: ['date received', 'received'], date_opened: ['date opened', 'opened'], expiry_date: ['expiry date', 'expiry', 'expires', 'expiration', 'expiration date'],
  target: ['target', 'antigen'], host: ['host', 'host species', 'species'], clonality: ['clonality'], conjugate: ['conjugate'], dilution: ['dilution', 'dilutions', 'working dilution', 'other dilutions'], validated_in: ['validated in', 'validated', 'works in', 'works in tested by us'],
  ab_role: ['primary or secondary', 'role', 'primary secondary'], wb_dilution: ['western blot dilution', 'wb dilution', 'wb'], if_dilution: ['immunofluorescence dilution', 'if dilution', 'if'], diluent: ['dilute in', 'diluent', 'antibody buffer'],
  band_kda: ['expected band kda', 'expected band', 'band size', 'molecular weight', 'mw', 'mw kda', 'kda'], rrid: ['rrid'], product_url: ['product page or datasheet', 'product page', 'datasheet', 'link', 'url', 'website'], recipe_ref: ['recipe'], how_to_use: ['how to use it', 'how to use', 'instructions', 'handling'],
  hazards: ['hazards', 'hazards and protection', 'hazard', 'hazard flag', 'hazard flags', 'safety'], used_in: ['used in', 'recipes', 'used in recipes'], owner: ['owner', 'who to ask'], notes: ['notes', 'note', 'comments', 'comment'] };
const normHead = h => String(h ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
function guessKind(v) {
  const t = String(v || '').toLowerCase(), exact = KINDS.find(k => k.toLowerCase() === t); if (exact) return exact;
  return /antibod/.test(t) ? 'Antibody' : /stock|buffer|prepared|solution/.test(t) ? 'Stock / buffer' : /media|medium|supplement|serum/.test(t) ? 'Media / supplement' : /kit/.test(t) ? 'Kit' : /chemical|purchased|powder|reagent/.test(t) || !t ? 'Chemical' : 'Other';
}
function planImport(sheets) { // sheets: [{ name, rows: [[cell text]] }]
  for (const { name, rows } of sheets) for (let i = 0; i < Math.min(rows.length, 15); i++) {
    const used = new Set();
    const cols = rows[i].map(h => { const n = normHead(h), k = n && Object.keys(IMPORT_ALIASES).find(f => !used.has(f) && IMPORT_ALIASES[f].includes(n) && hasField(f)); if (k) used.add(k); return k || null; });
    if (!used.has('name') || used.size < 2) continue;
    const key = x => [x.name, x.catalog_no, x.lot_no].map(v => String(v ?? '').trim().toLowerCase()).join('|');
    const seen = new Set(S.reagents.map(key)), codes = new Set(S.reagents.map(x => x.reagent_code)), out = [], odd = new Set(); let skipped = 0;
    for (const r of rows.slice(i + 1)) {
      const x = Object.fromEntries(REAGENT_FIELDS.map(k => [k, null])), extra = [];
      r.forEach((v, c) => { v = nullIfEmpty(v); if (v === null) return; if (cols[c]) x[cols[c]] = v; else if (rows[i][c]) extra.push(`${rows[i][c]}: ${v}`); });
      if (!x.name) continue;
      if (seen.has(key(x))) { skipped++; continue; } seen.add(key(x));
      for (const k of DATE_FIELDS) if (x[k]) { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(x[k]); if (m && !isNaN(new Date(m[0] + 'T00:00Z')) && new Date(m[0] + 'T00:00Z').toISOString().startsWith(m[0])) x[k] = m[0]; else { extra.push(`${REAGENT_LABELS[k]}: ${x[k]}`); x[k] = null; } }
      if (x.storage) { const t = matchTemp(x.storage); if (!t) { extra.push(`${REAGENT_LABELS.storage}: ${x.storage}`); odd.add(x.storage); } x.storage = t; }
      const kind = guessKind(x.kind); if (kind === 'Other' && x.kind && x.kind.toLowerCase() !== 'other') extra.push('Type: ' + x.kind); x.kind = kind;
      const st = STOCK.find(q => q.toLowerCase() === String(x.status || '').toLowerCase()); if (x.status && !st) extra.push('Status: ' + x.status); x.status = st || 'In stock';
      if (x.reagent_code && codes.has(x.reagent_code)) { extra.push('ID in file: ' + x.reagent_code); x.reagent_code = null; }
      if (!x.reagent_code) x.reagent_code = nextReagentCode(x.kind, codes); codes.add(x.reagent_code);
      x.notes = [x.notes, ...extra].filter(Boolean).join(' · ') || null;
      out.push(x);
    }
    return { sheet: name, rows: out, skipped, oddTemps: [...odd], unmapped: rows[i].filter((h, c) => h && !cols[c]) };
  }
  return null;
}
function openImport() {
  openPanel('Import reagents from Excel', `<div class="form"><div class="note">Choose an Excel or CSV file with a header row. It needs a column called <b>Item</b>, <b>Name</b> or <b>Reagent</b>. Other columns are matched by their headings, such as Supplier, Catalogue number, Lot, Location, Storage temp, Type and Expiry. Nothing is saved until you click Import.</div>
    <label>File<input type="file" id="imp-file" accept=".xlsx,.xls,.csv"></label><div id="imp-out"></div></div>`, body => {
    $('#imp-file', body).addEventListener('change', ev => guard(async () => {
      const file = ev.target.files[0]; if (!file) return;
      const out = $('#imp-out', body); out.textContent = 'Reading…';
      try {
        if (!window.XLSX) await loadScript('https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js');
        const wb = XLSX.read(await file.arrayBuffer(), { cellDates: true, dateNF: 'yyyy-mm-dd' });
        const plan = planImport(wb.SheetNames.map(n => ({ name: n, rows: XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, raw: false, defval: '', dateNF: 'yyyy-mm-dd' }) })));
        if (!plan) throw new Error('No header row found. The file needs a column called Item, Name or Reagent, plus at least one other matching column.');
        const off = S.needsUpdate4 ? [] : offList(plan.rows);
        if (!S.needsUpdate4) for (const x of plan.rows) { const l = matchLocation(x.location); if (l) x.location = joinLocation(l); }
        out.innerHTML = `<div class="preview"><b>${plan.rows.length}</b> to add from “${esc(plan.sheet)}”${plan.skipped ? ` · ${plan.skipped} skipped (same name, catalogue # and lot already present)` : ''}${plan.unmapped.length ? `<br>Kept in Notes: ${esc(plan.unmapped.join(', '))}` : ''}${plan.oddTemps.length ? `<br>Storage temperatures not on the list, so left blank and kept in Notes: ${esc(plan.oddTemps.join(', '))}` : ''}</div>
          <div class="scroll" style="margin:10px 0"><table class="list"><thead><tr><th>ID</th><th>Name</th><th>Type</th><th>Location</th></tr></thead><tbody>${plan.rows.slice(0, 8).map(x => `<tr><td>${esc(x.reagent_code)}</td><td>${esc(x.name)}</td><td>${esc(x.kind)}</td><td>${esc(x.location)}</td></tr>`).join('')}</tbody></table>${plan.rows.length > 8 ? `<p class="muted small">…and ${plan.rows.length - 8} more</p>` : ''}</div>
          ${off.length ? `<div class="note"><b>${off.length} location${off.length > 1 ? 's' : ''} in this file ${off.length > 1 ? "aren't" : "isn't"} on the lab's list.</b> Choose what to use for each one.</div><div class="places">${off.map((o, i) => `<div class="place-row"><span><b>${esc(o.text)}</b> <span class="muted">${o.rows.length} item${o.rows.length > 1 ? 's' : ''}</span></span>${placeChoice(o, i, true)}</div>`).join('')}</div>` : ''}
          <button class="btn primary" id="imp-go" ${plan.rows.length && !off.length ? '' : 'disabled'}>Import ${plan.rows.length}</button>`;
        const picks = $$('[data-off]', out); picks.forEach(p => p.addEventListener('change', () => { $('#imp-go', body).disabled = picks.some(q => !q.value); }));
        const place = async () => {
          for (const p of picks) {
            const o = off[+p.dataset.off]; if (o.done) continue;
            const loc = await resolvePlace(p.value, o.text); await refresh();
            for (const x of o.rows) { if (loc === null) x.notes = [x.notes, 'Location in file: ' + x.location].filter(Boolean).join(' · '); x.location = loc; }
            o.done = p.disabled = true;
          }
          picks.length = 0;
        };
        $('#imp-go', body).addEventListener('click', e => { e.target.disabled = true; guard(async () => { try { await place(); await API.insert('reagents', plan.rows.map(savable)); } catch (x) { e.target.disabled = false; throw x; } await refresh(); closePanel(); render(); toast(`Imported ${plan.rows.length} reagents.`); }); });
      } catch (e) { out.textContent = ''; throw e; }
    }));
  });
}

// ======================================================================
// Cell bank: a batch is one freeze-down; its vials are ordinary samples in boxes
// ======================================================================
function batchTable(rows) {
  if (!rows.length) return '<div class="muted">None to show.</div>';
  let h = `<div class="scroll"><table class="list"><thead><tr><th>Cell line</th><th>Passage</th><th>Vials left</th><th>Batch ID</th><th>Frozen</th><th>By</th><th>Mycoplasma</th><th>Where</th></tr></thead><tbody>`;
  for (const c of rows) {
    const left = vialsLeft(c.id), where = [...new Set(left.map(v => boxLoc(S.boxById.get(v.box_id))))];
    h += `<tr class="click" data-act="go" data-href="#/batch/${c.id}"><td><b>${esc(c.cell_line)}</b></td><td>${esc(passageText(c))}</td><td>${left.length} ${left.length && left.length <= LOW_VIALS ? '<span class="status warn">Low</span>' : ''}</td><td>${esc(c.batch_code)}</td><td>${esc(c.frozen_on)}</td><td>${esc(c.frozen_by)}</td><td>${mycoPill(c)}</td><td style="font-family:monospace">${esc(where.join(', '))}</td></tr>`;
  }
  return h + '</tbody></table></div>';
}
function viewCells() {
  if (S.needsUpdate) return '<h1>Cell bank</h1>' + UPDATE_NOTE;
  const sorted = [...S.cell_batches].sort((a, b) => a.cell_line.localeCompare(b.cell_line) || (a.passage ?? 999) - (b.passage ?? 999) || String(a.frozen_on).localeCompare(String(b.frozen_on)));
  const empty = sorted.filter(c => !vialsLeft(c.id).length), stocked = sorted.filter(c => vialsLeft(c.id).length);
  return `<h1>Cell bank</h1><p class="muted">One entry per freeze-down, lowest passage first. Click a batch to see or thaw its vials.</p>
    <div class="btn-row"><button class="btn primary" data-act="new-batch">+ Add freeze-down</button></div>
    <div class="section">${stocked.length ? batchTable(stocked) : '<div class="muted">No vials stored yet. Add a freeze-down, then place its vials in a box.</div>'}</div>
    ${empty.length ? `<div class="section"><div class="sec-title">No vials left, or not placed in a box yet</div>${batchTable(empty)}</div>` : ''}`;
}
function viewBatch(id) {
  const c = S.batchById.get(id); if (!c) return '<div class="section">Cell batch not found.</div>';
  const num = (a, b) => a.sample_code.localeCompare(b.sample_code, undefined, { numeric: true });
  const all = S.vials.get(id) || [], left = vialsLeft(id).sort(num), gone = all.filter(v => v.status !== 'In freezer').sort(num);
  const kv = [['Cell line', c.cell_line], ['Passage', passageText(c)], ['Frozen', [c.frozen_on, c.frozen_by].filter(Boolean).join(' by ')], ['Cells per vial', c.cells_per_vial], ['Freezing medium', c.medium], ['Source', c.source], ['Notes', c.notes]].filter(x => x[1]);
  return `<div class="crumbs"><a data-act="go" data-href="#/cells">Cell bank</a> › ${esc(c.batch_code)}</div><h1>${esc(c.batch_code)}</h1>
    <div class="chips"><span class="chip"><b>${left.length}</b> of ${all.length} vials left</span></div>
    <div class="btn-row"><button class="btn primary" data-act="add-vials" data-id="${c.id}">+ Add vials</button><button class="btn" data-act="edit-batch" data-id="${c.id}">Edit details</button><button class="btn" data-act="batch-history" data-id="${c.id}">History</button><button class="btn danger" data-act="delete-batch" data-id="${c.id}">Delete</button></div>
    <div class="section"><dl class="kv" style="margin:0">${kv.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('')}<dt>Mycoplasma</dt><dd>${mycoPill(c)}</dd></dl></div>
    <div class="section"><div class="sec-title">Vials in storage <span class="hint">click a vial to find it, move it or mark it thawed</span></div>${sampleTable(left)}</div>
    ${gone.length ? `<div class="section"><div class="sec-title">Thawed or removed</div>${sampleTable(gone)}</div>` : ''}`;
}
function openBatchForm(c) {
  const isNew = !c; c = c || { frozen_on: today(), frozen_by: S.user?.email || '', myco_result: 'Not tested' };
  const inp = (k, label, attr = '') => `<label>${label}<input name="${k}" ${attr} value="${esc(c[k])}"></label>`;
  openPanel(isNew ? 'New freeze-down' : `Edit ${c.batch_code}`, `<form id="cb-form" class="form">
    <div class="two">${inp('cell_line', 'Cell line', 'required list="cl-lines" placeholder="e.g. C2C12"')}${inp('passage', 'Passage number', 'type="number" min="0" step="1"')}</div>
    <div class="two">${inp('frozen_on', 'Date frozen', 'type="date"')}${inp('frozen_by', 'Frozen by', 'list="cl-people"')}</div>
    ${inp('batch_code', 'Batch ID (goes on every vial)', 'required')}
    <div class="two">${inp('cells_per_vial', 'Cells per vial', 'placeholder="e.g. 1 million"')}${inp('medium', 'Freezing medium', 'list="cl-medium"')}</div>
    ${inp('source', 'Source', 'placeholder="supplier, or lab it came from"')}
    <div class="two"><label>Mycoplasma result<select name="myco_result">${MYCO.map(m => `<option ${c.myco_result === m ? 'selected' : ''}>${m}</option>`).join('')}</select></label>${inp('myco_tested_on', 'Test date', 'type="date"')}</div>
    ${inp('notes', 'Notes')}
    <div class="btn-row"><button class="btn primary" type="submit">${isNew ? 'Save and add vials' : 'Save'}</button><button class="btn" type="button" data-act="close-panel">Cancel</button></div>
    ${datalist('cl-lines', valuesOf(S.cell_batches, 'cell_line'))}${datalist('cl-medium', valuesOf(S.cell_batches, 'medium'))}${datalist('cl-people', people())}</form>`, body => {
    const e = $('#cb-form', body).elements; let typed = !isNew;
    const suggest = () => { if (!typed) e.batch_code.value = e.cell_line.value.trim() ? [e.cell_line.value.trim().replace(/\s+/g, '-'), e.passage.value && 'P' + e.passage.value, e.frozen_on.value.replace(/-/g, '')].filter(Boolean).join('-') : ''; };
    ['cell_line', 'passage', 'frozen_on'].forEach(k => e[k].addEventListener('input', suggest));
    e.batch_code.addEventListener('input', () => { typed = true; });
    $('#cb-form', body).addEventListener('submit', ev => {
      ev.preventDefault();
      guard(async () => {
        const f = new FormData(ev.target), row = {};
        for (const k of ['cell_line', 'batch_code', 'frozen_on', 'frozen_by', 'cells_per_vial', 'medium', 'source', 'myco_result', 'myco_tested_on', 'notes']) row[k] = nullIfEmpty(f.get(k));
        row.passage = numOrNull(f.get('passage'));
        if (!row.cell_line || !row.batch_code) throw new Error('Cell line and batch ID are required.');
        const [saved] = isNew ? await API.insert('cell_batches', row) : await API.update('cell_batches', c.id, row);
        await refresh(); closePanel(); go('#/batch/' + saved.id); if (isNew) openAddVials(saved.id); else toast('Saved.');
      });
    });
  });
}
function openAddVials(id) {
  const c = S.batchById.get(id); if (!c) return;
  const free = b => positions(b).filter(p => !S.inBox.get(b.id)?.has(p));
  const boxes = S.boxes.filter(b => b.unit_id && free(b).length).sort((a, b) => isDewar(S.unitById.get(b.unit_id)) - isDewar(S.unitById.get(a.unit_id)) || a.box_code.localeCompare(b.box_code));
  const dewar = S.units.find(isDewar);
  const nodewar = !boxes.some(b => isDewar(S.unitById.get(b.unit_id)));
  const hint = nodewar && dewar ? `<div class="preview">There's no box with space in the ${esc(dewar.name)} yet. <a href="#/rack/${dewar.id}/1/1" data-act="go" data-href="#/rack/${dewar.id}/1/1">Open rack 1</a>, click + to add a box, then come back to this batch and click “Add vials”.</div>` : '';
  if (!boxes.length) return openPanel(`Add vials · ${c.batch_code}`, hint || '<p>Add a box to a storage unit first, then come back to this batch.</p>');
  openPanel(`Add vials · ${c.batch_code}`, `<form id="av-form" class="form">${hint}
    <label>Box<select name="box">${boxes.map(b => `<option value="${b.id}">${esc(`${b.box_code} · ${boxLoc(b)} · ${b.label || 'no label'} (${free(b).length} free)`)}</option>`).join('')}</select></label>
    <div class="two"><label>How many vials<input name="count" type="number" min="1" value="5" required></label><label>First position<select name="start"></select></label></div>
    <div class="preview" id="av-prev"></div><div class="btn-row"><button class="btn primary" type="submit">Add vials</button><button class="btn" type="button" data-act="close-panel">Cancel</button></div></form>`, body => {
    const form = $('#av-form', body), e = form.elements;
    const plan = () => {
      const b = S.boxById.get(e.box.value), fr = free(b), pos = fr.slice(Math.max(0, fr.indexOf(e.start.value))), n = parseInt(e.count.value, 10) || 0;
      const last = (S.vials.get(id) || []).reduce((m, v) => Math.max(m, v.sample_code.startsWith(c.batch_code + '-') ? +(/-(\d+)$/.exec(v.sample_code)?.[1] || 0) : 0), 0);
      const ids = Array.from({ length: Math.min(Math.max(n, 0), 200) }, (_, i) => `${c.batch_code}-${String(last + i + 1).padStart(2, '0')}`);
      return { b, ids, pos, err: n < 1 ? 'Enter how many vials.' : n > pos.length ? `Only ${pos.length} empty positions from ${pos[0]} onward.` : '' };
    };
    const show = () => { const p = plan(), el = $('#av-prev', body); el.className = 'preview' + (p.err ? ' err' : ''); el.textContent = p.err || `${p.ids[0]}${p.ids.length > 1 ? ' … ' + p.ids.at(-1).slice(c.batch_code.length + 1) : ''} → ${p.b.box_code} ${p.pos[0]}${p.ids.length > 1 ? ' … ' + p.pos[p.ids.length - 1] : ''}`; };
    const fill = () => { e.start.innerHTML = free(S.boxById.get(e.box.value)).map(p => `<option>${p}</option>`).join(''); show(); };
    e.box.addEventListener('change', fill); e.start.addEventListener('change', show); e.count.addEventListener('input', show); fill();
    form.addEventListener('submit', ev => {
      ev.preventDefault();
      guard(async () => {
        const p = plan(); if (p.err) throw new Error(p.err);
        await API.insert('samples', p.ids.map((code, i) => ({ sample_code: code, box_id: p.b.id, position: p.pos[i], status: 'In freezer', sample_type: 'Cell vial', cell_batch_id: id, date_stored: c.frozen_on || today(), stored_by: c.frozen_by || S.user?.email || null })));
        await refresh(); closePanel(); render(); toast(`Added ${p.ids.length} vial${p.ids.length > 1 ? 's' : ''} to ${p.b.box_code}.`);
      });
    });
  });
}

const patchReagent = (el, patch, msg) => guard(async () => { await API.update('reagents', el.dataset.id, patch); await refresh(); render(); openReagent(el.dataset.id); toast(msg); });
const STOCK_ACTIONS = {
  'open-reagent': el => openReagent(el.dataset.id),
  'reagent-flag': el => { S.rf = { q: '', kind: '', done: false, flag: el.dataset.flag }; closePanel(); go('#/reagents'); },
  'reagent-tab': el => { S.rf.kind = el.dataset.kind; render(); },
  'new-reagent': el => openReagentForm({ ab_role: el.dataset.kind === 'Antibody' ? 'Primary' : '', reagent_code: nextReagentCode(el.dataset.kind), kind: el.dataset.kind, status: 'In stock', date_received: today(), owner: S.user?.email }, el.dataset.kind === 'Antibody' ? 'New antibody' : 'New reagent'),
  'edit-reagent': el => { const x = S.reagents.find(y => y.id === el.dataset.id); openReagentForm(x, `Edit ${x.reagent_code}`); },
  'copy-reagent': el => { const x = S.reagents.find(y => y.id === el.dataset.id); openReagentForm({ ...x, id: null, reagent_code: nextReagentCode(x.kind), status: 'In stock', lot_no: '', date_received: today(), date_opened: '', expiry_date: '' }, `New lot of ${x.name}`); },
  'reagent-status': el => patchReagent(el, { status: el.dataset.status }, `Marked ${el.dataset.status}.`),
  'reagent-opened': el => patchReagent(el, { date_opened: today() }, 'Opening date saved.'),
  'delete-reagent': el => guard(async () => {
    const x = S.reagents.find(y => y.id === el.dataset.id);
    if (!await ask(`Permanently delete ${x.reagent_code} (${x.name})? Use this only for entries made by mistake.`)) return;
    await API.remove('reagents', x.id); await refresh(); closePanel(); render(); toast('Record deleted.');
  }),
  'import-reagents': () => openImport(),
  'new-batch': () => openBatchForm(null),
  'edit-batch': el => openBatchForm(S.batchById.get(el.dataset.id)),
  'add-vials': el => openAddVials(el.dataset.id),
  'batch-history': el => { const c = S.batchById.get(el.dataset.id); openPanel(`${c.batch_code} · history`, `<div id="stock-hist" data-code="${esc(c.batch_code)}" class="muted">Loading…</div>`, loadHistory(c.batch_code)); },
  'delete-batch': el => guard(async () => {
    const c = S.batchById.get(el.dataset.id);
    if ((S.vials.get(c.id) || []).length) throw new Error('This batch has vial records, so it is kept for the history. Mark the vials as thawed or discarded instead.');
    if (!await ask(`Delete ${c.batch_code}? Use this only for entries made by mistake.`)) return;
    await API.remove('cell_batches', c.id); await refresh(); go('#/cells'); toast('Deleted.');
  }),
};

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
    if (!await ask(`Move box ${b.box_code} to ${placeText(u, d)}?`)) return;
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
  'log-box': el => { go('#/box/' + el.dataset.id); openAddSamples(el.dataset.id); },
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
    else if (el.dataset.entity === 'reagent') { const x = S.reagents.find(y => y.reagent_code === code); if (x) openReagent(x.id); else toast('That reagent record no longer exists.', true); }
    else if (el.dataset.entity === 'cell batch') { const c = S.cell_batches.find(y => y.batch_code === code); if (c) { closePanel(); go('#/batch/' + c.id); } else toast('That cell batch no longer exists.', true); }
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
    const c = S.batchById.get(s.cell_batch_id), left = c ? vialsLeft(c.id).length : 0;
    const warn = c && left <= 1 ? `This is the LAST vial of ${c.batch_code}. ` : '';
    if (!await ask(`${warn}Mark ${s.sample_code} as “${c && st === 'Used up' ? 'Thawed (used up)' : st}”? Its position will be freed.`)) return;
    await API.update('samples', s.id, { status: st }); await refresh(); closePanel(); render(); toast(`${s.sample_code}: ${st}`);
  }),
  'delete-sample': el => guard(async () => {
    const s = S.sampleById.get(el.dataset.id);
    if (!await ask(`Permanently delete the record for ${s.sample_code}? Use this only for entries made by mistake.`)) return;
    await API.remove('samples', s.id); await refresh(); closePanel(); render(); toast('Record deleted.');
  }),
  ...STOCK_ACTIONS, ...PLACE_ACTIONS,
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
// A stray click beside the centred form shouldn't throw away what was typed; use Cancel, ✕ or Esc
$('#scrim').addEventListener('click', () => { if (!$('#panel').classList.contains('centred')) closePanel(); });

// ======================================================================
// Export
// ======================================================================
function loadScript(src) { return new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = () => rej(new Error('Could not load ' + src)); document.head.appendChild(s); }); }
async function exportXlsx() {
  toast('Preparing export…');
  const samples = S.samples.map(s => ({ 'Sample ID': s.sample_code, Status: s.status, Location: sampleLoc(s), Box: S.boxById.get(s.box_id)?.box_code ?? '', Position: s.position ?? '',
    Project: s.project ?? '', 'Participant / subject': subj(s), 'Timepoint / condition': tpt(s), 'Cell batch': S.batchById.get(s.cell_batch_id)?.batch_code ?? '', 'Sample type': s.sample_type ?? '', 'Aliquot #': s.aliquot ?? '',
    'Volume (µL)': s.volume_ul ?? '', 'Date stored': s.date_stored ?? '', 'Stored by': s.stored_by ?? '', Notes: s.notes ?? '', 'Last changed': s.updated_at ?? '', 'Changed by': s.updated_by ?? '' }));
  const boxes = S.boxes.map(b => ({ 'Box ID': b.box_code, Label: b.label ?? '', Location: boxLoc(b), 'Storage unit': S.unitById.get(b.unit_id)?.name ?? '', Shelf: b.shelf ?? '', Rack: b.rack ?? '',
    Row: b.drawer ?? '', Place: b.slot ?? '', Size: `${b.rows}x${b.cols}`, 'Samples in box': filled(b.id), Owner: b.owner ?? '', Project: b.project ?? '', Notes: b.notes ?? '' }));
  const reagents = S.reagents.map(x => Object.fromEntries(REAGENT_FIELDS.map(k => [REAGENT_LABELS[k], x[k] ?? ''])));
  const cells = S.cell_batches.map(c => ({ 'Batch ID': c.batch_code, 'Cell line': c.cell_line, Passage: c.passage ?? '', 'Vials left': vialsLeft(c.id).length, 'Frozen on': c.frozen_on ?? '', 'Frozen by': c.frozen_by ?? '',
    'Cells per vial': c.cells_per_vial ?? '', 'Freezing medium': c.medium ?? '', Source: c.source ?? '', Mycoplasma: c.myco_result, 'Mycoplasma test date': c.myco_tested_on ?? '', Notes: c.notes ?? '' }));
  const log = (await API.activity({ limit: 20000 })).map(r => ({ When: r.at, Who: r.actor, Action: r.action, Item: r.code, Details: r.details }));
  const name = `sample-tracker-${today()}`;
  try {
    if (!window.XLSX) await loadScript('https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js');
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(samples), 'Samples');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(boxes), 'Boxes');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(reagents), 'Reagents');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(cells), 'Cell bank');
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
  const maybeRefresh = async () => { if (document.hidden || !S.user || Date.now() - S.lastLoad < 30000 || !$('#panel').hidden || $('#log-q')?.value) return; try { await refresh(); render(); } catch { /* offline */ } };
  window.addEventListener('focus', maybeRefresh);
  setInterval(maybeRefresh, 60000);
}
boot();
