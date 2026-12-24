# GeM connector

**Source:** GeM bid listing (`bidplus.gem.gov.in/all-bids`). Phase 1 main source, fast check every 5 minutes.

## Terms review

| Date | Reviewer | Decision | Notes |
|---|---|---|---|
| — | — | **Pending** | PRD §4: GeM's robots.txt could not be read during research. Read the terms of use, website policy and robots.txt, and ask about the "GeM Integration Toolkit", before enabling against the live portal. |

Until a review allows it, the `gem` source points at the **fake GeM server** (`apps/fake-gem`), whose
pages follow the structure observed on the public listing. The database refuses to set a source to
`active` without a policy review with `decision = allowed`.

## Sample pages

`packages/connectors/fixtures/gem/`: normal listing, last page, empty page, captcha page (status 200),
login page (status 200), changed layout, and three bid documents (GIC Re-style staffing, digitisation that is
really scanning, no EMD).

## Known problems

- Titles are cut short in the list ("Custom Bid for Services - 8000..."); the full title is in the popover text and the document.
- Newest-first order is by **start date**, so future starts sit at the top; the stop rule does not stop at the first known bid.
- Reverse auctions show an RA number next to the original bid number. They are linked to the original and never alerted.
- Selectors live in `GEM_SELECTORS`. Live field names must be rechecked in Phase 0.
