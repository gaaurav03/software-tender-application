# Tender Desk: software tender finder

An internal tool that watches GeM for software engineering tenders. It reads each tender's documents and backs every fact with the page and sentence it came from. It scores the fit with plain arithmetic in code, alerts the team on WhatsApp, and tracks each tender until a person decides.

Built from the *Software Tender Finder PRD* (24 Dec 2026). Section numbers like §7 refer to that document.

---

## Run it

You need Node 22+ and Docker.

```bash
npm install
npm run db:up             # PostgreSQL 16 in Docker, on port 5433
npm run build             # compile the TypeScript workspace packages
npm run db:migrate
npm run dev               # fake GeM :4100, API :4000, worker, dashboard :3000
```

In a second terminal, once `npm run dev` is up:

```bash
npm run db:seed           # demo company, users, first quiet GeM import, a few decisions
```

Open **http://localhost:3000**. Sign-in is a development stand-in for company Google or Microsoft single sign-on; pick a person:

| Person | Role | What to try |
|---|---|---|
| Asha Rao | Admin | Sources, Settings, approving a bid |
| Vikram Iyer, Rohan Mehta | Reviewer | Deciding on tenders, the review queue, correcting facts |
| Neha Kulkarni | Member | Adding a tender by hand, checklist items |

Every value has a local default. Copy `.env.example` to `.env` only to change something.

To start from a clean database: `npm run db:reset` (with `npm run dev` running).

---

## Five-minute walkthrough

1. **Home** answers three questions: what is new, what needs a decision, and what is about to close. A source that is failing shows a red banner, so an empty list never looks the same as a broken scraper.
2. Open **GEM/2026/B/7704518**, the PRD's worked example. It scores **78**, built from the parts of the score. Each eligibility check shows what the tender asks, our figure and the result, with a link to the quote on the page it came from. Values that are unknown say "Not stated" and are never guessed.
3. Open **WhatsApp**, a phone-style view of every message the system sent. Tap **Interested** or **Skip** on an alert. The tap is signed and posted to the real webhook (`POST /webhooks/whatsapp`), queued and handled once, so the tender's status changes exactly as it would from a phone. Tick "deliver twice" to see a duplicate press ignored (EC-44).
4. **Review queue:** a vague "Custom Bid for Services" waits for a person. Use `J`/`K` to move, then `R` (relevant) or `N` (not relevant).
5. **Run the failure drills**:
   ```bash
   npm run drill -- captcha                          # source pauses, admin is alerted
   npm run drill -- empty                            # run fails, no tender is closed (EC-06)
   npm run drill -- corrigendum GEM/2026/B/7729981 48   # closing date +48h: new version, reminders replaced, followers told
   npm run drill -- publish                          # a new bid appears; the next check alerts on it
   ```
   On **Sources** the paused source can only be resumed with a written reason.
6. **Settings → Scoring and terms:** change a weight, click **Preview on last 200 tenders** to see what moves up, down or out, then save it as a new rules version. Old scores keep the version they were made with (EC-43).

---

## What is real and what is simulated

| Part | State | Why |
|---|---|---|
| Collection, pipeline, matching, scoring, eligibility, reminders, roles, audit | **Real**, against PostgreSQL and the pg-boss queue | |
| GeM portal | **Simulated** by `apps/fake-gem`, which serves listing pages, PDF bid documents, change notices, reverse auctions and captcha or login pages in the shape of the public site | PRD §4 and Phase 0: read the terms and robots.txt first and get a written yes, and the PRD records that GeM's robots.txt could not be read. The connector (`packages/connectors/src/gem`) is tested on saved pages; it points at the real site by changing `GEM_BASE_URL` once that review allows it |
| WhatsApp | **Simulated** delivery. Replies take the real webhook path, including the signature check | The Cloud API needs Meta business verification and approved templates (days). The `CloudApiWhatsApp` adapter is written; set `WHATSAPP_MODE=cloud` with a token to switch |
| Email fallback | Written to an outbox shown on the WhatsApp screen | No mail server needed for the demo |
| AI document reading | **Deterministic reader** by default. Claude is used when `ANTHROPIC_API_KEY` is set | Both sit behind one `AiReader` interface. Every answer, from either, must quote text that exists on the stated page, or the field stays unknown (§8). Cost is logged per call, with a daily cap |
| Sign-in | Development email picker | Single sign-on with two-step verification needs the company's identity provider |
| OCR, Word/Excel/ZIP reading | Not built. Such files are stored and sent to the review queue | Time. PDF text is read page by page |

---

## Architecture

The stack is the one PRD §12 names: one TypeScript codebase, two running programs, no microservices.

```
apps/
  web/          Next.js dashboard (App Router, Tailwind). Talks to the API through /api on the same origin
  api/          NestJS HTTP API and WhatsApp webhook. Roles are checked on every request
  worker/       NestJS standalone: pg-boss workers plus schedules. Heavy PDF work never runs in the API
  fake-gem/     Stand-in portal for development and failure drills
packages/
  domain/       Pure functions: work type, score, eligibility, status rules, money, dates, alert level.
                No database or network code
  connectors/   TenderSource interface; one folder per portal, with saved sample pages
  documents/    Download checks, page-by-page PDF text, GeM field reading, evidence verification, AiReader
  messaging/    WhatsApp (simulator and Cloud API) and email
  db/           SQL migrations, pool, transactions, advisory locks, audit
  core/         Use cases that join them: ingest, pipeline, workflow, inbound replies, scheduler, drills
  config/       Validated settings and the starter rules from §15
```

**Pipeline.** Each job is safe to run twice and carries only record IDs:

```
source.check → tender.classify → document.download → document.read → tender.assess → message.send
```

A tender row and its next job are written in **one transaction**, because pg-boss uses the same PostgreSQL. A crash at any step resumes from the last saved step. Every message has a unique send key (tender, version, type, recipient, time slot), so the database refuses a second copy of the same message.

**Decisions worth noting:**

- **The score is never the AI's.** The AI (or the deterministic reader) supplies facts and a work type; `domain/scoring.ts` adds up the points table from §7. A document that tells the AI to mark it relevant changes nothing (EC-34).
- **Unknown is not zero.** Money is stored as whole paise in `bigint`, with the original text kept. A missing deposit is `null`; "no deposit required" is `0` with a quote. A missing turnover year makes eligibility *Needs checking*, never *Pass* (EC-41).
- **Two statuses, never one.** `portal_status` (what the portal says) and `team_status` (what we are doing) are separate columns. Team changes go through a state machine in `domain/status.ts`. The API returns 409 when `expectedVersion` is out of date and 422 when a move isn't allowed; disabled buttons say why.
- **History cannot be edited.** `tender_versions`, `decisions` and `audit_log` have triggers that reject UPDATE and DELETE.
- **Silent failure is a failure.** These all fail the run and raise an alarm instead of looking like a quiet day:
  - zero rows on a source that normally has rows;
  - more than 5% of rows failing validation;
  - the portal's own total changing by more than 40%;
  - a captcha or login page returned with status 200;
  - no new GeM tender for 60 minutes in working hours.
- **Polite collection.** Requests go one at a time per portal, at least 2 s apart plus random jitter, and the User-Agent names the system honestly. A 403 or captcha pauses the connector instead of retrying, and after five failed runs in a row the source pauses.

---

## Tests

```bash
npm test          # 71 tests: domain, documents, GeM connector on saved pages
npm run typecheck
```

Tests are named by the PRD's edge-case IDs (`EC-06`, `EC-21`, `EC-35` …) so each requirement can be traced to its test. The domain package covers:

- every score band;
- the worked example (78);
- each eligibility result;
- every status move;
- lakh/crore parsing and Indian number grouping;
- day-month-year dates and 24:00 vs 00:00.

Failure drills (`npm run drill -- …`) run the §13 drills against the live database and fake portal, and print PASS/FAIL for each check.

---

## How I read the gaps in the PRD

| PRD says | Reading used |
|---|---|
| New → Skipped has no condition; Reviewing → Skipped needs a reason | A skip always needs a reason. The WhatsApp Skip button asks for one too |
| Status buttons need Reviewer; Members also get alerts | Reviewers and Admins change status from WhatsApp. A Member's tap is saved as interest and they are told a reviewer will decide |
| "Fails eligibility: dashboard and digest whatever the score" | A tender that fails eligibility never gets an instant alert, even at 70 or more. It goes in the digest with the exact failed condition |
| Send key = tender + version + type + recipient | The reminder's due time is added, so the 1-day and 4-hour closing reminders on one version don't collide |
| Time-left points depend on when the score was worked out | An assessment is a snapshot that shows when it was made. Open tenders are scored again when the profile or rules change |
| EC-16: a Missed tender is extended | Missed returns to Reviewing automatically. Skipped stays skipped and the person who skipped it is told once |

---

## Not done in the time available

- OCR for scanned pages, and reading Word, Excel and ZIP files. These are stored and flagged for a person instead.
- Joining and splitting duplicate tenders across portals (the API endpoints exist; the dashboard only suggests matches).
- The NIC and Gujarat connectors (Phase 2), reports (Phase 3), and real single sign-on.
- The 14-day trial and the labelled test sets of 300 tenders and 100 PDFs need real data and people.

> Check the official portal before acting. Dates and conditions can change.
