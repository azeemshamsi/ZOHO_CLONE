# Report — Milestone 3: returns ready for live (R5, QC correction, QC alert, go-live pack) — 19 Dec 2026

Test copy only (test.ordexago.com). Nothing from this milestone is on live.

## 1. What was built

| Item | State |
|---|---|
| R5: OrdexaGo → Shopify (accepted → Shopify return for the same lines, reason mapped; rejected → decline; cancelled → cancel; QC done / refund / completed → close; no Shopify email to the customer) | **Built** |
| R5: Shopify → OrdexaGo (webhooks returns/request, approve, decline, cancel, close, reopen, update) into the same return list | **Built** |
| R5: duplicate flag (a Shopify return while the order already has an open one) | **Built** |
| R5: never moved back after the parcel is received / QC (only a timeline line) | **Built** |
| R5: failures written on the return's timeline (nothing retried blindly) | **Built** |
| R5: tested on a real Shopify development store | **Not done** — no development store is connected to the test copy, and the test copy never calls Shopify. See question 1. |
| Admin QC correction (good ↔ damaged, missing → found, good/damaged → missing when not credited), with note, audit and timeline | **Built** |
| "Received, QC not done" alert: 24 h, red line, banner, own tab | **Built** |
| Go-live pack updated (steps 6–8, staff steps, decisions) | **Built** |

## 2. Rules

- **Only with the switch "New returns process" on.** Off (as on live today), nothing goes to or comes from Shopify for returns.
- **QC correction (admins only):** each correction is claimed before it does anything and recorded on the return; a retry never moves stock twice.
  - good ↔ damaged: stock moves between the shelf and Damaged stock; nothing else in the books.
  - missing → good / damaged (found later): into stock; a refund return gets a credit note for that unit; the courier claim is lowered (rejected when nothing is left; a settled claim only gets a warning).
  - good / damaged → missing: only when the return made no credit note. A credit note is never reversed by this screen.
- **QC alert:** a return received more than 24 hours ago whose QC isn't completed.

## 3. Tests

- **Unit tests: 395 passed, 0 failed** (3 new: what each stage does in Shopify, Shopify reason mapping, the 24-hour alert).
- **API self-test on the test copy: 285 passed, 1 failed.** The failure is the known RTO trial-balance comparison (unchanged; must be fixed before go-live Step 5). New checks, all passed:
  - QC correction: note required; can't move more than the line has; good → damaged moves stock only; missing → found puts it in stock and makes a credit note for that unit (kept with the return's first credit note); counts and timeline; credited units can't be made missing (409).
  - Alert: a return received 30 hours ago is counted and listed under "QC overdue".
  - R5: a Shopify return request appears in the list (source Shopify, reason mapped); a second one for the same order is flagged as a possible duplicate; approving it in OrdexaGo would approve it in Shopify (test copy: timeline note); cancelled in Shopify → cancelled here; an order OrdexaGo doesn't have is skipped; a Shopify cancel on a refunded return is only noted.
- **Screens: 79 passed, 0 failed** (new: the QC overdue tab).

## 4. Not verified

- R5 against a real Shopify store (mutations returnCreate, returnApproveRequest, returnDeclineRequest, returnCancel, returnClose; the returns webhooks), including whether Shopify emails the customer. They're built from Shopify's current documentation; `notifyCustomer` is always false.
- The Shopify app needs `read_returns` and `write_returns`; the returns webhooks are registered the next time the store's webhooks are set up.

## 5. API additions

None to the app API. Returns made in Shopify show to the app as normal returns with `source: "shopify"`.

## 6. Questions (with my recommendation)

1. **Testing R5 on Shopify:** a free Shopify development store with made-up orders, connected to the test copy for one day (the test copy then calls that store only). *Recommendation:* yes — the owner creates the development store in the Shopify Partner dashboard and connects it in the test copy's Store settings.
2. **QC alert time:** 24 hours. *Recommendation:* keep.

## 7. Next

Per the plan, after-launch items start only after this report: M4 segments and broadcasts, M5 store credit rules, M6 email, M8 tracking page, M9 inbox, R6 website return portal, R7 analytics, M7 web push, M10 moving everything over from Opswarex.
