# CareSupply Medical Request App

This package turns the supplied Google workbook into the backend for a nurse-facing medical request web app.

Spreadsheet already configured in `Code.gs`:

`https://docs.google.com/spreadsheets/d/1oZ_0yKyyqBsUt43vCp1z2HIv-eDV6RD1dAVYfqZkSsw/edit`

## What it does

- Nurses select a site and unit before opening the request.
- Regular items come from `CS Items` in Google Sheets.
- Announcements and request-cycle dates come from Google Sheets.
- Staff can update quantities repeatedly while the cycle is `OPEN`.
- At the deadline, the backend rejects further edits and the app becomes read-only.
- A new open date automatically starts the next cycle without deleting prior records.
- The latest two prior cycles appear as request history.
- Non-listed items can be added dynamically.
- `Current` quantities and the success message change only after Google Sheets confirms the save.
- `CS Consolidated` automatically pivots requests across site/unit columns.

## Why the CSS and JavaScript files end in `.html`

Google Apps Script does not allow standalone `.css` or `.js` files in its editor. `Stylesheet.html` contains normal CSS inside `<style>`, and `JavaScript.html` contains normal JavaScript inside `<script>`. No build tool is required.

## Files

| File | Purpose |
| --- | --- |
| `Code.gs` | Google Sheets backend, validation, cycle logic, and initial setup |
| `Index.html` | App page structure |
| `Stylesheet.html` | Responsive desktop/mobile styling |
| `JavaScript.html` | Browser behavior and save workflow |
| `README.md` | Setup instructions |
| `CARESUPPLY.md` | Architecture and sheet schema |

Only the first four files are copied into Google Apps Script.

## Install it in the workbook

1. Open the Google Sheet linked above.
2. Select **Extensions → Apps Script**.
3. Open the existing `Code.gs`, delete its default content, and paste in this package's `Code.gs`.
4. Select **+ → HTML** and create these three files with the exact names below:
   - `Index`
   - `Stylesheet`
   - `JavaScript`
5. Paste the matching file content into each Apps Script file.
6. Save the project.
7. In the function list at the top, select `setupCareSupply`.
8. Select **Run** once and approve access to the workbook.

`setupCareSupply` is safe to rerun. It creates only tabs whose names begin with `CS `. It does not overwrite a non-empty tab with conflicting headers.

## Configure the spreadsheet

After setup, enter configuration data in these four tabs. Do not rename the headers.

### CS Locations

One row per site/unit combination:

| Site Code | Site Name | Unit Code | Unit Name | Active | Sort Order |
| --- | --- | --- | --- | --- | ---: |
| CH | Crescent Heights | 2F | 2nd Floor | TRUE | 10 |
| CH | Crescent Heights | 3F | 3rd Floor | TRUE | 20 |
| GV | Greenview | 2F | 2nd Floor | TRUE | 30 |
| HP | Highland Park | HOSPICE | Hospice | TRUE | 40 |

Replace the example units with the real units used by staff.

### CS Items

One row per regular medical item:

| Item ID | Product | Request Unit | Site Code | Active | Sort Order |
| --- | --- | --- | --- | --- | ---: |
| MED-001 | Nitrile examination gloves - Medium | box | ALL | TRUE | 10 |
| MED-002 | Disposable underpads | case | ALL | TRUE | 20 |
| CH-001 | Site-specific wound dressing | box | CH | TRUE | 30 |

Use `ALL` when an item applies to every site. A site-specific row with the same Item ID overrides its `ALL` row.

### CS Cycles

Use real Google Sheets date/time cells, not text that only looks like a date.

| Cycle ID | Site Code | Open Date | Request Deadline | Supply Date |
| --- | --- | --- | --- | --- |
| 2026-09-A | ALL | 2026-09-01 08:00 | 2026-09-04 12:00 | 2026-09-08 09:00 |
| 2026-09-B | ALL | 2026-09-15 08:00 | 2026-09-18 12:00 | 2026-09-22 09:00 |

The cycle status is calculated by the backend:

- Before Open Date: `UPCOMING`
- From Open Date until Request Deadline: `OPEN`
- From Request Deadline until the next Open Date: `FINALIZED`

Supply Date is informational and never reopens a request.

### CS Announcements

Announcements are optional:

| Site Code | Message | Active | Updated At |
| --- | --- | --- | --- |
| ALL | Please submit before the posted deadline. | TRUE | 2026-09-01 08:00 |
| CH | CH-specific notice. | TRUE | 2026-09-01 09:00 |

A site-specific active announcement takes priority over `ALL`.

### App-owned output tabs

- `CS Requests` is the normalized source of saved quantities. Do not add formulas or change its headers.
- `CS Consolidated` contains a formula-generated cross-site/unit consolidation. Filter it by Cycle ID when preparing a purchase.

## Deploy the nurse web app

1. In Apps Script, select **Deploy → New deployment**.
2. Select **Web app**.
3. Set **Execute as** to **Me**.
4. Restrict **Who has access** to your Wing Kei/Google Workspace organization or another authenticated staff-only option.
5. Select **Deploy** and open the generated `/exec` URL.
6. Test one request with a test unit before sharing the URL with nurses.

Do not deploy this app as a public anonymous web app. Nurses do not need direct edit access to the spreadsheet when the web app executes as its owner.

## Updating it later

- Changes to items, locations, announcements, or cycle dates appear from the sheet without a code deployment.
- Code changes require **Deploy → Manage deployments → Edit → New version → Deploy**.
- Keep the exact header names. The backend stops with an explicit error if a required tab or header is missing.

## Privacy boundary

This app is for supply quantities, not resident clinical records. Do not enter resident names, diagnoses, room-specific medical details, or other patient information into item names or announcements.

## Important integration choice

This version writes to new normalized `CS Requests` rows and generates `CS Consolidated`; it does not write into arbitrary cells of an existing formatted consolidation tab. Direct cell mapping would depend on that tab's exact headers, merged cells, and ranges. Keeping the app data normalized prevents fragile hard-coded cell addresses and supports a later SQL/database migration.

See `CARESUPPLY.md` for the full data contract and maintenance rules.
