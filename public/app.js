/* ENDO Clinic Operations — dashboard (no build step).
   All data comes from /api/*. Text is always inserted with textContent, never as HTML. */
'use strict';

// ---------------------------------------------------------------- helpers
const $ = (id) => document.getElementById(id);

// append() would print "null" for skipped optional parts: ignore null / undefined / false
{
  const nativeAppend = Element.prototype.append;
  Element.prototype.append = function (...nodes) { return nativeAppend.apply(this, nodes.filter((n) => n !== null && n !== undefined && n !== false)); };
}

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === 'value') el.value = v;
      else if (v === true) el.setAttribute(k, '');
      else el.setAttribute(k, v);
    }
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid === undefined || kid === null || kid === false) continue;
    el.appendChild(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

const svg = (paths, size = 13) => {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('width', size); s.setAttribute('height', size); s.setAttribute('viewBox', '0 0 24 24');
  s.setAttribute('fill', 'none'); s.setAttribute('stroke', 'currentColor'); s.setAttribute('stroke-width', '2');
  s.setAttribute('stroke-linecap', 'round'); s.setAttribute('stroke-linejoin', 'round'); s.setAttribute('aria-hidden', 'true');
  for (const d of paths) { const p = document.createElementNS('http://www.w3.org/2000/svg', 'path'); p.setAttribute('d', d); s.appendChild(p); }
  return s;
};
const bellIcon = () => svg(['M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9', 'M13.7 21a2 2 0 0 1-3.4 0']);

async function apiFetch(path, method, body) {
  const res = await fetch('/api/' + path, {
    method, credentials: 'same-origin',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = {};
  try { data = await res.json(); } catch { /* empty */ }
  if (!res.ok) { const e = new Error(data.error || 'Error ' + res.status); e.status = res.status; throw e; }
  return data;
}

// ---- Speed (Dec 2026): show the last copy at once, refresh it in the background.
// Every page waits ~0.5-1.5 s per request because the database is in London and the server in the US.
// For these read-only lists the browser keeps the last answer and shows it immediately; the fresh
// answer is fetched behind the scenes and the page redraws only if something changed. Any save
// (POST) clears the copies, so after a change the next screen is always fresh.
const SWR = /^(reference|board|duties|bookings\?list=upcoming|n2o-bookings\?list=upcoming|queues|me|announce)(\?|$)/;
const SWR_MAX_AGE = 12 * 3600e3, SWR_GAP = 20e3;
const swrKey = (path) => path.replace(/([?&])t=\d+&?/g, '$1').replace(/[?&]$/, '');
const inflight = new Map();
const swrStore = {
  get(k) { try { const v = JSON.parse(localStorage.getItem('swr:' + k) || 'null'); return v && Date.now() - v.at < SWR_MAX_AGE ? v : null; } catch { return null; } },
  set(k, data) { try { localStorage.setItem('swr:' + k, JSON.stringify({ at: Date.now(), data })); } catch { /* full or blocked */ } },
  clear() { try { Object.keys(localStorage).filter((k) => k.startsWith('swr:')).forEach((k) => localStorage.removeItem(k)); } catch { /* blocked */ } },
};
const lastCheck = new Map();
let redrawTimer = null;
function freshArrived(key, data) {
  // forget what the page kept in memory for this list, then redraw (not while someone is typing)
  if (key.startsWith('reference')) S.ref = data;
  else if (key.startsWith('board')) { S.board = null; S.boardsCache = {}; }
  else if (key.startsWith('bookings')) S.bookings = null;
  else if (key.startsWith('n2o-bookings')) S.n2o = null;
  else if (key.startsWith('queues')) S.queues = null;
  else if (key === 'me') S.me = data.user || null;
  clearTimeout(redrawTimer);
  redrawTimer = setTimeout(() => {
    const a = document.activeElement;
    const busy = (a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)) || ($('dlg') && $('dlg').open);
    if (!busy) render();
  }, 250);
}
function revalidate(path, key) {
  if (inflight.has(key)) return inflight.get(key);
  const p = apiFetch(path, 'GET').then((data) => {
    const before = swrStore.get(key);
    swrStore.set(key, data);
    if (before && JSON.stringify(before.data) !== JSON.stringify(data)) freshArrived(key, data);
    return data;
  }).finally(() => inflight.delete(key));
  inflight.set(key, p);
  lastCheck.set(key, Date.now());
  return p;
}
async function api(path, { method = 'GET', body } = {}) {
  if (method !== 'GET') { swrStore.clear(); return apiFetch(path, method, body); }
  const key = swrKey(path);
  if (!SWR.test(key)) return apiFetch(path, 'GET');
  const cached = swrStore.get(key);
  if (!cached) return revalidate(path, key);               // first time: wait for the network
  if (Date.now() - (lastCheck.get(key) || 0) > SWR_GAP) revalidate(path, key).catch(() => {});
  return cached.data;                                       // instant
}

let toastTimer;
function toast(text) {
  const t = $('toast'); t.textContent = text; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 4000);
}

// ---------------------------------------------------------------- dates (Riyadh)
const riyadhIso = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const TODAY = () => riyadhIso();
const riyadhClock = () => new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Riyadh', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date());
const isoToDate = (iso) => new Date(iso + 'T12:00:00Z');
const addDays = (iso, n) => { const d = isoToDate(iso); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const dow = (iso) => isoToDate(iso).getUTCDay();
const isWeekend = (iso) => dow(iso) === 5 || dow(iso) === 6;
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const fmtDay = (iso) => { const d = isoToDate(iso); return `${DAYS[d.getUTCDay()].slice(0, 3)} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`; };
const fmtLong = (iso) => { const d = isoToDate(iso); return `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`; };
const nextWorkday = (iso, dir = 1) => { let d = addDays(iso, dir); while (isWeekend(d)) d = addDays(d, dir); return d; };
const daysBetween = (a, b) => Math.round((isoToDate(b) - isoToDate(a)) / 86400e3);

// ---------------------------------------------------------------- state
const S = {
  mTab: 'board',     // phone quick tab on the daily page
  me: null,
  ref: null,          // reference lists
  tab: 'assign',
  date: TODAY(),
  board: null,        // { date, assignments }
  boardsCache: {},    // public boards for other dates (find my clinic, bookings)
  bookings: null, queues: null, history: null,
  compliance: null, appraisals: null, staffAdmin: null, staffMsg: null,
};

const DUTY_TYPES = ['INSTRUMENTS', 'CRASH_CART'];
const isCic = () => S.me && S.me.role === 'ADMIN' && !S.me.mustChange;
const isStaff = () => S.me && !S.me.mustChange;
const canEditDay = () => isCic() || (S.me && S.me.inCharge && S.date === TODAY());

// ?embed=1 : the clean read-only board for a SharePoint page (no header, tabs, sign-in or forms)
const EMBED = new URLSearchParams(location.search).has('embed');
const TABS = [
  { id: 'assign', label: 'Daily Assignment', who: 'public' },
  { id: 'planner', label: 'Schedule Planner', who: 'cic' },
  { id: 'timetable', label: 'Timetable', who: 'cic' },
  { id: 'workload', label: 'Workload & rotations', who: 'cic' },
  { id: 'inventory', label: 'Clinic inventory', who: 'staff' },
  { id: 'compliance', label: 'Daily checklists Compliance', who: 'staff' },
  { id: 'appraisals', label: 'Annual Appraisal', who: 'staff' },
  { id: 'staff', label: 'Staff & logins', who: 'realcic' },
  { id: 'log', label: 'Assignment log', who: 'cic' },
];
// Extra pages register themselves here (see pages.js).
const PAGES = {};
const tabAllowed = (t) => t.who === 'public' || (t.who === 'staff' && isStaff()) || (t.who === 'cic' && isCic()) || (t.who === 'realcic' && isCic() && !S.me.acting);

// ---------------------------------------------------------------- reference helpers
const refMaps = () => {
  if (S.ref._maps) return S.ref._maps;
  const cats = Object.fromEntries(S.ref.categories.map((c) => [c.category_code, c]));
  const docs = Object.fromEntries(S.ref.doctors.map((d) => [Number(d.doctor_id), d]));
  const staff = Object.fromEntries(S.ref.staff.map((s) => [Number(s.staff_id), s]));
  const types = Object.fromEntries(S.ref.types.map((t) => [t.type_code, t]));
  return (S.ref._maps = { cats, docs, staff, types });
};
function catStyle(code) {
  const c = code && refMaps().cats[code];
  return c ? { background: c.chip_bg, color: c.chip_fg, borderColor: c.chip_bg } : { background: '#FFFFFF', color: '#17262B', borderColor: '#9AA49F', borderStyle: 'dashed' };
}
const catLabel = (code) => code || '?';

// ---------------------------------------------------------------- routing
function readHash() {
  const [tab, param] = location.hash.replace(/^#\/?/, '').split('/');
  if (tab && TABS.some((t) => t.id === tab)) S.tab = tab;
  if (param && /^\d{4}-\d{2}-\d{2}$/.test(param)) S.date = param;
  S.param = param || null;
}
function go(tab, date) {
  if (tab && tab !== S.tab) { S.staffMsg = null; S.param = null; }
  S.tab = tab || S.tab;
  if (date) S.date = date;
  const hash = '#/' + S.tab + (S.tab === 'assign' && S.date !== TODAY() ? '/' + S.date : '');
  if (location.hash !== hash) history.replaceState(null, '', hash);
  render();
}

// ---------------------------------------------------------------- header
function renderHeader() {
  const nav = $('tabs'); nav.textContent = '';
  for (const t of TABS.filter(tabAllowed)) {
    nav.appendChild(h('button', { type: 'button', class: 'tab', 'aria-current': S.tab === t.id ? 'page' : null, onclick: () => go(t.id) }, t.label));
  }
  $('todayLabel').textContent = fmtLong(TODAY());
  $('roleLabel').textContent = !S.me ? 'Public view · read only'
    : S.me.acting ? `${S.me.name} · in charge today`
    : S.me.role === 'ADMIN' ? `${S.me.name} · CIC`
    : `${S.me.name} · Staff${S.me.inCharge ? ' · in charge (' + S.me.inChargeSession + ')' : ''}`;
  $('authBtn').textContent = S.me ? 'Sign out' : (matchMedia('(max-width: 700px)').matches ? 'Sign in' : 'Staff sign in');
  // phones: the tabs live in a ☰ menu (only when there is more than one), with Sign out at the end
  $('roleLabelM').textContent = $('roleLabel').textContent;
  const many = TABS.filter(tabAllowed).length > 1;
  $('menuBtn').hidden = !many;
  document.body.classList.toggle('has-menu', many);
  if (S.me) nav.appendChild(h('button', { type: 'button', class: 'tab m-flex menu-proto', onclick: () => $('protoBtn').click() }, 'Department Protocol'));
  if (S.me) nav.appendChild(h('button', { type: 'button', class: 'tab m-flex menu-signout', onclick: () => $('authBtn').click() }, 'Sign out'));
  setMenu(false);
}
function setMenu(open) {
  document.body.classList.toggle('menu-open', open);
  $('menuBtn').setAttribute('aria-expanded', String(open));
  $('menuBtn').setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
}

// ---------------------------------------------------------------- dialogs
function openDialog(build) {
  const dlg = $('dlg'), body = $('dlgBody');
  body.textContent = '';
  build(body, () => dlg.close());
  if (!dlg.open) dlg.showModal();
}

function signInDialog() {
  openDialog((body, close) => {
    const msg = h('div', { class: 'msg bad', hidden: true, role: 'alert' });
    const id = h('input', { class: 'in', autocomplete: 'username', required: true, id: 'siId' });
    const pw = h('input', { class: 'in', type: 'password', autocomplete: 'current-password', required: true, id: 'siPw' });
    const form = h('form', { class: 'dlg', style: { padding: 0 } },
      h('h3', null, 'Staff sign in'),
      h('label', { class: 'f' }, 'Staff ID', id),
      h('label', { class: 'f' }, 'Password', pw),
      msg,
      h('div', { class: 'actions' },
        h('button', { type: 'button', class: 'btn', onclick: close }, 'Cancel'),
        h('button', { type: 'submit', class: 'btn dark' }, 'Sign in')),
      h('div', { class: 'hint' }, 'Forgot your password? Ask the CIC for a new temporary one.'));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('login', { method: 'POST', body: { employee_no: id.value, password: pw.value } });
        close(); await loadMe(); S.board = null; S.date = TODAY(); render();
      } catch (err) { msg.textContent = err.message; msg.hidden = false; }
    });
    body.appendChild(form);
    setTimeout(() => id.focus(), 30);
  });
}

function changePasswordDialog() {
  openDialog((body) => {
    const msg = h('div', { class: 'msg bad', hidden: true, role: 'alert' });
    const cur = h('input', { class: 'in', type: 'password', autocomplete: 'current-password', required: true });
    const nw = h('input', { class: 'in', type: 'password', autocomplete: 'new-password', required: true });
    const nw2 = h('input', { class: 'in', type: 'password', autocomplete: 'new-password', required: true });
    const form = h('form', { class: 'dlg', style: { padding: 0 } },
      h('h3', null, 'Choose your own password'),
      h('div', { class: 'note' }, 'You signed in with a temporary password. Pick a new one (8+ characters, letters and numbers).'),
      h('label', { class: 'f' }, 'Temporary password', cur),
      h('label', { class: 'f' }, 'New password', nw),
      h('label', { class: 'f' }, 'Repeat new password', nw2),
      msg,
      h('div', { class: 'actions' }, h('button', { type: 'submit', class: 'btn dark' }, 'Save password')));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (nw.value !== nw2.value) { msg.textContent = 'The two new passwords are different.'; msg.hidden = false; return; }
      try {
        await api('change-password', { method: 'POST', body: { current_password: cur.value, new_password: nw.value } });
        $('dlg').close(); await loadMe(); render(); toast('Password saved.');
      } catch (err) { msg.textContent = err.message; msg.hidden = false; }
    });
    body.appendChild(form);
  });
  $('dlg').addEventListener('cancel', (e) => { if (S.me && S.me.mustChange) e.preventDefault(); }, { once: true });
}

// ---------------------------------------------------------------- data loading
async function loadMe() {
  try { S.me = (await api('me')).user; } catch { S.me = null; }
  if (S.me && S.me.mustChange) changePasswordDialog();
  if (S.me && !S.me.mustChange) { claimDevice(); nudgeNotifications(); }
}
// Phones only: until alerts are on for this phone, ask every time the app opens or someone signs in.
let NUDGED = false;
async function nudgeNotifications() {
  if (NUDGED) return;
  const phone = /iPhone|iPad|iPod|Android/.test(navigator.userAgent);
  if (!phone) return;
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
  const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  const canPush = 'serviceWorker' in navigator && 'PushManager' in window && typeof Notification !== 'undefined';
  let text, action = null;
  if (!canPush) {
    if (!ios || standalone) return;              // a browser that can't receive alerts at all: nothing to ask
    text = 'To get your alerts on iPhone: tap Share, then "Add to Home Screen". Open ENDO Ops from your home screen and turn notifications on.';
  } else if (Notification.permission === 'denied') {
    text = ios ? 'Notifications are blocked for ENDO Ops. Open iPhone Settings → Notifications → ENDO Ops and turn on Allow Notifications.'
      : 'Notifications are blocked for this site. Tap the lock icon next to the address (or Chrome ⋮ → Settings → Site settings → Notifications) and allow them, then reopen the app.';
  } else if (Notification.permission === 'granted' && await currentSub()) {
    return;                                        // all set
  } else {
    text = 'Get your assignments, duties, surgeries and PPM reminders on this phone. Alerts come only between 7:30 AM and 4:30 PM.';
    action = 'Turn on notifications';
  }
  NUDGED = true;
  setTimeout(() => {
    if ($('dlg').open) return;                     // don't cover another dialog (e.g. new password)
    openDialog((body, close) => {
      body.append(h('h3', null, 'Turn on phone notifications'), h('p', { class: 'note', style: { fontSize: '14px', lineHeight: 1.5 } }, text),
        h('div', { class: 'actions' }, h('button', { type: 'button', class: 'btn', onclick: close }, action ? 'Not now' : 'OK'),
          action ? h('button', { type: 'button', class: 'btn primary', onclick: async () => { close(); await enablePush(); } }, action) : null));
    });
  }, 600);
}
// Alerts belong to the person signed in on this phone: claim the phone on sign-in, release it on sign-out.
async function currentSub() {
  try {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) return null;
    const reg = await navigator.serviceWorker.getRegistration();
    return reg ? await reg.pushManager.getSubscription() : null;
  } catch { return null; }
}
async function claimDevice() {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  const sub = await currentSub();
  if (!sub) return;
  const label = (/iPhone|iPad/.test(navigator.userAgent) ? 'iPhone' : /Android/.test(navigator.userAgent) ? 'Android' : 'Computer');
  api('push-subscribe', { method: 'POST', body: { subscription: sub.toJSON(), label } }).catch(() => {});
}
async function releaseDevice() {
  const sub = await currentSub();
  if (sub) await api('push-subscribe', { method: 'POST', body: { action: 'remove', endpoint: sub.endpoint } }).catch(() => {});
}
async function loadRef() { if (!S.ref) S.ref = await api('reference'); }
async function loadBoard(date, { live = !!S.me } = {}) {
  return api(`board?date=${date}${live && S.me && !S.me.mustChange ? '&live=1&t=' + Date.now() : ''}`);
}
async function publicBoard(date) {
  if (!S.boardsCache[date]) S.boardsCache[date] = api(`board?date=${date}${isCic() ? '&live=1&t=' + Date.now() : ''}`).catch((e) => { delete S.boardsCache[date]; throw e; });
  return S.boardsCache[date];
}

// ---------------------------------------------------------------- board model
function groupsFor(rows) {
  const by = new Map();
  for (const r of rows) {
    const k = r.assignment_group_id;
    if (!by.has(k)) by.set(k, []);
    by.get(k).push(r);
  }
  return [...by.values()];
}

// "Other" shows the task that was typed for it; other duties add their note after the name.
function dutyLabel(r, name) {
  const n = (r.notes || '').trim();
  if (r.type_code === 'OTHER') return n || name || 'Other';
  return (name || r.type_name) + (n && !/^Booking #\d+$/.test(n) ? ' · ' + n : '');
}
function chipFor(group, homeClinic) {
  const first = group[0];
  const { types } = refMaps();
  const t = types[first.type_code] || { category: first.category, type_name: first.type_name };
  if (first.type_code === 'SURGERY') {
    return [h('span', { class: 'chip surg', title: 'Surgery' }, group.map((g) => g.doctor_name).filter(Boolean).join(' + '),
      first.clinic_id ? h('span', { class: 'tag' }, 'Cl ' + first.clinic_id) : null)];
  }
  if (first.type_code === 'IN_CHARGE') return [h('span', { class: 'chip charge' }, bellIcon(), 'In charge')];
  if (t.category === 'UNAVAILABLE') return [h('span', { class: 'chip off' }, t.type_name || first.type_name)];
  if (t.category === 'DUTY') return [h('span', { class: 'chip duty' }, dutyLabel(first, first.type_name))];
  // clinical: one chip per doctor
  return group.map((g) => {
    const away = g.clinic_id && Number(g.clinic_id) !== Number(homeClinic);
    return h('span', { class: 'chip', style: catStyle(g.doctor_category) },
      h('span', { class: 'cat' }, catLabel(g.doctor_category)),
      g.doctor_name || g.type_name,
      first.type_code === 'PEDO' ? ' · PEDO' : null,
      away ? h('span', { class: 'tag' }, 'Cl ' + g.clinic_id) : null);
  });
}

function boardModel(assignments) {
  const staff = [...S.ref.staff].sort((a, b) => (a.home_clinic_id ?? 999) - (b.home_clinic_id ?? 999) || a.display_name.localeCompare(b.display_name));
  const bySid = new Map();
  for (const a of assignments) {
    if (DUTY_TYPES.includes(a.type_code)) continue; // shown in the Daily duties card instead
    const k = Number(a.staff_id);
    if (!bySid.has(k)) bySid.set(k, []);
    bySid.get(k).push(a);
  }
  // also show staff not in the reference list (e.g. CIC covering)
  const known = new Set(staff.map((s) => Number(s.staff_id)));
  for (const [sid, rows] of bySid) if (!known.has(sid)) staff.push({ staff_id: sid, display_name: rows[0].staff_name, home_clinic_id: null });

  return staff.map((s) => {
    const rows = bySid.get(Number(s.staff_id)) || [];
    const am = rows.filter((r) => r.session_code === 'AM' || r.session_code === 'DAY');
    const pm = rows.filter((r) => r.session_code === 'PM' || r.session_code === 'DAY');
    const unavailable = rows.length > 0 && rows.every((r) => r.category === 'UNAVAILABLE');
    return { staff: s, am, pm, rows, unavailable };
  });
}

function kpis(assignments, model) {
  const onDuty = model.filter((m) => m.rows.some((r) => r.category !== 'UNAVAILABLE')).length;
  const off = model.filter((m) => m.unavailable).length;
  const docs = (sess) => new Set(assignments.filter((a) => a.doctor_id && (a.session_code === sess || a.session_code === 'DAY')).map((a) => a.doctor_id)).size;
  const surg = new Set(assignments.filter((a) => a.type_code === 'SURGERY').map((a) => a.assignment_group_id)).size;
  const card = (l, v, s) => h('div', { class: 'kpi' }, h('div', { class: 'l' }, l), h('div', { class: 'v' }, v), h('div', { class: 's' }, s));
  return h('div', { class: 'kpis' },
    card('On duty', onDuty, `of ${S.ref.staff.length} staff`),
    card('Not available', off, 'leave, excuse or sick leave'),
    card('Doctors in session', `${docs('AM')} · ${docs('PM')}`, 'AM · PM'),
    card('Surgeries', surg, surg === 1 ? 'surgery today' : 'surgeries'));
}

// ---------------------------------------------------------------- phone layout (Dec 2026)
// On screens up to 700 px the board is drawn as one card per assistant with AM and PM side by side.
// Every chip with a doctor (and surgery) carries the clinic number; in charge, duties without a doctor,
// leave and excuse carry none. Desktop keeps the table.
function mChips(group, homeClinic) {
  const first = group[0];
  const { types } = refMaps();
  const t = types[first.type_code] || { category: first.category, type_name: first.type_name };
  const tag = (c) => (c ? h('span', { class: 'mtag' }, String(c)) : null);
  if (first.type_code === 'SURGERY') {
    return [h('span', { class: 'mchip surg' }, h('span', null, 'Surgery · ' + group.map((g) => g.doctor_name).filter(Boolean).join(' + ')), tag(first.clinic_id || homeClinic))];
  }
  if (first.type_code === 'IN_CHARGE') return [h('span', { class: 'mchip charge' }, 'In charge')];
  if (t.category === 'UNAVAILABLE') return [h('span', { class: 'mchip off' }, t.type_name || first.type_name)];
  if (t.category === 'DUTY') return [h('span', { class: 'mchip duty' }, dutyLabel(first, first.type_name))];
  return group.map((g) => h('span', { class: 'mchip', style: catStyle(g.doctor_category) },
    h('span', null, h('b', { class: 'cat' }, catLabel(g.doctor_category)), ' ', g.doctor_name || g.type_name, first.type_code === 'PEDO' ? ' · PEDO' : ''),
    tag(g.clinic_id || homeClinic)));
}
function mCards(model, editable) {
  const wrap = h('div', { class: 'mcards m-only' });
  wrap.appendChild(h('div', { class: 'mhead' }, h('span', null, 'AM · 9:00'), h('span', null, 'PM · 1:00')));
  for (const m of model) {
    const allDay = m.unavailable && groupsFor(m.rows).length === 1 && m.rows.every((r) => r.session_code === 'DAY');
    if (allDay) {
      const g = m.rows[0];
      const label = (refMaps().types[g.type_code] || {}).type_name || g.type_name;
      const inner = [h('b', { class: 'mname' }, m.staff.display_name), h('span', { class: 'mchip off' }, label + ' · all day')];
      wrap.appendChild(editable
        ? h('button', { type: 'button', class: 'mcard off one', 'aria-label': `${m.staff.display_name}: edit`, onclick: () => editCell(m, 'AM') }, inner)
        : h('article', { class: 'mcard off one' }, inner));
      continue;
    }
    const cell = (sess, rows) => {
      const chips = groupsFor(rows).flatMap((g) => {
        const c = mChips(g, m.staff.home_clinic_id);
        const n = g[0].notes;
        return n && g[0].category !== 'DUTY' && !/^Booking #\d+$/.test(n) ? [...c, h('span', { class: 'cnote' }, n)] : c;
      });
      const inner = chips.length ? chips : [h('span', { class: 'empty' }, editable ? '+ assign' : '—')];
      return editable
        ? h('button', { type: 'button', class: 'mcell', 'aria-label': `${m.staff.display_name}, ${sess}: edit`, onclick: () => editCell(m, sess) }, inner)
        : h('div', { class: 'mcell' }, inner);
    };
    wrap.appendChild(h('article', { class: 'mcard' + (m.unavailable ? ' off' : '') },
      h('b', { class: 'mname' }, m.staff.display_name),
      h('div', { class: 'mgrid' }, cell('AM', m.am), cell('PM', m.pm))));
  }
  return wrap;
}
function mKpis(assignments, model) {
  const onDuty = model.filter((m) => m.rows.some((r) => r.category !== 'UNAVAILABLE')).length;
  const off = model.filter((m) => m.unavailable).length;
  const docs = (sess) => new Set(assignments.filter((a) => a.doctor_id && (a.session_code === sess || a.session_code === 'DAY')).map((a) => a.doctor_id)).size;
  const surg = new Set(assignments.filter((a) => a.type_code === 'SURGERY').map((a) => a.assignment_group_id)).size;
  const tile = (v, l, cls) => h('div', { class: 'mkpi' }, h('div', { class: 'v' + (cls ? ' ' + cls : '') }, v), h('div', { class: 'l' }, l));
  const charge = [...new Set(assignments.filter((a) => a.type_code === 'IN_CHARGE').map((a) => a.staff_name))];
  return h('section', { class: 'mkpis m-only', 'aria-label': 'Today at a glance' },
    tile(h('span', null, onDuty, h('small', null, '/' + S.ref.staff.length)), 'On duty'),
    tile(off, 'Away', 'bad'),
    tile(h('span', null, docs('AM'), h('small', null, ' · ' + docs('PM'))), 'Doctors AM·PM'),
    tile(surg, surg === 1 ? 'Surgery' : 'Surgeries'),
    charge.length ? h('div', { class: 'mcharge' }, h('span', null, 'In charge today'), h('span', { class: 'mwho' }, charge.join(', '))) : null);
}
function mDayBar(date) {
  const today = TODAY();
  const pick = h('input', { type: 'date', value: date, class: 'mdate-in', 'aria-label': 'Go to date', onchange: (e) => e.target.value && go('assign', e.target.value) });
  const badge = date === today ? h('span', { class: 'badge-day' }, 'TODAY') : h('span', { class: 'badge-day other' }, date < today ? 'PAST' : 'UPCOMING');
  return h('nav', { class: 'mday m-only', 'aria-label': 'Day' },
    h('button', { type: 'button', class: 'mday-btn', 'aria-label': 'Previous day', onclick: () => go('assign', nextWorkday(date, -1)) }, '‹'),
    h('label', { class: 'mday-mid' }, h('b', null, `${DAYS[dow(date)]} ${Number(date.slice(8))} ${MONTHS[Number(date.slice(5, 7)) - 1].slice(0, 3)}`), badge, pick),
    h('button', { type: 'button', class: 'mday-btn', 'aria-label': 'Next day', onclick: () => go('assign', nextWorkday(date, 1)) }, '›'));
}
// Doctors pick their name and the board shows only the assistant(s) with them (phones and desktop)
function readDocFilter() { try { return Number(localStorage.getItem('docFilter')) || 0; } catch { return 0; } }
function findClinicCard(assignments) {
  const docs = new Map();
  for (const a of assignments) if (a.doctor_id && a.doctor_name) docs.set(Number(a.doctor_id), a.doctor_name);
  if (!docs.size) return null;
  const cur = readDocFilter();
  const sel = h('select', { class: 'in', id: 'docPick', 'aria-label': 'Your name' },
    h('option', { value: '' }, 'Choose your name'),
    [...docs].sort((a, b) => a[1].localeCompare(b[1])).map(([id, n]) => h('option', { value: id, selected: id === cur }, n)));
  const apply = () => { try { if (sel.value) localStorage.setItem('docFilter', sel.value); else localStorage.removeItem('docFilter'); } catch { /* private mode */ } render(); };
  return h('section', { class: 'card find-clinic', 'aria-label': 'Find your clinic' },
    h('div', { class: 'row-between' }, h('label', { for: 'docPick', class: 'fc-l' }, 'Find your clinic'), h('span', { class: 'pill surg' }, 'For doctors')),
    h('div', { class: 'fc-row' }, sel, h('button', { type: 'button', class: 'btn', onclick: apply }, refreshIcon(), 'Refresh')));
}
function refreshIcon() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  for (const [k, v] of Object.entries({ width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) svg.setAttribute(k, v);
  const p = document.createElementNS(ns, 'path'); p.setAttribute('d', 'M20 11a8 8 0 10-2.3 5.7M20 4v7h-7'); svg.appendChild(p);
  return svg;
}
// Phone quick tabs under the header: Board · Duties (CIC) · Bookings · More
function mTabs(scope) {
  const tabs = [['board', 'Board'], ...(isCic() ? [['duties', 'Duties']] : []), ['book', 'Bookings'], ...(isStaff() ? [['more', 'More']] : [])];
  if (!tabs.some(([k]) => k === S.mTab)) S.mTab = 'board';
  scope.dataset.mtab = S.mTab;
  const bar = h('div', { class: 'mtabs m-only', role: 'tablist', 'aria-label': 'Sections', style: { gridTemplateColumns: `repeat(${tabs.length}, minmax(0, 1fr))` } });
  for (const [k, label] of tabs) {
    bar.appendChild(h('button', { type: 'button', role: 'tab', 'aria-selected': String(S.mTab === k), onclick: (e) => {
      S.mTab = k; scope.dataset.mtab = k;
      for (const b of bar.children) b.setAttribute('aria-selected', String(b === e.currentTarget));
      window.scrollTo({ top: 0 });
    } }, label));
  }
  return bar;
}

// ---------------------------------------------------------------- page: daily assignment
async function renderAssign(app) {
  await loadRef();
  // Friday and Saturday are not working days: always show the next working day instead
  if (isWeekend(S.date)) {
    S.date = nextWorkday(S.date);
    history.replaceState(null, '', '#/assign/' + S.date);
  }
  const date = S.date;
  if (!S.board || S.board.date !== date) {
    app.appendChild(h('div', { class: 'loading' }, 'Loading the board…'));
    S.board = await loadBoard(date);
    app.textContent = '';
  }
  const assignments = S.board.assignments;
  const model = boardModel(assignments);
  const editable = canEditDay();
  const hidden = !!S.board.hidden;

  const docF = readDocFilter();
  const docName = docF && (assignments.find((a) => Number(a.doctor_id) === docF) || {}).doctor_name;
  const shown = docName ? model.filter((m) => m.rows.some((r) => Number(r.doctor_id) === docF)) : model;
  app.appendChild(mDayBar(date));
  if (!hidden) { const k = kpis(assignments, model); k.classList.add('d-only'); app.appendChild(k); const mk = mKpis(assignments, model); mk.dataset.m = 'board'; app.appendChild(mk); }

  const today = TODAY();
  const badge = date === today ? h('span', { class: 'badge-day' }, 'TODAY') : h('span', { class: 'badge-day other' }, date < today ? 'PAST' : 'UPCOMING');

  const board = h('section', { class: 'card board', 'aria-label': 'Daily assignment' },
    h('div', { class: 'card-head' },
      h('div', { style: { display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' } }, h('h2', null, 'Daily assignment · ' + fmtLong(date)), badge),
      editable ? h('div', { class: 'note' }, 'Tap a cell to assign, change or remove') : null));

  if (hidden) {
    const [y, mo, dd] = date.split('-').map(Number);
    const nth = (n) => n + (n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th');
    const mon = MONTHS[mo - 1];
    board.appendChild(h('div', { class: 'closed' }, h('b', null, `${DAYS[dow(date)]}, ${mon} ${nth(dd)}`),
      h('span', { style: { textDecoration: 'underline' } }, 'Will be published at 7:30AM')));
  } else {
    if (isCic() && (date > today || (date === today && riyadhClock() < '07:30'))) {
      board.appendChild(h('div', { class: 'msg', style: { margin: '12px 20px 0', background: '#FFF4E5', color: '#8A4B0F' } }, `Only you can see this now. Staff and doctors see ${fmtDay(date)}'s schedule from 7:30 AM that day (the Instruments and Crash cart duties are always visible).`));
    }
    if (!assignments.length) {
      board.appendChild(h('div', { class: 'msg', style: { margin: '12px 20px 0', background: '#F7F8F6', color: '#3E4B48' } },
        editable ? 'Nothing recorded for this day yet. Tap any cell below to start assigning.' : 'The assignments for this day have not been published yet.'));
    }
    if (docName) {
      board.appendChild(h('div', { class: 'msg doc-filter' }, h('span', null, `Showing ${docName}'s clinic only`),
        h('button', { type: 'button', class: 'linkish', onclick: () => { try { localStorage.removeItem('docFilter'); } catch { /* */ } render(); } }, 'Show everyone')));
    }
    const tbody = h('tbody');
    for (const m of shown) {
      const cell = (sess, rows) => {
        const chips = groupsFor(rows).flatMap((g) => {
          const c = chipFor(g, m.staff.home_clinic_id);
          const n = g[0].notes;
          return n && g[0].category !== 'DUTY' && !/^Booking #\d+$/.test(n) ? [...c, h('span', { class: 'cnote' }, n)] : c;
        });
        const inner = chips.length ? chips : [h('span', { class: 'empty' }, editable ? '+ assign' : '—')];
        return editable
          ? h('button', { type: 'button', class: 'cell', 'aria-label': `${m.staff.display_name}, ${sess}: edit`, onclick: () => editCell(m, sess) }, inner)
          : h('div', { class: 'cell' }, inner);
      };
      tbody.appendChild(h('tr', { class: m.unavailable ? 'unavail' : null },
        h('td', { class: 'name' }, m.staff.display_name),
        h('td', { class: 'ci' }, m.staff.home_clinic_id ?? '—'),
        h('td', null, cell('AM', m.am)),
        h('td', null, cell('PM', m.pm))));
    }
    board.appendChild(mCards(shown, editable));
    board.appendChild(h('div', { class: 'scroll-x d-only' },
      h('table', { class: 'grid board-table' },
        h('thead', null, h('tr', null,
          h('th', { scope: 'col', style: { width: '150px' } }, 'Assistant'),
          h('th', { scope: 'col', style: { width: '76px' } }, 'Clinic #'),
          h('th', { scope: 'col' }, 'AM · 9:00'),
          h('th', { scope: 'col' }, 'PM · 13:00'))),
        tbody)));

    const leg = h('div', { class: 'legend' }, h('b', { style: { color: '#17262B' } }, 'Doctor category'));
    for (const c of S.ref.categories) {
      leg.appendChild(h('span', { class: 'item' }, h('span', { class: 'sw', style: { background: c.chip_bg, color: c.chip_fg } }, c.category_code),
        ['FC', 'SP'].includes(c.category_code) ? c.category_name : null));
    }
    board.appendChild(leg);
    board.appendChild(h('div', { class: 'legend', style: { borderTop: 0, paddingTop: 0 } },
      h('span', { class: 'item' }, h('i', { class: 'dot', style: { background: '#F6DE6A' } }), 'Surgery'),
      h('span', { class: 'item' }, h('i', { class: 'dot', style: { background: '#EAE3F8' } }), 'Duty'),
      h('span', { class: 'item' }, h('i', { class: 'dot', style: { background: '#2447B8' } }), 'In charge · staff notified'),
      h('span', { class: 'item' }, h('i', { class: 'dot', style: { background: '#F7DDE1' } }), 'Not available')));
  }

  const dateInput = h('input', { type: 'date', value: date, onchange: (e) => e.target.value && go('assign', e.target.value) });
  board.appendChild(h('nav', { class: 'daynav d-flex', 'aria-label': 'Choose day' },
    h('button', { type: 'button', class: 'btn', onclick: () => go('assign', nextWorkday(date, -1)) }, '← Previous day'),
    h('div', { class: 'mid' },
      h('label', null, 'Go to date', dateInput),
      date !== (isWeekend(today) ? nextWorkday(today) : today) ? h('button', { type: 'button', class: 'btn dark', onclick: () => go('assign', today) }, 'Back to today') : null),
    h('button', { type: 'button', class: 'btn', onclick: () => go('assign', nextWorkday(date, 1)) }, 'Next day →')));

  const side = h('div', { class: 'side' });
  const fc = !hidden ? findClinicCard(assignments) : null;
  board.dataset.m = 'board';
  const mainCol = h('div', { class: 'maincol' }, fc, board);
  if (fc) fc.dataset.m = 'board';
  const daily = h('div', { class: 'daily' }, mainCol, side);
  if (!EMBED) app.insertBefore(mTabs(app), app.children[1] || null);   // right under the day bar
  else delete app.dataset.mtab;
  app.appendChild(daily);
  const put = (parent, el, group) => { if (el) { el.dataset.m = group; parent.appendChild(el); } return el; };
  if (EMBED) { /* read-only board */ }
  else if (isCic()) put(mainCol, announceCard(), 'more');
  else if (isStaff()) put(mainCol, await myAnnouncementsCard(), 'board');

  put(side, await dutiesCard(date), isCic() ? 'duties' : 'board');
  if (EMBED) return;
  if (isStaff()) put(side, notifyCard(), 'more');
  put(side, bookSurgeryCard(), 'book');
  if (isCic()) put(side, await upcomingSurgeriesCard(), 'book');
  put(side, bookN2OCard(), 'book');
  if (isCic()) put(side, await upcomingN2OCard(), 'book');
}

// ---------- CIC cell editor
// "＋ New doctor": add a doctor who is not in the timetable, right from an assignment form.
// onAdded(doctor) runs once they are saved and in S.ref.doctors.
function newDoctorBox(onAdded) {
  const name = h('input', { class: 'in', maxlength: 60, placeholder: 'e.g. Dr. Lina', autocomplete: 'off' });
  const cats = (S.ref.categories || []).map((c) => c.category_code);
  const level = h('select', { class: 'in' }, h('option', { value: '' }, 'Level…'), cats.map((c) => h('option', { value: c }, c)));
  const max = h('select', { class: 'in', 'aria-label': 'Assistants per session' }, [1, 2].map((n) => h('option', { value: n }, n === 1 ? '1 assistant' : '2 assistants')));
  const msg = h('div', { class: 'msg bad', hidden: true, role: 'alert' });
  const form = h('div', { class: 'newdoc', hidden: true },
    h('label', { class: 'f' }, 'Name to show on the board', name),
    h('div', { class: 'grid2' }, h('label', { class: 'f' }, 'Level', level), h('label', { class: 'f' }, 'Assistants', max)),
    msg);
  const toggle = h('button', { type: 'button', class: 'linkish', 'aria-expanded': 'false' }, '＋ New doctor (not in the list)');
  const save = h('button', { type: 'button', class: 'btn small dark', onclick: async () => {
    msg.hidden = true;
    const n = name.value.trim();
    if (!n) { msg.textContent = 'Type the doctor\'s name.'; msg.hidden = false; return; }
    if (!level.value) { msg.textContent = 'Choose the level (PG, BD, FC or SP).'; msg.hidden = false; return; }
    save.disabled = true;
    try {
      const r = await api('timetable', { method: 'POST', body: { action: 'add_doctor', display_name: n, category_code: level.value, max_assistants: Number(max.value) } });
      const d = r.doctor;
      if (!S.ref.doctors.some((x) => Number(x.doctor_id) === Number(d.doctor_id))) {
        S.ref.doctors.push(d);
        S.ref.doctors.sort((a, b) => a.display_name.localeCompare(b.display_name));
      }
      S.ref._maps = null;
      toast(`${d.display_name} added to the doctors list.`);
      name.value = ''; level.value = ''; form.hidden = true; toggle.setAttribute('aria-expanded', 'false');
      onAdded && onAdded(d);
    } catch (e) { msg.textContent = e.message; msg.hidden = false; }
    save.disabled = false;
  } }, 'Add doctor');
  form.appendChild(h('div', { class: 'actions', style: { justifyContent: 'flex-start' } }, save));
  toggle.addEventListener('click', () => {
    form.hidden = !form.hidden; toggle.setAttribute('aria-expanded', String(!form.hidden));
    if (!form.hidden) name.focus();
  });
  return h('div', { class: 'newdoc-wrap' }, toggle, form);
}
function editCell(m, sess) {
  const { types, docs } = refMaps();
  const date = S.date;
  const current = groupsFor(sess === 'AM' ? m.am : m.pm);

  openDialog((body, close) => {
    const msg = h('div', { class: 'msg bad', hidden: true, role: 'alert' });
    const showErr = (t) => { msg.textContent = t; msg.hidden = false; };

    body.appendChild(h('h3', null, `${m.staff.display_name} · ${fmtDay(date)} · ${sess}`));

    // current assignments with remove
    const cur = h('div', { class: 'current' });
    if (!current.length) cur.appendChild(h('div', { class: 'note' }, 'Nothing assigned yet.'));
    const clinicPicker = (r) => {
      const sel = h('select', { class: 'in', style: { height: '34px', width: 'auto', fontSize: '13px' }, 'aria-label': `Clinic for ${r.doctor_name}` },
        S.ref.clinics.map((c) => h('option', { value: c.clinic_id }, 'Cl ' + c.clinic_id)));
      sel.value = r.clinic_id || m.staff.home_clinic_id || '';
      sel.addEventListener('change', async () => {
        sel.disabled = true;
        try {
          await api('assign', { method: 'POST', body: { work_date: date, client_request_id: crypto.randomUUID(), entries: [{
            session: r.session_code, staff_id: r.staff_id, type_code: r.type_code, doctor_ids: r.doctor_id ? [r.doctor_id] : [],
            clinic_id: Number(sel.value), notes: r.notes || null, supersedes_log_id: r.log_id, action: 'AMEND' }] } });
          close(); toast(`${r.doctor_name} moved to Clinic ${sel.value}.`); await refreshBoard();
        } catch (err) { showErr(err.message); sel.disabled = false; }
      });
      return sel;
    };
    const groupClinicPicker = (g) => {
      const sel = h('select', { class: 'in', style: { height: '34px', width: 'auto', fontSize: '13px' }, 'aria-label': 'Surgery clinic' },
        h('option', { value: '' }, 'Clinic…'), S.ref.clinics.map((c) => h('option', { value: c.clinic_id }, 'Cl ' + c.clinic_id)));
      sel.value = g[0].clinic_id || '';
      sel.addEventListener('change', async () => {
        if (!sel.value) return;
        sel.disabled = true;
        try {
          await api('assign', { method: 'POST', body: { work_date: date, client_request_id: crypto.randomUUID(), entries: [{
            session: g[0].session_code, staff_id: g[0].staff_id, type_code: g[0].type_code,
            doctor_ids: g.map((r) => r.doctor_id).filter(Boolean), supersedes_log_ids: g.filter((r) => r.doctor_id).map((r) => r.log_id),
            clinic_id: Number(sel.value), notes: g[0].notes || null, action: 'AMEND' }] } });
          close(); toast(`Surgery set to Clinic ${sel.value}.`); await refreshBoard();
        } catch (err) { showErr(err.message); sel.disabled = false; }
      });
      return sel;
    };
    for (const g of current) {
      const clinical = (types[g[0].type_code] || {}).category === 'CLINICAL';
      const label = clinical
        ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } }, g.map((r) => h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
            h('span', { class: 'chip', style: catStyle(r.doctor_category) }, h('span', { class: 'cat' }, catLabel(r.doctor_category)), r.doctor_name), h('span', { class: 'note' }, 'in'), clinicPicker(r))))
        : g[0].type_code === 'SURGERY'
          ? h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
              h('span', { class: 'chip surg', title: 'Surgery' }, g.map((r) => r.doctor_name).filter(Boolean).join(' + ')), h('span', { class: 'note' }, 'in'), groupClinicPicker(g))
          : chipFor(g, m.staff.home_clinic_id);
      // note on the existing assignment: edit in place, no need to remove and re-add the doctor
      const noteIn = h('input', { class: 'in', maxlength: 120, placeholder: 'Add a note…', value: g[0].notes || '', 'aria-label': 'Note',
        style: { height: '34px', fontSize: '13px', flex: '1 1 180px', minWidth: '0' } });
      const noteSave = h('button', { type: 'button', class: 'btn small dark', hidden: true, onclick: async () => {
        noteSave.disabled = true;
        const notes = noteIn.value.trim() || null;
        const entries = g[0].type_code === 'SURGERY'
          ? [{ session: g[0].session_code, staff_id: g[0].staff_id, type_code: g[0].type_code, doctor_ids: g.map((r) => r.doctor_id).filter(Boolean),
              supersedes_log_ids: g.filter((r) => r.doctor_id).map((r) => r.log_id), clinic_id: g[0].clinic_id, notes, action: 'AMEND' }]
          : g.map((r) => ({ session: r.session_code, staff_id: r.staff_id, type_code: r.type_code, doctor_ids: r.doctor_id ? [r.doctor_id] : [],
              supersedes_log_id: r.log_id, clinic_id: r.clinic_id, notes, action: 'AMEND' }));
        try {
          await api('assign', { method: 'POST', body: { work_date: date, client_request_id: crypto.randomUUID(), entries } });
          close(); toast(notes ? 'Note saved.' : 'Note removed.'); await refreshBoard();
        } catch (err) { showErr(err.message); noteSave.disabled = false; }
      } }, 'Save note');
      noteIn.addEventListener('input', () => { noteSave.hidden = noteIn.value.trim() === (g[0].notes || '').trim(); });
      noteIn.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && !noteSave.hidden) { ev.preventDefault(); noteSave.click(); } });
      const noteRow = h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center', width: '100%', marginTop: '6px' } }, noteIn, noteSave);
      cur.appendChild(h('div', { class: 'item', style: { flexWrap: 'wrap' } }, h('div', { class: 'cell' }, label),
        h('button', { type: 'button', class: 'btn small danger', onclick: async () => {
          try {
            await api('assign', { method: 'POST', body: { work_date: date, client_request_id: crypto.randomUUID(),
              entries: g.map((r) => ({ session: r.session_code, staff_id: r.staff_id, type_code: r.type_code, doctor_ids: r.doctor_id ? [r.doctor_id] : [], clinic_id: r.clinic_id, supersedes_log_id: r.log_id, action: 'CANCEL' })) } });
            close(); toast('Removed. The change is kept in the log.'); await refreshBoard();
          } catch (err) { showErr(err.message); }
        } }, g[0].session_code === 'DAY' ? 'Remove (whole day)' : 'Remove'), noteRow));
    }
    body.append(h('div', { class: 'f', style: { fontSize: '12px', color: '#4F5D5A' } }, 'Current'), cur);

    // add form
    const typeSel = h('select', { class: 'in' });
    const groups = { CLINICAL: 'Clinic', SURGERY: 'Surgery', DUTY: 'Duty', UNAVAILABLE: 'Not available' };
    for (const [cat, label] of Object.entries(groups)) {
      const og = h('optgroup', { label });
      S.ref.types.filter((t) => t.category === cat && !DUTY_TYPES.includes(t.type_code)).forEach((t) => og.appendChild(h('option', { value: t.type_code }, t.type_name)));
      typeSel.appendChild(og);
    }
    const docOpts = () => [h('option', { value: '' }, 'Choose…'), ...S.ref.doctors.map((d) => h('option', { value: d.doctor_id }, `${d.display_name}${d.category_code ? ' · ' + d.category_code : ''}`))];
    const doc1 = h('select', { class: 'in' }, docOpts());
    const doc2 = h('select', { class: 'in' }, docOpts());
    const clinicSel = h('select', { class: 'in' }, S.ref.clinics.map((c) => h('option', { value: c.clinic_id }, c.clinic_name)));
    clinicSel.value = m.staff.home_clinic_id || '';
    // double clinic: if she already works in her own clinic this session, suggest the first free clinic
    const usedNow = new Set(S.board.assignments.filter((a) => (a.category === 'CLINICAL' || a.type_code === 'SURGERY') && a.clinic_id && (a.session_code === sess || a.session_code === 'DAY')).map((a) => Number(a.clinic_id)));
    if (current.some((g) => g.some((r) => r.category === 'CLINICAL' && Number(r.clinic_id) === Number(m.staff.home_clinic_id)))) {
      const freeClinic = S.ref.clinics.find((c) => !usedNow.has(Number(c.clinic_id)));
      if (freeClinic) clinicSel.value = freeClinic.clinic_id;
    }
    const wholeDay = h('input', { type: 'checkbox' });
    const notes = h('input', { class: 'in', maxlength: 120, placeholder: 'Optional note for the new assignment' });

    const doc1Label = h('label', { class: 'f' }, 'Doctor', doc1);
    const newDoc = newDoctorBox((d) => {
      for (const sel of [doc1, doc2]) { const v = sel.value; sel.replaceChildren(...docOpts()); sel.value = v; }
      doc1.value = d.doctor_id; doc1.dispatchEvent(new Event('change'));
    });
    const doc2Label = h('label', { class: 'f' }, 'Assisted by (2nd doctor)', doc2);
    const clinicLabel = h('label', { class: 'f' }, 'Clinic', clinicSel);
    const dayLabel = h('label', { style: { display: 'flex', gap: '8px', alignItems: 'center', fontSize: '13px' } }, wholeDay, 'Whole day (AM + PM)');
    const sync = () => {
      const t = types[typeSel.value];
      const needsDoc = t && t.needs_doctor === 'Y';
      doc1Label.hidden = !needsDoc;
      doc1Label.firstChild.textContent = typeSel.value === 'SURGERY' ? 'Operator' : 'Doctor';
      doc2Label.hidden = typeSel.value !== 'SURGERY';
      newDoc.hidden = !needsDoc;
      clinicLabel.hidden = !(t && (t.category === 'CLINICAL' || typeSel.value === 'SURGERY'));
      dayLabel.hidden = !(t && (t.category === 'UNAVAILABLE' || t.category === 'DUTY'));
      const isOther = typeSel.value === 'OTHER';
      noteLabel.firstChild.textContent = isOther ? 'Task (shown on the board)' : 'Note';
      notes.placeholder = isOther ? 'e.g. Competencies with Ms. Bshayer' : 'Optional note for the new assignment';
    };
    const noteLabel = h('label', { class: 'f' }, 'Note', notes);
    typeSel.addEventListener('change', sync);
    doc1.addEventListener('change', () => {
      // a doctor already placed in another clinic this session → suggest that clinic (shared cell)
      const d = Number(doc1.value);
      const other = S.board.assignments.find((a) => Number(a.doctor_id) === d && a.clinic_id && (a.session_code === sess || a.session_code === 'DAY'));
      if (other && typeSel.value !== 'SURGERY') clinicSel.value = other.clinic_id;
    });
    sync();

    body.appendChild(h('div', { class: 'f', style: { fontSize: '12px', color: '#4F5D5A', marginTop: '6px' } }, 'Add'));
    body.appendChild(h('label', { class: 'f' }, 'Type', typeSel));
    body.appendChild(h('div', { class: 'grid2' }, doc1Label, doc2Label));
    body.appendChild(newDoc);
    body.appendChild(clinicLabel);
    body.appendChild(dayLabel);
    body.appendChild(noteLabel);
    body.appendChild(msg);

    const save = h('button', { type: 'button', class: 'btn dark', onclick: async () => {
      const t = types[typeSel.value];
      if (typeSel.value === 'OTHER' && !notes.value.trim()) return showErr('Type the task for "Other" (it shows on the board).');
      const ids = [doc1.value, typeSel.value === 'SURGERY' ? doc2.value : ''].filter(Boolean).map(Number);
      if (t.needs_doctor === 'Y' && !ids.length) return showErr(notes.value.trim() && current.length ? 'To add a note to the current assignment, type it in the note box under it (above). This form is only for adding a new one.' : 'Choose the doctor.');
      if (typeSel.value === 'SURGERY' && ids.length === 2 && ids[0] === ids[1]) return showErr('The two doctors must be different.');
      // max assistants per doctor this session (Prof. Ahmed = 2)
      if (t.category === 'CLINICAL') {
        const d = docs[ids[0]];
        const already = new Set(S.board.assignments.filter((a) => Number(a.doctor_id) === ids[0] && a.category === 'CLINICAL' && (a.session_code === sess || a.session_code === 'DAY')).map((a) => a.staff_id)).size;
        if (d && already >= Number(d.max_assistants || 1) && !confirm(`${d.display_name} already has ${already} assistant(s) this session (allowed: ${d.max_assistants}). Assign anyway?`)) return;
      }
      save.disabled = true;
      try {
        const res = await api('assign', { method: 'POST', body: { work_date: date, client_request_id: crypto.randomUUID(), entries: [{
          session: wholeDay.checked && !dayLabel.hidden ? 'DAY' : sess, staff_id: m.staff.staff_id, type_code: typeSel.value,
          doctor_ids: ids, clinic_id: clinicLabel.hidden ? null : Number(clinicSel.value) || null, notes: notes.value || null }] } });
        const ho = (res && res.handed_over) || [];
        close(); toast(ho.length ? 'Saved. ' + ho.map((x) => x.to ? `${x.duty || x.session + ' instruments'} moved to ${x.to}.` : `${x.duty || x.session + ' instruments'}: nobody free, please choose.`).join(' ') : 'Saved.');
        await refreshBoard();
      } catch (err) { showErr(err.message); save.disabled = false; }
    } }, 'Save');
    body.appendChild(h('div', { class: 'actions' }, h('button', { type: 'button', class: 'btn', onclick: close }, 'Close'), save));
  });
}

async function refreshBoard() {
  S.board = null; S.history = null; S.boardsCache = {}; LOG.data = null; S.n2o = null;
  render();
}

// ---------- daily duties: Instruments (AM/PM) + Crash cart, auto-rotated
const instIcon = () => svg(['M16 3a5 5 0 1 1 0 10 5 5 0 0 1 0-10z', 'M12.4 11.6 9.5 14.5', 'M9.5 14.5 3.8 20.2', 'M10.3 15.3 4.6 21'], 20);
const heartIcon = () => svg(['M20.4 12.6A5 5 0 0 0 12 6.3a5 5 0 0 0-8.4 6.3L12 21l8.4-8.4z', 'M3 12h4l1.5-3 2.5 6 2-4.5 1 1.5h7'], 20);
async function dutiesCard(date) {
  const card = h('section', { class: 'card pad', 'aria-label': 'Daily duties' });
  const day = isWeekend(date) ? nextWorkday(date) : date;
  const next = nextWorkday(day);
  let d, n;
  const bust = isCic() ? '&t=' + Date.now() : '';
  try { [d, n] = await Promise.all([api('duties?date=' + day + bust), api('duties?date=' + next + bust)]); }
  catch (e) { card.append(h('h2', null, 'Daily duties'), h('div', { class: 'msg bad' }, e.message)); return card; }
  card.appendChild(h('div', { class: 'row-between' }, h('h2', null, 'Daily duties · ' + fmtDay(day)), h('span', { class: 'pill teal' }, 'AUTO-ROTATED')));
  const cic = isCic();
  const staffOpts = (type) => S.ref.staff.filter((s) => s.staff_type === type && s.employment_status === 'ACTIVE');
  const change = (slot, current, type) => {
    if (!cic || day < TODAY()) return null;
    const sel = h('select', { class: 'in', style: { height: '32px', width: 'auto', fontSize: '12px' }, 'aria-label': 'Change' }, h('option', { value: '' }, 'Change…'), staffOpts(type).map((s) => h('option', { value: s.staff_id }, s.display_name)));
    sel.addEventListener('change', async () => {
      if (!sel.value) return;
      try {
        await api('duties', { method: 'POST', body: { action: 'set', date: day, slot, staff_id: Number(sel.value), replace_log_id: current && current.recorded ? current.log_id : null, replace_staff_id: current ? current.staff_id : null } });
        toast('Duty changed and the staff member notified.'); render();
      } catch (e) { toast(e.message); }
    });
    return sel;
  };
  const person = (p, slotLabel, dark) => h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '8px', minHeight: '36px', padding: slotLabel ? '0 14px 0 6px' : '0 14px', borderRadius: '8px', background: dark ? '#16302F' : '#FBE3E1', color: dark ? '#F3F4F1' : '#7A1E2C', fontWeight: 600 } },
    slotLabel ? h('span', { style: { fontFamily: 'var(--mono)', fontSize: '11px', padding: '3px 6px', borderRadius: '5px', background: '#9FD8CF', color: '#0C2B29' } }, slotLabel) : null,
    p ? p.name : 'Nobody available', p && p.nowUnavailable ? h('span', { title: 'Now marked not available', style: { color: '#F6DE6A' } }, ' ⚠') : null);
  if (d.closed) { card.appendChild(h('div', { class: 'note' }, 'No clinics that day.')); return card; }
  if (d.hidden) { card.appendChild(h('div', { class: 'note' }, `${fmtDay(day)}'s duties are shown at 7:30 AM on the day.`)); return card; }
  card.appendChild(h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
    h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', color: '#0E6B66' } }, instIcon(), h('b', { style: { color: '#17262B' } }, 'Instruments'), h('span', { class: 'note' }, '· dental assistants · CSSD 8:40 / 12:40')),
    h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' } },
      person(d.instruments.AM, 'AM', true), change('INST_AM', d.instruments.AM, 'DENTAL_ASSISTANT'),
      person(d.instruments.PM, 'PM', true), change('INST_PM', d.instruments.PM, 'DENTAL_ASSISTANT'))));
  card.appendChild(h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px', borderTop: '1px solid #E6E9E4', paddingTop: '12px' } },
    h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', color: '#9B1C13' } }, heartIcon(), h('b', { style: { color: '#17262B' } }, 'Crash cart check'), h('span', { class: 'note' }, '· staff nurses · before 8:30')),
    h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' } }, d.crash.map((c) => [person(c, null, false), change('CRASH', c, 'STAFF_NURSE')]))));
  if (cic && d.skipped && d.skipped.length) card.appendChild(h('div', { class: 'note' }, 'CIC only · turn passed over: ' + d.skipped.map((x) => `${x.name} (${x.duty}, ${x.why})`).join(', ')));
  if (cic && !d.allRecorded && day >= TODAY()) card.appendChild(h('div', { class: 'row-between' },
    h('span', { class: 'note' }, 'Preview · confirmed automatically at 4 PM the day before'),
    h('button', { type: 'button', class: 'btn small', onclick: async () => { try { await api('duties', { method: 'POST', body: { action: 'record', date: day } }); toast('Duties recorded.'); render(); } catch (e) { toast(e.message); } } }, 'Confirm now')));
  if (!n.closed && !n.hidden) card.appendChild(h('div', { style: { background: '#F7F8F6', borderRadius: '8px', padding: '10px 12px', fontSize: '12px', color: '#3E4B48' } },
    `Next (${fmtDay(next)}): instruments `, h('b', null, `AM ${n.instruments.AM ? n.instruments.AM.name : '—'} · PM ${n.instruments.PM ? n.instruments.PM.name : '—'}`),
    ' · crash cart ', h('b', null, n.crash.map((c) => c.name).join(' & ') || '—')));
  return card;
}

// ---------- notifications card (signed-in staff)
function notifyCard() {
  const card = h('section', { class: 'card pad', 'aria-label': 'Phone notifications' }, h('h2', null, 'Phone notifications'));
  const status = h('div', { class: 'note' });
  const btn = h('button', { type: 'button', class: 'btn primary', onclick: enablePush }, 'Turn on notifications');
  const test = h('button', { type: 'button', class: 'btn small', hidden: true, onclick: testPush }, 'Send me a test');
  const install = h('button', { type: 'button', class: 'btn small', hidden: !INSTALL.prompt, onclick: async () => {
    if (!INSTALL.prompt) return;
    INSTALL.prompt.prompt(); await INSTALL.prompt.userChoice.catch(() => null); INSTALL.prompt = null; install.hidden = true;
  } }, 'Install the app on this phone');
  INSTALL.onReady = () => { install.hidden = false; };
  card.append(status, h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } }, btn, test, install));
  if (isCic()) card.append(h('a', { href: '/qr.html', target: '_blank', rel: 'noopener', class: 'note', style: { color: '#1F5145' } }, 'QR code to put the app on staff phones →'));
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
  const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    if (ios && !standalone) status.textContent = 'On iPhone: tap Share → "Add to Home Screen", open the app from your home screen, then turn notifications on here.';
    else status.textContent = 'This browser can\'t receive notifications. Try Chrome or Safari on your phone.';
    btn.hidden = true;
  } else if (Notification.permission === 'granted') {
    status.textContent = 'You get alerts for your assignments, schedule changes and PPM reminders on this device.';
    btn.textContent = 'Re-register this device';
    btn.className = 'btn small';
    test.hidden = false;
  } else if (Notification.permission === 'denied') {
    status.textContent = 'Notifications are blocked for this site. Allow them in your browser settings, then reload.';
    btn.hidden = true;
  } else {
    status.textContent = 'Get alerts for your assignments, schedule changes and PPM reminders.';
  }
  return card;
}

// Android/Chrome: keep the install prompt so the app can offer an "Install" button
const INSTALL = { prompt: null, onReady: null };
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); INSTALL.prompt = e; if (INSTALL.onReady) INSTALL.onReady(); });

async function testPush() {
  try {
    const r = await api('push-test', { method: 'POST' });
    if (r.status === 'SENT') return toast('Test sent. It should appear on this phone in a few seconds.');
    if (r.status === 'QUIET_HOURS') {
      // no notifications leave the server 16:30–07:30; show one from this phone instead
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg) await reg.showNotification('ENDO Clinic · test', { body: 'This phone can show ENDO notifications. Real alerts are sent 7:30 AM–4:30 PM.', icon: '/icon-192.png' });
      return toast('Quiet hours (4:30 PM–7:30 AM): showed a test from this phone only. Try again after 7:30 AM for a real one.');
    }
    if (r.status === 'SKIPPED_NO_DEVICE') return toast('This device is not registered yet. Tap "Turn on notifications" first.');
    toast('The test could not be delivered. Tap "Re-register this device" and try again.');
  } catch (e) { toast(e.message); }
}

function b64ToUint8(b64) {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
}
async function enablePush() {
  try {
    const { publicKey } = await api('push-key');
    if (!publicKey) return toast('Notifications are not set up on the server yet.');
    const reg = await navigator.serviceWorker.register('/sw.js');
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') return toast('Notifications were not allowed.');
    let sub = await reg.pushManager.getSubscription();
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToUint8(publicKey) });
    const label = (/iPhone|iPad/.test(navigator.userAgent) ? 'iPhone' : /Android/.test(navigator.userAgent) ? 'Android' : 'Computer') + ' · ' + (/Edg\//.test(navigator.userAgent) ? 'Edge' : /Chrome\//.test(navigator.userAgent) ? 'Chrome' : /Safari\//.test(navigator.userAgent) ? 'Safari' : 'Browser');
    await api('push-subscribe', { method: 'POST', body: { subscription: sub.toJSON(), label } });
    toast('Notifications are on for this device.');
    render();
  } catch (err) { toast('Could not turn on notifications: ' + err.message); }
}

// ---------- find my clinic
function findMyClinicCard() {
  let saved = '';
  try { saved = localStorage.getItem('findDoc') || ''; } catch { /* private mode */ }
  const sel = h('select', { class: 'in' }, h('option', { value: '' }, 'Choose your name…'), S.ref.doctors.map((d) => h('option', { value: d.doctor_id }, d.display_name)));
  sel.value = saved;
  const list = h('ol', { class: 'plain find' });
  const fill = async () => {
    list.textContent = '';
    const id = Number(sel.value);
    try { localStorage.setItem('findDoc', sel.value); } catch { /* ignore */ }
    if (!id) return;
    const days = []; let d = isWeekend(TODAY()) ? nextWorkday(TODAY()) : TODAY();
    while (days.length < 5) { days.push(d); d = nextWorkday(d); }
    for (const day of days) {
      const li = h('li', null, h('b', null, fmtDay(day)), h('span', { class: 'note' }, 'Loading…'));
      list.appendChild(li);
      publicBoard(day).then((b) => {
        if (b.hidden) { li.lastChild.textContent = 'Shown at 7:30 AM on the day'; li.lastChild.className = 'note'; return; }
        const mine = b.assignments.filter((a) => Number(a.doctor_id) === id);
        const part = (sess) => {
          const rows = mine.filter((a) => a.session_code === sess || a.session_code === 'DAY');
          if (!rows.length) return null;
          return `${sess} · ` + rows.map((r) => (r.type_code === 'SURGERY' ? 'Surgery' : (r.clinic_id ? 'Clinic ' + r.clinic_id : 'Clinic ?')) + ' with ' + r.staff_name).join(', ');
        };
        const text = [part('AM'), part('PM')].filter(Boolean).join('  ·  ');
        li.lastChild.textContent = text || 'Not published yet / no clinic';
        li.lastChild.className = text ? '' : 'note';
      }).catch(() => { li.lastChild.textContent = 'Could not load'; });
    }
  };
  sel.addEventListener('change', fill);
  if (saved) fill();
  return h('section', { class: 'card pad', 'aria-label': 'Find my clinic' },
    h('h2', null, 'Find my clinic'),
    h('label', { class: 'f' }, 'Doctor', sel), list,
    h('div', { class: 'hint' }, 'Next 5 working days. Open to everyone, no login needed.'));
}

// ---------- book a surgery (public)
function bookSurgeryCard() {
  const docOpts = (first) => [h('option', { value: '' }, first), ...S.ref.doctors.map((d) => h('option', { value: d.doctor_id }, d.display_name))];
  const op = h('select', { class: 'in' }, docOpts('Choose…'));
  const as = h('select', { class: 'in' }, docOpts('Choose…'));
  const sup = h('select', { class: 'in' }, h('option', { value: '' }, 'Choose…'), S.ref.doctors.filter((d) => d.category_code === 'FC').map((d) => h('option', { value: d.doctor_id }, d.display_name)));
  const date = h('input', { class: 'in', type: 'date', min: TODAY() });
  const note = h('input', { class: 'in', maxlength: 120, placeholder: 'e.g. apicoectomy, perio collab' });
  const honey = h('input', { type: 'text', name: 'website', tabindex: '-1', autocomplete: 'off', class: 'sr-only', 'aria-hidden': 'true' });
  let sess = 'AM';
  const segBtns = ['AM', 'PM'].map((k) => h('button', { type: 'button', 'aria-pressed': k === sess ? 'true' : 'false', onclick: () => { sess = k; segBtns.forEach((b) => b.setAttribute('aria-pressed', b.textContent === k ? 'true' : 'false')); } }, k));
  const slots = h('div', { class: 'note' }, 'Max 2 surgeries per session · 3 per day');
  const err = h('div', { class: 'msg bad', hidden: true, role: 'alert' });
  const ok = h('div', { class: 'msg ok', hidden: true, role: 'status' });

  date.addEventListener('change', async () => {
    if (!date.value) return;
    if (isWeekend(date.value)) { slots.textContent = 'Clinics are closed on Friday and Saturday.'; return; }
    try {
      const r = await api('bookings?date=' + date.value);
      slots.textContent = `${fmtDay(date.value)}: AM ${r.AM} of ${r.limits.per_session} booked · PM ${r.PM} of ${r.limits.per_session} booked · day ${r.day} of ${r.limits.per_day}`;
    } catch { /* keep default text */ }
  });

  const send = h('button', { type: 'button', class: 'btn primary', onclick: async () => {
    err.hidden = true; ok.hidden = true;
    send.disabled = true;
    try {
      const r = await api('bookings', { method: 'POST', body: { doctor_id: Number(op.value), assisting_doctor_id: Number(as.value), supervisor_doctor_id: Number(sup.value), work_date: date.value, session: sess, note: note.value, website: honey.value } });
      ok.textContent = r.message; ok.hidden = false;
      note.value = ''; date.dispatchEvent(new Event('change'));
      if (isCic()) { S.bookings = null; render(); }
    } catch (e) { err.textContent = e.message; err.hidden = false; }
    send.disabled = false;
  } }, 'Submit booking');

  return h('section', { class: 'card pad', 'aria-label': 'Book a surgery slot' },
    h('div', { class: 'row-between' }, h('h2', null, 'Book a surgery slot'), h('span', { class: 'pill surg' }, 'FOR DOCTORS')),
    h('div', { class: 'grid2' }, h('label', { class: 'f' }, 'Operator', op), h('label', { class: 'f' }, 'Assisted by', as)),
    h('label', { class: 'f' }, 'Case Supervisor (faculty)', sup),
    h('div', { class: 'grid2' }, h('label', { class: 'f' }, 'Date', date), h('div', { class: 'f', role: 'group', 'aria-label': 'Session', style: { display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px', color: '#4F5D5A' } }, 'Session', h('div', { class: 'seg' }, segBtns))),
    h('label', { class: 'f' }, 'Note (optional, no patient details)', note), honey,
    slots, err, send, ok);
}

// ---------- announcements: the CIC sends to all staff or chosen staff
const ANN_DRAFT = { title: '', msg: '', mode: 'ALL', chosen: new Set() };   // survives page refreshes until sent
function announceCard() {
  const card = h('section', { class: 'card pad', 'aria-label': 'Send an announcement' });
  const title = h('input', { class: 'in', maxlength: 80, placeholder: 'Title (optional), e.g. Staff meeting', value: ANN_DRAFT.title });
  title.addEventListener('input', () => { ANN_DRAFT.title = title.value; });
  const msg = h('textarea', { class: 'in', maxlength: 500, rows: 3, placeholder: 'Write the announcement…', style: { height: 'auto', padding: '10px 12px', resize: 'vertical', fontFamily: 'inherit' } });
  msg.value = ANN_DRAFT.msg;
  const left = h('span', { class: 'note' }, `${500 - msg.value.length} characters left`);
  msg.addEventListener('input', () => { ANN_DRAFT.msg = msg.value; left.textContent = `${500 - msg.value.length} characters left`; });
  let mode = ANN_DRAFT.mode;
  const chosen = ANN_DRAFT.chosen;
  const people = S.ref.staff.filter((x) => x.employment_status === 'ACTIVE').sort((a, b) => a.display_name.localeCompare(b.display_name));
  const pickBox = h('div', { hidden: mode !== 'PICK', style: { display: 'flex', flexWrap: 'wrap', gap: '6px' } },
    people.map((p) => {
      const on = chosen.has(p.staff_id);
      const b = h('button', { type: 'button', class: 'btn small', 'aria-pressed': on ? 'true' : 'false', style: on ? { background: '#16302F', color: '#fff' } : null, onclick: () => {
        if (chosen.has(p.staff_id)) chosen.delete(p.staff_id); else chosen.add(p.staff_id);
        b.setAttribute('aria-pressed', chosen.has(p.staff_id) ? 'true' : 'false');
        b.style.background = chosen.has(p.staff_id) ? '#16302F' : ''; b.style.color = chosen.has(p.staff_id) ? '#fff' : '';
      } }, p.display_name);
      return b;
    }));
  const seg = ['ALL', 'PICK'].map((k) => h('button', { type: 'button', 'aria-pressed': k === mode ? 'true' : 'false', onclick: () => {
    mode = k; ANN_DRAFT.mode = k; seg.forEach((b, i) => b.setAttribute('aria-pressed', ['ALL', 'PICK'][i] === k ? 'true' : 'false')); pickBox.hidden = k !== 'PICK';
  } }, k === 'ALL' ? 'All staff' : 'Choose staff'));
  const err = h('div', { class: 'msg bad', hidden: true, role: 'alert' });
  const ok = h('div', { class: 'msg ok', hidden: true, role: 'status' });
  const history = h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } });
  const loadHistory = async () => {
    history.textContent = '';
    try {
      const r = await api('announce?list=sent&t=' + Date.now());
      if (!r.announcements.length) return;
      history.appendChild(h('div', { style: { fontSize: '12px', color: '#4F5D5A', marginTop: '6px' } }, 'Recently sent'));
      for (const a of r.announcements.slice(0, 5)) {
        history.appendChild(h('div', { style: { borderTop: '1px solid #EEF0EC', paddingTop: '6px', fontSize: '13px' } },
          h('div', null, a.title ? h('b', null, a.title + ' · ') : null, a.message),
          h('div', { class: 'note' }, `${fmtDay(a.sent_at.slice(0, 10))} ${a.sent_at.slice(11)} · to ${a.audience_label}`)));
      }
    } catch { /* history is optional */ }
  };
  const send = h('button', { type: 'button', class: 'btn primary', onclick: async () => {
    err.hidden = true; ok.hidden = true;
    if (msg.value.trim().length < 2) { err.textContent = 'Write the message.'; err.hidden = false; msg.focus(); return; }
    if (mode === 'PICK' && !chosen.size) { err.textContent = 'Choose at least one staff member, or pick All staff.'; err.hidden = false; return; }
    const who = mode === 'ALL' ? 'all staff' : `${chosen.size} staff member${chosen.size === 1 ? '' : 's'}`;
    if (!confirm(`Send this announcement to ${who}?`)) return;
    send.disabled = true;
    try {
      const r = await api('announce', { method: 'POST', body: { title: title.value, message: msg.value, to: mode === 'ALL' ? 'ALL' : [...chosen] } });
      const parts = [];
      if (r.held) parts.push(`It's quiet hours, so phones get it at 7:30 AM`);
      else if (r.delivered) parts.push(`${r.delivered} phone${r.delivered === 1 ? '' : 's'} notified`);
      if (r.no_phone) parts.push(`${r.no_phone} without notifications on will see it in the app`);
      ok.textContent = `Sent to ${r.recipients} staff. ${parts.join(' · ')}.`; ok.hidden = false;
      title.value = ''; msg.value = ''; left.textContent = '500 characters left'; ANN_DRAFT.title = ''; ANN_DRAFT.msg = '';
      chosen.clear(); pickBox.querySelectorAll('button').forEach((b) => { b.setAttribute('aria-pressed', 'false'); b.style.background = ''; b.style.color = ''; });
      loadHistory();
    } catch (e) { err.textContent = e.message; err.hidden = false; }
    send.disabled = false;
  } }, 'Send announcement');
  card.append(h('div', { class: 'row-between' }, h('h2', null, 'Send an announcement'), h('span', { class: 'note' }, 'Phone notification + shown in the app')),
    h('div', { class: 'seg', role: 'group', 'aria-label': 'Send to', style: { maxWidth: '320px' } }, seg), pickBox,
    h('label', { class: 'f' }, 'Title', title), h('label', { class: 'f' }, 'Message', msg), left, err,
    h('div', null, send), ok, history);
  loadHistory();
  return card;
}

// ---------- staff: announcements for me (last 14 days)
async function myAnnouncementsCard() {
  let list = [];
  try { list = (await api('announce?t=' + Date.now())).announcements; } catch { return null; }
  if (!list.length) return null;
  return h('section', { class: 'card pad', 'aria-label': 'Announcements' },
    h('h2', null, 'Announcements'),
    ...list.slice(0, 5).map((a) => h('div', { style: { borderTop: '1px solid #EEF0EC', paddingTop: '8px', fontSize: '14px' } },
      a.title ? h('b', null, a.title) : null, h('div', { style: { whiteSpace: 'pre-wrap' } }, a.message),
      h('div', { class: 'note' }, `${fmtDay(a.sent_at.slice(0, 10))} ${a.sent_at.slice(11)} · ${a.sent_by.replace(/\s*\(acting CIC\)$/, '')}`))));
}

// ---------- book Clinic 11 for nitrous oxide (public, for doctors)
function bookN2OCard() {
  const residents = S.ref.doctors.filter((d) => /^(PG|BD)/.test(d.category_code || ''));
  const op = h('select', { class: 'in', 'aria-label': '1st operator' }, h('option', { value: '' }, 'Choose…'), residents.map((d) => h('option', { value: d.doctor_id }, `${d.display_name} · ${d.category_code}`)));
  const pedo = h('input', { class: 'in', maxlength: 80, placeholder: 'Name of the PEDO resident', 'aria-label': 'Assisting dentist (PEDO resident)' });
  const sup = h('select', { class: 'in', 'aria-label': 'Supervisor' }, h('option', { value: '' }, 'Choose…'), S.ref.doctors.filter((d) => d.category_code === 'FC').map((d) => h('option', { value: d.doctor_id }, d.display_name)));
  const date = h('input', { class: 'in', type: 'date', min: TODAY(), 'aria-label': 'Date' });
  const note = h('input', { class: 'in', maxlength: 120, placeholder: 'Optional, no patient details' });
  const honey = h('input', { type: 'text', name: 'website', tabindex: '-1', autocomplete: 'off', class: 'sr-only', 'aria-hidden': 'true' });
  let sess = 'AM';
  const segBtns = ['AM', 'PM'].map((k) => h('button', { type: 'button', 'aria-pressed': k === sess ? 'true' : 'false', onclick: () => { sess = k; segBtns.forEach((b) => b.setAttribute('aria-pressed', b.textContent === k ? 'true' : 'false')); } }, k));
  const slots = h('div', { class: 'note' }, 'One booking per session');
  const err = h('div', { class: 'msg bad', hidden: true, role: 'alert' });
  const ok = h('div', { class: 'msg ok', hidden: true, role: 'status' });
  date.addEventListener('change', async () => {
    if (!date.value) return;
    if (isWeekend(date.value)) { slots.textContent = 'Clinics are closed on Friday and Saturday.'; return; }
    try {
      const r = await api('n2o-bookings?date=' + date.value);
      slots.textContent = `${fmtDay(date.value)}: AM ${r.AM ? 'booked' : 'free'} · PM ${r.PM ? 'booked' : 'free'}`;
    } catch { /* keep default text */ }
  });
  const send = h('button', { type: 'button', class: 'btn primary', onclick: async () => {
    err.hidden = true; ok.hidden = true;
    if (!op.value) { err.textContent = 'Choose the 1st operator.'; err.hidden = false; return; }
    if (pedo.value.trim().length < 2) { err.textContent = 'Type the name of the PEDO resident.'; err.hidden = false; pedo.focus(); return; }
    if (!sup.value) { err.textContent = 'Choose the supervisor.'; err.hidden = false; return; }
    if (!date.value) { err.textContent = 'Pick the date.'; err.hidden = false; return; }
    send.disabled = true;
    try {
      const r = await api('n2o-bookings', { method: 'POST', body: { doctor_id: Number(op.value), pedo_resident: pedo.value, supervisor_doctor_id: Number(sup.value), work_date: date.value, session: sess, note: note.value, website: honey.value } });
      ok.textContent = r.message; ok.hidden = false;
      note.value = ''; pedo.value = ''; date.dispatchEvent(new Event('change'));
      if (isCic()) { S.n2o = null; render(); }
    } catch (e) { err.textContent = e.message; err.hidden = false; }
    send.disabled = false;
  } }, 'Submit booking');
  return h('section', { class: 'card pad', 'aria-label': 'Book Clinic 11 for N₂O Sedation' },
    h('div', { class: 'row-between' }, h('h2', null, 'Book Clinic 11 for N₂O Sedation'), h('span', { class: 'pill surg' }, 'FOR DOCTORS')),
    h('label', { class: 'f' }, '1st operator (resident / postgraduate)', op),
    h('label', { class: 'f' }, 'Assisting dentist (PEDO resident)', pedo),
    h('label', { class: 'f' }, 'Supervisor (faculty)', sup),
    h('div', { class: 'grid2' }, h('label', { class: 'f' }, 'Date', date), h('div', { class: 'f', role: 'group', 'aria-label': 'Session', style: { display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px', color: '#4F5D5A' } }, 'Session', h('div', { class: 'seg' }, segBtns))),
    h('label', { class: 'f' }, 'Note', note), honey,
    slots, err, send, ok);
}

// ---------- upcoming Clinic 11 nitrous oxide bookings (CIC)
async function upcomingN2OCard() {
  const card = h('section', { class: 'card pad', 'aria-label': 'Clinic 11 N₂O sedation bookings' });
  try { if (!S.n2o) S.n2o = (await api('n2o-bookings?list=upcoming&t=' + Date.now())).bookings; }
  catch (e) { card.append(h('h2', null, 'Clinic 11 · N₂O sedation'), h('div', { class: 'msg bad' }, e.message)); return card; }
  const fresh = S.n2o.filter((b) => b.status === 'NEW').length;
  card.appendChild(h('div', { class: 'row-between' }, h('h2', null, 'Clinic 11 · N₂O sedation'), fresh ? h('span', { class: 'pill red' }, `${fresh} new`) : null));
  if (!S.n2o.length) { card.appendChild(h('div', { class: 'note' }, 'No upcoming bookings. You get a notification for each new one.')); return card; }
  const act = async (b, action) => { try { await api('n2o-bookings', { method: 'POST', body: { booking_id: b.booking_id, action } }); S.n2o = null; render(); } catch (e) { toast(e.message); } };
  const ul = h('ul', { class: 'plain', style: { gap: '8px' } });
  for (const b of S.n2o) {
    ul.appendChild(h('li', { class: 'booking' + (b.status === 'NEW' ? ' new' : '') },
      h('div', { class: 'row-between' }, h('b', null, `${fmtDay(b.work_date)} · ${b.session_code}`), h('span', { class: 'status ' + (b.status === 'NEW' ? 'new' : '') }, b.status === 'NEW' ? 'New' : 'Seen')),
      h('div', { class: 'who2' }, h('span', { class: 'catchip', style: catStyle(b.doctor_category) }, catLabel(b.doctor_category)), b.doctor_name,
        h('span', { class: 'note' }, '· with PEDO'), h('b', null, b.pedo_resident)),
      h('div', { class: 'note' }, 'Supervisor: ', h('b', { style: { color: '#17262B' } }, b.supervisor_name)),
      b.note ? h('div', { class: 'note' }, b.note) : null,
      h('div', { style: { display: 'flex', gap: '6px' } },
        b.status === 'NEW' ? h('button', { type: 'button', class: 'btn small', onclick: () => act(b, 'seen') }, 'Mark seen') : null,
        h('button', { type: 'button', class: 'btn small', onclick: () => confirm(`Cancel the Clinic 11 booking of ${b.doctor_name} on ${fmtDay(b.work_date)} ${b.session_code}?`) && act(b, 'cancel') }, 'Cancel booking'))));
  }
  card.appendChild(ul);
  return card;
}

// ---------- upcoming surgeries (CIC)
async function upcomingSurgeriesCard() {
  const card = h('section', { class: 'card pad', 'aria-label': 'Upcoming surgeries' });
  try {
    if (!S.bookings) S.bookings = (await api('bookings?list=upcoming')).bookings;
    if (!S.queues) S.queues = (await api('queues')).queues;
  } catch (e) { card.append(h('h2', null, 'Upcoming surgeries'), h('div', { class: 'msg bad' }, e.message)); return card; }

  const newCount = S.bookings.filter((b) => b.status === 'NEW').length;
  card.appendChild(h('div', { class: 'row-between' }, h('h2', null, 'Upcoming surgeries'), newCount ? h('span', { class: 'pill red' }, `${newCount} new`) : null));
  if (!S.bookings.length) { card.appendChild(h('div', { class: 'note' }, 'No surgeries booked. Doctors book with the form above; you get a notification for each one.')); return card; }

  const queue = S.queues.filter((q) => q.rotation_code === 'SURGERY' && q.is_eligible === 'Y').sort((a, b) => a.queue_position - b.queue_position);
  const ul = h('ul', { class: 'plain', style: { gap: '8px' } });
  for (const b of S.bookings) {
    // next in line for that session: skip anyone not available or already in surgery then
    let busy = new Set();
    try {
      const day = await publicBoard(b.work_date);
      busy = new Set(day.assignments.filter((a) => (a.session_code === b.session_code || a.session_code === 'DAY') && (a.category === 'UNAVAILABLE' || a.type_code === 'SURGERY')).map((a) => Number(a.staff_id)));
    } catch { /* show queue order without the skip */ }
    const candidates = queue.filter((q) => !busy.has(Number(q.staff_id)));
    const pick = h('select', { class: 'in', style: { height: '36px' } }, candidates.map((q, i) => h('option', { value: q.staff_id }, `${q.staff_name} · ${q.total_count} surgeries · last ${q.last_assigned_date ? fmtDay(q.last_assigned_date) : '—'}${i === 0 ? ' (next in line)' : ''}`)));
    const staffById = refMaps().staff;
    const clinicPick = h('select', { class: 'in', style: { height: '36px' }, 'aria-label': 'Surgery clinic' },
      S.ref.clinics.map((c) => h('option', { value: c.clinic_id }, c.clinic_name)));
    const syncClinic = () => { const s = staffById[pick.value]; if (s && s.home_clinic_id) clinicPick.value = s.home_clinic_id; };
    pick.addEventListener('change', syncClinic); syncClinic();
    const assigned = b.status === 'ASSIGNED';
    const li = h('li', { class: 'booking' + (b.status === 'NEW' ? ' new' : '') },
      h('div', { class: 'row-between' }, h('b', null, `${fmtDay(b.work_date)} · ${b.session_code}`), h('span', { class: 'status ' + (assigned ? 'done' : b.status === 'NEW' ? 'new' : '') }, assigned ? 'Assigned' : b.status === 'NEW' ? 'New' : 'Seen')),
      h('div', { class: 'who2' },
        h('span', { class: 'catchip', style: catStyle(b.doctor_category) }, catLabel(b.doctor_category)), b.doctor_name,
        h('span', { class: 'note' }, '· assisted by'),
        h('span', { class: 'catchip', style: catStyle(b.assisting_category) }, catLabel(b.assisting_category)), b.assisting_doctor_name),
      b.supervisor_name ? h('div', { class: 'note' }, 'Case supervisor: ', h('b', { style: { color: '#17262B' } }, b.supervisor_name)) : null,
      b.note ? h('div', { class: 'note' }, b.note) : null);
    if (assigned) li.appendChild(h('div', { style: { fontSize: '13px', color: '#1F5145' } }, 'Assistant: ', h('b', null, b.assigned_staff)));
    else {
      li.appendChild(h('div', { class: 'grid2' }, h('label', { class: 'f' }, 'Assistant', pick), h('label', { class: 'f' }, 'Clinic', clinicPick)));
      li.appendChild(h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
        h('button', { type: 'button', class: 'btn primary small', disabled: !candidates.length, onclick: async (e) => {
          e.target.disabled = true;
          try { await api('booking-action', { method: 'POST', body: { booking_id: b.booking_id, action: 'assign', staff_id: Number(pick.value), clinic_id: Number(clinicPick.value) || null } }); toast('Assigned and notified.'); S.bookings = null; S.queues = null; await refreshBoard(); }
          catch (err) { toast(err.message); e.target.disabled = false; }
        } }, 'Assign'),
        h('button', { type: 'button', class: 'btn small', onclick: async () => {
          if (!confirm(`Cancel the surgery of ${b.doctor_name} on ${fmtDay(b.work_date)} ${b.session_code}?`)) return;
          try { await api('booking-action', { method: 'POST', body: { booking_id: b.booking_id, action: 'cancel' } }); S.bookings = null; render(); }
          catch (err) { toast(err.message); }
        } }, 'Cancel booking')));
    }
    ul.appendChild(li);
  }
  card.appendChild(ul);
  card.appendChild(h('div', { class: 'hint' }, 'Rotation: whoever had a surgery longest ago (or none yet) is next; fewer surgeries breaks a tie. Staff not available or already in surgery that session are skipped. Not-yet-trained staff are never listed.'));
  return card;
}

// ---------- assignment log (CIC)
// ---------------------------------------------------------------- page: assignment log (CIC)
const LOG = { from: null, to: null, staff: '', data: null };
async function renderLog(app) {
  await loadRef();
  if (!LOG.from) { LOG.to = TODAY(); LOG.from = addDays(TODAY(), -6); }
  const key = `${LOG.from}|${LOG.to}|${LOG.staff}`;
  if (!LOG.data || LOG.data.key !== key) {
    app.appendChild(h('div', { class: 'loading' }, 'Loading the log…'));
    const r = await api(`history?from=${LOG.from}&to=${LOG.to}${LOG.staff ? '&staff_id=' + LOG.staff : ''}&t=${Date.now()}`);
    LOG.data = { key, rows: r.rows };
    app.textContent = '';
  }
  const reload = () => { LOG.data = null; render(); };
  const from = h('input', { class: 'in', type: 'date', value: LOG.from, onchange: (e) => { if (e.target.value) { LOG.from = e.target.value; reload(); } } });
  const to = h('input', { class: 'in', type: 'date', value: LOG.to, onchange: (e) => { if (e.target.value) { LOG.to = e.target.value; reload(); } } });
  const who = h('select', { class: 'in', onchange: (e) => { LOG.staff = e.target.value; reload(); } },
    h('option', { value: '' }, 'All staff'), S.ref.staff.map((s) => h('option', { value: s.staff_id }, s.display_name)));
  who.value = LOG.staff;
  const quick = (label, days) => h('button', { type: 'button', class: 'btn small', onclick: () => { LOG.to = TODAY(); LOG.from = addDays(TODAY(), -days); reload(); } }, label);

  app.appendChild(h('div', { class: 'page-title' }, h('h2', null, 'Assignment log'), h('span', { class: 'note' }, 'Every change to the schedule, with the date and time it was recorded and who made it. Permanent · cannot be edited.')));
  app.appendChild(h('section', { class: 'card pad' },
    h('div', { style: { display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'flex-end' } },
      h('label', { class: 'f' }, 'Schedule day from', from), h('label', { class: 'f' }, 'to', to), h('label', { class: 'f' }, 'Staff', who),
      h('div', { style: { display: 'flex', gap: '6px' } }, quick('Today', 0), quick('7 days', 6), quick('30 days', 29)))));

  const rows = LOG.data.rows;
  const tbody = h('tbody');
  for (const r of rows) {
    const verb = r.action === 'CANCEL' ? 'Removed: ' : r.action === 'AMEND' ? 'Changed to: ' : '';
    const what = `${r.type_name}${r.doctor_name ? ' · ' + r.doctor_name : ''}${r.clinic_id ? ' · Cl ' + r.clinic_id : ''}${r.notes && !/^Booking #\d+$/.test(r.notes) ? ' · "' + r.notes + '"' : ''}`;
    const [d, t] = (r.recorded_at || '').split(' ');
    tbody.appendChild(h('tr', null,
      h('td', { style: { whiteSpace: 'nowrap' } }, d ? fmtDay(d) + ' ' + d.slice(0, 4) : '—', h('div', { class: 'note', style: { fontFamily: 'var(--mono)' } }, t || '')),
      h('td', { style: { whiteSpace: 'nowrap' } }, fmtDay(r.work_date), ' · ', r.session_code),
      h('td', { class: 'name' }, r.staff_name),
      h('td', null, h('span', { style: { color: r.action === 'CANCEL' ? '#7A1E2C' : 'inherit' } }, verb + what)),
      h('td', { class: 'note' }, String(r.recorded_by || '').replace(/\s*\(#\d+\)$/, '')),
      h('td', { class: 'note', style: { fontFamily: 'var(--mono)' } }, '#' + r.log_id)));
  }
  app.appendChild(h('section', { class: 'card', style: { overflow: 'hidden' } },
    h('div', { class: 'card-head' }, h('h2', null, `${rows.length} change${rows.length === 1 ? '' : 's'}`),
      h('span', { class: 'note' }, `${fmtDay(LOG.from)} – ${fmtDay(LOG.to)}${rows.length >= 5000 ? ' · showing the latest 5000' : ''}`)),
    rows.length ? h('div', { class: 'scroll-x' }, h('table', { class: 'grid', style: { minWidth: '860px', fontSize: '13px' } },
      h('thead', null, h('tr', null, ['Recorded', 'Schedule day', 'Staff', 'Change', 'By', ''].map((x) => h('th', { scope: 'col' }, x)))), tbody))
      : h('div', { class: 'loading' }, 'No changes recorded for these days.')));
}

// ---------------------------------------------------------------- page: compliance
async function renderCompliance(app) {
  const year = Number(TODAY().slice(0, 4));
  if (!S.compliance) S.compliance = await api('compliance?year=' + year);
  const { clinics, rows } = S.compliance;
  const thisMonth = TODAY().slice(0, 7);
  const months = MONTHS.map((m, i) => ({ label: m, key: `${year}-${String(i + 1).padStart(2, '0')}` }));
  const state = {};
  for (const r of rows) state[`${r.checklist_type}|${r.clinic_id}|${r.month}`] = r.is_submitted === 'Y';
  const cic = isCic();

  app.appendChild(h('div', { class: 'page-title' }, h('h2', null, `Daily checklists Compliance · ${year}`),
    h('span', { class: 'note' }, cic ? 'Tap a box to mark that month\'s sheet as checked.' : 'Ticked by the CIC after checking each clinic\'s monthly sheet.')));
  app.appendChild(h('div', { class: 'legend-row' },
    h('span', null, h('i', { style: { background: '#1F7A5C' } }), 'Done'),
    h('span', null, h('i', { style: { background: '#FBE3E1', border: '1px solid #F1B9B3' } }), 'Missed (past month)'),
    h('span', null, h('i', { style: { background: '#fff', border: '1px solid #E3B58C' } }), 'This month, not yet'),
    h('span', null, h('i', { style: { background: '#F7F8F6', border: '1px dashed #DDE1DC' } }), 'Not due yet / before tracking started')));

  // A tracker only counts from its first recorded month (room disinfection starts empty → this month).
  const startOf = (type) => rows.filter((r) => r.checklist_type === type).map((r) => r.month).sort()[0] || thisMonth;
  const grid = (type, title, sub) => {
    const start = startOf(type);
    const tbody = h('tbody');
    const totals = months.map(() => 0);
    for (const c of clinics) {
      let done = 0, due = 0;
      const cells = months.map((m, i) => {
        const key = `${type}|${c.clinic_id}|${m.key}`;
        const on = !!state[key];
        const future = m.key > thisMonth;
        const before = m.key < start && !on;
        if (!future && !before) due++;
        if (on) { done++; totals[i]++; }
        const cls = on ? 'box done' : future || before ? 'box future' : m.key === thisMonth ? 'box current' : 'box missed';
        const btn = h('button', { type: 'button', class: cls, disabled: !cic || future, 'aria-pressed': on ? 'true' : 'false',
          'aria-label': `${c.clinic_name} ${m.label}: ${on ? 'done' : future ? 'not due yet' : before ? 'not tracked' : 'not done'}` }, on ? '✓' : (!future && !before && m.key !== thisMonth ? '✗' : ''));
        if (cic && !future) btn.addEventListener('click', async () => {
          btn.disabled = true;
          try { await api('compliance', { method: 'POST', body: { clinic_id: c.clinic_id, checklist_type: type, month: m.key, checked: !on } }); state[key] = !on;
            const r = rows.find((x) => x.checklist_type === type && Number(x.clinic_id) === Number(c.clinic_id) && x.month === m.key);
            if (r) r.is_submitted = !on ? 'Y' : 'N'; else rows.push({ checklist_type: type, clinic_id: c.clinic_id, month: m.key, is_submitted: !on ? 'Y' : 'N' });
            render();
          } catch (e) { toast(e.message); btn.disabled = false; }
        });
        return h('td', null, btn);
      });
      const pct = due ? Math.round((done / due) * 100) : 0;
      tbody.appendChild(h('tr', null, h('th', { scope: 'row' }, c.clinic_name), cells,
        h('td', null, h('span', { class: 'score', style: { color: pct === 100 ? '#1F5145' : pct >= 80 ? '#3E4B48' : '#7A1E2C' } }, `${done}/${due}`))));
    }
    tbody.appendChild(h('tr', { class: 'total' }, h('th', { scope: 'row', style: { fontWeight: 600, fontSize: '12px' } }, 'Compliance'),
      months.map((m, i) => h('td', null, m.key > thisMonth || (m.key < start && !totals[i]) ? '—' : Math.round((totals[i] / clinics.length) * 100) + '%')), h('td')));
    return h('section', { class: 'card', 'aria-label': title, style: { overflow: 'hidden' } },
      h('div', { class: 'card-head' }, h('h2', { style: { fontSize: '16px' } }, title), h('span', { class: 'note' }, sub)),
      h('div', { class: 'scroll-x' }, h('table', { class: 'mgrid' },
        h('thead', null, h('tr', null, h('th', { scope: 'col' }, 'Clinic'), months.map((m) => h('th', { scope: 'col' }, m.label)), h('th', { scope: 'col' }, 'Done'))), tbody)));
  };
  app.appendChild(grid('EQUIPMENT', 'Daily equipment checklists', 'Monthly submission per clinic'));
  app.appendChild(grid('DISINFECTION', 'Room disinfection compliance', 'Monthly per clinic'));
}

// ---------------------------------------------------------------- page: annual appraisal
async function renderAppraisals(app) {
  if (!S.appraisals) S.appraisals = await api('appraisals' + (S.apYear ? '?year=' + S.apYear : ''));
  const { steps, rows, year, years = [year], current_year: currentYear = year } = S.appraisals;
  const cic = isCic();
  const today = TODAY();
  const people = [];
  const byStaff = new Map();
  for (const r of rows) {
    if (!byStaff.has(r.staff_id)) { byStaff.set(r.staff_id, { id: r.staff_id, name: r.staff_name, steps: {} }); people.push(byStaff.get(r.staff_id)); }
    byStaff.get(r.staff_id).steps[r.step_no] = r;
  }

  const ySel = h('select', { class: 'in', style: { width: 'auto', height: '36px' }, 'aria-label': 'Appraisal year' },
    years.map((y) => h('option', { value: y }, y === currentYear ? `${y} (current)` : String(y))));
  ySel.value = year;
  ySel.addEventListener('change', () => { S.apYear = Number(ySel.value); S.appraisals = null; render(); });
  app.appendChild(h('div', { class: 'page-title' }, h('div', { style: { display: 'flex', gap: '10px', alignItems: 'center' } }, h('h2', null, 'Annual Appraisal'), ySel),
    h('span', { class: 'note' }, (cic ? 'Tap a step to mark it done or not done.' : 'Your appraisal progress. Only the CIC can update it.') + ` A new cycle starts every 30 January.`)));

  const heads = h('div', { class: 'ap-heads' });
  for (const s of steps) {
    const done = people.filter((p) => p.steps[s.step_no] && p.steps[s.step_no].is_done === 'Y').length;
    const left = daysBetween(today, s.due_date);
    const all = done === people.length && people.length > 0;
    const when = all ? 'Completed' : left > 0 ? `In ${left} days` : left === 0 ? 'Due today' : `Overdue ${-left} days`;
    heads.appendChild(h('div', { class: 'ap-head' }, h('b', null, s.step_name), h('span', { class: 'note' }, 'Due ' + fmtLong(s.due_date)),
      h('div', { class: 'row-between' }, h('span', { class: 'score' }, `${done}/${people.length} done`),
        h('span', { style: { fontSize: '12px', fontWeight: 600, color: all ? '#1F5145' : left < 0 ? '#7A1E2C' : left <= 14 ? '#8A4B0F' : '#4F5D5A' } }, when))));
  }
  app.appendChild(heads);

  const tbody = h('tbody');
  for (const p of people) {
    let done = 0;
    const cells = steps.map((s) => {
      const r = p.steps[s.step_no] || { is_done: 'N', status: 'PENDING' };
      const on = r.is_done === 'Y'; if (on) done++;
      const btn = h('button', { type: 'button', class: 'ap-btn' + (on ? ' done' : r.status === 'OVERDUE' ? ' overdue' : ''), disabled: !cic,
        'aria-pressed': on ? 'true' : 'false', 'aria-label': `${p.name}, ${s.step_name}: ${on ? 'done' : r.status.toLowerCase()}` },
        on ? '✓ Done' + (r.done_on ? ' · ' + fmtDay(r.done_on) : '') : r.status === 'OVERDUE' ? 'Overdue' : 'Pending');
      if (cic) btn.addEventListener('click', async () => {
        btn.disabled = true;
        try { await api('appraisals', { method: 'POST', body: { staff_id: p.id, year, step_no: s.step_no, done: !on } }); S.appraisals = null; render(); }
        catch (e) { toast(e.message); btn.disabled = false; }
      });
      return h('td', null, btn);
    });
    const pct = steps.length ? Math.round((done / steps.length) * 100) : 0;
    tbody.appendChild(h('tr', null, h('th', { scope: 'row', style: { textAlign: 'left', fontWeight: 500, padding: '6px 16px' } }, p.name), cells,
      h('td', null, h('span', { style: { display: 'flex', alignItems: 'center', gap: '8px' } }, h('span', { class: 'bar' }, h('i', { style: { width: pct + '%' } })), h('span', { class: 'score' }, pct + '%')))));
  }
  app.appendChild(h('section', { class: 'card', 'aria-label': 'Appraisal status by staff', style: { overflow: 'hidden' } },
    h('div', { class: 'scroll-x' }, h('table', { class: 'grid', style: { minWidth: '760px', fontSize: '13px' } },
      h('thead', null, h('tr', null, h('th', { scope: 'col' }, 'Staff'), steps.map((s) => h('th', { scope: 'col' }, s.step_name)), h('th', { scope: 'col' }, 'Progress'))), tbody))));
}

// ---------------------------------------------------------------- page: staff & logins (CIC)
async function renderStaff(app) {
  if (!S.staffAdmin) S.staffAdmin = (await api('staff-admin')).staff;
  const labels = { NOT_SET: 'Not set up', TEMPORARY: 'Temporary password', LOCKED: 'Locked', ACTIVE: 'Active' };
  const sel = h('select', { class: 'in' }, S.staffAdmin.filter((s) => s.app_role !== 'ADMIN').map((s) => h('option', { value: s.staff_id }, s.display_name)));
  const emp = h('input', { class: 'in', placeholder: 'Hospital staff ID' });
  const out = h('div', { class: 'msg ' + (S.staffMsg && S.staffMsg.ok ? 'ok' : 'bad'), hidden: !S.staffMsg, role: 'status' }, S.staffMsg ? S.staffMsg.text : '');
  const pre = (s) => { sel.value = s.staff_id; emp.value = s.employee_no || ''; emp.focus(); };

  const create = h('button', { type: 'button', class: 'btn dark', onclick: async () => {
    const name = sel.selectedOptions[0] ? sel.selectedOptions[0].textContent : '';
    create.disabled = true;
    try {
      const r = await api('staff-admin', { method: 'POST', body: { staff_id: Number(sel.value), employee_no: emp.value } });
      S.staffMsg = { ok: true, text: `Temporary password for ${name}: ${r.temporary_password} (shown once, copy it now). They choose their own password at first sign-in.` };
      S.staffAdmin = null; render();
    } catch (e) { out.className = 'msg bad'; out.textContent = e.message; out.hidden = false; create.disabled = false; }
  } }, 'Create login / reset password');

  app.appendChild(h('div', { class: 'page-title' }, h('h2', null, 'Staff & logins'), h('span', { class: 'note' }, 'Logins use the hospital staff ID. Passwords are never shown again after creation.')));
  app.appendChild(h('section', { class: 'card pad' },
    h('h2', null, 'Create a login or reset a forgotten password'),
    h('div', { class: 'grid2' }, h('label', { class: 'f' }, 'Staff member', sel), h('label', { class: 'f' }, 'Their staff ID', emp)),
    h('div', null, create), out));

  const tbody = h('tbody');
  for (const s of S.staffAdmin) {
    tbody.appendChild(h('tr', null,
      h('td', { class: 'name', style: { fontWeight: 500 } }, s.display_name),
      h('td', { style: { fontFamily: 'var(--mono)' } }, s.employee_no || '—'),
      h('td', null, s.staff_type === 'STAFF_NURSE' ? 'Staff nurse' : s.staff_type === 'CIC' ? 'CIC' : 'Dental assistant'),
      h('td', null, h('span', { class: 'status ' + (s.login_status === 'ACTIVE' ? 'done' : s.login_status === 'LOCKED' ? 'new' : '') }, labels[s.login_status] || s.login_status)),
      h('td', { class: 'note' }, s.last_login || '—'),
      h('td', null, String(s.devices)),
      h('td', null, s.app_role === 'ADMIN' ? null : h('button', { type: 'button', class: 'btn small', onclick: () => pre(s) }, s.employee_no ? 'Reset' : 'Set up'))));
  }
  app.appendChild(h('section', { class: 'card', style: { overflow: 'hidden' } }, h('div', { class: 'scroll-x' },
    h('table', { class: 'grid', style: { minWidth: '720px' } },
      h('thead', null, h('tr', null, ['Name', 'Staff ID', 'Role', 'Login', 'Last sign-in', 'Phones', ''].map((t) => h('th', { scope: 'col' }, t)))), tbody))));
}

// ---------------------------------------------------------------- render loop
let renderSeq = 0;
async function render() {
  const seq = ++renderSeq;
  if (!TABS.find((t) => t.id === S.tab && tabAllowed(t))) S.tab = 'assign';
  renderHeader();
  const app = $('app');
  const frag = h('div', { style: { display: 'contents' } });
  try {
    if (S.tab === 'assign') await renderAssign(frag);
    else if (S.tab === 'compliance') await renderCompliance(frag);
    else if (S.tab === 'log') await renderLog(frag);
    else if (S.tab === 'appraisals') await renderAppraisals(frag);
    else if (S.tab === 'staff') await renderStaff(frag);
    else if (PAGES[S.tab]) await PAGES[S.tab](frag);
  } catch (e) {
    frag.textContent = '';
    frag.appendChild(h('div', { class: 'card pad' }, h('h2', null, 'Could not load this page'), h('div', { class: 'msg bad' }, e.message),
      h('button', { type: 'button', class: 'btn', onclick: () => render() }, 'Try again')));
    if (e.status === 401) { S.me = null; renderHeader(); }
  }
  if (seq !== renderSeq) return; // a newer render started meanwhile
  app.textContent = '';
  app.appendChild(frag);
}

// ---------------------------------------------------------------- start
$('protoBtn').addEventListener('click', () => { setMenu(false); const f = document.getElementById('timing-protocol'); if (f) f.scrollIntoView({ behavior: 'smooth', block: 'start' }); });
$('menuBtn').addEventListener('click', () => setMenu(!document.body.classList.contains('menu-open')));
$('authBtn').addEventListener('click', async () => {
  if (S.me) {
    await releaseDevice();
    await api('logout', { method: 'POST' }).catch(() => {});
    S.me = null; S.board = null; S.date = TODAY(); S.bookings = S.queues = S.history = S.compliance = S.appraisals = S.staffAdmin = S.staffMsg = null;
    go('assign');
  } else signInDialog();
});
window.addEventListener('hashchange', () => { readHash(); S.board = null; render(); });

document.addEventListener('DOMContentLoaded', async function start() {
  if (EMBED) document.documentElement.classList.add('embed');
  readHash();
  if (EMBED) S.tab = 'assign';
  // ask for the common lists all at once instead of one after another
  api('reference').catch(() => {});
  const d0 = isWeekend(TODAY()) ? nextWorkday(TODAY()) : TODAY();
  api('duties?date=' + d0).catch(() => {}); api('duties?date=' + nextWorkday(d0)).catch(() => {});
  if (!EMBED) await loadMe();
  render();
  // refresh the board every 2 minutes while the page is open
  // Refresh the board every 2 minutes, but never while someone is typing (an announcement, a booking…)
  document.addEventListener('input', () => { S.lastInput = Date.now(); }, true);
  const typing = () => {
    const a = document.activeElement;
    if (a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) && a.type !== 'button') return true;
    return Date.now() - (S.lastInput || 0) < 5 * 60e3;
  };
  setInterval(() => { if (S.tab === 'assign' && !$('dlg').open && document.visibilityState === 'visible' && !typing()) { S.board = null; S.boardsCache = {}; render(); } }, 120000);
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
});
