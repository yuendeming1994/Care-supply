/**
 * CareSupply Google Apps Script backend.
 * The spreadsheet is authoritative for locations, items, cycles, announcements,
 * current quantities, and prior-cycle history.
 */

const CONFIG = Object.freeze({
  SPREADSHEET_ID: '1oZ_0yKyyqBsUt43vCp1z2HIv-eDV6RD1dAVYfqZkSsw',
  MAX_QUANTITY: 100000,
  MAX_CUSTOM_ITEMS: 50,
  LOCK_TIMEOUT_MS: 30000,
  SHEETS: Object.freeze({
    LOCATIONS: 'CS Locations',
    ITEMS: 'CS Items',
    CYCLES: 'CS Cycles',
    ANNOUNCEMENTS: 'CS Announcements',
    REQUESTS: 'CS Requests',
    CONSOLIDATED: 'CS Consolidated',
  }),
  HEADERS: Object.freeze({
    LOCATIONS: Object.freeze([
      'Site Code',
      'Site Name',
      'Unit Code',
      'Unit Name',
      'Active',
      'Sort Order',
    ]),
    ITEMS: Object.freeze([
      'Item ID',
      'Product',
      'Request Unit',
      'Site Code',
      'Active',
      'Sort Order',
    ]),
    CYCLES: Object.freeze([
      'Cycle ID',
      'Site Code',
      'Open Date',
      'Request Deadline',
      'Supply Date',
    ]),
    ANNOUNCEMENTS: Object.freeze([
      'Site Code',
      'Message',
      'Active',
      'Updated At',
    ]),
    REQUESTS: Object.freeze([
      'Cycle ID',
      'Site Code',
      'Unit Code',
      'Item ID',
      'Item Type',
      'Product',
      'Request Unit',
      'Quantity',
      'Requester Name',
      'Updated At',
      'Location Key',
    ]),
  }),
});

function doGet() {
  return HtmlService.createTemplateFromFile('Index')
    .evaluate()
    .setTitle('CareSupply Medical Requests')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1, viewport-fit=cover')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.DEFAULT);
}

function include(filename) {
  return HtmlService.createHtmlOutputFromFile(filename).getContent();
}

/**
 * Run once from the Apps Script editor. It creates only app-owned CS sheets,
 * validates existing headers, and never overwrites a non-empty conflicting tab.
 */
function setupCareSupply() {
  const spreadsheet = getSpreadsheet_();

  ensureDataSheet_(spreadsheet, 'LOCATIONS');
  ensureDataSheet_(spreadsheet, 'ITEMS');
  ensureDataSheet_(spreadsheet, 'CYCLES');
  ensureDataSheet_(spreadsheet, 'ANNOUNCEMENTS');
  ensureDataSheet_(spreadsheet, 'REQUESTS');
  ensureConsolidatedSheet_(spreadsheet);

  return {
    ok: true,
    message: 'CareSupply sheets are ready. Add locations, items, cycles, and optional announcements before deployment.',
    sheets: Object.values(CONFIG.SHEETS),
  };
}

function getBootstrap() {
  const spreadsheet = getSpreadsheet_();
  const records = readRecords_(spreadsheet, 'LOCATIONS')
    .filter((record) => isActive_(record['Active']))
    .map((record) => ({
      siteCode: requiredCell_(record, 'Site Code', 'CS Locations'),
      siteName: requiredCell_(record, 'Site Name', 'CS Locations'),
      unitCode: requiredCell_(record, 'Unit Code', 'CS Locations'),
      unitName: requiredCell_(record, 'Unit Name', 'CS Locations'),
      sortOrder: asSortOrder_(record['Sort Order']),
    }))
    .sort(compareLocation_);

  const sitesByCode = new Map();
  records.forEach((location) => {
    const existing = sitesByCode.get(location.siteCode);
    if (!existing) {
      sitesByCode.set(location.siteCode, {
        siteCode: location.siteCode,
        siteName: location.siteName,
        sortOrder: location.sortOrder,
        units: [],
      });
    }

    const site = sitesByCode.get(location.siteCode);
    if (site.units.some((unit) => unit.unitCode === location.unitCode)) {
      throw new Error(`Duplicate active location: ${location.siteCode} / ${location.unitCode}.`);
    }
    site.units.push({
      unitCode: location.unitCode,
      unitName: location.unitName,
      sortOrder: location.sortOrder,
    });
  });

  const sites = Array.from(sitesByCode.values())
    .sort((left, right) => left.sortOrder - right.sortOrder || left.siteName.localeCompare(right.siteName))
    .map((site) => ({
      siteCode: site.siteCode,
      siteName: site.siteName,
      units: site.units
        .sort((left, right) => left.sortOrder - right.sortOrder || left.unitName.localeCompare(right.unitName))
        .map(({ unitCode, unitName }) => ({ unitCode, unitName })),
    }));

  return {
    sites,
    userEmail: getActiveUserEmail_(),
    timeZone: spreadsheet.getSpreadsheetTimeZone(),
  };
}

function getRequestPage(selection) {
  const siteCode = requirePlainText_(selection && selection.siteCode, 'Site');
  const unitCode = requirePlainText_(selection && selection.unitCode, 'Unit');
  const spreadsheet = getSpreadsheet_();

  assertActiveLocation_(spreadsheet, siteCode, unitCode);
  return buildRequestPage_(spreadsheet, siteCode, unitCode, new Date());
}

function saveRequest(payload) {
  const siteCode = requirePlainText_(payload && payload.siteCode, 'Site');
  const unitCode = requirePlainText_(payload && payload.unitCode, 'Unit');
  const requestedCycleId = requirePlainText_(payload && payload.cycleId, 'Cycle');
  const requesterName = requirePlainText_(payload && payload.requesterName, 'Requester name', 100);
  const regularInput = Array.isArray(payload && payload.regularItems) ? payload.regularItems : null;
  const customInput = Array.isArray(payload && payload.customItems) ? payload.customItems : [];

  if (!regularInput) {
    throw new Error('Regular item quantities are missing. Reload the page and try again.');
  }
  if (customInput.length > CONFIG.MAX_CUSTOM_ITEMS) {
    throw new Error(`A maximum of ${CONFIG.MAX_CUSTOM_ITEMS} non-listed items can be submitted at once.`);
  }

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(CONFIG.LOCK_TIMEOUT_MS)) {
    throw new Error('Another request is being saved. Wait a few seconds and try again.');
  }

  try {
    const spreadsheet = getSpreadsheet_();
    const now = new Date();
    assertActiveLocation_(spreadsheet, siteCode, unitCode);

    const cycles = getApplicableCycles_(spreadsheet, siteCode);
    const cycle = selectCurrentCycle_(cycles, now);
    if (cycle.cycleId !== requestedCycleId) {
      throw new Error('The request cycle changed while this page was open. Reload before submitting.');
    }
    if (getCycleStatus_(cycle, now) !== 'OPEN') {
      throw new Error('This request cycle is finalized. No further changes are allowed.');
    }

    const availableItems = getApplicableItems_(spreadsheet, siteCode);
    const itemsById = new Map(availableItems.map((item) => [item.itemId, item]));
    const seenItemIds = new Set();
    const regularItems = regularInput.map((entry) => {
      const itemId = requirePlainText_(entry && entry.itemId, 'Item ID', 100);
      if (seenItemIds.has(itemId)) {
        throw new Error(`Duplicate item in submission: ${itemId}.`);
      }
      seenItemIds.add(itemId);

      const item = itemsById.get(itemId);
      if (!item) {
        throw new Error(`Item ${itemId} is no longer active for ${siteCode}. Reload the page.`);
      }
      return {
        itemId,
        product: item.product,
        requestUnit: item.requestUnit,
        quantity: requireQuantity_(entry.quantity, `Quantity for ${item.product}`),
      };
    });

    if (regularItems.length !== availableItems.length) {
      throw new Error('The item list changed while this page was open. Reload before submitting.');
    }

    const requestTable = readTable_(spreadsheet, 'REQUESTS');
    const existingCustomIds = new Set(
      requestTable.rows
        .filter((row) =>
          stringCell_(row[0]) === cycle.cycleId
          && stringCell_(row[1]) === siteCode
          && stringCell_(row[2]) === unitCode
          && stringCell_(row[4]) === 'NON_LISTED')
        .map((row) => stringCell_(row[3])),
    );

    const seenCustomIds = new Set();
    const customItems = customInput.map((entry) => {
      const existingId = stringCell_(entry && entry.itemId);
      if (existingId && (!existingId.startsWith('CUSTOM-') || !existingCustomIds.has(existingId))) {
        throw new Error('A non-listed item is stale or invalid. Reload the page and try again.');
      }
      if (existingId && seenCustomIds.has(existingId)) {
        throw new Error('The same non-listed item was submitted twice.');
      }
      if (existingId) seenCustomIds.add(existingId);

      return {
        itemId: existingId || `CUSTOM-${Utilities.getUuid()}`,
        product: requirePlainText_(entry && entry.product, 'Non-listed item name', 160),
        requestUnit: requirePlainText_(entry && entry.requestUnit, 'Non-listed item unit', 60),
        quantity: requireQuantity_(entry && entry.quantity, 'Non-listed item quantity', true),
      };
    });

    const updatedRows = upsertRequestRows_({
      table: requestTable,
      cycleId: cycle.cycleId,
      siteCode,
      unitCode,
      requesterName,
      updatedAt: now,
      regularItems,
      customItems,
    });

    if (updatedRows.length === 0) {
      throw new Error('No request rows were prepared for saving.');
    }

    requestTable.sheet
      .getRange(2, 1, updatedRows.length, requestTable.headers.length)
      .setValues(updatedRows);
    SpreadsheetApp.flush();

    return {
      ok: true,
      message: 'Request saved successfully.',
      page: buildRequestPage_(spreadsheet, siteCode, unitCode, new Date()),
    };
  } finally {
    lock.releaseLock();
  }
}

function buildRequestPage_(spreadsheet, siteCode, unitCode, now) {
  const timeZone = spreadsheet.getSpreadsheetTimeZone();
  const cycles = getApplicableCycles_(spreadsheet, siteCode);
  const cycle = selectCurrentCycle_(cycles, now);
  const status = getCycleStatus_(cycle, now);
  const items = getApplicableItems_(spreadsheet, siteCode);
  const requestRecords = readRecords_(spreadsheet, 'REQUESTS');
  const currentRecords = requestRecords.filter((record) =>
    stringCell_(record['Cycle ID']) === cycle.cycleId
    && stringCell_(record['Site Code']) === siteCode
    && stringCell_(record['Unit Code']) === unitCode);

  const currentRegular = new Map(
    currentRecords
      .filter((record) => stringCell_(record['Item Type']) === 'REGULAR')
      .map((record) => [stringCell_(record['Item ID']), Number(record['Quantity']) || 0]),
  );

  const priorCycles = cycles
    .filter((candidate) => candidate.openDate.getTime() < cycle.openDate.getTime())
    .sort((left, right) => right.openDate.getTime() - left.openDate.getTime())
    .slice(0, 2);

  const priorQuantities = priorCycles.map((priorCycle) => {
    const quantities = new Map();
    requestRecords
      .filter((record) =>
        stringCell_(record['Cycle ID']) === priorCycle.cycleId
        && stringCell_(record['Site Code']) === siteCode
        && stringCell_(record['Unit Code']) === unitCode
        && stringCell_(record['Item Type']) === 'REGULAR')
      .forEach((record) => quantities.set(stringCell_(record['Item ID']), Number(record['Quantity']) || 0));
    return quantities;
  });

  const latestUpdate = currentRecords
    .filter((record) => record['Updated At'] instanceof Date)
    .sort((left, right) => right['Updated At'].getTime() - left['Updated At'].getTime())[0];

  return {
    siteCode,
    unitCode,
    announcement: getAnnouncement_(spreadsheet, siteCode),
    cycle: {
      cycleId: cycle.cycleId,
      status,
      openDate: formatDateTime_(cycle.openDate, timeZone),
      requestDeadline: formatDateTime_(cycle.requestDeadline, timeZone),
      supplyDate: formatDateOnly_(cycle.supplyDate, timeZone),
      nextOpenDate: getNextOpenDate_(cycles, cycle, timeZone),
    },
    requester: latestUpdate ? stringCell_(latestUpdate['Requester Name']) : '',
    updatedAt: latestUpdate ? formatDateTime_(latestUpdate['Updated At'], timeZone) : '',
    regularItems: items.map((item) => ({
      itemId: item.itemId,
      product: item.product,
      requestUnit: item.requestUnit,
      quantity: currentRegular.get(item.itemId) || 0,
      currentQuantity: currentRegular.get(item.itemId) || 0,
      history: priorCycles.map((priorCycle, index) => ({
        cycleId: priorCycle.cycleId,
        date: formatDateOnly_(priorCycle.requestDeadline, timeZone),
        quantity: priorQuantities[index].get(item.itemId) || 0,
      })),
    })),
    customItems: currentRecords
      .filter((record) => stringCell_(record['Item Type']) === 'NON_LISTED')
      .map((record) => ({
        itemId: stringCell_(record['Item ID']),
        product: stringCell_(record['Product']),
        requestUnit: stringCell_(record['Request Unit']),
        quantity: Number(record['Quantity']) || 0,
      })),
  };
}

function getApplicableItems_(spreadsheet, siteCode) {
  const applicable = readRecords_(spreadsheet, 'ITEMS')
    .filter((record) => {
      const configuredSite = stringCell_(record['Site Code']).toUpperCase();
      return isActive_(record['Active']) && (configuredSite === 'ALL' || configuredSite === siteCode.toUpperCase());
    });

  const itemsById = new Map();
  applicable
    .sort((left, right) => {
      const leftExact = stringCell_(left['Site Code']).toUpperCase() === siteCode.toUpperCase() ? 1 : 0;
      const rightExact = stringCell_(right['Site Code']).toUpperCase() === siteCode.toUpperCase() ? 1 : 0;
      return leftExact - rightExact;
    })
    .forEach((record) => {
      const itemId = requiredCell_(record, 'Item ID', 'CS Items');
      itemsById.set(itemId, {
        itemId,
        product: requiredCell_(record, 'Product', 'CS Items'),
        requestUnit: requiredCell_(record, 'Request Unit', 'CS Items'),
        sortOrder: asSortOrder_(record['Sort Order']),
      });
    });

  const items = Array.from(itemsById.values())
    .sort((left, right) => left.sortOrder - right.sortOrder || left.product.localeCompare(right.product));

  if (items.length === 0) {
    throw new Error(`No active regular items are configured for ${siteCode}.`);
  }
  return items;
}

function getApplicableCycles_(spreadsheet, siteCode) {
  const applicable = readRecords_(spreadsheet, 'CYCLES')
    .filter((record) => {
      const configuredSite = stringCell_(record['Site Code']).toUpperCase();
      return configuredSite === 'ALL' || configuredSite === siteCode.toUpperCase();
    });

  const cyclesById = new Map();
  applicable
    .sort((left, right) => {
      const leftExact = stringCell_(left['Site Code']).toUpperCase() === siteCode.toUpperCase() ? 1 : 0;
      const rightExact = stringCell_(right['Site Code']).toUpperCase() === siteCode.toUpperCase() ? 1 : 0;
      return leftExact - rightExact;
    })
    .forEach((record) => {
      const cycleId = requiredCell_(record, 'Cycle ID', 'CS Cycles');
      const openDate = requireDateCell_(record['Open Date'], cycleId, 'Open Date');
      const requestDeadline = requireDateCell_(record['Request Deadline'], cycleId, 'Request Deadline');
      const supplyDate = requireDateCell_(record['Supply Date'], cycleId, 'Supply Date');
      if (requestDeadline.getTime() <= openDate.getTime()) {
        throw new Error(`Cycle ${cycleId}: Request Deadline must be after Open Date.`);
      }
      if (supplyDate.getTime() < requestDeadline.getTime()) {
        throw new Error(`Cycle ${cycleId}: Supply Date cannot be before Request Deadline.`);
      }
      cyclesById.set(cycleId, { cycleId, openDate, requestDeadline, supplyDate });
    });

  const cycles = Array.from(cyclesById.values())
    .sort((left, right) => left.openDate.getTime() - right.openDate.getTime());
  if (cycles.length === 0) {
    throw new Error(`No request cycles are configured for ${siteCode}.`);
  }
  return cycles;
}

function selectCurrentCycle_(cycles, now) {
  const opened = cycles.filter((cycle) => cycle.openDate.getTime() <= now.getTime());
  if (opened.length > 0) return opened[opened.length - 1];
  return cycles[0];
}

function getCycleStatus_(cycle, now) {
  if (now.getTime() < cycle.openDate.getTime()) return 'UPCOMING';
  if (now.getTime() < cycle.requestDeadline.getTime()) return 'OPEN';
  return 'FINALIZED';
}

function getNextOpenDate_(cycles, cycle, timeZone) {
  const next = cycles.find((candidate) => candidate.openDate.getTime() > cycle.openDate.getTime());
  return next ? formatDateTime_(next.openDate, timeZone) : '';
}

function getAnnouncement_(spreadsheet, siteCode) {
  const records = readRecords_(spreadsheet, 'ANNOUNCEMENTS')
    .filter((record) => {
      const configuredSite = stringCell_(record['Site Code']).toUpperCase();
      return isActive_(record['Active']) && (configuredSite === 'ALL' || configuredSite === siteCode.toUpperCase());
    })
    .sort((left, right) => {
      const leftExact = stringCell_(left['Site Code']).toUpperCase() === siteCode.toUpperCase() ? 1 : 0;
      const rightExact = stringCell_(right['Site Code']).toUpperCase() === siteCode.toUpperCase() ? 1 : 0;
      if (leftExact !== rightExact) return rightExact - leftExact;
      const leftDate = left['Updated At'] instanceof Date ? left['Updated At'].getTime() : 0;
      const rightDate = right['Updated At'] instanceof Date ? right['Updated At'].getTime() : 0;
      return rightDate - leftDate;
    });
  return records.length ? stringCell_(records[0]['Message']) : '';
}

function upsertRequestRows_(input) {
  const rows = input.table.rows.map((row) => row.slice());
  const rowIndexByKey = new Map();
  rows.forEach((row, index) => {
    if (row.some((value) => value !== '')) {
      const key = requestRowKey_(row[0], row[1], row[2], row[3]);
      if (rowIndexByKey.has(key)) {
        throw new Error('CS Requests contains duplicate rows for the same cycle, location, and item. Resolve the duplicate before saving.');
      }
      rowIndexByKey.set(key, index);
    }
  });

  const locationKey = `${input.siteCode} - ${input.unitCode}`;
  const entries = [
    ...input.regularItems.map((item) => ({ ...item, itemType: 'REGULAR' })),
    ...input.customItems.map((item) => ({ ...item, itemType: 'NON_LISTED' })),
  ];

  entries.forEach((item) => {
    const nextRow = [
      input.cycleId,
      input.siteCode,
      input.unitCode,
      item.itemId,
      item.itemType,
      item.product,
      item.requestUnit,
      item.quantity,
      input.requesterName,
      input.updatedAt,
      locationKey,
    ];
    const key = requestRowKey_(input.cycleId, input.siteCode, input.unitCode, item.itemId);
    const existingIndex = rowIndexByKey.get(key);
    if (existingIndex === undefined) {
      rowIndexByKey.set(key, rows.length);
      rows.push(nextRow);
      return;
    }
    rows[existingIndex] = nextRow;
  });

  return rows;
}

function requestRowKey_(cycleId, siteCode, unitCode, itemId) {
  return [cycleId, siteCode, unitCode, itemId].map(stringCell_).join('\u001f');
}

function assertActiveLocation_(spreadsheet, siteCode, unitCode) {
  const exists = readRecords_(spreadsheet, 'LOCATIONS').some((record) =>
    isActive_(record['Active'])
    && stringCell_(record['Site Code']) === siteCode
    && stringCell_(record['Unit Code']) === unitCode);
  if (!exists) throw new Error('The selected site or unit is no longer active.');
}

function ensureDataSheet_(spreadsheet, key) {
  const sheetName = CONFIG.SHEETS[key];
  const expectedHeaders = CONFIG.HEADERS[key];
  let sheet = spreadsheet.getSheetByName(sheetName);
  if (!sheet) sheet = spreadsheet.insertSheet(sheetName);

  const existingHeaders = sheet.getLastColumn() > 0
    ? sheet.getRange(1, 1, 1, expectedHeaders.length).getDisplayValues()[0]
    : [];
  const headerIsBlank = existingHeaders.length === 0 || existingHeaders.every((value) => !value.trim());
  if (headerIsBlank) {
    sheet.getRange(1, 1, 1, expectedHeaders.length).setValues([expectedHeaders]);
  } else if (!expectedHeaders.every((header, index) => existingHeaders[index] === header)) {
    throw new Error(`${sheetName} already exists but its header row does not match the CareSupply schema.`);
  }

  sheet.setFrozenRows(1);
  sheet.getRange(1, 1, 1, expectedHeaders.length)
    .setBackground('#146f5e')
    .setFontColor('#ffffff')
    .setFontWeight('bold');
  sheet.autoResizeColumns(1, expectedHeaders.length);

  if (key === 'CYCLES') {
    sheet.getRange('C:E').setNumberFormat('yyyy-mm-dd hh:mm');
  }
  if (key === 'ANNOUNCEMENTS') {
    sheet.getRange('D:D').setNumberFormat('yyyy-mm-dd hh:mm');
  }
  if (key === 'REQUESTS') {
    sheet.getRange('H:H').setNumberFormat('0');
    sheet.getRange('J:J').setNumberFormat('yyyy-mm-dd hh:mm');
  }
}

function ensureConsolidatedSheet_(spreadsheet) {
  let sheet = spreadsheet.getSheetByName(CONFIG.SHEETS.CONSOLIDATED);
  if (!sheet) sheet = spreadsheet.insertSheet(CONFIG.SHEETS.CONSOLIDATED);
  const firstCell = sheet.getRange('A1');
  if (!firstCell.getValue()) {
    firstCell
      .setFormula(`=QUERY('${CONFIG.SHEETS.REQUESTS}'!A:K,"select A,D,F,G,sum(H) where A is not null group by A,D,F,G pivot K label sum(H) ''",1)`)
      .setNote('Automatic consolidation by cycle, item, site, and unit. Do not type over this formula.');
  }
  sheet.setFrozenRows(1);
}

function readTable_(spreadsheet, key) {
  const sheetName = CONFIG.SHEETS[key];
  const headers = CONFIG.HEADERS[key];
  const sheet = spreadsheet.getSheetByName(sheetName);
  if (!sheet) {
    throw new Error(`${sheetName} is missing. Run setupCareSupply() once from the Apps Script editor.`);
  }

  const actualHeaders = sheet.getRange(1, 1, 1, headers.length).getDisplayValues()[0];
  if (!headers.every((header, index) => actualHeaders[index] === header)) {
    throw new Error(`${sheetName} has an invalid header row. Expected: ${headers.join(', ')}.`);
  }

  const rowCount = Math.max(0, sheet.getLastRow() - 1);
  const rows = rowCount > 0 ? sheet.getRange(2, 1, rowCount, headers.length).getValues() : [];
  return { sheet, headers, rows };
}

function readRecords_(spreadsheet, key) {
  const table = readTable_(spreadsheet, key);
  return table.rows
    .filter((row) => row.some((value) => value !== ''))
    .map((row) => {
      const record = {};
      table.headers.forEach((header, index) => {
        record[header] = row[index];
      });
      return record;
    });
}

function getSpreadsheet_() {
  return SpreadsheetApp.openById(CONFIG.SPREADSHEET_ID);
}

function getActiveUserEmail_() {
  try {
    return Session.getActiveUser().getEmail() || '';
  } catch (error) {
    return '';
  }
}

function requirePlainText_(value, label, maxLength) {
  const text = stringCell_(value);
  const limit = maxLength || 80;
  if (!text) throw new Error(`${label} is required.`);
  if (text.length > limit) throw new Error(`${label} must be ${limit} characters or fewer.`);
  if (/[\u0000-\u001F\u007F]/.test(text)) throw new Error(`${label} contains invalid characters.`);
  return text;
}

function requireQuantity_(value, label, requirePositive) {
  const quantity = Number(value);
  if (!Number.isInteger(quantity) || quantity < 0 || quantity > CONFIG.MAX_QUANTITY) {
    throw new Error(`${label} must be a whole number from 0 to ${CONFIG.MAX_QUANTITY}.`);
  }
  if (requirePositive && quantity === 0) throw new Error(`${label} must be greater than 0.`);
  return quantity;
}

function requireDateCell_(value, cycleId, label) {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new Error(`Cycle ${cycleId}: ${label} must be a Google Sheets date/time value.`);
  }
  return value;
}

function requiredCell_(record, header, sheetName) {
  const value = stringCell_(record[header]);
  if (!value) throw new Error(`${sheetName}: ${header} cannot be blank on an active row.`);
  return value;
}

function stringCell_(value) {
  return value === null || value === undefined ? '' : String(value).trim();
}

function isActive_(value) {
  if (value === true || value === 1) return true;
  return ['TRUE', 'YES', 'Y', '1'].includes(stringCell_(value).toUpperCase());
}

function asSortOrder_(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : Number.MAX_SAFE_INTEGER;
}

function compareLocation_(left, right) {
  return left.sortOrder - right.sortOrder
    || left.siteName.localeCompare(right.siteName)
    || left.unitName.localeCompare(right.unitName);
}

function formatDateTime_(date, timeZone) {
  return Utilities.formatDate(date, timeZone, "MMM d, yyyy 'at' h:mm a");
}

function formatDateOnly_(date, timeZone) {
  return Utilities.formatDate(date, timeZone, 'MMM d, yyyy');
}
