# Gujarat nProcure connector

**Source:** Gujarat nProcure active tender list (`nprocure.com`). Phase 2, list every 15 minutes (PRD §15).

## Terms review

| Date | Reviewer | Decision | Notes |
|---|---|---|---|
| — | — | **Pending** | Read the terms, website policy and robots.txt before enabling it live. |

Until a review allows it, the `nprocure` source points at the sample portal in `apps/fake-gem`
(`/nprocure`), which follows what was observed on 24 December 2026: a public list with no captcha, up to
150 rows a page, many rows with an estimated value.

## What it reads

- Every page of the active list, newest first, with the same stop rule as GeM (two unchanged pages).
- The estimated value when the list shows one. It is saved as evidence with the lowest source rank:
  the tender document, buyer terms and change notices all outrank it. "-" stays unknown, never zero.
- The tender document and any corrigendum linked from the row.

## Sample pages

`packages/connectors/fixtures/nprocure/`: list pages 1 (150 rows) and 2, and a tender document
(Gujarat Urban Development Mission IFMS, which the company's turnover does not meet).

## Known problems

- Most rows are works and goods. They are rejected on the title (`terms.worksAndGoods` in the rules), so
  they never reach document reading or the review queue.
- The portal total can move a lot near the end of a financial year; the 40% total-change check may need a
  higher limit for this source after two weeks of real data (PRD §5).
- Selectors live in `NPROCURE_SELECTORS`; recheck them against the live portal before enabling.
