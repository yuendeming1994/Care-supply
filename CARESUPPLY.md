# CareSupply Architecture

## System boundary

```mermaid
flowchart LR
  A["Nurse web app"] -->|load and save| B["Apps Script backend"]
  B -->|validated reads/writes| C["Google Sheets"]
  C -->|items, cycles, history| B
  B -->|confirmed state| A
```

Google Sheets is the source of truth. The browser never directly edits the workbook and never declares a request saved before the backend returns the confirmed state.

## Responsibilities

| Layer | Owns |
| --- | --- |
| `Index.html` | Semantic page structure and reusable row templates |
| `Stylesheet.html` | Responsive desktop/mobile layout and visual states |
| `JavaScript.html` | Screen state, dynamic non-listed rows, validation feedback, and backend calls |
| `Code.gs` | Authorization boundary, sheet validation, cycle selection, concurrency lock, quantity validation, upserts, and confirmed response |
| Google Sheets | Locations, regular item master, announcements, timetable, current requests, and prior cycles |

## Sheet contract

### CS Locations

| Column | Type | Rule |
| --- | --- | --- |
| Site Code | Text | Stable short code, for example `CH` |
| Site Name | Text | User-facing site name |
| Unit Code | Text | Stable code within the site |
| Unit Name | Text | User-facing unit/floor name |
| Active | Boolean | `TRUE` exposes the location |
| Sort Order | Number | Lower values display first |

The active `(Site Code, Unit Code)` pair must be unique.

### CS Items

| Column | Type | Rule |
| --- | --- | --- |
| Item ID | Text | Stable identifier used across cycles |
| Product | Text | User-facing description |
| Request Unit | Text | `box`, `case`, `each`, etc. |
| Site Code | Text | A site code or `ALL` |
| Active | Boolean | `TRUE` exposes the item |
| Sort Order | Number | Lower values display first |

When the same Item ID exists in an `ALL` row and a site row, the site row overrides the `ALL` row.

### CS Cycles

| Column | Type | Rule |
| --- | --- | --- |
| Cycle ID | Text | Stable identifier shared by requests/history |
| Site Code | Text | A site code or `ALL` |
| Open Date | Date/time | First moment editing is permitted |
| Request Deadline | Date/time | First moment editing is rejected |
| Supply Date | Date/time | Informational fulfillment date |

Dates must be actual Sheets date/time values. `Open Date < Request Deadline <= Supply Date`.

### CS Announcements

| Column | Type | Rule |
| --- | --- | --- |
| Site Code | Text | A site code or `ALL` |
| Message | Text | Plain text only |
| Active | Boolean | Only active rows are considered |
| Updated At | Date/time | Newest applicable row wins |

A site-specific row has priority over `ALL`.

### CS Requests

| Column | Type | Purpose |
| --- | --- | --- |
| Cycle ID | Text | Joins a row to its request cycle |
| Site Code | Text | Site identity |
| Unit Code | Text | Floor/unit identity |
| Item ID | Text | Master Item ID or generated `CUSTOM-*` ID |
| Item Type | Text | `REGULAR` or `NON_LISTED` |
| Product | Text | Saved description at the time of update |
| Request Unit | Text | Saved unit of measure |
| Quantity | Whole number | Current requested quantity for this cycle |
| Requester Name | Text | Last staff member who saved this row |
| Updated At | Date/time | Server-side save timestamp |
| Location Key | Text | Display key used by the consolidation pivot |

The logical unique key is `(Cycle ID, Site Code, Unit Code, Item ID)`.

## Cycle state

```mermaid
stateDiagram-v2
  [*] --> UPCOMING
  UPCOMING --> OPEN: Open Date reached
  OPEN --> FINALIZED: Deadline reached
  FINALIZED --> OPEN: Next cycle Open Date reached
```

The backend chooses the latest applicable cycle whose Open Date has been reached. If none has opened, it shows the earliest future cycle as `UPCOMING`.

Prior-cycle quantities are not physically moved. Each cycle has its own rows, so opening a new cycle produces a clean zero state while completed cycle rows remain available as history. This is the normalized equivalent of archive-and-reset and avoids destructive copying.

## Save invariant

1. Client submits every regular item, including explicit zero quantities.
2. Backend acquires a script lock so two staff saves cannot rewrite the same request concurrently.
3. Backend reloads the authoritative cycle and rejects stale or finalized submissions.
4. Backend verifies the complete active item set, whole-number quantities, location, and custom-item ownership.
5. Backend performs one sheet-range write and flushes it.
6. Backend reloads the request page from Sheets and returns the confirmed state.
7. Only then does the client replace `Current`, requester, timestamp, and success status.

If any step fails, the client keeps the previous `Current` values and shows an error.

## Request history

- The UI reads the latest two earlier cycles applicable to the selected site.
- History is read-only and shows what the unit requested.
- It is not an inventory issue/receipt transaction record.
- A missing prior row is displayed as `0`.

## Consolidation

`CS Consolidated!A1` contains a `QUERY(... pivot ...)` formula over `CS Requests`. It produces one row per cycle/item and one quantity column per location key.

This keeps operational writes in a stable long-form table while presenting Purchasing with a cross-site view. Do not write request data directly into the pivot output.

## Maintenance rules

- Do not rename app-owned tabs or headers without updating `CONFIG` in `Code.gs`.
- Do not reuse an Item ID for a different product.
- Use a new Cycle ID for every request window.
- Disable records with `Active = FALSE`; do not delete rows that may be referenced historically.
- Keep web-app access staff-only.
- Keep patient/resident information outside this system.
- Test configuration changes against a test site/unit before operational use.
