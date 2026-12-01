# CDC Maintenance Module API

Phase 1 of the maintenance module (plan: "CDC Maintenance Module — Complete Plan", 30 Nov 2026): the **machine register**. Tickets, spares, POs and costs build on it in later phases.

Code: `src/maintenance/`. Mounted at `/api/maintenance` in `src/server.js`. Screens: the `Maintenance Module` folder (static HTML/JS).

## Decisions behind it (Manu, 1 Dec 2026: "go with your defaults")

- **Own users.** Mobile number + 4-digit PIN, kept in the module (operators mostly have no ERP login). Admin and coordinator add users; only an admin can make an admin or management user. Five wrong PINs lock sign-in for 15 minutes. Sessions last 30 days (`MAINT_SESSION_DAYS`); changing a PIN or switching a user off ends their other sessions.
- **Plants.** `PAN` = Panchla, on the Kolkata ERP database (which also holds the old Tangra machines); `AHM` = Ahmedabad.
- **Asset IDs.** `PLANT-DEPT-NNN` (`PAN-PRT-001`), numbered per plant and department. Never change and never reused: they are printed on the QR labels. A machine that moves department keeps its ID; one that leaves is retired, not deleted.
- **ERP link.** Optional, and several register machines may share one ERP machine (the ERP has buckets such as "Lamination Panchla" and "Manual Op"). Utilities and forklifts have no ERP machine. The module reads `MachineMaster` and never writes to the ERP.
- **Status.** Running / Running with issue / Down / Under planned maintenance / Idle. Only Running ↔ Idle is set by hand; the other three will come from tickets (phase 2).
- **Criticality** A/B/C is set by admin and management only (plan: rated by Manu).
- **Sub-assemblies** come from the machine type's standard list and can be edited per machine. Each part keeps a stable code (`SA3`) when renamed; removed parts are switched off, not dropped, so tickets that point at them still read.
- **QR codes** encode `MAINT_QR_BASE_URL/<asset ID>` (default `https://cdcapi.onrender.com/m/PAN-PRT-001`). The backend's `/m/:assetId` forwards to `MAINT_APP_URL/?m=<asset ID>`, so the screens can move without reprinting labels. **Decide this URL before printing the first labels.**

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

`mt_machines`, `mt_departments`, `mt_machine_types`, `mt_users`, `mt_counters` (asset ID sequences), `mt_audit` (every change, with field-by-field before/after).

## Running it locally

```
npm run maintenance:create-user -- --name "Your Name" --mobile 98XXXXXXXX --pin 1234 --role admin
MAINT_DB_NAME=cdc-maintenance-dev PORT=3091 node scripts/maintenance-dev-server.js
```

`scripts/maintenance-dev-server.js` serves only this module (no WhatsApp monitor or supplier-portal jobs). Set `MAINT_DB_NAME=cdc-maintenance-dev` for both commands so testing never touches the real register. Tests: `npm run test:maintenance`.
