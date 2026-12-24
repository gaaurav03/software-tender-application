import { STARTER_RULES } from '@tf/config';
import { closeDb, db, one, q } from '@tf/db';
import { crore, lakh, type CompanyProfileData } from '@tf/domain';
import { boss, stopBoss } from './infra';
import { runSourceCheck } from './ingest';
import { assessTender, classifyTender, downloadDocuments, readDocument } from './pipeline';
import { assignTender, changeTeamStatus, recordFeedback } from './workflow';

/**
 * Development seed. The company is fictional. The GeM source is pointed at the fake GeM server;
 * the policy review record says exactly that, so the "no source without a policy review" rule holds.
 */
const PROFILE: CompanyProfileData = {
  name: 'Northwind Softlabs Pvt Ltd',
  turnoverByFy: { '2025-26': crore(1.2), '2024-25': lakh(95), '2023-24': lakh(80), '2022-23': lakh(62), '2021-22': lakh(41) },
  incorporatedOn: '2019-06-12',
  projects: [
    { title: 'Grievance portal and mobile app', client: 'Nagpur Municipal Corporation', clientType: 'government', valuePaise: lakh(48), completedOn: '2025-11-30' },
    { title: 'HRMS and payroll implementation', client: 'Maharashtra State Electricity Distribution Co.', clientType: 'psu', valuePaise: lakh(72), completedOn: '2024-08-15' },
    { title: 'Admission and examination portal', client: 'Savitribai Phule Pune University', clientType: 'government', valuePaise: lakh(35), completedOn: '2023-05-20' },
  ],
  registrations: [
    { type: 'GST', number: '27AABCN1234F1Z5', validUntil: null },
    { type: 'Udyam (MSE)', number: 'UDYAM-MH-26-0012345', validUntil: null },
    { type: 'ISO 9001', number: 'QMS-2024-8812', validUntil: '2027-03-31' },
    { type: 'CMMI Level 3', number: 'CMMI-68012', validUntil: '2027-01-05' },
  ],
  mainSkills: ['web application', 'web portal', 'website', 'mobile app', 'mobile application', 'react', 'node', 'java', 'spring', 'postgresql', 'ERP', 'HRMS', 'dashboard', 'API', 'flutter', 'content management system'],
  relatedSkills: ['GIS', 'QGIS', 'machine learning', 'chatbot', 'python', 'django', 'oracle', 'moodle', 'LMS'],
  preferredValue: { minPaise: lakh(5), maxPaise: crore(5) },
  preferredStates: ['Maharashtra', 'Karnataka'],
  remotePreferred: true,
  onsiteStates: ['Maharashtra', 'Karnataka'],
  standingDocuments: [
    { title: 'GST registration certificate', expiresOn: null },
    { title: 'PAN card', expiresOn: null },
    { title: 'Udyam (MSE) registration certificate', expiresOn: null },
    { title: 'Turnover certificate from CA (FY 2023-24 to 2025-26)', expiresOn: '2027-09-30' },
    { title: 'ISO 9001 certificate', expiresOn: '2027-03-31' },
    { title: 'CMMI Level 3 certificate', expiresOn: '2027-01-05' },
    { title: 'Self-declaration of non-blacklisting', expiresOn: null },
  ],
};

const USERS = [
  { name: 'Asha Rao', email: 'asha@northwind.example', phone: '+919800000001', role: 'admin' },
  { name: 'Vikram Iyer', email: 'vikram@northwind.example', phone: '+919800000002', role: 'reviewer' },
  { name: 'Neha Kulkarni', email: 'neha@northwind.example', phone: '+919800000003', role: 'member' },
  { name: 'Rohan Mehta', email: 'rohan@northwind.example', phone: '+919800000004', role: 'reviewer' },
];

async function main() {
  const c = db();
  const story = process.argv.includes('--story') || !process.argv.includes('--bare');
  for (const u of USERS) {
    await c.query(`insert into users (name, email, phone, role, whatsapp_consent) values ($1,$2,$3,$4,true) on conflict (email) do nothing`, [u.name, u.email, u.phone, u.role]);
  }
  const admin = (await one<{ id: string }>(c, `select id from users where role = 'admin' order by created_at limit 1`))!;
  await c.query(`insert into company_profiles (version, data, created_by, note) values (1, $1, $2, 'Initial profile') on conflict do nothing`, [JSON.stringify(PROFILE), admin.id]);
  await c.query(`insert into rules_versions (version, data, created_by, note) values (1, $1, $2, 'Starter rules from PRD §7 and §15') on conflict do nothing`, [JSON.stringify(STARTER_RULES), admin.id]);
  await c.query(
    `insert into sources (id, name, type, base_url, status, check_intervals, request_limits, policy_review)
     values ('gem', 'GeM bid listing', 'portal', $1, 'active', '{"fast":5,"keyword":30,"nightly":"01:00"}', '{"minGapMs":2000,"jitterMs":1000,"oneAtATime":true}',
             $2) on conflict (id) do nothing`,
    [process.env.GEM_BASE_URL ?? 'http://localhost:4100', JSON.stringify({ reviewedOn: new Date().toISOString().slice(0, 10), reviewer: 'Asha Rao', decision: 'allowed', notes: 'Allowed for the fake GeM sample server only. Live GeM (bidplus.gem.gov.in) is pending the Phase 0 terms, website policy and robots.txt review.' })],
  );
  const reviewed = (notes: string) => JSON.stringify({ reviewedOn: new Date().toISOString().slice(0, 10), reviewer: 'Asha Rao', decision: 'allowed', notes });
  await c.query(
    `insert into sources (id, name, type, base_url, status, check_intervals, request_limits, policy_review) values
      ('mahatenders', 'Maharashtra tenders (NIC home page feed)', 'portal', $1, 'active', '{"fast":5}', '{"minGapMs":2000,"jitterMs":1000,"oneAtATime":true}', $3),
      ('nprocure', 'Gujarat nProcure', 'portal', $2, 'active', '{"fast":15,"nightly":"01:00"}', '{"minGapMs":2000,"jitterMs":1000,"oneAtATime":true}', $4)
     on conflict (id) do nothing`,
    [
      process.env.MAHATENDERS_BASE_URL ?? 'http://localhost:4100/nic/mahatenders',
      process.env.NPROCURE_BASE_URL ?? 'http://localhost:4100/nprocure',
      reviewed('Allowed for the sample server only. Public home page feed (latest 10 tenders and change notices); the full Active Tenders list asks for a captcha and is never requested. Live mahatenders.gov.in is pending its terms and robots.txt review.'),
      reviewed('Allowed for the sample server only. Public active-tender list, no captcha. Live nprocure.com is pending its terms and robots.txt review.'),
    ],
  );
  await c.query(
    `insert into sources (id, name, type, status, policy_review) values
      ('manual', 'Added by hand', 'manual', 'disabled', null),
      ('cppp', 'CPPP (central eProcure)', 'portal', 'disabled', '{"reviewedOn":null,"decision":"pending","notes":"Full lists sit behind a captcha and the old public list returns Not Found: daily manual sweep only."}')
     on conflict (id) do nothing`,
  );
  console.log('Seeded users, company profile v1, rules v1 and sources.');

  if (story) {
    await boss('script');
    console.log('Running the first GeM import (quiet, EC-10)...');
    const r = await runSourceCheck('gem', 'manual');
    console.log('Import:', r);
    // Process the pipeline in-process so the dashboard is ready; the queued copies are no-ops later.
    const tenders = await q<{ id: string }>(c, `select id from tenders where pipeline_stage = 'listed' order by first_seen_at`);
    for (const t of tenders) await classifyTender(t.id);
    for (const t of await q<{ id: string }>(c, `select id from tenders where pipeline_stage = 'documents'`)) await downloadDocuments(t.id);
    for (const d of await q<{ id: string }>(c, `select id from documents where read_status = 'pending'`)) await readDocument(d.id);
    for (const t of await q<{ id: string }>(c, `select id from tenders where pipeline_stage = 'documents'`)) await assessTender(t.id);
    await playStory();
    await stopBoss();
  }
  await closeDb();
}

/** A few tenders moved along the workflow through the real services, so every screen has something to show. */
async function playStory() {
  const c = db();
  const user = async (email: string) => {
    const u = (await one<{ id: string; role: 'admin' | 'reviewer' | 'member'; name: string }>(c, 'select id, role, name from users where email = $1', [email]))!;
    return u;
  };
  const asha = await user('asha@northwind.example');
  const vikram = await user('vikram@northwind.example');
  const neha = await user('neha@northwind.example');
  const byNumber = async (n: string) => (await one<{ id: string }>(c, 'select id from tenders where tender_number = $1', [n]))?.id;
  const step = async (label: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (e) {
      console.warn(`story: ${label}: ${e instanceof Error ? e.message : e}`);
    }
  };
  const gic = await byNumber('GEM/2026/B/7704518');
  if (gic) {
    await step('gic interested', () => changeTeamStatus(vikram, { tenderId: gic, to: 'interested', channel: 'dashboard', reason: 'Good fit for our Java team' }));
    await step('gic assign', () => assignTender(vikram, gic, neha.id));
    await step('gic preparing', () => changeTeamStatus(vikram, { tenderId: gic, to: 'preparing', channel: 'dashboard' }));
    await c.query(`update checklist_items set state = 'done', updated_at = now() where tender_id = $1 and sort < 3`, [gic]);
    await c.query(`insert into comments (tender_id, user_id, body) values ($1,$2,'Pre-bid queries drafted. Asking whether remote work is allowed for the BA role.')`, [gic, neha.id]);
  }
  const exam = await byNumber('GEM/2026/B/7738865');
  if (exam) {
    await step('exam interested', () => changeTeamStatus(asha, { tenderId: exam, to: 'interested', channel: 'dashboard', reason: 'Closing soon; we have a similar product' }));
    await step('exam assign', () => assignTender(asha, exam, vikram.id));
  }
  const pmc = await byNumber('GEM/2026/B/7740311');
  if (pmc) {
    await step('pmc reviewing', () => changeTeamStatus(vikram, { tenderId: pmc, to: 'reviewing', channel: 'dashboard' }));
  }
  const aiims = await byNumber('GEM/2026/B/7712093');
  if (aiims) await step('aiims skip', () => changeTeamStatus(vikram, { tenderId: aiims, to: 'skipped', channel: 'dashboard', reason: 'Location' }));
  const chatbot = await byNumber('GEM/2026/B/7729981');
  if (chatbot) {
    await step('chatbot interested', () => changeTeamStatus(vikram, { tenderId: chatbot, to: 'interested', channel: 'dashboard', reason: 'Strategic AI reference' }));
    await step('chatbot assign', () => assignTender(vikram, chatbot, vikram.id));
    await step('chatbot preparing', () => changeTeamStatus(vikram, { tenderId: chatbot, to: 'preparing', channel: 'dashboard' }));
    await c.query(`update checklist_items set state = 'done', updated_at = now() where tender_id = $1`, [chatbot]);
    await step('chatbot ready', () => changeTeamStatus(vikram, { tenderId: chatbot, to: 'ready_for_approval', channel: 'dashboard' }));
  }
  // Relevant / Not relevant answers, as people give them on alerts and tender pages. They feed the
  // weekly feedback review (PRD §7): two false alerts and one relevant tender rejected on its title.
  const feedback: [string, typeof vikram, boolean, string | null][] = [
    ['GEM/2026/B/7709876', vikram, false, 'Mostly CCTV, cameras and network equipment; the software part is small'],
    ['GEM/2026/B/7726650', neha, false, 'Mostly digitising paper land records; very little software work'],
    ['GEM/2026/B/7738210', asha, true, 'Scope includes building the campaign web portal and mobile app'],
    ['GEM/2026/B/7741207', vikram, true, null],
    ['GEM/2026/B/7743115', neha, true, null],
    ['GEM/2026/B/7719904', vikram, true, null],
    ['GEM/2026/B/7735518', asha, true, null],
    ['GEM/2026/B/7744870', vikram, true, null],
    ['GEM/2026/B/7712093', vikram, true, 'Good fit, skipped only for location'],
    ['GEM/2026/B/7740009', vikram, false, 'Scanning of paper files'],
    ['GEM/2026/B/7742655', neha, false, null],
  ];
  for (const [number, who, relevant, reason] of feedback) {
    const id = await byNumber(number);
    if (id) await step(`feedback ${number}`, () => recordFeedback(who, id, relevant, reason, null));
  }
  console.log('Demo story applied.');
}

main().catch(async (e) => {
  console.error(e);
  await stopBoss().catch(() => undefined);
  process.exit(1);
});
