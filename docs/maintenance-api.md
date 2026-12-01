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

## Tickets from a QR scan (Manu, 1 Dec 2026)

1. Scanning a machine's QR opens the scan card (`?m=PAN-PRT-001`), which needs **no sign-in**. It shows the machine and any open ticket, and two buttons: **Machine stopped** and **Running, but a problem**.
2. A button opens WhatsApp (`https://wa.me/?text=…`) with the report typed:
   ```
   🔴 BREAKDOWN · PAN-PRT-001
   Heidelberg CD102 (Printing, Panchla)
   Problem: 
   ```
   WhatsApp cannot open a particular group with text in it, so the person picks the CDC Maintenance group from WhatsApp's list, writes the problem and sends.
3. The WhatsApp monitor stores the group's messages; `services/wa-ingest.js` reads them every minute (`jobs.js`), and also fetches the maintenance group itself every minute so a report does not wait for the monitor's 5-minute round. Nothing is ever posted to WhatsApp.
   - A message whose line carries a machine ID with BREAKDOWN / ISSUE (or 🔴 / 🟡) is a report. It opens a ticket, or, if the machine already has an open ticket, is added to it (an Issue reported again as stopped becomes a Breakdown).
   - A reply to a ticket's message (photo, voice note, text) is added to that ticket.
   - Anything else is left to the monitor's own alerts. The coordinator can open a ticket from the screens for those.
   - The reporter is matched to a module user by their WhatsApp number; otherwise their WhatsApp name and number are kept.
4. Open tickets set the machine status: a **Breakdown** makes it **Down** (the downtime clock runs from the report), an **Issue** makes it **Running with issue**. Closing the last open ticket puts it back to Running.
5. The coordinator gives the ticket to an engineer; the engineer starts it and closes it with what was done and, for a breakdown, when the machine ran again (downtime = running again − stopped).

Ticket numbers are `TK-PAN-0001`, per plant. Statuses: Open → Assigned → In progress → Closed (or Cancelled).

Groups are set by `MAINT_WA_GROUPS` (`PAN=<group id>;AHM=<group id>`; default the CDC Maintenance group for Panchla). It only works on a server where the WhatsApp monitor runs (`WHATSAPP_MONITOR_ENABLED=true`), and only while its Maytapi session is healthy: `GET /whatsapp/health` shows when the group was last read, and the tickets screen shows it.

## Endpoints

Every response is JSON; errors are `{ "error": "message", "code": "CODE" }`.

| Method | Path | Who | What |
|---|---|---|---|
| POST | `/auth/login` | anyone | `{ mobile, pin }` → `{ token, expiresAt, user }` |
| GET | `/qr/:assetId.svg` | anyone | QR code SVG for a label |
| GET | `/session` | signed in | user and permissions |
| POST | `/me/pin` | signed in | `{ currentPin, newPin }` → fresh token |
| POST | `/me/language` | signed in | `{ language: en \| hi \| bn \| gu }` |
| GET | `/lookups` | signed in | plants, departments, machine types, roles, statuses, kinds |
| GET | `/machines` | signed in | `?plant&department&status&criticality(A\|B\|C\|none)&kind&search&includeRetired` → `{ machines, summary }` |
| POST | `/machines` | admin, coordinator | add; the asset ID is given by the server |
| GET | `/machines/:assetId` | signed in | `{ machine, history, canEdit, canRate }` |
| PUT | `/machines/:assetId` | admin, coordinator | edit (plant and asset ID cannot change) |
| POST | `/machines/:assetId/status` | not stores/purchase | `{ status: Running \| Idle }` |
| POST | `/machines/:assetId/criticality` | admin, management | `{ criticality: A \| B \| C \| null }` |
| POST | `/machines/:assetId/retire` | admin, coordinator | `{ reason }` |
| POST | `/machines/:assetId/restore` | admin, coordinator | |
| GET | `/labels?ids=A,B,…` | signed in | machines for the label sheet |
| GET | `/erp/machines?plant=PAN` | admin, coordinator | ERP machine master with `usedBy` asset IDs |
| GET | `/sheet` | admin, coordinator | register + unloaded ERP machines as `.xlsx` |
| POST | `/sheet` | admin, coordinator, management | `{ fileBase64, apply }`: preview, then apply the same file |
| GET | `/public/machines/:assetId` | anyone | scan card: machine, open ticket, WhatsApp report texts per type and language |
| GET | `/tickets` | signed in | `?view=open\|closed\|all&plant&type&assetId&mine&search` → `{ tickets, summary }` |
| POST | `/tickets` | admin, coordinator, plant head, engineer | `{ assetId, type, problem }`; adds to the machine's open ticket if it has one |
| GET | `/tickets/:ticketNo` | signed in | `{ ticket (with timeline), machine, canManage, canWork }` |
| POST | `/tickets/:ticketNo/assign` | admin, coordinator, plant head | `{ userId }` |
| POST | `/tickets/:ticketNo/start` | + engineer | |
| POST | `/tickets/:ticketNo/close` | + engineer | `{ note, runningAt? }` |
| POST | `/tickets/:ticketNo/cancel` | admin, coordinator, plant head | `{ reason }` |
| POST | `/tickets/:ticketNo/note` | + engineer | `{ text }` |
| POST | `/tickets/:ticketNo/type` | admin, coordinator, plant head | `{ type: Breakdown \| Issue }` |
| GET | `/assignees?plant=PAN` | admin, coordinator, plant head | people a ticket can be given to |
| GET | `/whatsapp/health` | signed in | when each maintenance group was last read, and whether it worked |
| GET/POST | `/users` | admin, coordinator | list / add |
| PUT | `/users/:id` | admin, coordinator | edit, reset PIN, switch off |
| POST | `/departments`, PUT `/departments/:code` | admin, coordinator | department codes are fixed once made |
| POST | `/machine-types` | admin, coordinator | upsert by name with its standard parts |

Users see only their own plants, except admin, management, coordinator and purchase, who see both.

## The register sheet

`GET /sheet` gives every register machine (with its asset ID) plus every ERP machine not yet in the register (no ID; department and type guessed; old Tangra machines and "Outsource" with Load = N). On upload:

- a row **with** an asset ID updates that machine; a blank cell leaves the field as it is;
- a row **without** an asset ID and with Load = Y adds a machine; IDs are given in row order;
- a new row with the same plant and name as a register machine is refused (so uploading the same sheet twice does not add machines twice);
- management may change criticality only;
- apply is refused while any row has an error, and nothing is saved.

## Mongo collections (database `MAINT_DB_NAME`)

`mt_machines`, `mt_departments`, `mt_machine_types`, `mt_users`, `mt_counters` (asset ID and ticket sequences, and the WhatsApp read cursor), `mt_audit` (every change, with field-by-field before/after), `mt_tickets`, `mt_wa_seen` (WhatsApp messages already looked at, kept 90 days).

## Running it locally

```
npm run maintenance:create-user -- --name "Your Name" --mobile 98XXXXXXXX --pin 1234 --role admin
MAINT_DB_NAME=cdc-maintenance-dev PORT=3091 node scripts/maintenance-dev-server.js
```

`scripts/maintenance-dev-server.js` serves only this module (no WhatsApp monitor or supplier-portal jobs, so no tickets arrive from WhatsApp; open them from the screens). Set `MAINT_DB_NAME=cdc-maintenance-dev` for both commands so testing never touches the real register. Tests: `npm run test:maintenance`.
