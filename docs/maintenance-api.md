# CDC Maintenance Module API

The maintenance module (plan: "CDC Maintenance Module — Complete Plan", 30 Nov 2026): the **machine register** (phase 1) and **tickets** raised by scanning a machine's QR into WhatsApp. Spares, POs and costs build on it in later phases.

Code: `src/maintenance/`. Mounted at `/api/maintenance` in `src/server.js`. Screens: [eacdc/MaintenanceTracker](https://github.com/eacdc/MaintenanceTracker) (static HTML/JS).

## Decisions behind it (Manu, 1 Dec 2026: "go with your defaults")

- **Own users.** Mobile number + 4-digit PIN, kept in the module (operators mostly have no ERP login). Admin and coordinator add users; only an admin can make an admin or management user. Five wrong PINs lock sign-in for 15 minutes. Sessions last 30 days (`MAINT_SESSION_DAYS`); changing a PIN or switching a user off ends their other sessions.
- **Plants.** `PAN` = Panchla, on the Kolkata ERP database (which also holds the old Tangra machines); `AHM` = Ahmedabad.
- **Asset IDs.** `PLANT-DEPT-NNN` (`PAN-PRT-001`), numbered per plant and department. Never change and never reused: they are printed on the QR labels. A machine that moves department keeps its ID; one that leaves is retired, not deleted.
- **ERP link.** Optional, and several register machines may share one ERP machine (the ERP has buckets such as "Lamination Panchla" and "Manual Op"). Utilities and forklifts have no ERP machine. The module reads `MachineMaster` and never writes to the ERP.
- **Status.** Running / Running with issue / Down / Under planned maintenance / Idle. Only Running ↔ Idle is set by hand; Down and Running with issue come from open tickets (below).
- **Criticality** A/B/C is set by admin and management only (plan: rated by Manu).
- **Sub-assemblies** come from the machine type's standard list and can be edited per machine. Each part keeps a stable code (`SA3`) when renamed; removed parts are switched off, not dropped, so tickets that point at them still read.
- **QR codes** encode `MAINT_QR_BASE_URL/<asset ID>` (default `https://cdcapi.onrender.com/m/PAN-PRT-001`). The backend's `/m/:assetId` forwards to `MAINT_APP_URL/?m=<asset ID>`, so the screens can move without reprinting labels. **Decide this URL before printing the first labels.**

## Tickets (Manu, 1–2 Dec 2026)

1. Scanning a machine's QR opens the scan card (`?m=PAN-PRT-001`), which needs **no sign-in**. It shows the machine, its open tickets, and two choices: **Raise a ticket** and **Close a ticket**.
2. **Raise a ticket** is the report form:
   - **Machine stopped** or **Running, but a problem**
   - what the problem is
   - an optional photo (the phone shrinks it to a JPEG first)
   - name and mobile, asked once and then remembered on that phone (filled in for a signed-in user)

   Sending it (`POST /public/machines/:assetId/report`, multipart) saves a new ticket. **Every report is its own ticket**, so a machine can have several open at once. The photo goes to the private R2 bucket under `maintenance-tickets/<plant>/`.
3. **Close a ticket** needs a login (mobile + PIN; engineer, coordinator, plant head or admin). It lists that machine's open tickets; pick one, add what was done (optional) and, for a breakdown, when the machine ran again (default now).
4. **Working a ticket:**
   - Admin, coordinator or plant head **assigns** it to an engineer and chooses when it should be done: **Same day**, **Within 3 days**, **Within 7 days** or **More than 7 days**. The due time is the end of that day (India time), counted from the day it is assigned; "More than 7 days" has none. Engineers do not set it.
   - Assigning again changes the engineer and/or the target, and messages the engineer again.
   - The ticket shows when it is due and is marked overdue after that; the list counts overdue tickets (`?overdue=1`, `summary.overdue`).
5. Open tickets set the machine status: any open **Breakdown** makes it **Down** (the downtime clock runs from the report), an **Issue** makes it **Running with issue**. Closing the last open ticket puts it back to Running. Downtime = running again − stopped.

Ticket numbers are `TK-PAN-0001`, per plant. Statuses: Open → Assigned → In progress → Closed (or Cancelled).

### WhatsApp (sending only)

The module sends through Maytapi (`services/wa-post.js`) from its own number, `MAINT_MAYTAPI_PHONE_ID` (a second phone on the same Maytapi product; 47493 = +91 81590 28388 from 2 Dec 2026), or from the WhatsApp monitor's number when that is not set. That number must be a member of each maintenance group. It does **not** read the groups or act on replies; the WhatsApp monitor's own reading of groups is separate.

| When | To | What |
|---|---|---|
| A ticket is raised (QR form or the screens) | the plant's group | machine, Breakdown/Issue, problem, who reported, ticket number; with the photo |
| A ticket is assigned | the engineer, one to one | the ticket, when it is to be done, who assigned it, a link to open it |
| A ticket is closed (app or QR scan) | the plant's group | machine, ticket, who closed it, work done, downtime for a breakdown |
| Someone other than the assigned engineer closes or cancels it | the engineer, one to one | that it was closed / cancelled, by whom, the work done or the reason; no more work needed |

```
🔴 *BREAKDOWN* · PAN-PRT-001
Heidelberg CD102 (Printing, Panchla)
*Problem:* Feeder jam
*Reported by:* Ramesh · 98300 12345
*Ticket:* TK-PAN-0007
```

- Every message is written to `mt_wa_outbox` first. If Maytapi fails, the ticket action still stands and the minute job (`jobs.js`) tries again (5 tries, for up to 6 hours). If Maytapi refuses the photo, the words go out alone. The ticket screen shows what was sent to whom.
- Groups are set by `MAINT_WA_GROUPS` (`PAN=<group id>;AHM=<group id>`; default CDC Maintenance for Panchla and CDC maintenance Ahmedabad, `120363407187142375@g.us`). A plant without a group gets no group messages; assignment messages still go.
- `MAINT_WA_SEND=off` keeps messages unsent (marked skipped). The local dev server sets it unless told otherwise, so a copy of the data cannot message real people.

The report form is limited to 5 reports per mobile and 15 per network every 10 minutes.

## Endpoints

Every response is JSON; errors are `{ "error": "message", "code": "CODE" }`.

| Method | Path | Who | What |
|---|---|---|---|
| POST | `/auth/login` | anyone | `{ mobile, pin }` → `{ token, expiresAt, user }` |
| GET | `/qr/:assetId.svg` | anyone | QR code SVG for a label |
| GET | `/session` | signed in | user and permissions |
| POST | `/me/pin` | signed in | `{ currentPin, newPin }` → fresh token |
| POST | `/me/language` | signed in | `{ language: en \| hi \| bn \| gu }` |
| GET | `/lookups` | signed in | plants, departments, machine types, roles, statuses, kinds, ticket types, statuses and targets |
| GET | `/machines` | signed in | `?plant&department&status&criticality(A\|B\|C\|none)&kind&search&includeRetired` → `{ machines, summary }` |
| POST | `/machines` | admin, coordinator | add; the asset ID is given by the server |
| GET | `/machines/:assetId` | signed in | `{ machine, history, canEdit, canRate }` |
| PUT | `/machines/:assetId` | admin, coordinator | edit (plant and asset ID cannot change) |
| POST | `/machines/:assetId/status` | not stores/purchase | `{ status: Running \| Idle }` |
| POST | `/machines/:assetId/criticality` | admin, management | `{ criticality: A \| B \| C \| null }` |
| POST | `/machines/:assetId/retire` | admin, coordinator | `{ reason }` |
| POST | `/machines/:assetId/restore` | admin, coordinator | |
| PUT | `/machines/:assetId/pm-plan` | admin | `{ plan: { startDate: YYYY-MM-DD, unit: months \| days, every } \| null }` |
| POST | `/machines/:assetId/pm-done` | admin, coordinator, plant head, engineer | `{ dueDate, doneOn, note? }`: the plan's Actual date for one due date |
| DELETE | `/machines/:assetId/pm-done/:dueDate` | same | take that back |
| GET | `/pm?plant&from=YYYY-MM&to=YYYY-MM` | signed in | `{ rows: [{ assetId, name, dueDate, doneOn, overdue, … }], planned, unplanned }` |
| GET | `/pm.xlsx?plant&from&to` | signed in | the monthly maintenance plan (CDCPPL-MNT-PMC format), one sheet per month (per plant when both), then "All plans"; up to 12 months |
| GET | `/labels?ids=A,B,…` | signed in | machines for the label sheet |
| GET | `/labels.pdf?ids=A,B,…&size=small\|large` | signed in | the label sheets as an A4 PDF to download: small = 21 a page on the standard 63.5 × 38.1 mm label grid, large = 6 a page; vector QR codes, English text |
| GET | `/erp/machines?plant=PAN` | admin, coordinator | ERP machine master with `usedBy` asset IDs |
| GET | `/sheet` | admin, coordinator | register + unloaded ERP machines as `.xlsx` |
| POST | `/sheet` | admin, coordinator, management | `{ fileBase64, apply }`: preview, then apply the same file |
| GET | `/public/machines/:assetId` | anyone | scan card: machine, its open tickets, whether the plant has a WhatsApp group |
| POST | `/public/machines/:assetId/report` | anyone | multipart `type, problem, name, mobile, photo?` → `{ ticketNo, type, posted: sent \| pending \| skipped \| no-group }` |
| GET | `/tickets` | signed in | `?view=open\|closed\|all&plant&type&assetId&mine&overdue&search` → `{ tickets, summary }` |
| POST | `/tickets` | admin, coordinator, plant head, engineer | `{ assetId, type, problem }` → `{ ticket, posted }`; posted to the group |
| GET | `/tickets/:ticketNo` | signed in | `{ ticket (with timeline, target and dueAt), waPosts, machine, canManage, canWork }` |
| POST | `/tickets/:ticketNo/assign` | admin, coordinator, plant head | `{ userId, target: same-day \| 3-days \| 7-days \| over-7-days \| date, targetDate?, reason? }` → `{ ticket, messaged }`; WhatsApp to the engineer. Keeping the same target keeps the date; moving the date later needs `reason`, else 400 `EXTENSION_REASON` |
| POST | `/tickets/:ticketNo/close` | + engineer | `{ note?, runningAt? }` → `{ ticket, posted }`; posted to the group |
| POST | `/tickets/:ticketNo/close-time` | admin | `{ closedAt, runningAt? }`: correct a closed ticket's closing time; for a Breakdown also when it ran again (downtime is worked out again). Must be after the report, not in the future; running again between stopped and closed. Shown in the timeline (kind `times`) and the audit; nothing sent on WhatsApp. |
| POST | `/tickets/:ticketNo/cancel` | admin, coordinator, plant head | `{ reason }` |
| POST | `/tickets/:ticketNo/note` | + engineer | `{ text }` |
| POST | `/tickets/:ticketNo/type` | admin, coordinator, plant head | `{ type: Breakdown \| Issue }` |
| GET | `/assignees?plant=PAN` | admin, coordinator, plant head | people a ticket can be assigned to |
| GET | `/mis?plant` | admin, coordinator, plant head, view only | weekly MIS, last and this week (Mon–Sun IST): assigned within 3 hours, closed within the tentative time, extensions, backlogs; admin also gets `link` |
| GET | `/public/mis.csv?key=…&plant` | no sign-in (the key) | the MIS as CSV for Google Sheets `=IMPORTDATA(link)`: the MIS table in rows 1–11, the downtime by criticality from row 13 |
| GET | `/public/mis-data.csv?key=…&plant` | no sign-in (the key) | the tickets behind the MIS, one row each, with how each counted in each week (admin's `/mis` gives `dataLink`) |
| GET | `/downtime?plant` | admin, management, coordinator, plant head, view only | downtime by criticality (A/B/C/not rated, total) for last week, this week, month till date, last 30/90/365 days; machine-wise and per breakdown. From Breakdown tickets (stopped → running again, open ones till now, clipped to each period); admin also gets `link` and `dataLink` |
| GET | `/downtime/breakdowns.csv?plant` | same | the breakdowns behind it, with hours in each period |
| GET | `/public/downtime.csv?key=…&plant` · `/public/downtime-data.csv?key=…&plant` | no sign-in (the MIS key) | the summary and the breakdowns as CSV for Google Sheets |
| GET | `/whatsapp/health` | signed in | WhatsApp sending: set up or not, messages waiting, failed in the last 24 h, last sent |
| GET/POST | `/users` | admin, coordinator | list / add |
| PUT | `/users/:id` | admin, coordinator | edit, reset PIN, switch off |
| POST | `/departments`, PUT `/departments/:code` | admin, coordinator | department codes are fixed once made |
| POST | `/machine-types` | admin, coordinator | upsert by name with its standard parts |

Users see only their own plants, except admin, management, coordinator and purchase, who see both.

## Maintenance plans (Manu, 2 Dec 2026)

- One plan per machine, set by an admin from the machine list (**Edit**, which also renames the machine): a start date and every 1, 3, 6 or 12 months, or a custom number of days.
- Due date k is start + k × interval, always from the start; a month plan keeps its day, or the month's last day when shorter (31 Jan → 28 Feb → 31 Mar).
- The maintenance team marks each due date done with the actual date; the export fills ACTUAL DATE from that.
- "Missed" = a past due date not marked done, counting only dates from the day the plan was saved.
- **Delete** in the list retires the machine: out of the list, the plan and the export; its tickets and history stay, and it can be brought back.

## Purchase orders (Manu, 3 Dec 2026)

Replaces the Excel register "Manual PO 26-27 Kolkata". Admin only (`CAN.purchaseOrders`), no approval step. Code: `services/purchase.js`, sums `services/po-money.js`, printed page `services/po-pdf.js`, register import `services/po-import.js`.

- **Numbers** `PO/CDC-K/<n>/<fy>` (Panchla) and `PO/CDC-A/<n>/<fy>` (Ahmedabad) per plant and financial year (counter `po:PAN:26-27`); the import moves the counter up to the register's highest number. Ahmedabad's header, GSTIN 24AABCC2946B1Z8 and its one bill/ship address come from the Ahmedabad ERP's CompanyMaster / DeliveryAddresses (`config.PO_PLANTS.AHM`). In URLs the slashes are underscores: `/pos/PO_CDC-K_298_26-27`.
- **Sums** as the register's PO sheet: basic = Σ qty × rate; GST on basic − discount + packing + freight (discount, packing and freight are for the whole PO); CGST + SGST when the supplier is in the plant's state, else IGST; total rounded to the rupee.
- **Types** (`config.PO_TYPES`): Machine, Spare Part, Repairing Charge, Electronics (Electrical merged into it), Courier & Freight Charge, Chemical, Piping & Fittings, General Goods, Engineer Service Charge, Misc. Expenses. Spare Part and Electronics always go to stock; Chemical and General Goods only when the PO's "Add to stock" tick (`addToStock`, off by default) is on. Stock POs take parts from the parts list (`mt_items`, IT-0001…; a new name adds a part); machine optional (blank = for stock). Other POs need the machine on every line (bills are only taken for machines).
- **Currency**: `INR`, or `USD` for a supplier abroad (no GST, printed like the register's PO Format USD sheet: ZIP, "Packing & Forwarding Charges", "Freight Charges", "Other Reference", "USD … " in words). The import marks a register PO USD when its supplier has no state, PIN or GSTIN and it has no GST (only PO 202).
- **Status**: Open → Part billed → Closed. Closed when every line is billed in full (worked out from the lines, so a cancelled or changed bill opens it again; Manu, 3 Dec 2026), or by hand with a reason (can be reopened). A PO can be edited (not its number, plant or date) while closed is false and nothing on it is billed or received.
- **Register import** (`POST /pos/import`, preview then apply): Supplier Master + PO Data; a line with an Invoice No counts as billed. Re-runnable: POs made or changed here (`source: 'app'` or `touched`) are left alone, register ones are refreshed.
- **The printed page**: PO Format INR layout (logo, header, supplier, bill/ship to with the live-location links, 14-row item table, sums, amount in words, special instructions, empty signature box: signed by hand).

## Bills (Manu, 3 Dec 2026)

The admin uploads a supplier's bill (PDF, or photos of its pages: up to 10 files, 15 MB each, stored in R2 under `maintenance-bills/<plant>/`). Code: `services/bills.js` (flow), `services/bill-ai.js` (Claude). Model `MAINT_BILL_MODEL`, default `CLAUDE_MODEL_STRONG` (claude-opus-5-5), through `lib/claude.js`.

1. **Read** (`readBill`, structured output): supplier and GSTIN, CDC's GSTIN on the bill, bill no. and date, PO numbers printed, item lines (freight, packing, discount, round-off kept out of the lines), taxes, total, a machine named per line. Runs in the background after the upload (status `reading`); a reading still going after 10 minutes counts as interrupted.
2. **Supplier**: by GSTIN, else by name; otherwise the admin picks one or adds it from what was read.
3. **Match** (`matchLines`): each line against the supplier's pending PO lines in the plant (and POs printed on the bill), then the plant's machines; the model gives a confidence 0–100. For a PO line with no machine it may also name the machine.
4. **Decide** (`decideMatches`, no model): applied only at **95 or more and** when the checks agree: the PO line is one of the candidates and still has the quantity pending; the machine is in the plant. Otherwise the answer is kept as a suggestion (Use button). Flags: more than pending, rate above the PO's.
5. **Review** (`PUT /bills/:id`): every field and match can be corrected; warnings for a bill addressed to the other plant's GSTIN, the same bill no. from the supplier already submitted, totals that do not add up.
The reading and matching only save typing (Manu): on the review page the admin can change anything: supplier (changing it drops matches to the old supplier's POs, with a note), bill details, every line and its match, add and remove lines, charges and taxes. A bill that could not be read can be **entered by hand** (`POST /bills/:id/manual`); a submitted bill can be **reopened** to change it (`POST /bills/:id/reopen`: its quantities come off the POs until it is submitted again).

6. **Submit**: every line on a PO line or a machine (bills only for machines in the tool); a PO line with no machine needs one chosen unless its PO is a stock PO. Adds each line's qty to its PO line's billed qty (PO → Part billed / Billed) and the bill no. to its invoice numbers; duplicate bill no. from the same supplier refused. **Cancel** takes the quantities back off; **Discard** drops an unsubmitted upload.

## Stock (Manu, 3 Dec 2026)

Parts only: lines of Spare Part and Electronics POs, and of Chemical / General Goods POs with "Add to stock" ticked. Per plant. Code: `services/stock.js`; collections `mt_stock_moves` (signed qty) and `mt_grns`.

- **In with the bill** (Manu: a bill means the goods came): submitting a bill puts its lines on stock POs into stock as a goods receipt linked to the bill (`billId`; only what was not received already). Cancelling or reopening the bill takes them out again (refused while the parts are issued); such a receipt cannot be cancelled on its own.
- **In: goods receipt** (`POST /stock/receipts`, admin, for goods that come before their bill): against a stock PO, line by line, never more than still to come; makes `GR-PAN-0001`, puts the parts in stock (rate = the PO line's), raises the PO line's received qty. Cancelling a receipt is refused while its parts are issued.
- **Out: issue** (`POST /stock/issues`; admin, coordinator, plant head, engineer, stores), never more than in stock. With a ticket (optional, Manu 3 Dec 2026): the ticket's plant and machine, noted on its timeline (`parts`). Without one: `plant`, and a machine (`assetId`) or a `note` saying what it is for; `issuedTo` for who took it. "Back to stock" undoes it.
- **Opening count** (`POST /stock/opening`, admin): from 3 Dec 2026; a name not on the parts list adds a part. **Correction** (`POST /stock/adjust`, admin): + or − with a reason. A balance never goes below zero.
- **Incoming** (in the register): per part, what is still to come on open stock POs: each line's qty less what is received or billed (a bill means the goods came; register lines billed in Excel came before the tool).
- **Opening counts by Excel** (admin): `GET /stock/opening.xlsx?plant` lists the parts with nothing in or out yet at the plant with an empty Count column; `POST /stock/opening/import` previews or saves it (parts that already have stock are skipped; a row with a name and no code adds a new part).
- **Register** (`GET /stock`, `GET /stock.xlsx`): per part for the period: opening (balance before it, plus opening counts in it), in, out, adjust, closing. **Ledger** (`GET /stock/items/:code?plant`): every move with the balance after it.
- Permissions: `viewStock` (admin, management, coordinator, plant head, engineer, stores), `issueStock`, `manageStock` (admin).

## The register sheet

`GET /sheet` gives every register machine (with its asset ID) plus every ERP machine not yet in the register (no ID; department and type guessed; old Tangra machines and "Outsource" with Load = N). On upload:

- a row **with** an asset ID updates that machine; a blank cell leaves the field as it is;
- a row **without** an asset ID and with Load = Y adds a machine; IDs are given in row order;
- a new row with the same plant and name as a register machine is refused (so uploading the same sheet twice does not add machines twice);
- management may change criticality only;
- apply is refused while any row has an error, and nothing is saved.

## Mongo collections (database `MAINT_DB_NAME`)

Purchase orders add `mt_suppliers`, `mt_items` (parts list), `mt_pos`, `mt_bills`, `mt_stock_moves` and `mt_grns`.


`mt_machines`, `mt_departments`, `mt_machine_types`, `mt_users`, `mt_counters` (asset ID and ticket sequences), `mt_audit` (every change, with field-by-field before/after), `mt_tickets`, `mt_wa_outbox` (the WhatsApp messages: new and closed tickets to the groups, assignments to engineers, and whether each went out).

## Running it locally

```
npm run maintenance:create-user -- --name "Your Name" --mobile 98XXXXXXXX --pin 1234 --role admin
MAINT_DB_NAME=cdc-maintenance-dev PORT=3091 node scripts/maintenance-dev-server.js
```

`scripts/maintenance-dev-server.js` serves only this module (no WhatsApp monitor or supplier-portal jobs, so no tickets arrive from WhatsApp; open them from the screens). Set `MAINT_DB_NAME=cdc-maintenance-dev` for both commands so testing never touches the real register. Tests: `npm run test:maintenance`.
