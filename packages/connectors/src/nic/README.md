# NIC home page feed connector

**Source:** a state portal on NIC (GePNIC) software. The first one is Maharashtra (`mahatenders.gov.in`).
Phase 2, PRD §4 "Approach for NIC portals", step 1. Fast check every 5 minutes (busy portals).
One class serves every NIC state portal: `new NicHomeSource(id, baseUrl, state, http)`.

## Terms review

| Date | Reviewer | Decision | Notes |
|---|---|---|---|
| — | — | **Pending** | Read the portal's terms, website policy and robots.txt before enabling it live. Ask NIC for an official feed in parallel (PRD §4). |

Until a review allows it, the `mahatenders` source points at the sample portal in `apps/fake-gem`
(`/nic/mahatenders`), which follows what was observed on 24 December 2026.

## What it reads, and what it never reads

- **Reads:** the public home page only: the latest 10 tenders and the latest 10 change notices.
- **Never reads:** the full Active Tenders list, which asks for a captcha. The connector never requests it,
  and a captcha anywhere pauses the source (EC-07). People cover those lists with the daily manual sweep
  on the Add tender page.

## Possible gaps

A busy portal can replace all ten rows between two checks (Maharashtra had 1,160 tenders closing on one
day). After each successful run the collector compares the latest-tenders rows with the previous run's;
no rows in common records a **possible gap** on that run (`source_runs.possible_gap`), shown on the Sources
page. The change notice list rolls over on its own, so it is not part of the comparison (`feedRefs`).
The gap count is the number that decides whether a licensed data feed is worth buying (PRD §4 step 4).
`npm run drill -- gap` shows it end to end.

## Sample pages

`packages/connectors/fixtures/nic/`: home page, the captcha page in front of the full list, a tender
document (Pune Municipal Corporation, the same project as a GeM bid) and a change notice (Nagpur).

## Known problems

- The home page cuts titles short; the full title is read from the link (`data-full-title`).
- A change notice can appear for a tender that has left the latest-tenders list; it is still recorded.
- Rows dropping off the feed is normal, so the nightly "disappeared tender" check (EC-08) does not run here.
- Selectors live in `NIC_SELECTORS`. Each live NIC portal must be rechecked before enabling: some refuse connections from servers outside India (PRD §12, hosting).
