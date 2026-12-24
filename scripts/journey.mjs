#!/usr/bin/env node
/**
 * End-to-end journey against the running API (npm run dev must be up).
 * Walks one hand-added tender from New to Won, and checks every rule of the
 * team-status table (PRD §6) along the way. Exits non-zero on the first
 * expectation that does not hold.
 *
 *   node scripts/journey.mjs
 */
const API = process.env.API_URL ?? 'http://localhost:4000';
let passed = 0;

function ok(cond, label, extra) {
  if (!cond) {
    console.error(`  ✗ ${label}`);
    if (extra !== undefined) console.error('    ', typeof extra === 'string' ? extra : JSON.stringify(extra).slice(0, 600));
    process.exit(1);
  }
  passed++;
  console.log(`  ✓ ${label}`);
}

async function session(email) {
  const r = await fetch(`${API}/auth/dev-login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email }) });
  if (!r.ok) throw new Error(`sign-in failed for ${email}: ${r.status}`);
  const cookie = r.headers.get('set-cookie').split(';')[0];
  const call = async (method, path, body, form) => {
    const res = await fetch(`${API}${path}`, {
      method,
      headers: { cookie, ...(body && !form ? { 'content-type': 'application/json' } : {}) },
      body: form ?? (body ? JSON.stringify(body) : undefined),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* csv or empty */ }
    // A server error is never an expected outcome: stop with the request id so the log can be found.
    if (res.status >= 500) throw new Error(`${method} ${path} returned ${res.status}: ${text.slice(0, 300)}`);
    return { status: res.status, body: json, text };
  };
  return {
    get: (p) => call('GET', p),
    post: (p, b) => call('POST', p, b ?? {}),
    patch: (p, b) => call('PATCH', p, b),
    form: (p, fd) => call('POST', p, null, fd),
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ddmmyyyy = (d) => `${String(d.getDate()).padStart(2, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${d.getFullYear()} 15:00`;

async function main() {
  const users = await (await fetch(`${API}/auth/users`)).json();
  const id = (name) => users.find((u) => u.name === name).id;
  const asha = await session('asha@northwind.example'); // admin
  const vikram = await session('vikram@northwind.example'); // reviewer
  const neha = await session('neha@northwind.example'); // member
  const stamp = Date.now().toString(36).toUpperCase();
  const title = `Development of citizen grievance web portal and mobile app (journey ${stamp})`;
  const buyer = 'Pune Municipal Corporation';

  console.log('\n1. Member adds a tender by hand');
  const closing = new Date(Date.now() + 20 * 86_400_000);
  let r = await neha.post('/tenders/check-duplicates', { title, buyer, tenderNumber: `MH/PMC/${stamp}` });
  ok(r.status === 201 && r.body.exact.length === 0, 'duplicate check finds nothing for a new tender', r.body);

  const fd = new FormData();
  fd.set('title', 'abc');
  fd.set('buyer', buyer);
  fd.set('closingAt', '31-02-2027');
  fd.set('sourceLabel', 'Maharashtra portal, daily sweep');
  r = await neha.form('/tenders', fd);
  ok(r.status === 400 && r.body.fieldErrors?.title && r.body.fieldErrors?.closingAt, 'bad title and impossible date are rejected per field', r.body);

  const good = new FormData();
  good.set('title', title);
  good.set('buyer', buyer);
  good.set('tenderNumber', `MH/PMC/${stamp}`);
  good.set('closingAt', ddmmyyyy(closing));
  good.set('valueText', '45 lakh');
  good.set('state', 'Maharashtra');
  good.set('sourceLabel', 'Maharashtra portal, daily sweep');
  good.set('portalUrl', 'https://mahatenders.gov.in/');
  r = await neha.form('/tenders', good);
  if (r.status === 409 && r.body.code === 'POSSIBLE_DUPLICATE') {
    // A tender from an earlier run of this script has the same buyer and a similar title.
    ok(r.body.details.similar.length > 0, 'similar tender from an earlier run is flagged, never joined automatically');
    good.set('force', 'true');
    r = await neha.form('/tenders', good);
  }
  ok(r.status === 201 && r.body.id, 'tender saved', r.body);
  const tid = r.body.id;

  r = await neha.form('/tenders', good);
  ok(r.status === 409 || (r.status === 400 && /duplicate|exists/i.test(r.text)), 'adding the same tender again is caught as a duplicate', { status: r.status, body: r.body });

  console.log('\n2. The pipeline reads and scores it');
  let d;
  for (let i = 0; i < 40; i++) {
    d = (await neha.get(`/tenders/${tid}`)).body;
    if (d.assessment) break;
    await sleep(1000);
  }
  ok(!!d.assessment, `assessed by the worker (score ${d.assessment?.total ?? 'none'}, ${d.assessment?.work_type})`, d.tender);
  ok(d.tender.team_status === 'new', 'starts as New');
  ok(String(d.tender.value_paise) === "450000000", "45 lakh stored as 45,00,00,000 paise (whole paise, no floats)", d.tender.value_paise);

  console.log('\n3. Roles are enforced by the API');
  r = await neha.post(`/tenders/${tid}/status`, { to: 'interested', expectedVersion: d.tender.version });
  ok(r.status === 403, 'a member cannot change team status (403)', r.body);
  r = await neha.post(`/sources/gem/pause`, { reason: 'testing' });
  ok(r.status === 403 || r.status === 404, 'a member cannot pause a source', r.body);

  console.log('\n4. Reviewer: New → Interested, with optimistic locking');
  r = await vikram.post(`/tenders/${tid}/status`, { to: 'preparing', expectedVersion: d.tender.version });
  ok(r.status === 422, 'New → Preparing is not allowed (422)', r.body);
  r = await vikram.post(`/tenders/${tid}/status`, { to: 'interested', expectedVersion: d.tender.version });
  ok(r.status === 201 && r.body.teamStatus === 'interested', 'New → Interested', r.body);
  let v = r.body.version;
  r = await vikram.post(`/tenders/${tid}/status`, { to: 'skipped', expectedVersion: d.tender.version, reasonCode: 'too_small' });
  ok(r.status === 409 && r.body.code === 'VERSION_CONFLICT', 'an outdated expectedVersion returns 409', r.body);

  d = (await vikram.get(`/tenders/${tid}`)).body;
  ok(d.checklist.length > 0, `checklist created (${d.checklist.length} items)`);

  console.log('\n5. Interested → Preparing needs an assignee');
  r = await vikram.post(`/tenders/${tid}/status`, { to: 'preparing', expectedVersion: v });
  ok(r.status === 422, 'Preparing without an assignee is refused (422)', r.body);
  r = await vikram.post(`/tenders/${tid}/assign`, { assigneeId: id('Neha Kulkarni') });
  ok(r.status === 201, 'assigned to Neha', r.body);
  v = r.body.version;
  r = await vikram.post(`/tenders/${tid}/status`, { to: 'preparing', expectedVersion: v });
  ok(r.status === 201 && r.body.teamStatus === 'preparing', 'Interested → Preparing', r.body);
  v = r.body.version;

  console.log('\n6. Checklist must be done before Ready for approval');
  r = await vikram.post(`/tenders/${tid}/status`, { to: 'ready_for_approval', expectedVersion: v });
  ok(r.status === 422, 'Ready for approval with open required items is refused (422)', r.body);

  r = await neha.post(`/tenders/${tid}/checklist`, { title: 'Signed cover letter on company letterhead', required: true });
  ok(r.status === 201 && r.body.id, 'assignee adds their own checklist item', r.body);

  d = (await neha.get(`/tenders/${tid}`)).body;
  const items = d.checklist.filter((x) => x.required && x.state === 'todo');
  const [first, ...rest] = items;
  r = await neha.patch(`/checklist-items/${first.id}`, { expectedVersion: first.version, state: 'waived' });
  ok(r.status === 400, 'waiving without a reason is refused', r.body);
  r = await neha.patch(`/checklist-items/${first.id}`, { expectedVersion: first.version, state: 'waived', waiveReason: 'Covered by the MSE certificate' });
  ok(r.status === 200 || r.status === 201, 'waived with a reason', r.body);
  r = await neha.patch(`/checklist-items/${first.id}`, { expectedVersion: first.version, state: 'done' });
  ok(r.status === 409, 'a stale checklist edit returns 409', r.body);
  for (const it of rest) {
    r = await neha.patch(`/checklist-items/${it.id}`, { expectedVersion: it.version, state: 'done' });
    if (r.status >= 300) ok(false, `mark "${it.title}" done`, r.body);
  }
  ok(true, `marked ${rest.length} remaining items done`);

  console.log('\n7. Comments, fact correction, feedback, manual reminder');
  r = await neha.post(`/tenders/${tid}/comments`, { body: 'Turnover certificate uploaded to the shared drive.' });
  ok(r.status === 201, 'member comments', r.body);
  r = await vikram.patch(`/tenders/${tid}/facts/emd`, { input: '90,000', reason: '' });
  ok(r.status === 400, 'a correction without a reason is refused', r.body);
  r = await vikram.patch(`/tenders/${tid}/facts/emd`, { input: '₹90,000', reason: 'EMD confirmed on the portal page' });
  ok(r.status === 200 || r.status === 201, 'reviewer corrects the deposit', r.body);
  // The correction re-assesses the tender; a deposit now known adds an EMD item to the checklist.
  let emdItem;
  for (let i = 0; i < 30 && !emdItem; i++) {
    await sleep(1000);
    emdItem = (await neha.get(`/tenders/${tid}`)).body.checklist.find((x) => /^EMD of ₹90,000/.test(x.title));
  }
  ok(!!emdItem, 'the corrected deposit adds "EMD of ₹90,000" to the checklist');
  r = await neha.patch(`/checklist-items/${emdItem.id}`, { expectedVersion: emdItem.version, state: 'done' });
  ok(r.status === 200, 'EMD item marked done', r.body);
  r = await neha.post(`/tenders/${tid}/feedback`, { relevant: true, reason: 'Exactly our kind of work' });
  ok(r.status === 201, 'feedback saved', r.body);
  r = await vikram.post(`/tenders/${tid}/reminders`, {});
  ok(r.status === 201 && r.body.sent.length === 1, `manual reminder sent to ${r.body?.sent}`, r.body);
  r = await vikram.post(`/tenders/${tid}/reminders`, {});
  ok(r.status === 201 && r.body.sent.length === 0 && r.body.limited.length === 1, 'second reminder within 2 hours is held back', r.body);

  console.log('\n8. Approval needs an admin; submission needs the portal reference');
  d = (await vikram.get(`/tenders/${tid}`)).body;
  v = d.tender.version;
  ok(d.facts.some((f) => f.field === 'emd' && /90,000/.test(f.display)), 'corrected deposit is the current fact');
  r = await vikram.post(`/tenders/${tid}/status`, { to: 'ready_for_approval', expectedVersion: v });
  ok(r.status === 201 && r.body.teamStatus === 'ready_for_approval', 'Preparing → Ready for approval', r.body);
  v = r.body.version;
  r = await vikram.post(`/tenders/${tid}/status`, { to: 'approved', expectedVersion: v });
  ok(r.status === 403, 'a reviewer cannot approve (403)', r.body);
  r = await asha.post(`/tenders/${tid}/status`, { to: 'approved', expectedVersion: v });
  ok(r.status === 201 && r.body.teamStatus === 'approved', 'admin approves', r.body);
  v = r.body.version;
  r = await asha.post(`/tenders/${tid}/status`, { to: 'submitted', expectedVersion: v });
  ok(r.status === 422, 'Submitted without the portal reference is refused (422)', r.body);
  r = await asha.post(`/tenders/${tid}/status`, { to: 'submitted', expectedVersion: v, submissionRef: `MH-SUB-${stamp}`, submittedAt: ddmmyyyy(new Date()) });
  ok(r.status === 201 && r.body.teamStatus === 'submitted', 'Approved → Submitted with reference', r.body);
  v = r.body.version;

  d = (await asha.get(`/tenders/${tid}`)).body;
  ok(!d.reminders.some((x) => x.type.startsWith('closing')), 'closing reminders stop after Submitted', d.reminders);

  r = await asha.post(`/tenders/${tid}/status`, { to: 'won', expectedVersion: v });
  ok(r.status === 201 && r.body.teamStatus === 'won', 'Submitted → Won', r.body);

  d = (await asha.get(`/tenders/${tid}`)).body;
  const path = d.decisions.map((x) => x.to_status).reverse().join(' → ');
  ok(d.decisions.length === 6, `decision history: ${path}`);
  ok(d.actions.every((a) => !a.allowed), 'no further actions offered after Won', d.actions);

  console.log('\n9. Skip path');
  const list = (await vikram.get('/tenders?teamStatus=new&limit=5')).body;
  const other = list.items?.[0] ?? list.rows?.[0];
  if (other) {
    r = await vikram.post(`/tenders/${other.id}/status`, { to: 'reviewing', expectedVersion: other.version });
    ok(r.status === 201, 'New → Reviewing', r.body);
    r = await vikram.post(`/tenders/${other.id}/status`, { to: 'skipped', expectedVersion: r.body.version });
    ok(r.status === 422, 'Skipped without a reason is refused (422)', r.body);
  } else {
    console.log('  (no New tender left to try the skip path on)');
  }

  console.log('\n10. Join and split a duplicate from another portal');
  const dup = new FormData();
  dup.set('title', `Citizen grievance portal and mobile application development (journey ${stamp})`);
  dup.set('buyer', buyer);
  dup.set('closingAt', ddmmyyyy(new Date(Date.now() + 21 * 86_400_000)));
  dup.set('sourceLabel', 'Tender alert email');
  dup.set('force', 'true');
  r = await neha.form('/tenders', dup);
  ok(r.status === 201, 'the same tender, seen in an alert email, is added separately', r.body);
  const dupId = r.body.id;
  for (let i = 0; i < 30; i++) {
    const x = (await vikram.get(`/tenders/${dupId}`)).body;
    if (x.assessment) break;
    await sleep(1000);
  }
  let dd = (await vikram.get(`/tenders/${dupId}`)).body;
  r = await vikram.post(`/tenders/${dupId}/status`, { to: 'interested', expectedVersion: dd.tender.version });
  ok(r.status === 201, 'the duplicate is marked Interested (so it has closing reminders)', r.body);
  dd = (await vikram.get(`/tenders/${dupId}`)).body;
  ok(dd.reminders.length > 0, `duplicate has ${dd.reminders.length} pending reminders`);

  r = await neha.post(`/tenders/${tid}/join`, { mergeId: dupId });
  ok(r.status === 403, 'a member cannot join tenders (403)', r.body);
  r = await vikram.post(`/tenders/${tid}/join`, { mergeId: tid });
  ok(r.status === 422, 'a tender cannot be joined to itself (422)', r.body);
  r = await vikram.post(`/tenders/${tid}/join`, { mergeId: dupId });
  ok(r.status === 201, 'reviewer joins the duplicate into the first tender', r.body);

  d = (await vikram.get(`/tenders/${tid}`)).body;
  dd = (await vikram.get(`/tenders/${dupId}`)).body;
  ok(d.joined.some((j) => j.id === dupId && j.direction === 'merged_here'), 'kept tender lists the joined one');
  ok(d.sightings.length === 2, 'kept tender now has both sightings (hand + alert email)', d.sightings);
  ok(dd.joined.some((j) => j.id === tid && j.direction === 'merged_into'), 'joined tender points at the kept one');
  ok(dd.reminders.length === 0, 'joined tender has no pending reminders left', dd.reminders);
  ok(dd.versions[0].reason === 'merge', 'the join is in its change history');
  r = await vikram.post(`/tenders/${dupId}/status`, { to: 'skipped', expectedVersion: dd.tender.version, reasonCode: 'too_small' });
  ok(r.status === 422 && r.body.code === 'JOINED', 'status changes on the joined copy are refused (422)', r.body);
  const listed = (await vikram.get(`/tenders?view=all&q=${encodeURIComponent(stamp)}&limit=20`)).body.items.map((x) => x.id);
  ok(listed.includes(tid) && !listed.includes(dupId), 'the joined copy is hidden from the tenders list');
  r = await vikram.post(`/tenders/${tid}/join`, { mergeId: dupId });
  ok(r.status === 422, 'joining it a second time is refused', r.body);

  r = await vikram.post(`/tenders/${dupId}/split`);
  ok(r.status === 201, 'reviewer splits them again', r.body);
  d = (await vikram.get(`/tenders/${tid}`)).body;
  dd = (await vikram.get(`/tenders/${dupId}`)).body;
  ok(d.sightings.length === 1 && dd.sightings.length === 1, 'each tender has its own sighting back');
  ok(dd.joined.length === 0 && d.joined.length === 0, 'no join links remain');
  ok(dd.reminders.length > 0, `split restores its reminders (${dd.reminders.length} pending)`);
  ok(dd.tender.team_status === 'interested', 'and its team status is untouched');

  console.log(`\nJourney passed: ${passed} checks.\nOpen http://localhost:3000/tenders/${tid} to see it.`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
