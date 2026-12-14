// Offline tests: a fake ORDS server answers the SQL the functions send, so we can check
// auth, validation, business rules and error handling without a real database.
// Run: npm test
const http = require('http');
const assert = require('assert');
const bcrypt = require('bcryptjs');

const calls = [];
let responder = () => ({ items: [{ resultSet: { items: [] } }] });

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const j = JSON.parse(body || '{}');
    calls.push({ auth: req.headers.authorization, ...j });
    const out = responder(j.statementText, Object.fromEntries((j.binds || []).map((b) => [b.name, b.value])));
    if (out && out.httpStatus) { res.writeHead(out.httpStatus); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(out));
  });
});

const rows = (items) => ({ items: [{ resultSet: { items } }] });
const done = (n = 1) => ({ items: [{ result: n }] });
const oraErr = (text) => ({ items: [{ errorCode: 20031, errorDetails: text }] });

require('../netlify/functions/lib/migrate')._setWait(1e9); // tests wait for schema steps to finish
let passed = 0, failed = 0;
async function t(name, fn) {
  calls.length = 0;
  try { await fn(); passed++; console.log('PASS ', name); }
  catch (e) { failed++; console.log('FAIL ', name, '\n      ', e.message); }
}

function ev(method, { body, query, cookie } = {}) {
  return { httpMethod: method, body: body ? JSON.stringify(body) : null, queryStringParameters: query || {}, headers: cookie ? { cookie } : {} };
}

(async () => {
  await new Promise((r) => server.listen(0, r));
  process.env.ORDS_BASE_URL = `http://127.0.0.1:${server.address().port}/ords/endo/`;
  process.env.DB_USER = 'ENDO';
  process.env.DB_PASSWORD = 'secret';
  process.env.SESSION_SECRET = 'x'.repeat(40);
  const F = (n) => require('../netlify/functions/' + n).handler;
  const { signSession } = require('../netlify/functions/lib/http');
  const cic = 'endo_session=' + signSession({ sid: 1, name: 'Wejdan', role: 'ADMIN', mustChange: false });
  const staff = 'endo_session=' + signSession({ sid: 5, name: 'Haifa', role: 'STAFF', mustChange: false });
  const temp = 'endo_session=' + signSession({ sid: 5, name: 'Haifa', role: 'STAFF', mustChange: true });
  const hash = bcrypt.hashSync('Correct123', 4);

  await t('health: talks to ORDS with basic auth on /_/sql', async () => {
    responder = () => rows([{ STAFF: 18, DOCTORS: 48, CLINICS: 18, ASSIGNMENT_ROWS: 0, DB_TIME_RIYADH: '2026-10-15 17:00' }]);
    const r = await F('health')(ev('GET'));
    assert.strictEqual(r.statusCode, 200);
    const b = JSON.parse(r.body);
    assert.strictEqual(b.database.staff, 18, 'keys lower-cased');
    assert.strictEqual(calls[0].auth, 'Basic ' + Buffer.from('ENDO:secret').toString('base64'));
  });

  await t('health: database down → clear 503 message', async () => {
    responder = () => ({ httpStatus: 503 });
    const r = await F('health')(ev('GET'));
    assert.strictEqual(r.statusCode, 503);
    assert.match(JSON.parse(r.body).error, /not reachable/);
  });

  await t('login: correct password → cookie, failures reset', async () => {
    responder = (sql) => /FROM staff WHERE UPPER\(employee_no\)/.test(sql)
      ? rows([{ STAFF_ID: 5, DISPLAY_NAME: 'Haifa', APP_ROLE: 'STAFF', PASSWORD_HASH: hash, MUST_CHANGE_PW: 'Y', FAILED_LOGINS: 2, EMPLOYMENT_STATUS: 'ACTIVE', IS_LOCKED: 'N' }])
      : done();
    const r = await F('login')(ev('POST', { body: { employee_no: '12345', password: 'Correct123' } }));
    assert.strictEqual(r.statusCode, 200);
    assert.match(r.headers['Set-Cookie'], /endo_session=.+HttpOnly; Secure/);
    assert.strictEqual(JSON.parse(r.body).user.mustChange, true);
    assert(calls.some((c) => /failed_logins = 0/.test(c.statementText)));
  });

  await t('login: wrong password → counts attempt, says how many left', async () => {
    responder = (sql) => /FROM staff WHERE UPPER/.test(sql)
      ? rows([{ STAFF_ID: 5, DISPLAY_NAME: 'Haifa', APP_ROLE: 'STAFF', PASSWORD_HASH: hash, MUST_CHANGE_PW: 'N', FAILED_LOGINS: 3, EMPLOYMENT_STATUS: 'ACTIVE', IS_LOCKED: 'N' }])
      : done();
    const r = await F('login')(ev('POST', { body: { employee_no: '12345', password: 'nope' } }));
    assert.strictEqual(r.statusCode, 401);
    assert.match(JSON.parse(r.body).error, /1 attempt\(s\) left/);
    assert(calls.some((c) => /failed_logins \+ 1/.test(c.statementText)));
  });

  await t('login: locked account → 423', async () => {
    responder = () => rows([{ STAFF_ID: 5, PASSWORD_HASH: hash, IS_LOCKED: 'Y', LOCK_MINUTES_LEFT: 12, EMPLOYMENT_STATUS: 'ACTIVE' }]);
    const r = await F('login')(ev('POST', { body: { employee_no: '12345', password: 'Correct123' } }));
    assert.strictEqual(r.statusCode, 423);
    assert.match(JSON.parse(r.body).error, /12 minute/);
  });

  await t('login: unknown ID → same generic message', async () => {
    responder = () => rows([]);
    const r = await F('login')(ev('POST', { body: { employee_no: 'zzz', password: 'x' } }));
    assert.strictEqual(r.statusCode, 401);
    assert.match(JSON.parse(r.body).error, /not correct/);
  });

  await t('session: forged cookie is rejected', async () => {
    const r = await F('staff-admin')(ev('GET', { cookie: cic.slice(0, -3) + 'abc' }));
    assert.strictEqual(r.statusCode, 401);
  });

  await t('temporary password: blocked from everything except change-password', async () => {
    const r = await F('compliance')(ev('GET', { cookie: temp }));
    assert.strictEqual(r.statusCode, 403);
    assert.match(JSON.parse(r.body).error, /new password/);
  });

  await t('change-password: weak password refused', async () => {
    const r = await F('change-password')(ev('POST', { cookie: temp, body: { current_password: 'Abc12345x', new_password: 'short' } }));
    assert.strictEqual(r.statusCode, 400);
  });

  await t('change-password: success clears mustChange and re-issues cookie', async () => {
    const tempHash = bcrypt.hashSync('Temp234abc', 4);
    responder = (sql) => /SELECT password_hash/.test(sql) ? rows([{ PASSWORD_HASH: tempHash }]) : done();
    const r = await F('change-password')(ev('POST', { cookie: temp, body: { current_password: 'Temp234abc', new_password: 'MyNewPass9' } }));
    assert.strictEqual(r.statusCode, 200);
    assert.strictEqual(JSON.parse(r.body).user.mustChange, false);
    const upd = calls.find((c) => /must_change_pw = 'N'/.test(c.statementText));
    assert(upd && upd.binds.find((b) => b.name === 'h').value.startsWith('$2'), 'stores a bcrypt hash, never the password');
  });

  await t('staff-admin: staff (non-CIC) gets 403', async () => {
    const r = await F('staff-admin')(ev('GET', { cookie: staff }));
    assert.strictEqual(r.statusCode, 403);
  });

  await t('staff-admin: CIC issues a temporary password', async () => {
    responder = (sql) => /UPPER\(employee_no\)/.test(sql) ? rows([]) : done();
    const r = await F('staff-admin')(ev('POST', { cookie: cic, body: { staff_id: 5, employee_no: '4471' } }));
    assert.strictEqual(r.statusCode, 200);
    const pw = JSON.parse(r.body).temporary_password;
    assert.match(pw, /^[A-Za-z]{6}[2-9]{3}$/);
  });

  await t('bootstrap: disabled when BOOTSTRAP_TOKEN not set', async () => {
    delete process.env.BOOTSTRAP_TOKEN;
    const r = await F('bootstrap')(ev('POST', { body: { token: 'x' } }));
    assert.strictEqual(r.statusCode, 404);
  });

  await t('bootstrap: refuses once the CIC already has a password', async () => {
    process.env.BOOTSTRAP_TOKEN = 'setup-token-123';
    responder = () => rows([{ STAFF_ID: 18, PASSWORD_HASH: '$2a$...' }]);
    const r = await F('bootstrap')(ev('POST', { body: { token: 'setup-token-123', employee_no: '9001', password: 'Wejdan2026' } }));
    assert.strictEqual(r.statusCode, 409);
  });

  await t('bookings: past date / Friday / same doctor / honeypot refused before touching DB', async () => {
    const B = F('bookings');
    const base = { doctor_id: 3, assisting_doctor_id: 8, supervisor_doctor_id: 20, session: 'AM' };
    let r = await B(ev('POST', { body: { ...base, work_date: '2020-01-05' } })); assert.match(JSON.parse(r.body).error, /passed/);
    r = await B(ev('POST', { body: { ...base, work_date: '2030-01-04' } })); assert.match(JSON.parse(r.body).error, /Friday/); // 2030-01-04 is a Friday
    r = await B(ev('POST', { body: { ...base, assisting_doctor_id: 3, work_date: '2030-01-06' } })); assert.match(JSON.parse(r.body).error, /different doctor/);
    r = await B(ev('POST', { body: { ...base, work_date: '2030-01-06', website: 'spam' } })); assert.strictEqual(r.statusCode, 400);
    r = await B(ev('POST', { body: { ...base, supervisor_doctor_id: null, work_date: '2030-01-06' } })); assert.match(JSON.parse(r.body).error, /case supervisor/);
    assert.strictEqual(calls.length, 0);
  });

  await t('bookings: rule error from DB is shown to the doctor as-is', async () => {
    responder = () => oraErr('ORA-20031: Both surgery slots on Sun 06 Jan · AM are taken. Please pick another session.\nORA-06512: at line 17');
    const r = await F('bookings')(ev('POST', { body: { doctor_id: 3, assisting_doctor_id: 8, supervisor_doctor_id: 20, session: 'AM', work_date: '2030-01-06' } }));
    assert.strictEqual(r.statusCode, 400);
    assert.strictEqual(JSON.parse(r.body).error, 'Both surgery slots on Sun 06 Jan · AM are taken. Please pick another session.');
  });

  await t('bookings: the booking block checks 2/session, 3/day and doctor clashes under a lock', async () => {
    responder = (sql) => /display_name FROM doctors/.test(sql) ? rows([{ DOCTOR_ID: 3, DISPLAY_NAME: 'Dr. Yazeed' }, { DOCTOR_ID: 8, DISPLAY_NAME: 'Dr. Muhannad' }, { DOCTOR_ID: 20, DISPLAY_NAME: 'Prof. Ahmed' }])
      : /notification_log|push_subscriptions|app_role = 'ADMIN'/.test(sql) ? rows([]) : done();
    const r = await F('bookings')(ev('POST', { body: { doctor_id: 3, assisting_doctor_id: 8, supervisor_doctor_id: 20, session: 'pm', work_date: '2030-01-06', note: 'perio collab' } }));
    assert.strictEqual(r.statusCode, 200, r.body);
    const blk = calls[0];
    assert.match(blk.statementText, /FOR UPDATE/);
    assert.strictEqual(blk.binds.find((b) => b.name === 'per_sess').value, 2);
    assert.strictEqual(blk.binds.find((b) => b.name === 'per_day').value, 3);
    assert.strictEqual(blk.binds.find((b) => b.name === 's').value, 'PM');
    assert.strictEqual(blk.binds.find((b) => b.name === 'sup').value, 20);
    assert.match(blk.statementText, /category_code = 'FC'/);
    assert.match(JSON.parse(r.body).message, /Dr\. Yazeed \(assisted by Dr\. Muhannad, supervisor Prof\. Ahmed\)/);
  });

  await t('assign: staff not in charge → 403', async () => {
    responder = () => rows([]); // not in v_active_in_charge
    const r = await F('assign')(ev('POST', { cookie: staff, body: { work_date: '2026-10-15', entries: [{ session: 'AM', staff_id: 5, type_code: 'VITALS' }] } }));
    assert.strictEqual(r.statusCode, 403);
  });

  await t('assign: two-doctor surgery → one group, two rows; CLINIC needs a doctor', async () => {
    const types = [{ TYPE_CODE: 'SURGERY', NEEDS_DOCTOR: 'Y', NOTIFY_ON_ASSIGN: 'N', TYPE_NAME: 'Surgery' }, { TYPE_CODE: 'CLINIC', NEEDS_DOCTOR: 'Y', NOTIFY_ON_ASSIGN: 'N', TYPE_NAME: 'Clinic' }];
    responder = (sql) => /FROM assignment_types/.test(sql) ? rows(types) : /v_assignment_history/.test(sql) ? rows([]) : done();
    let r = await F('assign')(ev('POST', { cookie: cic, body: { work_date: '2026-10-20', entries: [{ session: 'AM', staff_id: 7, type_code: 'CLINIC' }] } }));
    assert.strictEqual(r.statusCode, 400);
    r = await F('assign')(ev('POST', { cookie: cic, body: { work_date: '2026-10-20', client_request_id: 'abc', entries: [{ session: 'AM', staff_id: 7, type_code: 'SURGERY', doctor_ids: [3, 8] }] } }));
    assert.strictEqual(r.statusCode, 200, r.body);
    const blk = calls.find((c) => /DECLARE/.test(c.statementText));
    assert.strictEqual((blk.statementText.match(/NEXTVAL/g) || []).length, 1, 'one group id');
    assert.strictEqual((blk.statementText.match(/INSERT INTO assignment_logs/g) || []).length, 2, 'two rows');
    assert.deepStrictEqual(blk.binds.filter((b) => /^e0_r/.test(b.name)).map((b) => b.value), ['abc:0:0', 'abc:0:1']);
  });

  await t('assign: move a surgery (both doctors) to another clinic in one change, kept as one group', async () => {
    const types = [{ TYPE_CODE: 'SURGERY', NEEDS_DOCTOR: 'Y', NOTIFY_ON_ASSIGN: 'N', TYPE_NAME: 'Surgery' }];
    responder = (sql) => /FROM assignment_types/.test(sql) ? rows(types) : /v_assignment_history/.test(sql) ? rows([]) : done();
    calls.length = 0;
    let r = await F('assign')(ev('POST', { cookie: cic, body: { work_date: '2026-10-20', entries: [{ session: 'AM', staff_id: 7, type_code: 'SURGERY', doctor_ids: [3, 8], supersedes_log_ids: [41], clinic_id: 12, action: 'AMEND' }] } }));
    assert.strictEqual(r.statusCode, 400, 'each doctor needs the row it replaces');
    r = await F('assign')(ev('POST', { cookie: cic, body: { work_date: '2026-10-20', entries: [{ session: 'AM', staff_id: 7, type_code: 'SURGERY', doctor_ids: [3, 8], supersedes_log_ids: [41, 42], clinic_id: 12, action: 'AMEND' }] } }));
    assert.strictEqual(r.statusCode, 200, r.body);
    const blk = calls.find((c) => /DECLARE/.test(c.statementText));
    assert.strictEqual((blk.statementText.match(/NEXTVAL/g) || []).length, 1, 'one group id');
    const v = (n) => blk.binds.find((b) => b.name === n).value;
    assert.strictEqual(v('e0_sup0'), 41); assert.strictEqual(v('e0_sup1'), 42); assert.strictEqual(v('e0_c'), 12);
  });

  await t('assign: in-charge staff cannot edit another day', async () => {
    responder = () => rows([{ SESSION_CODE: 'AM' }]);
    const r = await F('assign')(ev('POST', { cookie: staff, body: { work_date: '2030-01-06', entries: [{ session: 'AM', staff_id: 5, type_code: 'VITALS' }] } }));
    assert.strictEqual(r.statusCode, 403);
    assert.match(JSON.parse(r.body).error, /today/);
  });

  await t('compliance: CIC cannot tick a future month; staff cannot tick at all', async () => {
    let r = await F('compliance')(ev('POST', { cookie: cic, body: { clinic_id: 9, checklist_type: 'EQUIPMENT', month: '2099-01', checked: true } }));
    assert.match(JSON.parse(r.body).error, /hasn't started/);
    r = await F('compliance')(ev('POST', { cookie: staff, body: { clinic_id: 9, checklist_type: 'EQUIPMENT', month: '2026-01', checked: true } }));
    assert.strictEqual(r.statusCode, 403);
  });

  await t('appraisals: staff query is limited to their own staff_id', async () => {
    responder = () => rows([]);
    const r = await F('appraisals')(ev('GET', { cookie: staff, query: { year: '2026' } }));
    assert.strictEqual(r.statusCode, 200);
    const q = calls.find((c) => /v_appraisal_status/.test(c.statementText));
    assert.match(q.statementText, /staff_id = :sid/);
    assert.strictEqual(q.binds.find((b) => b.name === 'sid').value, 5);
  });

  await t('board: public response is CDN-cached; live=1 requires sign-in', async () => {
    responder = () => rows([]);
    let r = await F('board')(ev('GET', { query: { date: '2026-10-15' } }));
    assert.match(r.headers['Netlify-CDN-Cache-Control'], /s-maxage=60/, 'no purge token in tests: stays at 60 s');
    assert.strictEqual(r.headers['Netlify-Cache-Tag'], 'board', 'tagged so a save can clear it');
    r = await F('board')(ev('GET', { query: { date: '2026-10-15', live: '1' } }));
    assert.strictEqual(r.statusCode, 401);
  });

  await t('push: staff with no phone registered is logged SKIPPED_NO_DEVICE', async () => {
    const { notifyStaff, _setClock } = require('../netlify/functions/lib/push');
    _setClock(() => new Date('2026-10-15T07:00:00Z')); // 10:00 Riyadh
    responder = (sql) => /COUNT\(\*\) AS n/.test(sql) ? rows([{ N: 0 }]) : /push_subscriptions/.test(sql) ? rows([]) : done();
    const r = await notifyStaff(5, { eventType: 'PPM_DUE', title: 't', body: 'b', dedupeKey: 'K1' });
    assert.strictEqual(r.status, 'SKIPPED_NO_DEVICE');
    const ins = calls.find((c) => /INSERT INTO notification_log/.test(c.statementText));
    assert.strictEqual(ins.binds.find((b) => b.name === 'st').value, 'SKIPPED_NO_DEVICE');
  });

  await t('inventory: machine without Serial # refused; instrument serial ignored', async () => {
    responder = (sql) => /AS n FROM dual/.test(sql) ? rows([{ N: 1 }]) : done();
    let r = await F('inventory')(ev('POST', { cookie: staff, body: { action: 'add', clinic_id: 9, item_kind: 'MACHINE', item_name: 'Endo motor' } }));
    assert.strictEqual(r.statusCode, 400); assert.match(JSON.parse(r.body).error, /Serial #/);
    r = await F('inventory')(ev('POST', { cookie: staff, body: { action: 'add', clinic_id: 9, item_kind: 'INSTRUMENT', item_name: 'DG16', quantity: 6, serial_no: 'X1', last_ppm_date: '2026-01-01' } }));
    assert.strictEqual(r.statusCode, 200, r.body);
    const blk = calls.find((c) => /INSERT INTO equipment_ppm/.test(c.statementText));
    assert.strictEqual(blk.binds.find((b) => b.name === 'ser').value, null);
    assert.strictEqual(blk.binds.find((b) => b.name === 'lp').value, null);
    assert.strictEqual(blk.binds.find((b) => b.name === 'qty').value, 6);
  });

  await t('inventory: Endo Activator needs no Serial #', async () => {
    responder = (sql) => /AS n FROM dual/.test(sql) ? rows([{ N: 1 }]) : /SELECT item_name FROM equipment_catalog/.test(sql) ? rows([{ ITEM_NAME: 'Endo Activator' }]) : /requires_ppm FROM equipment_catalog/.test(sql) ? rows([{ REQUIRES_PPM: 'N' }]) : done();
    let r = await F('inventory')(ev('POST', { cookie: staff, body: { action: 'add', clinic_id: 9, item_kind: 'MACHINE', item_name: 'Endo Activator' } }));
    assert.strictEqual(r.statusCode, 200, r.body);
    r = await F('inventory')(ev('POST', { cookie: staff, body: { action: 'add', clinic_id: 9, item_kind: 'MACHINE', item_id: 7 } }));
    assert.strictEqual(r.statusCode, 200, r.body);
  });

  await t('inventory: staff cannot edit another clinic', async () => {
    responder = () => rows([{ N: 0 }]);
    const r = await F('inventory')(ev('POST', { cookie: staff, body: { action: 'add', clinic_id: 3, item_kind: 'INSTRUMENT', item_name: 'DG16', quantity: 1 } }));
    assert.strictEqual(r.statusCode, 403);
  });

  await t('planner publish: only changed sessions are cancelled and re-added', async () => {
    const types = [{ TYPE_CODE: 'CLINIC', NEEDS_DOCTOR: 'Y', NOTIFY_ON_ASSIGN: 'N', TYPE_NAME: 'Clinic (with doctor)', CATEGORY: 'CLINICAL' }, { TYPE_CODE: 'VITALS', NEEDS_DOCTOR: 'N', NOTIFY_ON_ASSIGN: 'N', TYPE_NAME: 'Vitals', CATEGORY: 'DUTY' }];
    const board = [
      { LOG_ID: 1, ASSIGNMENT_GROUP_ID: 1, SESSION_CODE: 'AM', STAFF_ID: 5, DOCTOR_ID: 12, CLINIC_ID: 9, TYPE_CODE: 'CLINIC' },
      { LOG_ID: 2, ASSIGNMENT_GROUP_ID: 2, SESSION_CODE: 'PM', STAFF_ID: 5, DOCTOR_ID: 14, CLINIC_ID: 9, TYPE_CODE: 'CLINIC' },
    ];
    responder = (sql) => /FROM assignment_types/.test(sql) ? rows(types) : /FROM v_assignments_current WHERE work_date/.test(sql) ? rows(board)
      : /COUNT\(\*\) AS n/.test(sql) ? rows([{ N: 0 }]) : /v_assignment_history|push_subscriptions/.test(sql) ? rows([]) : done();
    const draft = { 5: { AM: [{ type_code: 'CLINIC', doctor_ids: [12], clinic_id: 9 }], PM: [{ type_code: 'VITALS', doctor_ids: [] }] } };
    const r = await F('planner')(ev('POST', { cookie: cic, body: { action: 'publish', date: '2030-01-06', draft } }));
    assert.strictEqual(r.statusCode, 200, r.body);
    const blk = calls.find((c) => /DECLARE/.test(c.statementText) && /assignment_logs/.test(c.statementText));
    const actions = blk.binds.filter((b) => /^e\d+_a$/.test(b.name)).map((b) => b.value);
    assert.deepStrictEqual(actions, ['CANCEL', 'ASSIGN'], 'AM unchanged; PM clinic cancelled, Vitals added');
    assert.strictEqual(blk.binds.find((b) => b.name === 'e0_sup0').value, 2);
  });

  await t('planner: staff cannot use it', async () => {
    const r = await F('planner')(ev('GET', { cookie: staff, query: { date: '2030-01-06' } }));
    assert.strictEqual(r.statusCode, 403);
  });

  await t('appraisal cycle restarts on 30 January', async () => {
    const { cycleYear } = require('../netlify/functions/appraisals');
    assert.strictEqual(cycleYear('2027-01-29'), 2026);
    assert.strictEqual(cycleYear('2027-01-30'), 2027);
    assert.strictEqual(cycleYear('2026-10-15'), 2026);
    assert.strictEqual(cycleYear('2026-12-31'), 2026);
  });

  await t('timetable import: clinic optional, compact JSON, add doctor + alias', async () => {
    responder = (sql) => /FROM doctors WHERE UPPER/.test(sql) ? rows([{ DOCTOR_ID: 77, DISPLAY_NAME: 'Dr. Abdullah Albaz', CATEGORY_CODE: 'PG1', MAX_ASSISTANTS: 1 }]) : done();
    let r = await F('timetable')(ev('POST', { cookie: cic, body: { action: 'import', semester_id: 1, rows: [{ doctor_id: 5, weekday: 0, session: 'AM' }, { doctor_id: 5, weekday: 0, session: 'AM' }, { doctor_id: 6, weekday: 1, session: 'pm', clinic_id: 9 }] } }));
    assert.strictEqual(r.statusCode, 200, r.body);
    assert.strictEqual(JSON.parse(r.body).saved, 2, 'duplicates removed');
    const js = JSON.parse(calls[0].binds.find((b) => b.name === 'js').value);
    assert.deepStrictEqual(js, [{ d: 5, w: 0, s: 'AM', c: null }, { d: 6, w: 1, s: 'PM', c: 9 }]);
    r = await F('timetable')(ev('POST', { cookie: cic, body: { action: 'add_doctor', display_name: 'Abdullah Albaz', category_code: 'pg1', alias: 'Abdullah Albaz' } }));
    assert.strictEqual(r.statusCode, 200, r.body);
    const blk = calls.find((c) => /INSERT INTO doctors/.test(c.statementText));
    assert.strictEqual(blk.binds.find((b) => b.name === 'n').value, 'Dr. Abdullah Albaz');
    assert.strictEqual(blk.binds.find((b) => b.name === 'c').value, 'PG1');
    assert.strictEqual(blk.binds.find((b) => b.name === 'a').value, 'abdullah albaz');
  });

  await t('duties: skip not-available and Vitals, AM/PM different people, CIC fills crash cart gap', async () => {
    const { pick } = require('../netlify/functions/lib/duties');
    const queue = [
      { rotation_code: 'INSTRUMENTS', staff_id: 1, staff_name: 'Rhoda', queue_position: 1 },
      { rotation_code: 'INSTRUMENTS', staff_id: 2, staff_name: 'Saada', queue_position: 2 },
      { rotation_code: 'INSTRUMENTS', staff_id: 3, staff_name: 'Nawal', queue_position: 3 },
      { rotation_code: 'INSTRUMENTS', staff_id: 6, staff_name: 'Raniya', queue_position: 4 },
      { rotation_code: 'CRASH_CART', staff_id: 4, staff_name: 'Victoria', queue_position: 1 },
      { rotation_code: 'CRASH_CART', staff_id: 11, staff_name: 'Eman', queue_position: 2 },
      { rotation_code: 'CRASH_CART', staff_id: 17, staff_name: 'Abdulmohsen', queue_position: 3 },
    ];
    const board = [
      { staff_id: 1, session_code: 'DAY', type_code: 'ON_LEAVE', category: 'UNAVAILABLE' },   // Rhoda off all day
      { staff_id: 2, session_code: 'AM', type_code: 'VITALS', category: 'DUTY' },             // Saada on AM vitals
      { staff_id: 11, session_code: 'AM', type_code: 'EXCUSE', category: 'UNAVAILABLE' },     // Eman excused AM
      { staff_id: 17, session_code: 'DAY', type_code: 'SICK_LEAVE', category: 'UNAVAILABLE' },
    ];
    const r = pick({ queue, board, cic: { staff_id: 99, display_name: 'Wejdan' } });
    assert.strictEqual(r.instruments.AM.name, 'Nawal', 'Rhoda off, Saada on AM vitals');
    assert.strictEqual(r.instruments.PM.name, 'Saada', 'Saada keeps her place and takes PM');
    assert.deepStrictEqual(r.crash.map((c) => c.name), ['Victoria', 'Wejdan (CIC)']);
    assert(r.skipped.some((x) => x.name === 'Saada' && x.why === 'on Vitals'));
    // already recorded rows win
    const r2 = pick({ queue, board: [...board, { log_id: 9, staff_id: 6, staff_name: 'Raniya', session_code: 'AM', type_code: 'INSTRUMENTS', category: 'DUTY' }], cic: null });
    assert.strictEqual(r2.instruments.AM.name, 'Raniya'); assert.strictEqual(r2.instruments.AM.recorded, true);
    assert.strictEqual(r2.instruments.PM.name, 'Saada');
  });

  await t('duties: public GET hides who was passed over', async () => {
    responder = (sql) => /v_rotation_queue/.test(sql) ? rows([{ ROTATION_CODE: 'INSTRUMENTS', STAFF_ID: 1, STAFF_NAME: 'Rhoda', QUEUE_POSITION: 1 }]) : rows([]);
    const r = await F('duties')(ev('GET', { query: { date: '2020-01-05' } })); // a released (past) day
    assert.strictEqual(r.statusCode, 200);
    const b = JSON.parse(r.body);
    assert.strictEqual(b.instruments.AM.name, 'Rhoda');
    assert.strictEqual(b.skipped, undefined);
  });

  await t('quiet hours: nothing sent 16:30–07:30, held as PENDING, delivered at 07:30', async () => {
    const { notifyStaff, flushPending, isQuietTime, _setClock } = require('../netlify/functions/lib/push');
    assert.strictEqual(isQuietTime(new Date('2026-10-15T13:29:00Z')), false, '16:29 Riyadh');
    assert.strictEqual(isQuietTime(new Date('2026-10-15T13:30:00Z')), true, '16:30 Riyadh');
    assert.strictEqual(isQuietTime(new Date('2026-10-15T04:29:00Z')), true, '07:29 Riyadh');
    assert.strictEqual(isQuietTime(new Date('2026-10-15T04:30:00Z')), false, '07:30 Riyadh');
    _setClock(() => new Date('2026-10-15T17:00:00Z')); // 20:00 Riyadh
    responder = (sql) => /COUNT\(\*\) AS n/.test(sql) ? rows([{ N: 0 }]) : /push_subscriptions/.test(sql) ? rows([{ SUBSCRIPTION_ID: 1, ENDPOINT: 'https://x', P256DH_KEY: 'k', AUTH_KEY: 'a' }]) : done();
    const r = await notifyStaff(5, { eventType: 'SCHEDULE_CHANGE', title: 'T', body: 'B', url: '/x', dedupeKey: 'Q1' });
    assert.strictEqual(r.status, 'QUEUED');
    assert(!calls.some((c) => /push_subscriptions/.test(c.statementText)), 'no device lookup / send at night');
    const ins = calls.find((c) => /INSERT INTO notification_log/.test(c.statementText));
    assert.strictEqual(ins.binds.find((b) => b.name === 'st').value, 'PENDING');
    assert.deepStrictEqual(JSON.parse(ins.binds.find((b) => b.name === 'body').value), { title: 'T', body: 'B', url: '/x', notBefore: null });
    const f1 = await flushPending();
    assert.strictEqual(f1.held, true, 'flush does nothing during quiet hours');
    _setClock(() => new Date('2026-10-16T04:30:00Z')); // 07:30 Riyadh
    calls.length = 0;
    responder = (sql) => /status = 'PENDING' AND channel/.test(sql) ? rows([{ NOTIFICATION_ID: 7, STAFF_ID: 5, MESSAGE_BODY: '{"title":"T","body":"B","url":"/x"}' }]) : /push_subscriptions/.test(sql) ? rows([]) : done();
    const f2 = await flushPending();
    assert.strictEqual(f2.total, 1);
    const upd = calls.find((c) => /UPDATE notification_log SET status = :st/.test(c.statementText));
    assert.strictEqual(upd.binds.find((b) => b.name === 'st').value, 'SKIPPED_NO_DEVICE');
    _setClock(null);
  });

  await t('7:30 rule: a future day is hidden from the public and staff (duties excepted), visible to the CIC', async () => {
    responder = () => rows([{ LOG_ID: 1, STAFF_ID: 5, STAFF_NAME: 'Haifa', SESSION_CODE: 'AM', TYPE_CODE: 'CLINIC' }]);
    let r = await F('board')(ev('GET', { query: { date: '2030-01-06' } }));
    let b = JSON.parse(r.body);
    assert.strictEqual(b.hidden, true); assert.deepStrictEqual(b.assignments, []);
    assert.strictEqual(calls.length, 0, 'no database read for hidden days');
    assert.match(r.headers['Netlify-Vary'], /cookie=endo_session/);
    r = await F('board')(ev('GET', { cookie: staff, query: { date: '2030-01-06', live: '1' } }));
    assert.strictEqual(JSON.parse(r.body).hidden, true, 'staff too');
    r = await F('board')(ev('GET', { cookie: cic, query: { date: '2030-01-06', live: '1' } }));
    b = JSON.parse(r.body);
    assert.strictEqual(b.hidden, undefined); assert.strictEqual(b.assignments.length, 1, 'CIC sees ahead');
    r = await F('board')(ev('GET', { query: { date: '2020-01-05' } }));
    assert.strictEqual(JSON.parse(r.body).hidden, undefined, 'past days are visible');
    r = await F('duties')(ev('GET', { cookie: staff, query: { date: '2030-01-06' } }));
    assert.strictEqual(JSON.parse(r.body).hidden, undefined, 'duties are always visible');
  });

  await t('notifications about a future day wait until 07:30 on that day', async () => {
    const { notifyStaff, flushPending, _setClock } = require('../netlify/functions/lib/push');
    _setClock(() => new Date('2026-10-15T10:00:00Z')); // Thu 13:00 Riyadh, working hours
    responder = (sql) => /COUNT\(\*\) AS n/.test(sql) ? rows([{ N: 0 }]) : done();
    const r = await notifyStaff(5, { eventType: 'SCHEDULE_CHANGE', title: 'T', body: 'B', dedupeKey: 'NB1', notBefore: '2026-10-18 07:30' });
    assert.strictEqual(r.status, 'QUEUED');
    const pending = [{ NOTIFICATION_ID: 3, STAFF_ID: 5, IS_OLD: 'N', MESSAGE_BODY: JSON.stringify({ title: 'T', body: 'B', notBefore: '2026-10-18 07:30' }) }];
    _setClock(() => new Date('2026-10-16T04:30:00Z')); // Fri 07:30 — not its day yet
    calls.length = 0;
    responder = (sql) => /status = 'PENDING' AND channel/.test(sql) ? rows(pending) : done();
    await flushPending();
    assert(!calls.some((c) => /SET status = :st/.test(c.statementText)), 'still waiting');
    _setClock(() => new Date('2026-10-18T04:30:00Z')); // Sun 07:30 — deliver
    calls.length = 0;
    responder = (sql) => /status = 'PENDING' AND channel/.test(sql) ? rows(pending) : /push_subscriptions/.test(sql) ? rows([]) : done();
    await flushPending();
    assert(calls.some((c) => /SET status = :st/.test(c.statementText)), 'delivered on the day');
    _setClock(null);
  });

  await t('inventory: schema step adds list_status once; list changes are CIC-only; Other… saves as PENDING', async () => {
    let added = false;
    require('../netlify/functions/lib/migrate')._reset();
    responder = (sql) => /user_tab_columns/.test(sql) ? rows([{ N: added ? 1 : 0 }]) : /ALTER TABLE equipment_catalog/.test(sql) ? ((added = true), done()) : /AS n FROM dual/.test(sql) ? rows([{ N: 1 }]) : done();
    let r = await F('inventory')(ev('POST', { cookie: staff, body: { action: 'catalog_add', item_kind: 'MACHINE', item_name: 'Endo motor' } }));
    assert.strictEqual(r.statusCode, 403);
    assert(added, 'column added automatically');
    calls.length = 0;
    r = await F('inventory')(ev('POST', { cookie: staff, body: { action: 'add', clinic_id: 9, item_kind: 'INSTRUMENT', item_name: 'DG16 long', quantity: 2 } }));
    assert.strictEqual(r.statusCode, 200, r.body);
    assert(!calls.some((c) => /ALTER TABLE/.test(c.statementText)), 'schema step runs once per instance');
    const blk = calls.find((c) => /INSERT INTO equipment_ppm/.test(c.statementText));
    assert.match(blk.statementText, /'PENDING'/);
    assert.strictEqual(blk.binds.find((b) => b.name === 'lid').value, null);
    r = await F('inventory')(ev('POST', { cookie: cic, body: { action: 'catalog_bulk', items: [{ item_kind: 'MACHINE', item_name: 'Endo motor', ppm_interval_months: 12 }, { item_kind: 'INSTRUMENT', item_name: 'DG16' }] } }));
    assert.strictEqual(JSON.parse(r.body).added, 2);
  });

  await t('inventory: department machine list applied once; Excel import is CIC-only, skips unused clinics', async () => {
    let listed = false;
    require('../netlify/functions/lib/migrate')._reset();
    responder = (sql) => /user_tab_columns/.test(sql) ? rows([{ N: 1 }]) : /UPPER\(item_name\) = 'MICROSCOPE'/.test(sql) ? rows([{ N: listed ? 1 : 0 }])
      : /'Dental Chair', 'X-ray Unit', 'Microscope'/.test(sql) ? ((listed = true), done()) : /FROM clinics WHERE is_active/.test(sql) ? rows([{ CLINIC_ID: 2 }, { CLINIC_ID: 9 }]) : done();
    const rowsIn = [{ clinic_id: 9, item_name: 'Microscope', serial_no: '6722300863', asset_tag: '80615', last_ppm_date: '2026-01-01', ppm_due_date: '2027-01-01' },
      { clinic_id: 1, item_name: 'Dental Chair', serial_no: 'UPMS709628' }, { clinic_id: 2, item_name: 'Beta Gun', serial_no: 'BG1', status: 'Non-functioning' }];
    let r = await F('inventory')(ev('POST', { cookie: staff, body: { action: 'import', rows: rowsIn } }));
    assert.strictEqual(r.statusCode, 403);
    assert(listed, 'machine list step ran');
    calls.length = 0;
    r = await F('inventory')(ev('POST', { cookie: cic, body: { action: 'import', rows: rowsIn } }));
    assert.strictEqual(r.statusCode, 200, r.body);
    const out = JSON.parse(r.body);
    assert.strictEqual(out.saved, 2); assert.deepStrictEqual(out.skipped_clinics, [1]);
    assert(!calls.some((c) => /'Dental Chair', 'X-ray Unit'/.test(c.statementText)), 'list step runs once');
    const blk = calls.find((c) => /JSON_TABLE/.test(c.statementText));
    const js = JSON.parse(blk.binds.find((b) => b.name === 'js').value);
    assert.strictEqual(js[2].st, 'OUT_OF_SERVICE'); assert.strictEqual(js[0].due, '2027-01-01');
  });

  await t('inventory: general machines (CIC records) are read-only for staff; staff own what they add', async () => {
    responder = (sql) => /user_tab_columns|UPPER\(item_name\) = 'MICROSCOPE'/.test(sql) ? rows([{ N: 1 }])
      : /responsible_staff_id FROM equipment_ppm/.test(sql) ? rows([{ CLINIC_ID: 9, ITEM_KIND: 'MACHINE', REQUIRES_PPM: 'Y', RESPONSIBLE_STAFF_ID: null }])
      : /AS n FROM dual/.test(sql) ? rows([{ N: 1 }]) : done();
    let r = await F('inventory')(ev('POST', { cookie: staff, body: { action: 'update', equipment_id: 5, serial_no: 'NEW' } }));
    assert.strictEqual(r.statusCode, 403, 'staff cannot change a general machine');
    calls.length = 0;
    r = await F('inventory')(ev('POST', { cookie: staff, body: { action: 'update', equipment_id: 5, ppm_due_date: '2027-10-01', serial_no: 'NEW', condition_status: 'RETIRED' } }));
    assert.strictEqual(r.statusCode, 200, 'staff can update PPM dates: ' + r.body);
    const up = calls.find((c) => /UPDATE equipment_ppm/.test(c.statementText));
    const bv = (n) => up.binds.find((x) => x.name === n).value;
    assert.strictEqual(bv('due'), '2027-10-01'); assert.strictEqual(bv('serset'), 'N'); assert.strictEqual(bv('st'), null);
    r = await F('inventory')(ev('POST', { cookie: cic, body: { action: 'update', equipment_id: 5, last_ppm_date: '2026-10-01' } }));
    assert.strictEqual(r.statusCode, 200, r.body);
    calls.length = 0;
    r = await F('inventory')(ev('POST', { cookie: staff, body: { action: 'add', clinic_id: 9, item_kind: 'MACHINE', item_id: 4, serial_no: 'X1' } }));
    assert.strictEqual(r.statusCode, 200, r.body);
    const blk = calls.find((c) => /INSERT INTO equipment_ppm/.test(c.statementText));
    assert.notStrictEqual(blk.binds.find((b) => b.name === 'resp').value, null, 'staff is responsible');
    calls.length = 0;
    r = await F('inventory')(ev('POST', { cookie: cic, body: { action: 'add', clinic_id: 9, item_kind: 'MACHINE', item_id: 4, serial_no: 'X2' } }));
    assert.strictEqual(calls.find((c) => /INSERT INTO equipment_ppm/.test(c.statementText)).binds.find((b) => b.name === 'resp').value, null, 'CIC adds a general machine');
  });

  await t('inventory: several instruments at once, numbers only, staff responsible', async () => {
    responder = (sql) => /user_tab_columns|UPPER\(item_name\) = '(MICROSCOPE|BIB HOLDER)'/.test(sql) ? rows([{ N: 1 }])
      : /SELECT item_id FROM equipment_ppm/.test(sql) ? rows([{ ITEM_ID: 7 }]) : /AS n FROM dual/.test(sql) ? rows([{ N: 1 }]) : done();
    let r = await F('inventory')(ev('POST', { cookie: staff, body: { action: 'add_instruments', clinic_id: 9, items: [{ item_id: 7, quantity: '2a' }] } }));
    assert.strictEqual(r.statusCode, 400, 'letters refused');
    calls.length = 0;
    r = await F('inventory')(ev('POST', { cookie: staff, body: { action: 'add_instruments', clinic_id: 9, items: [{ item_id: 7, quantity: 12 }, { item_name: 'Lentulo', quantity: 3 }] } }));
    assert.strictEqual(r.statusCode, 200, r.body);
    assert.deepStrictEqual(JSON.parse(r.body), { ok: true, saved: 2, updated: 1 });
    const blk = calls.find((c) => /JSON_TABLE/.test(c.statementText));
    assert.notStrictEqual(blk.binds.find((b) => b.name === 'resp').value, null);
    assert.match(blk.statementText, /'PENDING'/);
  });

  await t('push test: nothing leaves the server in quiet hours', async () => {
    const push = require('../netlify/functions/lib/push');
    push._setClock(() => new Date('2026-10-15T21:30:00Z')); // 00:30 Riyadh
    calls.length = 0;
    let r = await F('push-test')(ev('POST', { cookie: cic }));
    assert.strictEqual(JSON.parse(r.body).status, 'QUIET_HOURS');
    assert.strictEqual(calls.length, 0, 'no database or push calls');
    push._setClock(() => new Date('2026-10-18T06:00:00Z')); // 09:00 Riyadh
    responder = () => rows([]);
    r = await F('push-test')(ev('POST', { cookie: cic }));
    assert.strictEqual(JSON.parse(r.body).status, 'SKIPPED_NO_DEVICE');
    push._setClock(null);
  });

  await t('PPM alerts: clinic staff only, overdue once then Sundays, CIC gets one weekly summary', async () => {
    const push = require('../netlify/functions/lib/push');
    const row = { EQUIPMENT_ID: 5, CLINIC_ID: 3, CLINIC_NAME: 'Clinic 3', ITEM_NAME: 'X-ray Unit', ASSET_TAG: '80627', DUE: '2026-02-27', DAYS_REMAINING: -200, PPM_STATUS: 'OVERDUE', STAFF_ID: 2 };
    // Monday 08:00 Riyadh, already told before -> nothing sent
    push._setClock(() => new Date('2026-10-19T05:00:00Z'));
    responder = (sql) => /v_ppm_alert_recipients/.test(sql) ? rows([row]) : /dedupe_key LIKE/.test(sql) ? rows([{ N: 1 }]) : /notification_log WHERE status = 'PENDING'/.test(sql) ? rows([]) : rows([{ N: 0 }]);
    calls.length = 0;
    let r = JSON.parse((await F('ppm-check')({})).body);
    assert(calls.some((c) => /recipient_role = 'CLINIC_STAFF'/.test(c.statementText)), 'supervisor copies excluded');
    assert.strictEqual(r.counts.ALREADY_TOLD, 1);
    // Sunday: reminder to staff + one summary to the CIC
    push._setClock(() => new Date('2026-10-18T05:00:00Z'));
    let cicAsked = false;
    responder = (sql) => /v_ppm_alert_recipients/.test(sql) ? rows([row]) : /GROUP BY ppm_status/.test(sql) ? rows([{ PPM_STATUS: 'OVERDUE', CLINICS: '3, 4', N: 8 }])
      : /app_role = 'ADMIN'/.test(sql) ? ((cicAsked = true), rows([{ STAFF_ID: 99 }])) : /push_subscriptions/.test(sql) ? rows([]) : /notification_log WHERE status = 'PENDING'/.test(sql) ? rows([]) : /COUNT/.test(sql) ? rows([{ N: 0 }]) : /^\s*(BEGIN|DECLARE)/.test(sql) ? done() : rows([]);
    r = JSON.parse((await F('ppm-check')({})).body);
    assert(cicAsked, 'weekly summary to the CIC');
    push._setClock(null);
  });

  await t('publish check: CIC told when the next working days have no schedule', async () => {
    const push = require('../netlify/functions/lib/push');
    push._setClock(() => new Date('2026-10-22T11:00:00Z')); // Thursday 14:00 Riyadh -> Sun 25 + Mon 26
    const asked = [];
    let cic = false;
    responder = (sql, binds) => {
      if (/type_code NOT IN/.test(sql)) { const d = binds.d; asked.push(d); return rows([{ N: d === '2026-10-25' ? 4 : 0 }]); }
      if (/app_role = 'ADMIN'/.test(sql)) { cic = true; return rows([{ STAFF_ID: 99 }]); }
      if (/push_subscriptions/.test(sql)) return rows([]);
      if (/COUNT/.test(sql)) return rows([{ N: 0 }]);
      return /^\s*(BEGIN|DECLARE)/.test(sql) ? done() : rows([]);
    };
    const r = JSON.parse((await F('publish-check')({})).body);
    assert.deepStrictEqual(asked, ['2026-10-25', '2026-10-26'], 'skips Friday and Saturday');
    assert.deepStrictEqual(r.missing, ['2026-10-26']);
    assert(cic, 'CIC notified');
    push._setClock(null);
  });

  await t('sick leave today: Instruments duty moves to the next in line, CIC told', async () => {
    const http = require('../netlify/functions/lib/http');
    const push = require('../netlify/functions/lib/push');
    http._setHttpClock(() => new Date('2026-10-20T10:00:00Z')); // Tue 13:00 Riyadh (PM in charge)
    push._setClock(() => new Date('2026-10-20T07:00:00Z'));
    let cancelled = false; const assigned = []; let cicTold = false; let histCalls = 0;
    responder = (sql, b) => {
      if (/FROM assignment_types/.test(sql)) return rows([
        { TYPE_CODE: 'SICK_LEAVE', NEEDS_DOCTOR: 'N', NOTIFY_ON_ASSIGN: 'N', TYPE_NAME: 'Sick leave (SL)', CATEGORY: 'UNAVAILABLE' },
        { TYPE_CODE: 'INSTRUMENTS', NEEDS_DOCTOR: 'N', NOTIFY_ON_ASSIGN: 'N', TYPE_NAME: 'Instruments', CATEGORY: 'DUTY' }]);
      if (/^\s*DECLARE/.test(sql)) {
        if (b.e0_a === 'CANCEL') cancelled = true;
        else if (b.e0_t === 'INSTRUMENTS') assigned.push(b.e0_st);
        return done();
      }
      if (/FROM v_assignment_history/.test(sql)) { histCalls++; return rows(histCalls === 1 ? [{ LOG_ID: 90, ACTION: 'ASSIGN', SESSION_CODE: 'AM', STAFF_ID: 5, STAFF_NAME: 'Haifa', TYPE_CODE: 'SICK_LEAVE', TYPE_NAME: 'Sick leave (SL)' }] : []); }
      if (/v_rotation_queue/.test(sql)) return rows([5, 6, 7].map((id, i) => ({ ROTATION_CODE: 'INSTRUMENTS', STAFF_ID: id, STAFF_NAME: ['Haifa', 'Noura', 'Sara'][i], QUEUE_POSITION: i + 1 })));
      if (/FROM v_assignments_current WHERE work_date/.test(sql)) return rows([
        { LOG_ID: 90, STAFF_ID: 5, STAFF_NAME: 'Haifa', SESSION_CODE: 'AM', TYPE_CODE: 'SICK_LEAVE', CATEGORY: 'UNAVAILABLE' },
        ...(cancelled ? [] : [{ LOG_ID: 70, STAFF_ID: 5, STAFF_NAME: 'Haifa', SESSION_CODE: 'AM', TYPE_CODE: 'INSTRUMENTS', CATEGORY: 'DUTY' }]),
        { LOG_ID: 71, STAFF_ID: 6, STAFF_NAME: 'Noura', SESSION_CODE: 'PM', TYPE_CODE: 'INSTRUMENTS', CATEGORY: 'DUTY' }]);
      if (/app_role = 'ADMIN'/.test(sql)) { if (!/display_name/.test(sql)) cicTold = true; return rows([{ STAFF_ID: 1, DISPLAY_NAME: 'Wejdan' }]); }
      if (/COUNT/.test(sql)) return rows([{ N: 0 }]);
      return /^\s*BEGIN/.test(sql) ? done() : rows([]);
    };
    const r = await F('assign')(ev('POST', { cookie: cic, body: { work_date: '2026-10-20', entries: [{ session: 'AM', staff_id: 5, type_code: 'SICK_LEAVE' }] } }));
    assert.strictEqual(r.statusCode, 200, r.body);
    const b = JSON.parse(r.body);
    assert(cancelled, 'her duty row cancelled');
    assert.deepStrictEqual(assigned, [7], 'next free person (Noura holds PM) takes AM');
    assert.deepStrictEqual(b.handed_over, [{ duty: 'AM instruments', session: 'AM', from: 'Haifa', to: 'Sara' }]);
    assert(cicTold, 'CIC notified');
    http._setHttpClock(null); push._setClock(null);
  });

  await t('duties: planned leave and the saved draft (Vitals) are skipped before the day is published', async () => {
    responder = (sql) => {
      if (/v_rotation_queue/.test(sql)) return rows([5, 6, 7, 8].map((id, i) => ({ ROTATION_CODE: 'INSTRUMENTS', STAFF_ID: id, STAFF_NAME: ['Haifa', 'Noura', 'Sara', 'Deema'][i], QUEUE_POSITION: i + 1 })));
      if (/FROM staff_leave/.test(sql)) return rows([{ STAFF_ID: 5, SESSION_CODE: null, TYPE_CODE: 'ON_LEAVE' }]);
      if (/FROM schedule_drafts/.test(sql)) return rows([{ DRAFT_JSON: JSON.stringify({ 6: { AM: [{ type_code: 'VITALS' }], PM: [] } }) }]);
      if (/FROM assignment_types/.test(sql)) return rows([{ TYPE_CODE: 'VITALS', CATEGORY: 'DUTY' }]);
      if (/AS n FROM/.test(sql) || /COUNT/.test(sql)) return rows([{ N: 1 }]);
      return rows([]);
    };
    const { computeDuties } = require('../netlify/functions/lib/duties');
    const d = await computeDuties('2026-11-18');
    assert.strictEqual(d.instruments.AM.staff_id, 7, 'Haifa on leave, Noura on Vitals AM -> Sara');
    assert.strictEqual(d.instruments.PM.staff_id, 6, 'Noura is free in the PM');
  });

  await t('duty rotation: round robin by last turn; a turn the CIC gave away counts; previews do not repeat names', async () => {
    const { rotationOrder, pick } = require('../netlify/functions/lib/duties');
    const q = [
      { rotation_code: 'INSTRUMENTS', staff_id: 1, staff_name: 'Aisha', total_count: 2, last_date: '2026-11-01' },
      { rotation_code: 'INSTRUMENTS', staff_id: 2, staff_name: 'Sharifah', total_count: 1, last_date: '2026-11-02' },
      { rotation_code: 'INSTRUMENTS', staff_id: 3, staff_name: 'Deema', total_count: 9, last_date: '2026-11-10' },
      { rotation_code: 'INSTRUMENTS', staff_id: 4, staff_name: 'Haifa', total_count: 5, last_date: null },
    ];
    // Aisha's and Sharifah's turns were handed to others on 16 and 17 Nov
    const order = rotationOrder(q, [{ staff_id: 1, type_code: 'INSTRUMENTS', last_date: '2026-11-16' }, { staff_id: 2, type_code: 'INSTRUMENTS', last_date: '2026-11-17' }]);
    assert.deepStrictEqual(order.map((x) => x.staff_name), ['Haifa', 'Deema', 'Aisha', 'Sharifah']);
    const today = pick({ queue: order, board: [], cic: null });
    assert.deepStrictEqual([today.instruments.AM.name, today.instruments.PM.name], ['Haifa', 'Deema']);
    const next = pick({ queue: order, board: [], cic: null }, [4, 3]);
    assert.deepStrictEqual([next.instruments.AM.name, next.instruments.PM.name], ['Aisha', 'Sharifah'], 'tomorrow is not a repeat of today');
    // in charge / surgery are not free for instruments
    const busy = pick({ queue: order, board: [{ staff_id: 4, session_code: 'AM', type_code: 'IN_CHARGE', category: 'DUTY' }, { staff_id: 3, session_code: 'PM', type_code: 'SURGERY', category: 'CLINICAL' }], cic: null });
    assert.deepStrictEqual([busy.instruments.AM.name, busy.instruments.PM.name], ['Deema', 'Haifa']);
  });

  await t('speed: a cold start with every schema step on record makes ONE schema query', async () => {
    const m = require('../netlify/functions/lib/migrate');
    const ids = [...require('fs').readFileSync(require('path').join(__dirname, '../netlify/functions/lib/migrate.js'), 'utf8').matchAll(/    id: '([^']+)'/g)].map((x) => x[1]);
    m._reset();
    responder = (sql) => /FROM schema_steps/.test(sql) ? rows(ids.map((id) => ({ STEP_ID: id, STATUS: 'DONE', DAY: '2026-11-18' }))) : rows([]);
    calls.length = 0;
    await m.ensureSchema();
    assert.strictEqual(calls.length, 1, 'one round trip, not one per step');
    m._reset();
  });

  await t('speed: public board kept 1 h at the edge and cleared by any schedule save', async () => {
    const H = require('../netlify/functions/lib/http');
    process.env.NETLIFY_PURGE_API_TOKEN = 'x'; process.env.SITE_ID = 'site';
    const real = globalThis.fetch; const purged = [];
    globalThis.fetch = async (url, opts) => { if (String(url).includes('api.netlify.com')) { purged.push(JSON.parse(opts.body)); return new Response('{}', { status: 200 }); } return real(url, opts); };
    try {
      const c = H.cachedJson({ a: 1 }, 3600, 'board');
      assert.match(c.headers['Netlify-CDN-Cache-Control'], /s-maxage=3600/);
      const save = H.handler(['POST'], async () => H.json(200, { ok: true }));
      await save({ httpMethod: 'POST', path: '/api/assign', headers: {} });
      assert.deepStrictEqual(purged[0].cache_tags, ['board', 'duties', 'reference']);
      await save({ httpMethod: 'POST', path: '/api/login', headers: {} });
      assert.strictEqual(purged.length, 1, 'signing in clears nothing');
    } finally { globalThis.fetch = real; delete process.env.NETLIFY_PURGE_API_TOKEN; delete process.env.SITE_ID; }
  });

  await t('vitals check: CIC told at 08:45 when nobody is on AM Vitals; weekends skipped', async () => {
    const push = require('../netlify/functions/lib/push');
    push._setClock(() => new Date('2026-10-20T05:45:00Z')); // Tue 08:45 Riyadh
    let n = 0, cicTold = false, sess = null, scr = 1, clin = 12;
    responder = (sql, b) => {
      if (/type_code = 'VITALS'/.test(sql)) { sess = b.s; return rows([{ N: n }]); }
      if (/type_code = 'SCREENING'/.test(sql)) return rows([{ SCREENING: scr, CLINICS: clin }]);
      if (/app_role = 'ADMIN'/.test(sql)) { cicTold = true; return rows([{ STAFF_ID: 99 }]); }
      if (/COUNT/.test(sql)) return rows([{ N: 0 }]);
      return /^\s*(BEGIN|DECLARE)/.test(sql) ? done() : rows([]);
    };
    let r = JSON.parse((await F('vitals-check-am')({})).body);
    assert.strictEqual(sess, 'AM'); assert.strictEqual(r.vitals, 0); assert(cicTold, 'CIC told');
    n = 1; cicTold = false;
    r = JSON.parse((await F('vitals-check-pm')({})).body);
    assert.strictEqual(sess, 'PM'); assert.strictEqual(r.vitals, 1); assert(!cicTold, 'Vitals set: nothing sent');
    // Screening: needed with 18 clinics or fewer, not needed above 18
    scr = 0; clin = 18; cicTold = false;
    r = JSON.parse((await F('vitals-check-pm')({})).body);
    assert(cicTold, 'no Screening with 18 clinics: CIC told');
    clin = 19; cicTold = false;
    r = JSON.parse((await F('vitals-check-pm')({})).body);
    assert(!cicTold, '19 clinics in use: Screening not needed');
    push._setClock(() => new Date('2026-10-23T05:45:00Z')); // Friday
    sess = null;
    r = JSON.parse((await F('vitals-check-am')({})).body);
    assert.strictEqual(r.skipped, 'weekend'); assert.strictEqual(sess, null);
    push._setClock(null);
  });

  await t('acting CIC: only during the in-charge session(s); whole-day Sunday from Thursday', async () => {
    const { actingFrom } = require('../netlify/functions/lib/acting');
    const at = (rows, iso) => actingFrom(rows, new Date(iso)).has(9);   // iso in UTC, Riyadh = +3
    const row = (date, s, rec) => ({ staff_id: 9, work_date: date, session_code: s, recorded_at: rec });
    // Tuesday PM only: 12:00-16:30
    const tuePm = [row('2026-12-15', 'PM')];
    assert.strictEqual(at(tuePm, '2026-12-15T08:59:00Z'), false, 'Tue 11:59');
    assert.strictEqual(at(tuePm, '2026-12-15T09:00:00Z'), true, 'Tue 12:00');
    assert.strictEqual(at(tuePm, '2026-12-15T13:29:00Z'), true, 'Tue 16:29');
    assert.strictEqual(at(tuePm, '2026-12-15T13:30:00Z'), false, 'Tue 16:30');
    assert.strictEqual(at(tuePm, '2026-12-14T13:00:00Z'), false, 'not the day before');
    // AM only: 07:00-12:00
    const tueAm = [row('2026-12-15', 'AM')];
    assert.strictEqual(at(tueAm, '2026-12-15T03:59:00Z'), false, '06:59');
    assert.strictEqual(at(tueAm, '2026-12-15T04:00:00Z'), true, '07:00');
    assert.strictEqual(at(tueAm, '2026-12-15T09:00:00Z'), false, '12:00');
    // Thursday whole day: Thu 07:00-16:30 only
    const thu = [row('2026-12-17', 'AM'), row('2026-12-17', 'PM')];
    assert.strictEqual(at(thu, '2026-12-17T04:00:00Z'), true, 'Thu 07:00');
    assert.strictEqual(at(thu, '2026-12-17T13:30:00Z'), false, 'Thu 16:30');
    // Sunday AM only: Sunday 07:00-12:00 only
    const sunAm = [row('2026-12-20', 'AM', '2026-12-16 10:00')];
    assert.strictEqual(at(sunAm, '2026-12-18T12:00:00Z'), false, 'not over the weekend');
    assert.strictEqual(at(sunAm, '2026-12-20T05:00:00Z'), true, 'Sun 08:00');
    assert.strictEqual(at(sunAm, '2026-12-20T09:00:00Z'), false, 'Sun 12:00');
    // Sunday whole day: Thursday 07:00 (or when assigned, if later) to Sunday 16:30
    const sun = [row('2026-12-20', 'AM', '2026-12-16 10:00'), row('2026-12-20', 'PM', '2026-12-16 10:00')];
    assert.strictEqual(at(sun, '2026-12-17T03:59:00Z'), false, 'Thu 06:59');
    assert.strictEqual(at(sun, '2026-12-17T04:00:00Z'), true, 'Thu 07:00');
    assert.strictEqual(at(sun, '2026-12-19T20:00:00Z'), true, 'Sat 23:00');
    assert.strictEqual(at(sun, '2026-12-20T13:29:00Z'), true, 'Sun 16:29');
    assert.strictEqual(at(sun, '2026-12-20T13:30:00Z'), false, 'Sun 16:30');
    const sunLate = [row('2026-12-20', 'DAY', '2026-12-18 19:15')];   // assigned Friday evening
    assert.strictEqual(at(sunLate, '2026-12-18T16:14:00Z'), false, 'before it was assigned');
    assert.strictEqual(at(sunLate, '2026-12-18T16:15:00Z'), true, 'from when it was assigned');
  });

  await t('in charge = acting CIC (not logins or appraisals)', async () => {
    const http = require('../netlify/functions/lib/http');
    http._setHttpClock(() => new Date('2026-10-20T10:00:00Z')); // Tue 13:00 Riyadh (PM in charge)
    const ic = (on) => (sql) => /type_code = 'IN_CHARGE'/.test(sql) ? rows(on ? [{ STAFF_ID: 5, WORK_DATE: '2026-10-20', SESSION_CODE: 'PM' }] : []) : rows([]);
    responder = ic(true);
    let r = await F('history')(ev('GET', { cookie: staff, query: { from: '2026-10-20', to: '2026-10-20' } }));
    assert.strictEqual(r.statusCode, 200, 'acting CIC opens the log: ' + r.body);
    r = await F('staff-admin')(ev('GET', { cookie: staff }));
    assert.strictEqual(r.statusCode, 403, 'but not logins');
    http._setHttpClock(() => new Date('2026-10-20T14:00:00Z')); // 17:00 Riyadh
    r = await F('history')(ev('GET', { cookie: staff, query: { from: '2026-10-20', to: '2026-10-20' } }));
    assert.strictEqual(r.statusCode, 403, 'ends with the session');
    http._setHttpClock(() => new Date('2026-10-20T10:00:00Z'));
    responder = ic(false);
    r = await F('history')(ev('GET', { cookie: staff, query: { from: '2026-10-20', to: '2026-10-20' } }));
    assert.strictEqual(r.statusCode, 403, 'not in charge -> staff');
    http._setHttpClock(null);
  });

  await t('N2O booking: PEDO resident required, one per session, CIC notified', async () => {
    let cic = false, inserted = null;
    responder = (sql, binds) => /user_tab|user_tables|user_indexes|MICROSCOPE|BIB HOLDER|EPT/.test(sql) ? rows([{ N: 1 }])
      : /INSERT INTO n2o_bookings/.test(sql) ? ((inserted = binds), done()) : /app_role = 'ADMIN'/.test(sql) ? ((cic = true), rows([{ STAFF_ID: 99 }]))
      : /display_name FROM doctors/.test(sql) ? rows([{ DOCTOR_ID: 3, DISPLAY_NAME: 'Dr. Reema' }, { DOCTOR_ID: 9, DISPLAY_NAME: 'Dr. Maha' }]) : rows([]);
    let r = await F('n2o-bookings')(ev('POST', { body: { doctor_id: 3, pedo_resident: ' ', supervisor_doctor_id: 9, work_date: '2030-01-06', session: 'AM' } }));
    assert.strictEqual(r.statusCode, 400);
    r = await F('n2o-bookings')(ev('POST', { body: { doctor_id: 3, pedo_resident: 'Dr. Lama', supervisor_doctor_id: 9, work_date: '2030-01-06', session: 'AM' } }));
    assert.strictEqual(r.statusCode, 200, r.body);
    assert.strictEqual(inserted.pedo, 'Dr. Lama');
    assert(cic, 'CIC notified');
    r = await F('n2o-bookings')(ev('GET', { query: { list: 'upcoming' } }));
    assert.strictEqual(r.statusCode, 401, 'list is CIC only');
  });

  await t('announcements: CIC sends to all or chosen staff; staff only read theirs', async () => {
    let notified = 0, inserted = null;
    responder = (sql, binds) => /user_tab|user_tables|user_indexes|MICROSCOPE|BIB HOLDER|EPT/.test(sql) ? rows([{ N: 1 }])
      : /INSERT INTO announcements/.test(sql) ? ((inserted = binds), done())
      : /FROM staff WHERE employment_status/.test(sql) ? rows([{ STAFF_ID: 3, DISPLAY_NAME: 'Nawal' }, { STAFF_ID: 9, DISPLAY_NAME: 'Haifa' }].filter((r) => !binds.i0 || [binds.i0, binds.i1].includes(r.STAFF_ID)))
      : /MAX\(announcement_id\)/.test(sql) ? rows([{ ID: 7 }]) : /push_subscriptions/.test(sql) ? ((notified++), rows([])) : rows([]);
    let r = await F('announce')(ev('POST', { cookie: staff, body: { message: 'hi', to: 'ALL' } }));
    assert.strictEqual(r.statusCode, 403, 'staff cannot send');
    r = await F('announce')(ev('POST', { cookie: cic, body: { title: 'Meeting', message: 'Staff meeting at 12:30', to: [9] } }));
    assert.strictEqual(r.statusCode, 200, r.body);
    assert.strictEqual(JSON.parse(r.body).recipients, 1);
    assert.strictEqual(inserted.a, '9'); assert.strictEqual(inserted.l, 'Haifa');
    r = await F('announce')(ev('POST', { cookie: cic, body: { message: 'Eid holiday schedule is out', to: 'ALL' } }));
    assert.strictEqual(JSON.parse(r.body).recipients, 2);
    assert.strictEqual(inserted.a, 'ALL');
  });

  await t('wrong HTTP method → 405', async () => {
    const r = await F('login')(ev('GET'));
    assert.strictEqual(r.statusCode, 405);
  });

  server.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
