/**
 * Family Medical Tracker — Google Apps Script Backend
 *
 * Storage: 100% in Google Drive (Google Sheets + Drive folder for scans)
 * Security: Server-side PIN verification + HMAC-SHA256 30-day session tokens + RBAC
 * Alerts: Daily trigger -> ntfy.sh push notifications (+ optional Email backup)
 *
 * Quick Setup:
 * 1. Create a blank Google Sheet and open Extensions -> Apps Script.
 * 2. Paste this entire file into Code.gs and save.
 * 3. Edit the CONFIG defaults below (especially NTFY_FAMILY_TOPIC) or set them in
 *    Project Settings -> Script Properties after setup.
 * 4. Run `setupFamilyHealth()` once from the Apps Script editor and approve permissions.
 * 5. Edit the `Profiles` tab with your family's real PINs, roles, and optional emails.
 * 6. Deploy -> New deployment -> Web app -> Execute as: Me, Who has access: Anyone.
 * 7. Copy the Web App URL into `API_URL` inside index.html.
 */

// ---------------------------------------------------------------------------
// CONFIGURATION (also overridable via Project Settings -> Script Properties)
// ---------------------------------------------------------------------------
var DEFAULTS = {
  DRIVE_FOLDER_NAME: 'Family Health Scans',
  SESSION_TTL_DAYS: 30,
  DEFAULT_REFILL_ALERT_DAYS: 3,
  WEEKLY_CHECKIN_DAYS: 7,
  // Replace with your own long, hard-to-guess private ntfy topic name!
  // Example: 'fmt-family-refills-9x4k2p8m' (subscribe to this same topic in the ntfy app)
  NTFY_FAMILY_TOPIC: '',
  NTFY_SERVER: 'https://ntfy.sh',
  // Set to 'true' in Script Properties to also send daily backup emails to Profiles with Email set
  ENABLE_EMAIL_BACKUP: 'false',
  // Set to 'true' so family members can open scanned PDFs on phones without logging into owner Google account
  SHARE_SCANS_WITH_LINK: 'true',
  // Optional: set your app URL so ntfy push notifications open directly to the app on tap
  APP_URL: ''
};

var SHEET_SCHEMAS = {
  Profiles: [
    'UserID', 'Name', 'Role', 'Pin', 'Email', 'NtfyTopic', 'Active',
    'CloudProvider', 'CloudFolder', 'DriveFolderUrl'
  ],
  'Medical Records': [
    'RecordID', 'UserID', 'Date', 'Visit Type', 'Specialty',
    'Doctor / Clinic', 'Symptoms', 'Notes', 'FollowUp Date',
    'Doc Types', 'File URL', 'File IDs', 'Created By', 'Updated At'
  ],
  Medicines: [
    'MedID', 'UserID', 'Linked Record', 'Medicine Name', 'Med Type', 'Course Type',
    'Daily Dose', 'Timing', 'Food Timing', 'Notes', 'Status',
    'Inventory', 'Inventory As Of', 'Last Verified Date',
    'Refill Alert Days', 'Last Alert Date', 'Last Checkin Date', 'Updated At'
  ],
  'Checkin Logs': [
    'LogID', 'MedID', 'UserID', 'Date', 'Event Type',
    'Expected Qty', 'Actual Qty', 'Delta Qty',
    'Inferred Missed Days', 'Logged By', 'Note'
  ],
  Insurance: [
    'InsuranceID', 'SharedGroupID', 'UserID', 'Legal Name', 'Policy Holder',
    'Covered Members', 'Insurance Agency', 'Policy Name', 'Policy Number',
    'Member ID / UHID', 'TPA Name', 'Group / Employer', 'Sum Insured',
    'Valid From', 'Renewal Date', 'Helpline Phone', 'Agent Details',
    'Claim Email / Portal', 'Notes / Co-Pay', 'File URL', 'File IDs', 'Updated At'
  ],
  'Visit Reviews': [
    'ReviewID', 'UserID', 'Linked Record', 'Date', 'Hospital Name',
    'Doctor Name', 'Preferred Person', 'Stars', 'Points',
    'Liked', 'Disliked', 'Updated At'
  ]
};

var SAMPLE_PROFILES = [
  ['A',  'AJ',        'Admin',  'RESET', '', '', true, 'Google Drive', '', ''],
  ['M',  'Meg',       'Admin',  'RESET', '', '', true, 'Google Drive', '', ''],
  ['P',  'Priya',     'Family', 'RESET', '', '', true, 'Google Drive', '', ''],
  ['B2', 'Binoy',     'Family', 'RESET', '', '', true, 'Google Drive', '', ''],
  ['J',  'Jyothi',    'Elder',  'RESET', '', '', true, 'Google Drive', '', ''],
  ['L',  'Leela',     'Elder',  'RESET', '', '', true, 'Google Drive', '', ''],
  ['B1', 'Basavaraj', 'Elder',  'RESET', '', '', true, 'Google Drive', '', ''],
  ['R',  'Renuka',    'Elder',  'RESET', '', '', true, 'Google Drive', '', ''],
  ['Z',  'Zoya',      'Viewer', 'RESET', '', '', true, 'Google Drive', '', '']
];

// Official legal names & alias recognition for automatic shared-policy syncing
var OFFICIAL_LEGAL_NAMES = {
  A:  'Ajay J Nayar',
  M:  'Meghana Athadkar',
  P:  'Priyadarshini J Nayar',
  B2: 'Binoy Joseph Kattipeedikkal',
  Z:  'Zoya Nayar Joseph',
  J:  'A. Jyotheendar Nayar',
  L:  'Leela J Nayar',
  B1: 'Basavaraj Athadkar',
  R:  'Renuka Athadkar'
};

var PROFILE_ALIASES = [
  { userId: 'A',  aliases: ['ajay j nayar', 'ajay j. nayar', 'ajay nayar', 'aj nayar', 'aj', 'aju'] },
  { userId: 'M',  aliases: ['meghana athadkar', 'meghana', 'meghna', 'meg'] },
  { userId: 'P',  aliases: ['priyadarshini j nayar', 'priyadarshini j. nayar', 'priyadarshini nayar', 'priyadarshini', 'priya'] },
  { userId: 'B2', aliases: ['binoy joseph kattipeedikkal', 'binoy joseph', 'kattipeedikkal', 'binoy'] },
  { userId: 'Z',  aliases: ['zoya nayar joseph', 'zoya joseph', 'zoya nayar', 'zoya'] },
  { userId: 'J',  aliases: ['a. jyotheendar nayar', 'a jyotheendar nayar', 'jyotheendar nayar', 'jyotheendar', 'a. j. nayar', 'a.j. nayar', 'a.j.nayar', 'a j nayar', 'jyothi'] },
  { userId: 'L',  aliases: ['leela j nayar', 'leela j. nayar', 'leela nayar', 'leela'] },
  { userId: 'B1', aliases: ['basavaraj athadkar', 'basavaraj', 'basava'] },
  { userId: 'R',  aliases: ['renuka athadkar', 'renuka'] }
];

// Scoped multi-profile access rules (in addition to Admins who access all profiles)
var PROFILE_ACCESS_MAP = {
  // Priya & Binoy access their own profile + all 4 parents (Jyothi, Leela, Basavaraj, Renuka) + Zoya
  P:  ['P', 'J', 'L', 'B1', 'R', 'Z'],
  B2: ['B2', 'J', 'L', 'B1', 'R', 'Z'],
  // Zoya has Viewer-only access to Jyothi, Leela, Binoy, and Priya (+ Edit/Delete on her own profile Z)
  Z:  ['Z', 'J', 'L', 'B2', 'P']
};

// ---------------------------------------------------------------------------
// ONE-CLICK SETUP & UTILITIES (Run from Apps Script Editor)
// ---------------------------------------------------------------------------

/**
 * Creates all required sheets, headers, sample Profiles, Drive folder,
 * HMAC signing secret, and the daily 8:00 AM notification trigger.
 * Safe to re-run: preserves existing rows and only fills missing structure.
 */
function setupFamilyHealth() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var props = PropertiesService.getScriptProperties();

  // 1. Ensure signing secret exists
  if (!props.getProperty('HMAC_SECRET')) {
    props.setProperty('HMAC_SECRET', Utilities.getUuid() + '-' + Utilities.getUuid());
  }
  if (!props.getProperty('TOKEN_VERSION')) {
    props.setProperty('TOKEN_VERSION', '1');
  }
  if (!props.getProperty('NTFY_FAMILY_TOPIC') && DEFAULTS.NTFY_FAMILY_TOPIC) {
    props.setProperty('NTFY_FAMILY_TOPIC', DEFAULTS.NTFY_FAMILY_TOPIC);
  }
  if (!props.getProperty('NTFY_FAMILY_TOPIC')) {
    // Auto-generate a private random topic name if none provided
    var randomTopic = 'family-health-' + Utilities.getUuid().replace(/-/g, '').slice(0, 16);
    props.setProperty('NTFY_FAMILY_TOPIC', randomTopic);
  }

  // 2. Create/update sheets and headers
  Object.keys(SHEET_SCHEMAS).forEach(function(tabName) {
    var headers = SHEET_SCHEMAS[tabName];
    var sheet = ss.getSheetByName(tabName);
    if (!sheet) {
      sheet = ss.insertSheet(tabName);
    }
    if (sheet.getLastRow() === 0) {
      sheet.appendRow(headers);
      sheet.getRange(1, 1, 1, headers.length)
        .setFontWeight('bold')
        .setBackground('#eff6ff');
      sheet.setFrozenRows(1);
    } else {
      // Ensure any missing columns are appended without touching existing data
      var existingHeaders = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
      headers.forEach(function(h) {
        if (existingHeaders.indexOf(h) === -1) {
          var nextCol = sheet.getLastColumn() + 1;
          sheet.getRange(1, nextCol).setValue(h).setFontWeight('bold').setBackground('#eff6ff');
          existingHeaders.push(h);
        }
      });
    }
  });

  // 3. Seed sample Profiles only if Profiles has only the header row;
  //    otherwise migrate existing Profiles cleanly (preserving real PINs!)
  var profilesSheet = ss.getSheetByName('Profiles');
  if (profilesSheet.getLastRow() === 1) {
    profilesSheet.getRange(2, 1, SAMPLE_PROFILES.length, SAMPLE_PROFILES[0].length)
      .setValues(SAMPLE_PROFILES);
  } else {
    migrateExistingProfiles_(profilesSheet);
  }

  // 4. Non-destructively migrate any legacy rows in Medical Records & Medicines
  migrateExistingMedicalRecords_(ss.getSheetByName('Medical Records'));
  migrateExistingMedicines_(ss.getSheetByName('Medicines'));

  // 5. Remove default empty Sheet1 if present and unused
  var defaultSheet = ss.getSheetByName('Sheet1');
  if (defaultSheet && ss.getSheets().length > 1 && defaultSheet.getLastRow() === 0) {
    ss.deleteSheet(defaultSheet);
  }

  // 6. Ensure Drive folder exists
  var folder = getOrCreateRootFolder_();

  // 7. Ensure daily notification trigger (8 AM) & bi-monthly summary report trigger exist
  ensureDailyTrigger_();
  ensureBiMonthlyTrigger_();

  var topic = getConfig_('NTFY_FAMILY_TOPIC');
  Logger.log('=== Family Health Setup & Migration Complete ===');
  Logger.log('Drive Folder: ' + folder.getName() + ' (' + folder.getUrl() + ')');
  Logger.log('Private ntfy.sh Topic: ' + topic);
  Logger.log('Subscribe in the ntfy mobile app to topic: ' + topic);
  Logger.log('Next step: Verify roles in the Profiles sheet, then Deploy -> Manage deployments (or New deployment) -> Web app.');
}

/**
 * Safely migrates existing Profiles rows without changing any existing PINs:
 * - Fixes duplicate UserID "B" (Basavaraj -> B1, Binoy -> B2) and updates Basava -> Basavaraj
 * - Maps legacy roles: Parent -> Elder, User -> Viewer, Caregiver -> Family, AJ & Meg -> Admin, Binoy & Priya -> Family
 * - Fills blank Active cells with TRUE and CloudProvider with "Google Drive"
 */
function migrateExistingProfiles_(sheet) {
  var rows = readTabRowsWithIndex_('Profiles');
  rows.forEach(function(item) {
    var r = item.obj;
    var name = String(r.Name || '').trim();
    var lowerName = name.toLowerCase();
    var uid = String(r.UserID || '').trim();
    var role = String(r.Role || '').trim();
    var updates = {};

    // Rename Basava -> Basavaraj and Aju -> AJ
    if (lowerName === 'basava') {
      updates['Name'] = 'Basavaraj';
    } else if (lowerName === 'aju') {
      updates['Name'] = 'AJ';
    }

    // Fix duplicate "B" UserID
    if (uid.toUpperCase() === 'B' && (lowerName === 'basava' || lowerName === 'basavaraj')) {
      updates['UserID'] = 'B1';
    } else if (uid.toUpperCase() === 'B' && lowerName === 'binoy') {
      updates['UserID'] = 'B2';
    }

    // Normalize legacy role names (both AJ and Meg are Admins; Binoy & Priya are Family)
    var lowerRole = role.toLowerCase();
    if (lowerName === 'aj' || lowerName === 'aju' || lowerName === 'meg') {
      if (lowerRole !== 'admin') updates['Role'] = 'Admin';
    } else if (lowerName === 'priya' || lowerName === 'binoy') {
      if (lowerRole !== 'family') updates['Role'] = 'Family';
    } else if (lowerRole === 'parent') {
      updates['Role'] = 'Elder';
    } else if (lowerRole === 'user') {
      updates['Role'] = 'Viewer';
    } else if (lowerRole === 'caregiver') {
      updates['Role'] = 'Family';
    }

    if (r.Active === '' || r.Active === undefined || r.Active === null) {
      updates['Active'] = true;
    }
    if (!r.CloudProvider) {
      updates['CloudProvider'] = 'Google Drive';
    }

    if (Object.keys(updates).length > 0) {
      updateRowByMap_(sheet, item.rowNumber, updates);
    }
  });
}

/**
 * Backfills Visit Type / Specialty from legacy "Visit Reason" column if present.
 */
function migrateExistingMedicalRecords_(sheet) {
  var rows = readTabRowsWithIndex_('Medical Records');
  rows.forEach(function(item) {
    var r = item.obj;
    if (!r.RecordID) return;
    var updates = {};
    var legacyReason = String(r['Visit Reason'] || '').trim();
    if (!r['Visit Type'] && legacyReason) {
      if (legacyReason.toLowerCase().indexOf('general') !== -1) {
        updates['Visit Type'] = 'General';
      } else {
        updates['Visit Type'] = 'Specialist';
        if (!r.Specialty) updates['Specialty'] = legacyReason;
      }
    }
    if (Object.keys(updates).length > 0) {
      updateRowByMap_(sheet, item.rowNumber, updates);
    }
  });
}

/**
 * Backfills Inventory, Daily Dose, Med Type, Inventory As Of, Last Verified Date
 * from legacy columns ("Inventory Left", "Doses Per Day", "Dosage") if present.
 */
function migrateExistingMedicines_(sheet) {
  var today = todayIso_();
  var rows = readTabRowsWithIndex_('Medicines');
  rows.forEach(function(item) {
    var m = item.obj;
    if (!m.MedID) return;
    var updates = {};

    if ((m.Inventory === '' || m.Inventory === undefined) && m['Inventory Left'] !== '' && m['Inventory Left'] !== undefined) {
      updates['Inventory'] = toNumber_(m['Inventory Left']);
    }
    if ((m['Daily Dose'] === '' || m['Daily Dose'] === undefined) && m['Doses Per Day'] !== '' && m['Doses Per Day'] !== undefined) {
      updates['Daily Dose'] = toNumber_(m['Doses Per Day']);
    }
    if (!m['Med Type']) {
      var legacyDosage = String(m.Dosage || '').trim();
      var lower = legacyDosage.toLowerCase();
      if (lower.indexOf('liquid') !== -1 || lower.indexOf('syrup') !== -1 || lower.indexOf('tonic') !== -1) {
        updates['Med Type'] = 'Liquid/Tonic';
      } else if (lower.indexOf('cream') !== -1 || lower.indexOf('ointment') !== -1 || lower.indexOf('drop') !== -1) {
        updates['Med Type'] = 'Cream/Ointment';
      } else {
        updates['Med Type'] = 'Pill/Tablet';
      }
      if (legacyDosage && !m.Notes && ['pill/tablet', 'liquid/tonic', 'cream/ointment'].indexOf(lower) === -1) {
        updates['Notes'] = legacyDosage;
      }
    }
    if (!m['Inventory As Of']) updates['Inventory As Of'] = today;
    if (!m['Last Verified Date']) updates['Last Verified Date'] = today;
    if (!m['Refill Alert Days']) updates['Refill Alert Days'] = toNumber_(getConfig_('DEFAULT_REFILL_ALERT_DAYS')) || 3;

    if (Object.keys(updates).length > 0) {
      updateRowByMap_(sheet, item.rowNumber, updates);
    }
  });
}

/**
 * Run from Apps Script editor to verify your ntfy.sh phone notification works.
 */
function sendTestNotification() {
  var topic = getConfig_('NTFY_FAMILY_TOPIC');
  if (!topic) {
    throw new Error('NTFY_FAMILY_TOPIC is empty. Run setupFamilyHealth() first.');
  }
  sendNtfy_(
    topic,
    'Family Health Test Alert',
    'Push notifications are connected! Refill alerts will arrive 3 days before medicines run out.',
    'default',
    'white_check_mark,pill'
  );
  Logger.log('Test notification sent to topic: ' + topic);
}

/**
 * Run from Apps Script editor to immediately sign out ALL devices (e.g., if a phone is lost).
 */
function revokeAllSessions() {
  var props = PropertiesService.getScriptProperties();
  var current = parseInt(props.getProperty('TOKEN_VERSION') || '1', 10);
  props.setProperty('TOKEN_VERSION', String(current + 1));
  Logger.log('All existing sessions revoked. New TOKEN_VERSION = ' + (current + 1));
}

/**
 * Run from Apps Script editor (or Settings -> Family Security) to pause the Family Access Code gate,
 * clear any active lockouts, and allow simple 4-digit PINs (like 1234) during setup for 24 hours.
 * Automatically re-enables strict validation after 24 hours.
 */
function pauseValidationFor24Hours() {
  var untilMs = Date.now() + (24 * 60 * 60 * 1000);
  PropertiesService.getScriptProperties().setProperty('VALIDATION_PAUSED_UNTIL', String(untilMs));
  clearAllSecurityLockouts_();
  recordSecurityEvent_('VALIDATION_PAUSED', 'Strict validation paused for 24 hours (Apps Script)');
  Logger.log('Strict validation paused until: ' + new Date(untilMs).toISOString());
}

/**
 * Run from Apps Script editor (or Settings -> Family Security) to resume strict validation immediately.
 */
function resumeStrictValidation() {
  PropertiesService.getScriptProperties().deleteProperty('VALIDATION_PAUSED_UNTIL');
  recordSecurityEvent_('VALIDATION_RESUMED', 'Strict validation resumed (Apps Script)');
  Logger.log('Strict validation resumed immediately.');
}

// ---------------------------------------------------------------------------
// HTTP ENTRY POINTS (Web App)
// ---------------------------------------------------------------------------

function doGet(e) {
  try {
    var action = (e && e.parameter && e.parameter.action) ? String(e.parameter.action) : '';
    if (action === 'profiles') {
      var getKey = (e && e.parameter && e.parameter.familyKey) ? String(e.parameter.familyKey) : '';
      var getGateErr = enforceFamilyGate_(getKey);
      if (getGateErr) return jsonResponse_(getGateErr);
      return jsonResponse_({ ok: true, gateEnabled: isFamilyGateEnabled_(), profiles: getPublicProfiles_() });
    }
    if (action === 'health') {
      return jsonResponse_({ ok: true, status: 'healthy', today: todayIso_(), gateEnabled: isFamilyGateEnabled_() });
    }
    return jsonResponse_({ ok: false, error: 'Unsupported GET action. Use POST with session token.' });
  } catch (err) {
    return jsonResponse_({ ok: false, error: err.message || String(err) });
  }
}

function doPost(e) {
  try {
    var raw = (e && e.postData && e.postData.contents) ? e.postData.contents : '{}';
    var body = JSON.parse(raw);
    var action = String(body.action || '').toUpperCase();

    // Unauthenticated endpoints (gated by optional Private Family Access Code when enabled)
    if (action === 'PROFILES' || action === 'VERIFY_GATE') {
      var gateCheck = enforceFamilyGate_(body.familyKey);
      if (gateCheck) return jsonResponse_(gateCheck);
      return jsonResponse_({ ok: true, gateEnabled: isFamilyGateEnabled_(), profiles: getPublicProfiles_() });
    }
    if (action === 'LOGIN') {
      var loginGate = enforceFamilyGate_(body.familyKey);
      if (loginGate) return jsonResponse_(loginGate);
      return jsonResponse_(handleLogin_(body));
    }
    if (action === 'SETUP_PIN') {
      var setupGate = enforceFamilyGate_(body.familyKey);
      if (setupGate) return jsonResponse_(setupGate);
      return jsonResponse_(handleSetupPin_(body));
    }

    // All remaining endpoints require a valid signed session token
    var actor = verifySessionToken_(body.token);
    if (!actor) {
      return jsonResponse_({ ok: false, authError: true, error: 'Session expired. Please sign in again.' });
    }

    switch (action) {
      case 'BOOTSTRAP':
        return jsonResponse_(handleBootstrap_(actor, body));
      case 'SAVE_RECORD':
        return jsonResponse_(handleSaveRecord_(actor, body));
      case 'DELETE_RECORD':
        return jsonResponse_(handleDeleteRecord_(actor, body));
      case 'SAVE_MEDICINE':
        return jsonResponse_(handleSaveMedicine_(actor, body));
      case 'DELETE_MEDICINE':
        return jsonResponse_(handleDeleteMedicine_(actor, body));
      case 'REFILL_MEDICINE':
        return jsonResponse_(handleRefillMedicine_(actor, body));
      case 'VERIFY_MEDICINE':
        return jsonResponse_(handleVerifyMedicine_(actor, body));
      case 'CHANGE_PIN':
        return jsonResponse_(handleChangePin_(actor, body));
      case 'ADMIN_RESET_PIN':
        return jsonResponse_(handleAdminResetPin_(actor, body));
      case 'SET_FAMILY_KEY':
        return jsonResponse_(handleSetFamilyKey_(actor, body));
      case 'SET_VALIDATION_PAUSE':
        return jsonResponse_(handleSetValidationPause_(actor, body));
      case 'REVOKE_ALL_SESSIONS':
        return jsonResponse_(handleRevokeAllSessions_(actor));
      case 'SAVE_SETTINGS':
        return jsonResponse_(handleSaveSettings_(actor, body));
      case 'SAVE_INSURANCE':
        return jsonResponse_(handleSaveInsurance_(actor, body));
      case 'DELETE_INSURANCE':
        return jsonResponse_(handleDeleteInsurance_(actor, body));
      case 'SAVE_REVIEW':
        return jsonResponse_(handleSaveReview_(actor, body));
      case 'DELETE_REVIEW':
        return jsonResponse_(handleDeleteReview_(actor, body));
      case 'SAVE_SUMMARY_PDF':
        return jsonResponse_(handleSaveSummaryPdf_(actor, body));
      case 'RUN_BIMONTHLY_NOW':
        if (!isEffectiveAdmin_(actor)) {
          return jsonResponse_({ ok: false, error: 'Only Admins can run family-wide bi-monthly summaries.' });
        }
        return jsonResponse_({ ok: true, summary: runBiMonthlySummaries(true) });
      case 'RUN_ALERTS_NOW':
        if (!isEffectiveAdmin_(actor)) {
          return jsonResponse_({ ok: false, error: 'Only Admin (AJ or Meg) can trigger alerts manually.' });
        }
        var summary = runDailyNotifications();
        return jsonResponse_({ ok: true, summary: summary });
      default:
        return jsonResponse_({ ok: false, error: 'Unknown action: ' + action });
    }
  } catch (err) {
    return jsonResponse_({ ok: false, error: err.message || String(err) });
  }
}

// ---------------------------------------------------------------------------
// AUTHENTICATION, ANTI-BOT LOCKOUT, FAMILY ACCESS GATE & SECURITY LOGS
// ---------------------------------------------------------------------------

function isEffectiveAdmin_(actor) {
  return Boolean(actor && (actor.role === 'Admin' || actor.effectiveAdmin === true));
}

function isFamilyGateEnabled_() {
  var h = PropertiesService.getScriptProperties().getProperty('FAMILY_ACCESS_KEY_HASH');
  return Boolean(h && String(h).trim().length > 0);
}

function verifyFamilyGateKey_(providedKey) {
  var storedHash = PropertiesService.getScriptProperties().getProperty('FAMILY_ACCESS_KEY_HASH');
  if (!storedHash) return true;
  var clean = String(providedKey || '').trim();
  if (!clean) return false;
  return verifyPinValue_(clean, storedHash);
}

function getSecurityCache_() {
  try {
    return CacheService.getScriptCache();
  } catch (e) {
    return null;
  }
}

function recordSecurityEvent_(type, detail) {
  try {
    var props = PropertiesService.getScriptProperties();
    var list = [];
    try { list = JSON.parse(props.getProperty('SECURITY_LOG_JSON') || '[]'); } catch (e) { list = []; }
    if (!Array.isArray(list)) list = [];
    list.unshift({
      at: new Date().toISOString(),
      type: String(type || 'EVENT'),
      detail: String(detail || '').slice(0, 140)
    });
    if (list.length > 15) list = list.slice(0, 15);
    props.setProperty('SECURITY_LOG_JSON', JSON.stringify(list));
  } catch (e) {}
}

function getSecurityEvents_() {
  try {
    var raw = PropertiesService.getScriptProperties().getProperty('SECURITY_LOG_JSON') || '[]';
    var parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    return [];
  }
}

function sendSecurityPushAlert_(title, message) {
  try {
    var topic = getConfig_('NTFY_FAMILY_TOPIC');
    if (topic) sendNtfy_(topic, title, message, 'high', 'rotating_light,lock');
  } catch (e) {}
}

function getValidationPauseUntil_() {
  var props = PropertiesService.getScriptProperties();
  var raw = props.getProperty('VALIDATION_PAUSED_UNTIL');
  if (!raw) return 0;
  var untilMs = parseInt(raw, 10) || 0;
  if (untilMs <= Date.now()) {
    props.deleteProperty('VALIDATION_PAUSED_UNTIL');
    return 0;
  }
  return untilMs;
}

function isValidationPaused_() {
  return getValidationPauseUntil_() > Date.now();
}

function clearAllSecurityLockouts_() {
  var cache = getSecurityCache_();
  if (!cache) return;
  cache.remove('SEC_GATE_LOCK');
  cache.remove('SEC_GATE_FAILS');
  cache.remove('SEC_GLOBAL_LOCK');
  cache.remove('SEC_GLOBAL_FAILS');
  var knownIds = ['A', 'M', 'P', 'B2', 'Z', 'J', 'L', 'B1', 'R'];
  try {
    var profiles = loadAllProfiles_();
    profiles.forEach(function(p) {
      var id = String(p.userId || '').trim().toUpperCase();
      if (id && knownIds.indexOf(id) === -1) knownIds.push(id);
    });
  } catch (e) {}
  knownIds.forEach(function(uid) {
    cache.remove('SEC_FAIL_' + uid);
    cache.remove('SEC_LOCK_' + uid);
  });
}

function enforceFamilyGate_(providedKey) {
  if (!isFamilyGateEnabled_()) return null;
  if (isValidationPaused_()) return null;
  var cache = getSecurityCache_();
  if (cache && cache.get('SEC_GATE_LOCK')) {
    return { ok: false, gateRequired: true, locked: true, error: 'Too many invalid Family Access Codes. Locked for 30 minutes for security.' };
  }
  if (verifyFamilyGateKey_(providedKey)) return null;

  // Empty key on initial page load is normal — don't count as an attack attempt
  if (String(providedKey || '').trim().length > 0) {
    recordSecurityEvent_('GATE_FAIL', 'Wrong Family Access Code rejected');
    if (cache) {
      var fails = (parseInt(cache.get('SEC_GATE_FAILS') || '0', 10) || 0) + 1;
      cache.put('SEC_GATE_FAILS', String(fails), 900);
      if (fails >= 10) {
        cache.put('SEC_GATE_LOCK', '1', 1800);
        recordSecurityEvent_('LOCKOUT_TRIGGERED', 'Family Access Gate frozen 30 min after 10 wrong codes');
        sendSecurityPushAlert_('Security Alert: Family Access Gate', 'Blocked 10 invalid Family Access Code attempts. Gate frozen for 30 minutes.');
      }
    }
  }
  return {
    ok: false,
    gateRequired: true,
    error: String(providedKey || '').trim() ? 'Incorrect Family Access Code.' : 'Family Access Code required for this device.'
  };
}

function checkLoginLockout_(userId) {
  var cache = getSecurityCache_();
  if (!cache) return null;
  if (cache.get('SEC_GLOBAL_LOCK')) {
    return 'Sign-in is temporarily locked for 30 minutes due to repeated failed attempts.';
  }
  var uidKey = 'SEC_LOCK_' + String(userId || '').trim().toUpperCase();
  if (cache.get(uidKey)) {
    return 'Too many wrong PIN attempts on this profile. Please wait 15 minutes and try again.';
  }
  return null;
}

function recordLoginFailure_(userId, userName) {
  var cache = getSecurityCache_();
  var uid = String(userId || '').trim().toUpperCase();
  recordSecurityEvent_('LOGIN_FAIL', 'Failed PIN attempt for ' + (userName || uid));
  if (!cache) return;

  var failKey = 'SEC_FAIL_' + uid;
  var lockKey = 'SEC_LOCK_' + uid;
  var count = (parseInt(cache.get(failKey) || '0', 10) || 0) + 1;
  cache.put(failKey, String(count), 900);
  if (count >= 5) {
    cache.put(lockKey, '1', 900);
    recordSecurityEvent_('LOCKOUT_TRIGGERED', 'Locked profile ' + (userName || uid) + ' for 15 min (5 failed PINs)');
    sendSecurityPushAlert_('Security Alert: Profile Locked', '5 failed PIN attempts on ' + (userName || uid) + '. Locked for 15 minutes.');
  }

  var gCount = (parseInt(cache.get('SEC_GLOBAL_FAILS') || '0', 10) || 0) + 1;
  cache.put('SEC_GLOBAL_FAILS', String(gCount), 900);
  if (gCount >= 12 && !cache.get('SEC_GLOBAL_LOCK')) {
    cache.put('SEC_GLOBAL_LOCK', '1', 1800);
    recordSecurityEvent_('LOCKOUT_TRIGGERED', 'Global 30-min login freeze after 12 failed PINs');
    sendSecurityPushAlert_('Security Alert: Possible Bot Attack', '12 failed login attempts across Family Health. Sign-in frozen for 30 minutes.');
  }
}

function clearLoginFailures_(userId) {
  var cache = getSecurityCache_();
  if (!cache) return;
  var uid = String(userId || '').trim().toUpperCase();
  cache.remove('SEC_FAIL_' + uid);
  cache.remove('SEC_LOCK_' + uid);
}

function handleSetFamilyKey_(actor, body) {
  if (!isEffectiveAdmin_(actor)) {
    return { ok: false, error: 'Only Admins (AJ or Meg) can manage the Family Access Code.' };
  }
  var props = PropertiesService.getScriptProperties();
  if (body.disable === true) {
    props.deleteProperty('FAMILY_ACCESS_KEY_HASH');
    recordSecurityEvent_('GATE_UPDATED', actor.name + ' disabled Family Access Code');
    return { ok: true, gateEnabled: false };
  }
  var newKey = String(body.newFamilyKey || '').trim();
  if (newKey.length < 6 || newKey.length > 64) {
    return { ok: false, error: 'Family Access Code must be 6 to 64 characters.' };
  }
  props.setProperty('FAMILY_ACCESS_KEY_HASH', hashPin_(newKey));
  if (body.revokeSessions === true) {
    revokeAllSessions();
  }
  recordSecurityEvent_('GATE_UPDATED', actor.name + ' updated Family Access Code' + (body.revokeSessions ? ' & signed out all devices' : ''));
  return { ok: true, gateEnabled: true };
}

function handleSetValidationPause_(actor, body) {
  if (!isEffectiveAdmin_(actor)) {
    return { ok: false, error: 'Only Admins (AJ or Meg) can pause or resume security validation.' };
  }
  var props = PropertiesService.getScriptProperties();
  if (body.resume === true || (body.hours !== undefined && Number(body.hours) <= 0)) {
    props.deleteProperty('VALIDATION_PAUSED_UNTIL');
    recordSecurityEvent_('VALIDATION_RESUMED', actor.name + ' resumed strict Family Gate & PIN validation');
    return { ok: true, validationPaused: false, validationPausedUntil: '' };
  }
  var hours = Math.min(24, Math.max(1, Math.round(Number(body.hours) || 24)));
  var untilMs = Date.now() + (hours * 60 * 60 * 1000);
  props.setProperty('VALIDATION_PAUSED_UNTIL', String(untilMs));
  clearAllSecurityLockouts_();
  var untilIso = new Date(untilMs).toISOString();
  recordSecurityEvent_('VALIDATION_PAUSED', actor.name + ' paused strict validation for ' + hours + 'h (cleared lockouts)');
  return { ok: true, validationPaused: true, validationPausedUntil: untilIso };
}

function handleRevokeAllSessions_(actor) {
  if (!isEffectiveAdmin_(actor)) {
    return { ok: false, error: 'Only Admins (AJ or Meg) can sign out all devices.' };
  }
  revokeAllSessions();
  recordSecurityEvent_('SESSIONS_REVOKED', actor.name + ' signed out all devices');
  return { ok: true };
}

function isPinResetRequired_(storedPin) {
  var s = String(storedPin || '').trim();
  return !s || s.toUpperCase() === 'RESET';
}

function validateNewPin_(pin) {
  var s = String(pin || '').trim();
  if (!/^\d{4,8}$/.test(s)) {
    return 'PIN must be 4 to 8 numbers (digits only). We recommend 6 digits for stronger security.';
  }
  if (!isValidationPaused_() && (
    /^(\d)\1+$/.test(s) ||
    '0123456789'.indexOf(s) !== -1 ||
    '9876543210'.indexOf(s) !== -1 ||
    ['1122', '1212', '2580', '0001', '0002', '0003', '0004'].indexOf(s) !== -1
  )) {
    return 'Please choose a less predictable PIN (avoid repeated or sequential digits like 1234 or 0000).';
  }
  return '';
}

function hashPin_(pin) {
  var salt = Utilities.getUuid().replace(/-/g, '').slice(0, 12);
  var hashBytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, salt + ':' + String(pin).trim());
  var hex = hashBytes.map(function(b) {
    var v = (b < 0 ? b + 256 : b).toString(16);
    return v.length === 1 ? '0' + v : v;
  }).join('');
  return 'sha256:' + salt + ':' + hex;
}

/**
 * Lets a user choose their own personal PIN on first sign-in or after an Admin PIN reset.
 * Stored as a salted SHA-256 hash so nobody (even viewing the sheet) can read their PIN.
 */
function handleSetupPin_(body) {
  var userId = String(body.userId || '').trim();
  var newPin = String(body.newPin || '').trim();
  if (!userId) return { ok: false, error: 'Missing profile selection.' };

  var lockMsg = checkLoginLockout_(userId);
  if (lockMsg) return { ok: false, locked: true, error: lockMsg };

  var err = validateNewPin_(newPin);
  if (err) return { ok: false, error: err };

  var profiles = loadAllProfiles_();
  var user = findProfileById_(profiles, userId);
  if (!user || !user.active) {
    return { ok: false, error: 'Profile not found or inactive.' };
  }
  if (!isPinResetRequired_(user.pin)) {
    return { ok: false, error: 'This profile already has a PIN set. Enter your PIN to sign in, or ask an Admin to reset it.' };
  }

  var sheet = getSheet_('Profiles');
  var found = findRowById_(sheet, 'UserID', user.userId);
  if (!found) return { ok: false, error: 'Profile row not found.' };

  var hashed = hashPin_(newPin);
  updateRowByMap_(sheet, found.rowNumber, { 'Pin': hashed });
  user.pin = hashed;
  clearLoginFailures_(user.userId);
  recordSecurityEvent_('PIN_SET', user.name + ' created a personal PIN');

  return buildLoginSuccess_(user, null, profiles);
}

/**
 * Verifies login using either:
 * 1. The selected user's own personal PIN, OR
 * 2. Any active Admin's PIN (AJ or Meg), allowing Admins to sign straight into any profile.
 */
function handleLogin_(body) {
  var userId = String(body.userId || '').trim();
  var pin = String(body.pin || '').trim();
  if (!userId || !pin) {
    return { ok: false, error: 'Please select a profile and enter your PIN.' };
  }

  var lockMsg = checkLoginLockout_(userId);
  if (lockMsg) return { ok: false, locked: true, error: lockMsg };

  var profiles = loadAllProfiles_();
  var user = findProfileById_(profiles, userId);
  if (!user || !user.active) {
    recordLoginFailure_(userId, userId);
    return { ok: false, error: 'Profile not found or inactive.' };
  }

  var matchedOwnPin = !isPinResetRequired_(user.pin) && verifyPinValue_(pin, user.pin);
  var viaAdmin = null;

  if (!matchedOwnPin) {
    // Allow any active Admin (AJ or Meg) to sign into any user's profile with their Admin PIN
    for (var i = 0; i < profiles.length; i++) {
      var candidate = profiles[i];
      if (candidate.active && candidate.role === 'Admin' && !isPinResetRequired_(candidate.pin)) {
        if (verifyPinValue_(pin, candidate.pin)) {
          viaAdmin = candidate;
          break;
        }
      }
    }
  }

  if (!matchedOwnPin && !viaAdmin) {
    recordLoginFailure_(user.userId, user.name);
    if (isPinResetRequired_(user.pin)) {
      return { ok: false, error: 'Please create your personal PIN first (or enter an Admin PIN).' };
    }
    return { ok: false, error: 'Incorrect PIN. Please try again.' };
  }

  clearLoginFailures_(user.userId);
  recordSecurityEvent_('LOGIN_OK', viaAdmin ? (viaAdmin.name + ' opened ' + user.name + '\'s profile') : (user.name + ' signed in'));
  return buildLoginSuccess_(user, viaAdmin, profiles);
}

function buildLoginSuccess_(user, viaAdmin, profiles) {
  var effectiveActor = Object.assign({}, user);
  if (viaAdmin && !sameId_(viaAdmin.userId, user.userId)) {
    effectiveActor.impersonatedBy = { userId: viaAdmin.userId, name: viaAdmin.name };
    effectiveActor.effectiveAdmin = true;
  }

  var token = createSessionToken_(user, viaAdmin);
  var accessible = profiles
    .filter(function(p) { return p.active && canViewProfile_(effectiveActor, p); })
    .map(function(p) {
      return {
        userId: p.userId,
        name: p.name,
        role: p.role,
        canWrite: canWriteProfile_(effectiveActor, p),
        canDelete: canDeleteProfile_(effectiveActor, p)
      };
    });

  return {
    ok: true,
    token: token,
    user: {
      userId: user.userId,
      name: user.name,
      role: user.role,
      impersonatedBy: effectiveActor.impersonatedBy ? effectiveActor.impersonatedBy.name : '',
      isAdminSession: isEffectiveAdmin_(effectiveActor)
    },
    accessibleProfiles: accessible,
    ntfyTopicHint: (isEffectiveAdmin_(effectiveActor) || isFamilyManager_(effectiveActor)) ? getConfig_('NTFY_FAMILY_TOPIC') : ''
  };
}

/**
 * Any signed-in user can change their own PIN to any 4-8 digit PIN of their choice.
 */
function handleChangePin_(actor, body) {
  var currentPin = String(body.currentPin || '').trim();
  var newPin = String(body.newPin || '').trim();
  var err = validateNewPin_(newPin);
  if (err) return { ok: false, error: err };

  var profiles = loadAllProfiles_();
  var fresh = findProfileById_(profiles, actor.userId);
  if (!fresh || !fresh.active) return { ok: false, error: 'Profile not found.' };

  var verified = false;
  if (isPinResetRequired_(fresh.pin)) {
    verified = true;
  } else if (verifyPinValue_(currentPin, fresh.pin)) {
    verified = true;
  } else if (actor.impersonatedBy) {
    var impAdmin = findProfileById_(profiles, actor.impersonatedBy.userId);
    if (impAdmin && verifyPinValue_(currentPin, impAdmin.pin)) verified = true;
  }

  if (!verified) {
    return { ok: false, error: 'Current PIN is incorrect.' };
  }

  var sheet = getSheet_('Profiles');
  var found = findRowById_(sheet, 'UserID', fresh.userId);
  if (!found) return { ok: false, error: 'Profile row not found.' };

  updateRowByMap_(sheet, found.rowNumber, { 'Pin': hashPin_(newPin) });
  return { ok: true, message: 'Your personal PIN has been updated securely.' };
}

/**
 * Admin-only (AJ & Meg): resets any family member's PIN so they can choose a new one on next sign-in.
 */
function handleAdminResetPin_(actor, body) {
  if (!isEffectiveAdmin_(actor)) {
    return { ok: false, error: 'Only Admins (AJ or Meg) can reset PINs.' };
  }
  var targetUserId = String(body.targetUserId || '').trim();
  if (!targetUserId) return { ok: false, error: 'Missing targetUserId.' };

  var sheet = getSheet_('Profiles');
  var found = findRowById_(sheet, 'UserID', targetUserId);
  if (!found) return { ok: false, error: 'Profile not found.' };

  updateRowByMap_(sheet, found.rowNumber, { 'Pin': 'RESET' });
  return {
    ok: true,
    targetUserId: targetUserId,
    message: 'PIN reset. ' + (found.obj.Name || targetUserId) + ' will be prompted to choose a new personal PIN on next sign-in.'
  };
}

/**
 * Saves user settings (Email for default GDrive sharing, preferred CloudProvider & CloudFolder)
 * and optionally writes a fresh backup copy into their Google Drive folder.
 */
function handleSaveSettings_(actor, body) {
  var profiles = loadAllProfiles_();
  var targetId = body.targetUserId ? String(body.targetUserId).trim() : actor.userId;
  var target = findProfileById_(profiles, targetId);
  if (!target) return { ok: false, error: 'Profile not found.' };

  // Any user (including Viewer/Elder) can update their own settings; Admin/Family can update profiles they manage
  var allowed = sameId_(actor.userId, target.userId) || canWriteProfile_(actor, target);
  if (!allowed) return { ok: false, error: 'You do not have permission to update settings for this profile.' };

  var email = String(body.email || '').trim();
  var cloudProvider = String(body.cloudProvider || 'Google Drive').trim();
  var cloudFolder = String(body.cloudFolder || '').trim();
  var syncGDriveNow = body.syncGDriveNow === true;

  var userFolder = getOrCreateUserFolder_(target.name);
  var driveFolderUrl = userFolder.getUrl();
  var shareStatus = '';

  // By default, share the user's Drive folder with their Google email if provided
  if (email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    try {
      userFolder.addViewer(email);
      shareStatus = 'Google Drive folder shared with ' + email + '.';
    } catch (e) {
      shareStatus = 'Saved email (note: Google Drive sharing works with Google accounts).';
    }
  }

  var sheet = getSheet_('Profiles');
  var found = findRowById_(sheet, 'UserID', target.userId);
  if (found) {
    updateRowByMap_(sheet, found.rowNumber, {
      'Email': email,
      'CloudProvider': cloudProvider,
      'CloudFolder': cloudFolder,
      'DriveFolderUrl': driveFolderUrl
    });
  }

  var backupUrl = '';
  if (syncGDriveNow) {
    backupUrl = writeUserDriveBackup_(target, userFolder);
  }

  return {
    ok: true,
    email: email,
    cloudProvider: cloudProvider,
    cloudFolder: cloudFolder,
    driveFolderUrl: driveFolderUrl,
    backupUrl: backupUrl,
    shareStatus: shareStatus
  };
}

/**
 * Writes/updates a clean JSON data copy of the user's visits & medicines in their GDrive folder.
 */
function writeUserDriveBackup_(target, userFolder) {
  var today = todayIso_();
  var allRecords = readTabObjects_('Medical Records').filter(function(r) {
    return sameId_(r.UserID, target.userId);
  });
  var allMeds = readTabObjects_('Medicines').filter(function(m) {
    return sameId_(m.UserID, target.userId);
  });

  var snapshot = {
    exportedAt: new Date().toISOString(),
    profile: { userId: target.userId, name: target.name, role: target.role },
    medicalRecords: allRecords,
    medicines: allMeds
  };

  var fileName = target.name.replace(/[^a-zA-Z0-9]+/g, '_') + '_Medical_Backup_' + today + '.json';
  var existing = userFolder.getFilesByName(fileName);
  var file;
  var jsonStr = JSON.stringify(snapshot, null, 2);
  if (existing.hasNext()) {
    file = existing.next();
    file.setContent(jsonStr);
  } else {
    file = userFolder.createFile(fileName, jsonStr, MimeType.PLAIN_TEXT);
  }
  return file.getUrl();
}

function resolveCanonicalProfileKey_(profile) {
  if (!profile) return '';
  var uid = String(profile.userId || '').trim().toUpperCase();
  if (PROFILE_ACCESS_MAP[uid] || ['J', 'L', 'B1', 'R', 'A', 'M', 'P', 'B2', 'Z'].indexOf(uid) !== -1) {
    return uid;
  }
  var nm = String(profile.name || '').trim().toLowerCase();
  if (nm === 'priya' || nm.indexOf('priyadarshini') !== -1) return 'P';
  if (nm === 'binoy' || nm.indexOf('kattipeedikkal') !== -1) return 'B2';
  if (nm === 'zoya' || nm.indexOf('zoya') !== -1) return 'Z';
  if (nm === 'jyothi' || nm.indexOf('jyotheendar') !== -1) return 'J';
  if (nm === 'leela' || nm.indexOf('leela') !== -1) return 'L';
  if (nm === 'basavaraj' || nm === 'basava' || nm.indexOf('basavaraj') !== -1) return 'B1';
  if (nm === 'renuka' || nm.indexOf('renuka') !== -1) return 'R';
  if (nm === 'aj' || nm === 'aju' || nm.indexOf('ajay') !== -1) return 'A';
  if (nm === 'meg' || nm.indexOf('meghana') !== -1 || nm.indexOf('meghna') !== -1) return 'M';
  return uid;
}

function isTargetInScopedAccess_(actor, target) {
  if (!actor || !target) return false;
  var actorKey = resolveCanonicalProfileKey_(actor);
  var targetKey = resolveCanonicalProfileKey_(target);
  var allowed = PROFILE_ACCESS_MAP[actorKey];
  if (allowed) {
    return allowed.indexOf(targetKey) !== -1;
  }
  return false;
}

function isFamilyManager_(actor) {
  if (!actor) return false;
  var key = resolveCanonicalProfileKey_(actor);
  return key === 'P' || key === 'B2' || actor.role === 'Family';
}

function canViewProfile_(actor, target) {
  if (!actor || !target) return false;
  if (isEffectiveAdmin_(actor)) return true;
  if (sameId_(actor.userId, target.userId)) return true;
  var actorKey = resolveCanonicalProfileKey_(actor);
  if (PROFILE_ACCESS_MAP[actorKey]) {
    if (isTargetInScopedAccess_(actor, target)) return true;
  }
  if (isFamilyManager_(actor)) {
    return target.role === 'Elder' || resolveCanonicalProfileKey_(target) === 'Z';
  }
  return false;
}

function canWriteProfile_(actor, target) {
  if (!actor || !target) return false;
  if (isEffectiveAdmin_(actor)) return true;
  if (sameId_(actor.userId, target.userId)) return true;
  if (isFamilyManager_(actor)) {
    var actorKey = resolveCanonicalProfileKey_(actor);
    if (PROFILE_ACCESS_MAP[actorKey] && isTargetInScopedAccess_(actor, target)) {
      return true;
    }
    return target.role === 'Elder' || resolveCanonicalProfileKey_(target) === 'Z';
  }
  // Elders & Zoya (Viewer) can only write to their own profile (handled by sameId_ above)
  return false;
}

function canDeleteProfile_(actor, target) {
  if (!actor || !target) return false;
  if (isEffectiveAdmin_(actor)) return true;
  if (actor.role === 'Elder') return false;
  if (sameId_(actor.userId, target.userId)) return true;
  if (isFamilyManager_(actor)) {
    var actorKey = resolveCanonicalProfileKey_(actor);
    if (PROFILE_ACCESS_MAP[actorKey] && isTargetInScopedAccess_(actor, target)) {
      return true;
    }
    return target.role === 'Elder' || resolveCanonicalProfileKey_(target) === 'Z';
  }
  // Zoya (Viewer) can delete ONLY on her own profile (handled by sameId_ above)
  return false;
}

// ---------------------------------------------------------------------------
// MEDICAL INSURANCE (WITH AUTOMATIC SPOUSE / SHARED-POLICY SYNC & ALIASES)
// ---------------------------------------------------------------------------

function escapeRegex_(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Matches display names AND official legal names (e.g. A. Jyotheendar Nayar / A. J. Nayar -> J,
 * Priyadarshini J Nayar -> P, AJ Nayar -> A) to active profile UserIDs.
 */
function resolveProfileIdsFromText_(text, profiles) {
  var raw = String(text || '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (!raw) return [];
  var matched = {};

  // 1. Check curated aliases (longest aliases first, respecting boundaries)
  PROFILE_ALIASES.forEach(function(entry) {
    for (var i = 0; i < entry.aliases.length; i++) {
      var alias = entry.aliases[i];
      var re = new RegExp('(^|[\\s,;&/+(])' + escapeRegex_(alias) + '($|[\\s,;&/+)!?.])', 'i');
      if (re.test(raw)) {
        matched[entry.userId.toLowerCase()] = entry.userId;
        break;
      }
    }
  });

  // 2. Also check current profile names from the Profiles sheet dynamically
  (profiles || []).forEach(function(p) {
    if (!p.active || !p.name) return;
    var nm = p.name.toLowerCase().trim();
    if (nm.length < 2) return;
    var re = new RegExp('(^|[\\s,;&/+(])' + escapeRegex_(nm) + '($|[\\s,;&/+)!?.])', 'i');
    if (re.test(raw)) {
      matched[p.userId.toLowerCase()] = p.userId;
    }
  });

  return Object.keys(matched).map(function(k) { return matched[k]; });
}

function getOfficialLegalName_(profile) {
  if (!profile) return '';
  var key = String(profile.userId || '').toUpperCase();
  return OFFICIAL_LEGAL_NAMES[key] || profile.name;
}

function handleSaveInsurance_(actor, body) {
  var profiles = loadAllProfiles_();
  var target = findProfileById_(profiles, body.targetUserId);
  if (!target || !canWriteProfile_(actor, target)) {
    return { ok: false, error: 'You do not have permission to edit insurance for this profile.' };
  }

  var agency = String(body.insuranceAgency || '').trim();
  var policyNumber = String(body.policyNumber || '').trim();
  if (!agency && !policyNumber) {
    return { ok: false, error: 'Please enter at least the Insurance Agency or Policy Number.' };
  }

  var legalName = String(body.legalName || '').trim() || getOfficialLegalName_(target);
  var policyHolder = String(body.policyHolder || '').trim() || legalName;
  var coveredText = String(body.coveredMembersText || '').trim();
  var policyName = String(body.policyName || '').trim();
  var memberId = String(body.memberId || '').trim();
  var tpaName = String(body.tpaName || '').trim();
  var groupEmployer = String(body.groupEmployer || '').trim();
  var sumInsured = String(body.sumInsured || '').trim();
  var validFrom = normalizeDateStr_(body.validFrom);
  var renewalDate = normalizeDateStr_(body.renewalDate);
  var helplinePhone = String(body.helplinePhone || '').trim();
  var agentDetails = String(body.agentDetails || '').trim();
  var claimEmail = String(body.claimEmail || '').trim();
  var notes = String(body.notes || '').trim();
  var attachments = Array.isArray(body.attachments) ? body.attachments : [];
  var nowIso = new Date().toISOString();

  // Build deduplicated list of covered UserIDs from checkboxes + smart name/alias detection
  var coveredMap = {};
  coveredMap[target.userId.toLowerCase()] = target.userId;

  if (Array.isArray(body.coveredUserIds)) {
    body.coveredUserIds.forEach(function(uid) {
      var p = findProfileById_(profiles, uid);
      if (p && p.active) coveredMap[p.userId.toLowerCase()] = p.userId;
    });
  }
  resolveProfileIdsFromText_(legalName + ', ' + policyHolder + ', ' + coveredText, profiles).forEach(function(uid) {
    var p = findProfileById_(profiles, uid);
    if (p && p.active) coveredMap[p.userId.toLowerCase()] = p.userId;
  });

  var coveredIds = Object.keys(coveredMap).map(function(k) { return coveredMap[k]; });
  var coveredDisplayNames = coveredIds.map(function(uid) {
    var p = findProfileById_(profiles, uid);
    return p ? p.name : uid;
  });
  var coveredSummary = coveredText || coveredDisplayNames.join(', ');

  var sheet = ensureSheetExists_('Insurance');
  var existingId = body.insuranceId ? String(body.insuranceId).trim() : '';
  var sharedGroupId = '';
  var fileUrl = '';
  var fileIds = '';

  if (existingId) {
    var existingRow = findRowById_(sheet, 'InsuranceID', existingId);
    if (!existingRow) return { ok: false, error: 'Insurance policy not found.' };
    if (!sameId_(existingRow.obj.UserID, target.userId)) {
      return { ok: false, error: 'Insurance policy does not belong to target profile.' };
    }
    sharedGroupId = String(existingRow.obj.SharedGroupID || '').trim();
    fileUrl = String(existingRow.obj['File URL'] || '');
    fileIds = String(existingRow.obj['File IDs'] || '');
  }

  if (coveredIds.length > 1 && !sharedGroupId) {
    sharedGroupId = generateId_('POLGRP');
  }

  if (attachments.length > 0) {
    var safeAgency = (agency || 'Insurance').replace(/[^a-zA-Z0-9]+/g, '_');
    var uploaded = saveAttachmentsToDrive_(target.name, 'Insurance_' + safeAgency + '_' + todayIso_(), attachments);
    if (uploaded.url) {
      fileUrl = uploaded.url;
      fileIds = fileIds ? (fileIds + ',' + uploaded.ids.join(',')) : uploaded.ids.join(',');
    }
  }

  var sharedFields = {
    'SharedGroupID': sharedGroupId,
    'Policy Holder': policyHolder,
    'Covered Members': coveredSummary,
    'Insurance Agency': agency,
    'Policy Name': policyName,
    'Policy Number': policyNumber,
    'TPA Name': tpaName,
    'Group / Employer': groupEmployer,
    'Sum Insured': sumInsured,
    'Valid From': validFrom,
    'Renewal Date': renewalDate,
    'Helpline Phone': helplinePhone,
    'Agent Details': agentDetails,
    'Claim Email / Portal': claimEmail,
    'Notes / Co-Pay': notes,
    'File URL': fileUrl,
    'File IDs': fileIds,
    'Updated At': nowIso
  };

  // Save/update primary user's row
  var primaryInsuranceId = existingId || generateId_('INS');
  var primaryRowMap = Object.assign({}, sharedFields, {
    'InsuranceID': primaryInsuranceId,
    'UserID': target.userId,
    'Legal Name': legalName,
    'Member ID / UHID': memberId
  });

  if (existingId) {
    var foundPrimary = findRowById_(sheet, 'InsuranceID', existingId);
    updateRowByMap_(sheet, foundPrimary.rowNumber, primaryRowMap);
  } else {
    appendRowByMap_(sheet, primaryRowMap);
  }

  // Automatically sync/copy policy into every other covered spouse/family member's profile!
  var syncedNames = [];
  if (sharedGroupId && coveredIds.length > 1) {
    var allInsRows = readTabRowsWithIndex_('Insurance');
    coveredIds.forEach(function(uid) {
      if (sameId_(uid, target.userId)) return;
      var memberProfile = findProfileById_(profiles, uid);
      if (!memberProfile) return;

      // Find if this spouse/member already has a row for this SharedGroupID (or same Policy Number)
      var existingMemberRow = null;
      for (var i = 0; i < allInsRows.length; i++) {
        var rowObj = allInsRows[i].obj;
        if (!sameId_(rowObj.UserID, memberProfile.userId)) continue;
        if (String(rowObj.SharedGroupID || '').trim() === sharedGroupId ||
            (policyNumber && String(rowObj['Policy Number'] || '').trim().toLowerCase() === policyNumber.toLowerCase())) {
          existingMemberRow = allInsRows[i];
          break;
        }
      }

      if (existingMemberRow) {
        var memberUpdate = Object.assign({}, sharedFields, {
          'Legal Name': existingMemberRow.obj['Legal Name'] || getOfficialLegalName_(memberProfile)
        });
        // Keep member's own personal Member ID / UHID if already set; otherwise copy if blank
        if (!existingMemberRow.obj['Member ID / UHID'] && memberId) {
          memberUpdate['Member ID / UHID'] = memberId;
        }
        updateRowByMap_(sheet, existingMemberRow.rowNumber, memberUpdate);
      } else {
        appendRowByMap_(sheet, Object.assign({}, sharedFields, {
          'InsuranceID': generateId_('INS'),
          'UserID': memberProfile.userId,
          'Legal Name': getOfficialLegalName_(memberProfile),
          'Member ID / UHID': memberId
        }));
      }
      syncedNames.push(memberProfile.name);
    });
  }

  return {
    ok: true,
    insuranceId: primaryInsuranceId,
    sharedGroupId: sharedGroupId,
    syncedNames: syncedNames
  };
}

function handleDeleteInsurance_(actor, body) {
  var insId = String(body.insuranceId || '').trim();
  if (!insId) return { ok: false, error: 'Missing insuranceId.' };

  var sheet = ensureSheetExists_('Insurance');
  var found = findRowById_(sheet, 'InsuranceID', insId);
  if (!found) return { ok: false, error: 'Insurance policy not found.' };

  var profiles = loadAllProfiles_();
  var target = findProfileById_(profiles, found.obj.UserID);
  if (!target || !canDeleteProfile_(actor, target)) {
    return { ok: false, error: 'You do not have permission to delete insurance for this profile.' };
  }

  // Only trash Drive files if no other profile's shared insurance row references them
  var idsRaw = String(found.obj['File IDs'] || '').trim();
  if (idsRaw) {
    var otherRows = readTabRowsWithIndex_('Insurance').filter(function(r) {
      return !sameId_(r.obj.InsuranceID, insId);
    });
    idsRaw.split(',').forEach(function(fid) {
      fid = fid.trim();
      if (!fid) return;
      var stillUsed = otherRows.some(function(r) {
        return String(r.obj['File IDs'] || '').indexOf(fid) !== -1;
      });
      if (!stillUsed) {
        try { DriveApp.getFileById(fid).setTrashed(true); } catch (e) {}
      }
    });
  }

  sheet.deleteRow(found.rowNumber);
  return { ok: true };
}

// ---------------------------------------------------------------------------
// ZOYA'S DOCTOR / HOSPITAL EXPERIENCE RATINGS (VISIT REVIEWS)
// ---------------------------------------------------------------------------

function handleSaveReview_(actor, body) {
  var profiles = loadAllProfiles_();
  var target = findProfileById_(profiles, body.targetUserId);
  if (!target || !canWriteProfile_(actor, target)) {
    return { ok: false, error: 'You do not have permission to add or edit ratings for this profile.' };
  }

  var hospitalName = String(body.hospitalName || '').trim();
  var doctorName = String(body.doctorName || '').trim();
  if (!hospitalName && !doctorName) {
    return { ok: false, error: 'Please enter a Hospital or Doctor name.' };
  }

  var dateStr = normalizeDateStr_(body.date) || todayIso_();
  var linkedRecord = String(body.linkedRecord || '').trim();
  var preferredPerson = String(body.preferredPerson || '').trim();
  var stars = Math.min(5, Math.max(1, Math.round(toNumber_(body.stars) || 5)));
  var points = Math.max(0, Math.min(1000, Math.round(toNumber_(body.points))));
  var liked = String(body.liked || '').trim();
  var disliked = String(body.disliked || '').trim();
  var nowIso = new Date().toISOString();

  var sheet = ensureSheetExists_('Visit Reviews');
  var existingId = body.reviewId ? String(body.reviewId).trim() : '';

  if (existingId) {
    var found = findRowById_(sheet, 'ReviewID', existingId);
    if (!found) return { ok: false, error: 'Rating not found.' };
    if (!sameId_(found.obj.UserID, target.userId)) {
      return { ok: false, error: 'Rating does not belong to target profile.' };
    }
    updateRowByMap_(sheet, found.rowNumber, {
      'Linked Record': linkedRecord,
      'Date': dateStr,
      'Hospital Name': hospitalName,
      'Doctor Name': doctorName,
      'Preferred Person': preferredPerson,
      'Stars': stars,
      'Points': points,
      'Liked': liked,
      'Disliked': disliked,
      'Updated At': nowIso
    });
    return { ok: true, reviewId: existingId };
  }

  var reviewId = generateId_('REV');
  appendRowByMap_(sheet, {
    'ReviewID': reviewId,
    'UserID': target.userId,
    'Linked Record': linkedRecord,
    'Date': dateStr,
    'Hospital Name': hospitalName,
    'Doctor Name': doctorName,
    'Preferred Person': preferredPerson,
    'Stars': stars,
    'Points': points,
    'Liked': liked,
    'Disliked': disliked,
    'Updated At': nowIso
  });
  return { ok: true, reviewId: reviewId };
}

function handleDeleteReview_(actor, body) {
  var reviewId = String(body.reviewId || '').trim();
  if (!reviewId) return { ok: false, error: 'Missing reviewId.' };

  var sheet = ensureSheetExists_('Visit Reviews');
  var found = findRowById_(sheet, 'ReviewID', reviewId);
  if (!found) return { ok: false, error: 'Rating not found.' };

  var profiles = loadAllProfiles_();
  var target = findProfileById_(profiles, found.obj.UserID);
  if (!target || !canDeleteProfile_(actor, target)) {
    return { ok: false, error: 'You do not have permission to delete ratings for this profile.' };
  }

  sheet.deleteRow(found.rowNumber);
  return { ok: true };
}

function ensureSheetExists_(tabName) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(tabName);
  if (!sheet) {
    sheet = ss.insertSheet(tabName);
    var headers = SHEET_SCHEMAS[tabName] || [];
    if (headers.length > 0) {
      sheet.appendRow(headers);
      sheet.getRange(1, 1, 1, headers.length).setFontWeight('bold').setBackground('#eff6ff');
      sheet.setFrozenRows(1);
    }
  }
  return sheet;
}

function createSessionToken_(user, viaAdmin) {
  var props = PropertiesService.getScriptProperties();
  var secret = props.getProperty('HMAC_SECRET');
  if (!secret) {
    secret = Utilities.getUuid() + '-' + Utilities.getUuid();
    props.setProperty('HMAC_SECRET', secret);
  }
  var version = props.getProperty('TOKEN_VERSION') || '1';
  var ttlMs = parseInt(getConfig_('SESSION_TTL_DAYS'), 10) * 24 * 60 * 60 * 1000;
  var payloadObj = {
    uid: user.userId,
    adminUid: (viaAdmin && !sameId_(viaAdmin.userId, user.userId)) ? viaAdmin.userId : '',
    v: version,
    exp: Date.now() + ttlMs
  };
  var payloadB64 = Utilities.base64EncodeWebSafe(JSON.stringify(payloadObj));
  var sigBytes = Utilities.computeHmacSha256Signature(payloadB64, secret);
  var sigB64 = Utilities.base64EncodeWebSafe(sigBytes);
  return payloadB64 + '.' + sigB64;
}

function verifySessionToken_(token) {
  if (!token || typeof token !== 'string') return null;
  var parts = token.split('.');
  if (parts.length !== 2) return null;

  var props = PropertiesService.getScriptProperties();
  var secret = props.getProperty('HMAC_SECRET');
  if (!secret) return null;

  var expectedSig = Utilities.base64EncodeWebSafe(
    Utilities.computeHmacSha256Signature(parts[0], secret)
  );
  if (!constantTimeEquals_(parts[1], expectedSig)) return null;

  try {
    var payloadStr = Utilities.newBlob(Utilities.base64DecodeWebSafe(parts[0])).getDataAsString();
    var payload = JSON.parse(payloadStr);
    var currentVersion = props.getProperty('TOKEN_VERSION') || '1';
    if (String(payload.v) !== String(currentVersion)) return null;
    if (!payload.exp || Date.now() > Number(payload.exp)) return null;

    var profiles = loadAllProfiles_();
    var user = findProfileById_(profiles, payload.uid);
    if (!user || !user.active) return null;

    if (payload.adminUid) {
      var admin = findProfileById_(profiles, payload.adminUid);
      if (!admin || !admin.active || admin.role !== 'Admin') return null;
      user.impersonatedBy = { userId: admin.userId, name: admin.name };
      user.effectiveAdmin = true;
    }
    return user;
  } catch (e) {
    return null;
  }
}

function verifyPinValue_(inputPin, storedPin) {
  var s = String(storedPin || '').trim();
  if (!s || s.toUpperCase() === 'RESET') return false;
  var cleanInput = String(inputPin || '').trim();
  if (s.indexOf('sha256:') === 0) {
    var rest = s.slice(7);
    var colonIdx = rest.indexOf(':');
    var toHash = cleanInput;
    var expectedHex = rest.toLowerCase();
    if (colonIdx !== -1) {
      var salt = rest.slice(0, colonIdx);
      expectedHex = rest.slice(colonIdx + 1).toLowerCase();
      toHash = salt + ':' + cleanInput;
    }
    var hashBytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, toHash);
    var hex = hashBytes.map(function(b) {
      var v = (b < 0 ? b + 256 : b).toString(16);
      return v.length === 1 ? '0' + v : v;
    }).join('');
    return constantTimeEquals_(hex, expectedHex);
  }
  return constantTimeEquals_(cleanInput, s);
}

function constantTimeEquals_(a, b) {
  a = String(a);
  b = String(b);
  if (a.length !== b.length) return false;
  var diff = 0;
  for (var i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

// ---------------------------------------------------------------------------
// DATA READ (BOOTSTRAP)
// ---------------------------------------------------------------------------

function handleBootstrap_(actor, body) {
  var profiles = loadAllProfiles_();
  var visibleProfiles = profiles.filter(function(p) {
    return p.active && canViewProfile_(actor, p);
  });
  var visibleMap = {};
  visibleProfiles.forEach(function(p) {
    visibleMap[p.userId.toLowerCase()] = p;
  });

  var requestedId = body.targetUserId ? String(body.targetUserId).trim() : '';
  var activeProfile = null;
  if (requestedId && visibleMap[requestedId.toLowerCase()]) {
    activeProfile = visibleMap[requestedId.toLowerCase()];
  } else {
    // Always land on the signed-in user's own profile by default!
    activeProfile = findProfileById_(visibleProfiles, actor.userId) || visibleProfiles[0];
  }

  var today = todayIso_();
  var allRecords = readTabObjects_('Medical Records');
  var allMeds = readTabObjects_('Medicines');
  var allLogs = readTabObjects_('Checkin Logs');

  // Filter records & meds strictly to profiles this actor is authorized to view
  var recordsByUser = {};
  var medsByUser = {};
  var logsByMed = {};

  allLogs.forEach(function(log) {
    var uidKey = String(log.UserID || '').toLowerCase();
    if (!visibleMap[uidKey]) return;
    var medKey = String(log.MedID || '');
    if (!logsByMed[medKey]) logsByMed[medKey] = [];
    logsByMed[medKey].push({
      logId: log.LogID,
      medId: log.MedID,
      userId: log.UserID,
      date: normalizeDateStr_(log.Date),
      eventType: log['Event Type'] || '',
      expectedQty: toNumber_(log['Expected Qty']),
      actualQty: toNumber_(log['Actual Qty']),
      deltaQty: toNumber_(log['Delta Qty']),
      inferredMissedDays: toNumber_(log['Inferred Missed Days']),
      loggedBy: log['Logged By'] || '',
      note: log.Note || ''
    });
  });

  // Sort logs newest first per medicine
  Object.keys(logsByMed).forEach(function(mid) {
    logsByMed[mid].reverse();
  });

  var familyAlerts = [];
  var familyCheckins = [];
  var familyFollowUps = [];

  allRecords.forEach(function(r) {
    var uidKey = String(r.UserID || '').toLowerCase();
    var owner = visibleMap[uidKey];
    if (!owner) return;

    var rec = {
      recordId: r.RecordID,
      userId: owner.userId,
      date: normalizeDateStr_(r.Date),
      visitType: r['Visit Type'] || 'General',
      specialty: r.Specialty || '',
      doctorClinic: r['Doctor / Clinic'] || '',
      symptoms: r.Symptoms || '',
      notes: r.Notes || '',
      followUpDate: normalizeDateStr_(r['FollowUp Date']),
      docTypes: r['Doc Types'] || '',
      fileUrl: r['File URL'] || '',
      createdBy: r['Created By'] || '',
      updatedAt: r['Updated At'] || ''
    };
    if (!recordsByUser[owner.userId]) recordsByUser[owner.userId] = [];
    recordsByUser[owner.userId].push(rec);

    // Upcoming follow-up within 7 days
    if (rec.followUpDate) {
      var daysUntil = diffCalendarDays_(rec.followUpDate, today);
      if (daysUntil >= 0 && daysUntil <= 7) {
        familyFollowUps.push({
          recordId: rec.recordId,
          userId: owner.userId,
          userName: owner.name,
          followUpDate: rec.followUpDate,
          daysUntil: daysUntil,
          visitType: rec.visitType,
          specialty: rec.specialty,
          doctorClinic: rec.doctorClinic
        });
      }
    }
  });

  allMeds.forEach(function(m) {
    var uidKey = String(m.UserID || '').toLowerCase();
    var owner = visibleMap[uidKey];
    if (!owner) return;

    var computed = computeMedicineState_(m, today);
    var medLogs = logsByMed[m.MedID] || [];
    var latestCheckin = medLogs.length > 0 ? medLogs[0] : null;

    var medObj = {
      medId: m.MedID,
      userId: owner.userId,
      linkedRecord: m['Linked Record'] || '',
      medicineName: m['Medicine Name'] || '',
      medType: m['Med Type'] || 'Pill/Tablet',
      courseType: computed.courseType,
      dailyDose: computed.dailyDose,
      timing: m.Timing || '',
      foodTiming: m['Food Timing'] || '',
      notes: m.Notes || '',
      status: m.Status || 'Active',
      inventory: computed.baseInventory,
      inventoryAsOf: computed.inventoryAsOf,
      lastVerifiedDate: computed.lastVerifiedDate,
      refillAlertDays: computed.alertDays,
      remainingQty: computed.remainingQty,
      daysRemaining: computed.daysRemaining,
      depletionDate: computed.depletionDate,
      daysSinceCheck: computed.daysSinceCheck,
      alertLevel: computed.alertLevel, // 'urgent' | 'buy_soon' | 'verify_due' | 'ok' | 'none'
      latestLog: latestCheckin,
      recentLogs: medLogs.slice(0, 5),
      updatedAt: m['Updated At'] || ''
    };

    if (!medsByUser[owner.userId]) medsByUser[owner.userId] = [];
    medsByUser[owner.userId].push(medObj);

    if (medObj.status === 'Active') {
      if (computed.alertLevel === 'urgent' || computed.alertLevel === 'buy_soon') {
        familyAlerts.push({
          medId: medObj.medId,
          userId: owner.userId,
          userName: owner.name,
          medicineName: medObj.medicineName,
          medType: medObj.medType,
          remainingQty: computed.remainingQty,
          daysRemaining: computed.daysRemaining,
          depletionDate: computed.depletionDate,
          alertLevel: computed.alertLevel
        });
      } else if (computed.alertLevel === 'verify_due') {
        familyCheckins.push({
          medId: medObj.medId,
          userId: owner.userId,
          userName: owner.name,
          medicineName: medObj.medicineName,
          medType: medObj.medType,
          expectedQty: computed.remainingQty,
          daysRemaining: computed.daysRemaining,
          daysSinceCheck: computed.daysSinceCheck
        });
      }
    }
  });

  // Sort records newest date first
  Object.keys(recordsByUser).forEach(function(uid) {
    recordsByUser[uid].sort(function(a, b) {
      return (b.date || '').localeCompare(a.date || '');
    });
  });

  // Sort medicines: Active first, then lowest daysRemaining first
  Object.keys(medsByUser).forEach(function(uid) {
    medsByUser[uid].sort(function(a, b) {
      if (a.status !== b.status) return a.status === 'Active' ? -1 : 1;
      var da = a.daysRemaining === null ? 99999 : a.daysRemaining;
      var db = b.daysRemaining === null ? 99999 : b.daysRemaining;
      return da - db;
    });
  });

  familyAlerts.sort(function(a, b) { return a.daysRemaining - b.daysRemaining; });
  familyFollowUps.sort(function(a, b) { return a.daysUntil - b.daysUntil; });

  var isAdmin = isEffectiveAdmin_(actor);
  var accessibleList = visibleProfiles.map(function(p) {
    return {
      userId: p.userId,
      name: p.name,
      role: p.role,
      canWrite: canWriteProfile_(actor, p),
      canDelete: canDeleteProfile_(actor, p)
    };
  });

  var profileSettingsByUser = {};
  visibleProfiles.forEach(function(p) {
    profileSettingsByUser[p.userId] = {
      email: p.email || '',
      cloudProvider: p.cloudProvider || 'Google Drive',
      cloudFolder: p.cloudFolder || '',
      driveFolderUrl: p.driveFolderUrl || '',
      needsPinSetup: isPinResetRequired_(p.pin)
    };
  });

  var adminProfilesList = isAdmin ? profiles.filter(function(p) { return p.active; }).map(function(p) {
    return {
      userId: p.userId,
      name: p.name,
      role: p.role,
      needsPinSetup: isPinResetRequired_(p.pin)
    };
  }) : [];

  var familyDirectory = profiles.filter(function(p) { return p.active; }).map(function(p) {
    return {
      userId: p.userId,
      name: p.name,
      role: p.role,
      legalName: getOfficialLegalName_(p)
    };
  });

  // Load Insurance policies (if tab exists) filtered strictly to visible profiles
  var insuranceByUser = {};
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  if (ss.getSheetByName('Insurance')) {
    readTabObjects_('Insurance').forEach(function(ins) {
      var uidKey = String(ins.UserID || '').toLowerCase();
      var owner = visibleMap[uidKey];
      if (!owner) return;
      var item = {
        insuranceId: ins.InsuranceID || '',
        sharedGroupId: ins.SharedGroupID || '',
        userId: owner.userId,
        legalName: ins['Legal Name'] || getOfficialLegalName_(owner),
        policyHolder: ins['Policy Holder'] || '',
        coveredMembers: ins['Covered Members'] || '',
        insuranceAgency: ins['Insurance Agency'] || '',
        policyName: ins['Policy Name'] || '',
        policyNumber: ins['Policy Number'] || '',
        memberId: ins['Member ID / UHID'] || '',
        tpaName: ins['TPA Name'] || '',
        groupEmployer: ins['Group / Employer'] || '',
        sumInsured: ins['Sum Insured'] || '',
        validFrom: normalizeDateStr_(ins['Valid From']),
        renewalDate: normalizeDateStr_(ins['Renewal Date']),
        helplinePhone: ins['Helpline Phone'] || '',
        agentDetails: ins['Agent Details'] || '',
        claimEmail: ins['Claim Email / Portal'] || '',
        notes: ins['Notes / Co-Pay'] || '',
        fileUrl: ins['File URL'] || '',
        updatedAt: ins['Updated At'] || ''
      };
      if (!insuranceByUser[owner.userId]) insuranceByUser[owner.userId] = [];
      insuranceByUser[owner.userId].push(item);
    });
  }

  // Load Zoya's / user's Doctor & Hospital Ratings (if tab exists)
  var reviewsByUser = {};
  if (ss.getSheetByName('Visit Reviews')) {
    readTabObjects_('Visit Reviews').forEach(function(rev) {
      var uidKey = String(rev.UserID || '').toLowerCase();
      var owner = visibleMap[uidKey];
      if (!owner) return;
      var item = {
        reviewId: rev.ReviewID || '',
        userId: owner.userId,
        linkedRecord: rev['Linked Record'] || '',
        date: normalizeDateStr_(rev.Date),
        hospitalName: rev['Hospital Name'] || '',
        doctorName: rev['Doctor Name'] || '',
        preferredPerson: rev['Preferred Person'] || '',
        stars: Math.min(5, Math.max(1, Math.round(toNumber_(rev.Stars) || 5))),
        points: Math.max(0, Math.round(toNumber_(rev.Points))),
        liked: rev.Liked || '',
        disliked: rev.Disliked || '',
        updatedAt: rev['Updated At'] || ''
      };
      if (!reviewsByUser[owner.userId]) reviewsByUser[owner.userId] = [];
      reviewsByUser[owner.userId].push(item);
    });
    Object.keys(reviewsByUser).forEach(function(uid) {
      reviewsByUser[uid].sort(function(a, b) {
        return (b.date || '').localeCompare(a.date || '');
      });
    });
  }

  // Load latest saved Bi-Monthly / GDrive summary metadata (instant read from ScriptProperties)
  var summaryReportsByUser = {};
  var scriptProps = PropertiesService.getScriptProperties();
  visibleProfiles.forEach(function(p) {
    var rawMeta = scriptProps.getProperty('BIMONTHLY_META_' + String(p.userId).toUpperCase());
    if (rawMeta) {
      try { summaryReportsByUser[p.userId] = JSON.parse(rawMeta); } catch (e) {}
    }
  });

  var pauseUntilMs = isAdmin ? getValidationPauseUntil_() : 0;

  return {
    ok: true,
    backendVersion: '2027-01-01-v11',
    today: today,
    user: {
      userId: actor.userId,
      name: actor.name,
      role: actor.role,
      impersonatedBy: actor.impersonatedBy ? actor.impersonatedBy.name : '',
      isAdminSession: isAdmin
    },
    activeProfileId: activeProfile ? activeProfile.userId : actor.userId,
    accessibleProfiles: accessibleList,
    familyDirectory: familyDirectory,
    profileSettingsByUser: profileSettingsByUser,
    summaryReportsByUser: summaryReportsByUser,
    adminProfilesList: adminProfilesList,
    securityStatus: isAdmin ? {
      gateEnabled: isFamilyGateEnabled_(),
      validationPaused: pauseUntilMs > Date.now(),
      validationPausedUntil: pauseUntilMs > Date.now() ? new Date(pauseUntilMs).toISOString() : '',
      recentEvents: getSecurityEvents_()
    } : null,
    recordsByUser: recordsByUser,
    medsByUser: medsByUser,
    insuranceByUser: insuranceByUser,
    reviewsByUser: reviewsByUser,
    familyAlerts: familyAlerts,
    familyCheckins: familyCheckins,
    familyFollowUps: familyFollowUps,
    ntfyTopicHint: (isAdmin || isFamilyManager_(actor)) ? getConfig_('NTFY_FAMILY_TOPIC') : ''
  };
}

// ---------------------------------------------------------------------------
// DOCTOR VISITS (CREATE / UPDATE / DELETE + MULTI-PAGE DRIVE PDF)
// ---------------------------------------------------------------------------

function handleSaveRecord_(actor, body) {
  var profiles = loadAllProfiles_();
  var target = findProfileById_(profiles, body.targetUserId);
  if (!target || !canWriteProfile_(actor, target)) {
    return { ok: false, error: 'You do not have permission to edit records for this profile.' };
  }

  var dateStr = normalizeDateStr_(body.date) || todayIso_();
  var visitType = String(body.visitType || 'General').trim();
  var specialty = String(body.specialty || '').trim();
  var doctorClinic = String(body.doctorClinic || '').trim();
  var symptoms = String(body.symptoms || 'No symptoms').trim();
  var notes = String(body.notes || '').trim();
  var followUpDate = normalizeDateStr_(body.followUpDate);
  var docTypes = String(body.docTypes || '').trim();
  var attachments = Array.isArray(body.attachments) ? body.attachments : [];
  var nowIso = new Date().toISOString();

  var sheet = getSheet_('Medical Records');
  var existingRecordId = body.recordId ? String(body.recordId).trim() : '';

  var fileUrl = '';
  var fileIds = '';

  if (existingRecordId) {
    var existingRow = findRowById_(sheet, 'RecordID', existingRecordId);
    if (!existingRow) {
      return { ok: false, error: 'Visit record not found.' };
    }
    if (!sameId_(existingRow.obj.UserID, target.userId)) {
      return { ok: false, error: 'Record does not belong to target profile.' };
    }
    fileUrl = existingRow.obj['File URL'] || '';
    fileIds = existingRow.obj['File IDs'] || '';

    // Append/replace scans if new attachments were provided
    if (attachments.length > 0) {
      var uploaded = saveAttachmentsToDrive_(
        target.name,
        buildScanFileName_(docTypes, visitType, specialty, dateStr),
        attachments
      );
      if (uploaded.url) {
        fileUrl = uploaded.url;
        fileIds = fileIds ? (fileIds + ',' + uploaded.ids.join(',')) : uploaded.ids.join(',');
      }
    }

    updateRowByMap_(sheet, existingRow.rowNumber, {
      'Date': dateStr,
      'Visit Type': visitType,
      'Specialty': specialty,
      'Doctor / Clinic': doctorClinic,
      'Symptoms': symptoms,
      'Notes': notes,
      'FollowUp Date': followUpDate,
      'Doc Types': docTypes,
      'File URL': fileUrl,
      'File IDs': fileIds,
      'Updated At': nowIso
    });

    return { ok: true, recordId: existingRecordId, fileUrl: fileUrl };
  }

  // Creating a brand new record
  var recordId = generateId_('REC');
  if (attachments.length > 0) {
    var created = saveAttachmentsToDrive_(
      target.name,
      buildScanFileName_(docTypes, visitType, specialty, dateStr),
      attachments
    );
    fileUrl = created.url;
    fileIds = created.ids.join(',');
  }

  appendRowByMap_(sheet, {
    'RecordID': recordId,
    'UserID': target.userId,
    'Date': dateStr,
    'Visit Type': visitType,
    'Specialty': specialty,
    'Doctor / Clinic': doctorClinic,
    'Symptoms': symptoms,
    'Notes': notes,
    'FollowUp Date': followUpDate,
    'Doc Types': docTypes,
    'File URL': fileUrl,
    'File IDs': fileIds,
    'Created By': actor.name,
    'Updated At': nowIso
  });

  return { ok: true, recordId: recordId, fileUrl: fileUrl };
}

function handleDeleteRecord_(actor, body) {
  var recordId = String(body.recordId || '').trim();
  if (!recordId) return { ok: false, error: 'Missing recordId.' };

  var sheet = getSheet_('Medical Records');
  var found = findRowById_(sheet, 'RecordID', recordId);
  if (!found) return { ok: false, error: 'Visit record not found.' };

  var profiles = loadAllProfiles_();
  var target = findProfileById_(profiles, found.obj.UserID);
  if (!target || !canDeleteProfile_(actor, target)) {
    return { ok: false, error: 'You do not have permission to delete records.' };
  }

  // Trash linked Drive files safely
  var idsRaw = String(found.obj['File IDs'] || '').trim();
  if (idsRaw) {
    idsRaw.split(',').forEach(function(fid) {
      fid = fid.trim();
      if (!fid) return;
      try { DriveApp.getFileById(fid).setTrashed(true); } catch (e) {}
    });
  } else if (found.obj['File URL']) {
    var m = String(found.obj['File URL']).match(/[-\w]{25,}/);
    if (m) {
      try { DriveApp.getFileById(m[0]).setTrashed(true); } catch (e) {}
    }
  }

  sheet.deleteRow(found.rowNumber);
  return { ok: true };
}

function buildScanFileName_(docTypes, visitType, specialty, dateStr) {
  var prefix = docTypes ? docTypes.replace(/[^a-zA-Z0-9]+/g, '_') : 'VisitDocs';
  var kind = specialty ? (visitType + '_' + specialty) : visitType;
  kind = kind.replace(/[^a-zA-Z0-9]+/g, '_');
  return prefix + '_' + kind + '_' + dateStr;
}

/**
 * Saves uploaded attachments (compressed images and/or PDFs) into Drive under
 * "Family Health Scans/<UserName>/". Multiple images are merged into one clean PDF.
 */
function saveAttachmentsToDrive_(userName, baseName, attachments) {
  var userFolder = getOrCreateUserFolder_(userName);
  var shareWithLink = String(getConfig_('SHARE_SCANS_WITH_LINK')).toLowerCase() === 'true';

  var imageBlobs = [];
  var pdfBlobs = [];

  attachments.forEach(function(att, idx) {
    if (!att || !att.dataUrl) return;
    var parsed = parseDataUrl_(att.dataUrl, (att.name || (baseName + '_' + (idx + 1))));
    if (!parsed) return;
    if (parsed.mimeType === 'application/pdf') {
      pdfBlobs.push(parsed.blob);
    } else if (parsed.mimeType.indexOf('image/') === 0) {
      imageBlobs.push(parsed.blob);
    }
  });

  var createdIds = [];
  var primaryUrl = '';

  // Merge images into one multi-page PDF via temporary Google Doc
  if (imageBlobs.length > 0) {
    var pdfBlob = buildPdfFromImages_(baseName, imageBlobs);
    var pdfFile = userFolder.createFile(pdfBlob);
    if (shareWithLink) {
      pdfFile.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
    }
    createdIds.push(pdfFile.getId());
    primaryUrl = pdfFile.getUrl();
  }

  // Save any directly uploaded PDFs
  pdfBlobs.forEach(function(pBlob, idx) {
    var name = pdfBlobs.length === 1 && !primaryUrl
      ? (baseName + '.pdf')
      : (baseName + '_file' + (idx + 1) + '.pdf');
    pBlob.setName(name);
    var f = userFolder.createFile(pBlob);
    if (shareWithLink) {
      f.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
    }
    createdIds.push(f.getId());
    if (!primaryUrl) primaryUrl = f.getUrl();
  });

  return { url: primaryUrl, ids: createdIds };
}

function buildPdfFromImages_(baseName, imageBlobs) {
  // Primary path: assemble a crisp full-size native PDF 1.4 directly from JPEG bytes
  // (zero wasted margins on right/bottom, zero Google Docs recompression, 10x faster).
  var nativePdf = buildNativeJpegPdf_(baseName, imageBlobs);
  if (nativePdf) return nativePdf;

  // Fallback for non-JPEG / progressive images: fixed 96-DPI full-page Google Doc PDF
  return buildPdfViaDocFallback_(baseName, imageBlobs);
}

function parseJpegInfo_(bytes) {
  if (!bytes || bytes.length < 4) return null;
  if ((bytes[0] & 0xFF) !== 0xFF || (bytes[1] & 0xFF) !== 0xD8) return null;
  var pos = 2;
  var len = bytes.length;
  while (pos < len) {
    while (pos < len && (bytes[pos] & 0xFF) !== 0xFF) pos++;
    while (pos < len && (bytes[pos] & 0xFF) === 0xFF) pos++;
    if (pos >= len) break;
    var marker = bytes[pos++] & 0xFF;
    if (marker === 0xD9 || marker === 0xDA) break; // EOI or SOS
    if (marker === 0x01 || (marker >= 0xD0 && marker <= 0xD8)) continue;
    if (pos + 2 > len) return null;
    var segLen = ((bytes[pos] & 0xFF) << 8) | (bytes[pos + 1] & 0xFF);
    if (segLen < 2 || pos + segLen > len) return null;
    if (marker === 0xC0 || marker === 0xC1) {
      if (segLen < 8) return null;
      var precision = bytes[pos + 2] & 0xFF;
      var height = ((bytes[pos + 3] & 0xFF) << 8) | (bytes[pos + 4] & 0xFF);
      var width = ((bytes[pos + 5] & 0xFF) << 8) | (bytes[pos + 6] & 0xFF);
      var components = bytes[pos + 7] & 0xFF;
      if (width > 0 && height > 0 && (components === 1 || components === 3 || components === 4)) {
        return { width: width, height: height, precision: precision || 8, components: components };
      }
      return null;
    }
    if (marker === 0xC2) {
      // Progressive JPEG: fall back to DocumentApp so all PDF readers render reliably
      return null;
    }
    pos += segLen;
  }
  return null;
}

function buildNativeJpegPdf_(baseName, imageBlobs) {
  var pages = [];
  for (var i = 0; i < imageBlobs.length; i++) {
    var bytes = imageBlobs[i].getBytes();
    var info = parseJpegInfo_(bytes);
    if (!info) return null;

    // Fit page MediaBox to the exact aspect ratio of the cropped scan at full A4 scale
    // so the document fills 100% of the PDF page edge-to-edge with zero wasted space.
    var pageW, pageH;
    if (info.height >= info.width) {
      pageW = 595.28; // Standard A4 portrait width (pt)
      pageH = +(pageW * (info.height / info.width)).toFixed(2);
      if (pageH > 1684) {
        pageH = 1684;
        pageW = Math.max(72, +(pageH * (info.width / info.height)).toFixed(2));
      }
    } else {
      pageW = 841.89; // Standard A4 landscape width (pt)
      pageH = +(pageW * (info.height / info.width)).toFixed(2);
      if (pageH < 72) pageH = 72;
    }

    pages.push({
      bytes: bytes,
      width: info.width,
      height: info.height,
      precision: info.precision,
      components: info.components,
      pageW: pageW,
      pageH: pageH
    });
  }

  var out = [];
  var pushAscii = function(str) {
    for (var idx = 0; idx < str.length; idx++) {
      out.push(str.charCodeAt(idx));
    }
  };
  var pushBytes = function(arr) {
    for (var idx = 0; idx < arr.length; idx++) {
      out.push(arr[idx]);
    }
  };
  var pad10 = function(n) {
    var s = String(n);
    while (s.length < 10) s = '0' + s;
    return s;
  };

  // PDF 1.4 binary header
  pushAscii('%PDF-1.4\n%');
  out.push(-30, -29, -49, -45); // 0xE2 0xE3 0xCF 0xD3
  pushAscii('\n');

  var offsets = [0]; // index 0 is free object 0
  var totalObjs = 2 + pages.length * 3;
  var kidsRefs = [];
  for (var p = 0; p < pages.length; p++) {
    kidsRefs.push((3 + p * 3) + ' 0 R');
  }

  // Object 1: Catalog
  offsets.push(out.length);
  pushAscii('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');

  // Object 2: Pages tree
  offsets.push(out.length);
  pushAscii('2 0 obj\n<< /Type /Pages /Kids [' + kidsRefs.join(' ') + '] /Count ' + pages.length + ' >>\nendobj\n');

  // Page, Content Stream, and Image XObject triplets
  for (var j = 0; j < pages.length; j++) {
    var pg = pages[j];
    var pageObjId = 3 + j * 3;
    var contentObjId = 4 + j * 3;
    var imgObjId = 5 + j * 3;

    var colorSpace = pg.components === 1
      ? '/DeviceGray'
      : (pg.components === 4 ? '/DeviceCMYK' : '/DeviceRGB');
    var extraDecode = pg.components === 4 ? ' /Decode [1 0 1 0 1 0 1 0]' : '';
    var contentStream = 'q\n' + pg.pageW + ' 0 0 ' + pg.pageH + ' 0 0 cm\n/Im0 Do\nQ\n';

    // Page object
    offsets.push(out.length);
    pushAscii(
      pageObjId + ' 0 obj\n' +
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + pg.pageW + ' ' + pg.pageH + '] ' +
      '/Resources << /XObject << /Im0 ' + imgObjId + ' 0 R >> >> ' +
      '/Contents ' + contentObjId + ' 0 R >>\nendobj\n'
    );

    // Content stream object
    offsets.push(out.length);
    pushAscii(
      contentObjId + ' 0 obj\n<< /Length ' + contentStream.length + ' >>\nstream\n' +
      contentStream + 'endstream\nendobj\n'
    );

    // Image XObject
    offsets.push(out.length);
    pushAscii(
      imgObjId + ' 0 obj\n' +
      '<< /Type /XObject /Subtype /Image /Width ' + pg.width + ' /Height ' + pg.height +
      ' /ColorSpace ' + colorSpace + extraDecode +
      ' /BitsPerComponent ' + pg.precision +
      ' /Filter /DCTDecode /Length ' + pg.bytes.length + ' >>\nstream\n'
    );
    pushBytes(pg.bytes);
    pushAscii('\nendstream\nendobj\n');
  }

  // Cross-reference table
  var xrefOffset = out.length;
  pushAscii('xref\n0 ' + (totalObjs + 1) + '\n0000000000 65535 f \n');
  for (var o = 1; o <= totalObjs; o++) {
    pushAscii(pad10(offsets[o]) + ' 00000 n \n');
  }

  pushAscii(
    'trailer\n<< /Size ' + (totalObjs + 1) + ' /Root 1 0 R >>\n' +
    'startxref\n' + xrefOffset + '\n%%EOF\n'
  );

  return Utilities.newBlob(out, MimeType.PDF, baseName + '.pdf');
}

function buildPdfViaDocFallback_(baseName, imageBlobs) {
  var tempDoc = DocumentApp.create('TEMP_' + baseName + '_' + Date.now());
  var body = tempDoc.getBody();
  var marginPt = 12;
  body.setMarginTop(marginPt).setMarginBottom(marginPt).setMarginLeft(marginPt).setMarginRight(marginPt);

  // DocumentApp page size & margins are in points (72 DPI), while InlineImage width/height are in 96-DPI pixels.
  var pageWPt = body.getPageWidth() || 612;
  var pageHPt = body.getPageHeight() || 792;
  var usableW = Math.floor((pageWPt - marginPt * 2) * 96 / 72);
  var usableH = Math.floor((pageHPt - marginPt * 2) * 96 / 72);

  imageBlobs.forEach(function(blob, idx) {
    var para;
    if (idx === 0) {
      para = body.getChild(0).asParagraph();
    } else {
      body.appendPageBreak();
      para = body.appendParagraph('');
    }
    para.setSpacingBefore(0).setSpacingAfter(0).setLineSpacing(1);
    para.setAlignment(DocumentApp.HorizontalAlignment.CENTER);

    var img = para.appendInlineImage(blob);
    var w = img.getWidth();
    var h = img.getHeight();
    if (w > 0 && h > 0) {
      var scale = Math.min(usableW / w, usableH / h);
      img.setWidth(Math.max(1, Math.round(w * scale))).setHeight(Math.max(1, Math.round(h * scale)));
    }
  });

  tempDoc.saveAndClose();
  var tempFile = DriveApp.getFileById(tempDoc.getId());
  var pdfBlob = tempFile.getAs(MimeType.PDF).setName(baseName + '.pdf');
  tempFile.setTrashed(true);
  return pdfBlob;
}

function parseDataUrl_(dataUrl, fallbackName) {
  var match = String(dataUrl).match(/^data:([^;]+);base64,(.+)$/);
  if (!match) return null;
  var mimeType = match[1];
  var bytes = Utilities.base64Decode(match[2]);
  return {
    mimeType: mimeType,
    blob: Utilities.newBlob(bytes, mimeType, fallbackName)
  };
}

// ---------------------------------------------------------------------------
// MEDICINES (CREATE / UPDATE / DELETE / REFILL / WEEKLY VERIFY)
// ---------------------------------------------------------------------------

function handleSaveMedicine_(actor, body) {
  var profiles = loadAllProfiles_();
  var target = findProfileById_(profiles, body.targetUserId);
  if (!target || !canWriteProfile_(actor, target)) {
    return { ok: false, error: 'You do not have permission to edit medicines for this profile.' };
  }

  var medName = String(body.medicineName || '').trim();
  if (!medName) return { ok: false, error: 'Medicine name is required.' };

  var medType = String(body.medType || 'Pill/Tablet').trim();
  var rawCourseType = String(body.courseType || 'Ongoing').trim().toLowerCase();
  var courseType = (rawCourseType === 'course' || rawCourseType === 'single course') ? 'Course' : 'Ongoing';
  var dailyDose = medType === 'Cream/Ointment' ? 0 : Math.max(0, toNumber_(body.dailyDose));
  var inventory = Math.max(0, toNumber_(body.inventory));
  var alertDays = Math.max(1, Math.round(toNumber_(body.refillAlertDays) || toNumber_(getConfig_('DEFAULT_REFILL_ALERT_DAYS')) || 3));
  var status = String(body.status || 'Active').trim();
  var timing = String(body.timing || '').trim();
  var foodTiming = String(body.foodTiming || '').trim();
  var notes = String(body.notes || '').trim();
  var linkedRecord = String(body.linkedRecord || '').trim();
  var today = todayIso_();
  var nowIso = new Date().toISOString();

  var sheet = getSheet_('Medicines');
  ensureColumns_(sheet, ['Course Type']);
  var existingMedId = body.medId ? String(body.medId).trim() : '';

  if (existingMedId) {
    var existingRow = findRowById_(sheet, 'MedID', existingMedId);
    if (!existingRow) return { ok: false, error: 'Medicine not found.' };
    if (!sameId_(existingRow.obj.UserID, target.userId)) {
      return { ok: false, error: 'Medicine does not belong to target profile.' };
    }

    var updates = {
      'Linked Record': linkedRecord,
      'Medicine Name': medName,
      'Med Type': medType,
      'Course Type': courseType,
      'Daily Dose': dailyDose,
      'Timing': timing,
      'Food Timing': foodTiming,
      'Notes': notes,
      'Status': status,
      'Refill Alert Days': alertDays,
      'Updated At': nowIso
    };

    // Only reset Inventory As Of if the user explicitly updated the current stock
    if (body.resetInventory === true) {
      updates['Inventory'] = inventory;
      updates['Inventory As Of'] = today;
      updates['Last Verified Date'] = today;
      updates['Last Alert Date'] = '';
      updates['Last Checkin Date'] = '';
    }

    updateRowByMap_(sheet, existingRow.rowNumber, updates);
    return { ok: true, medId: existingMedId };
  }

  // Create new medicine
  var medId = generateId_('MED');
  appendRowByMap_(sheet, {
    'MedID': medId,
    'UserID': target.userId,
    'Linked Record': linkedRecord,
    'Medicine Name': medName,
    'Med Type': medType,
    'Course Type': courseType,
    'Daily Dose': dailyDose,
    'Timing': timing,
    'Food Timing': foodTiming,
    'Notes': notes,
    'Status': status,
    'Inventory': inventory,
    'Inventory As Of': today,
    'Last Verified Date': today,
    'Refill Alert Days': alertDays,
    'Last Alert Date': '',
    'Last Checkin Date': '',
    'Updated At': nowIso
  });

  return { ok: true, medId: medId };
}

function handleDeleteMedicine_(actor, body) {
  var medId = String(body.medId || '').trim();
  if (!medId) return { ok: false, error: 'Missing medId.' };

  var sheet = getSheet_('Medicines');
  var found = findRowById_(sheet, 'MedID', medId);
  if (!found) return { ok: false, error: 'Medicine not found.' };

  var profiles = loadAllProfiles_();
  var target = findProfileById_(profiles, found.obj.UserID);
  if (!target || !canDeleteProfile_(actor, target)) {
    return { ok: false, error: 'You do not have permission to delete medicines.' };
  }

  sheet.deleteRow(found.rowNumber);
  return { ok: true };
}

/**
 * Adds a refill to current remaining stock (or sets an exact new stock count).
 */
function handleRefillMedicine_(actor, body) {
  var medId = String(body.medId || '').trim();
  var sheet = getSheet_('Medicines');
  var found = findRowById_(sheet, 'MedID', medId);
  if (!found) return { ok: false, error: 'Medicine not found.' };

  var profiles = loadAllProfiles_();
  var target = findProfileById_(profiles, found.obj.UserID);
  if (!target || !canWriteProfile_(actor, target)) {
    return { ok: false, error: 'You do not have permission to refill medicines for this profile.' };
  }

  var today = todayIso_();
  var computed = computeMedicineState_(found.obj, today);
  var mode = String(body.mode || 'add'); // 'add' | 'set'
  var qty = Math.max(0, toNumber_(body.quantity));
  var newTotal = mode === 'set' ? qty : round2_((computed.remainingQty || 0) + qty);

  updateRowByMap_(sheet, found.rowNumber, {
    'Inventory': newTotal,
    'Inventory As Of': today,
    'Last Verified Date': today,
    'Last Alert Date': '',
    'Last Checkin Date': '',
    'Status': 'Active',
    'Updated At': new Date().toISOString()
  });

  appendCheckinLog_({
    medId: medId,
    userId: target.userId,
    date: today,
    eventType: 'REFILL',
    expectedQty: computed.remainingQty || 0,
    actualQty: newTotal,
    deltaQty: round2_(newTotal - (computed.remainingQty || 0)),
    inferredMissedDays: 0,
    loggedBy: actor.name,
    note: String(body.note || (mode === 'add' ? ('Added +' + qty) : ('Set total to ' + qty)))
  });

  return { ok: true, newInventory: newTotal };
}

/**
 * Weekly pill-count verification:
 * - confirmed=true: count matches expected -> resets 7-day timer.
 * - confirmed=false + actualQty: updates balance & infers missed doses if actualQty > expected.
 */
function handleVerifyMedicine_(actor, body) {
  var medId = String(body.medId || '').trim();
  var sheet = getSheet_('Medicines');
  var found = findRowById_(sheet, 'MedID', medId);
  if (!found) return { ok: false, error: 'Medicine not found.' };

  var profiles = loadAllProfiles_();
  var target = findProfileById_(profiles, found.obj.UserID);
  if (!target || !canWriteProfile_(actor, target)) {
    return { ok: false, error: 'You do not have permission to verify medicines for this profile.' };
  }

  var today = todayIso_();
  var computed = computeMedicineState_(found.obj, today);
  var expected = computed.remainingQty || 0;
  var confirmed = body.confirmed === true;
  var actual = confirmed ? expected : Math.max(0, toNumber_(body.actualQty));
  var delta = round2_(actual - expected);
  var inferredMissedDays = (delta > 0 && computed.dailyDose > 0)
    ? round1_(delta / computed.dailyDose)
    : 0;

  var eventType = 'MATCH';
  var note = 'Weekly count confirmed accurate';
  if (!confirmed) {
    if (delta > 0) {
      eventType = 'MISSED_INFERRED';
      note = 'Actual count +' + delta + ' higher than expected (~' + inferredMissedDays + ' days/doses possibly missed)';
    } else if (delta < 0) {
      eventType = 'EXTRA_USED';
      note = 'Actual count ' + delta + ' lower than expected';
    } else {
      eventType = 'MATCH';
      note = 'Verified exact match';
    }
  }

  updateRowByMap_(sheet, found.rowNumber, {
    'Inventory': actual,
    'Inventory As Of': today,
    'Last Verified Date': today,
    'Last Checkin Date': today,
    'Updated At': new Date().toISOString()
  });

  appendCheckinLog_({
    medId: medId,
    userId: target.userId,
    date: today,
    eventType: eventType,
    expectedQty: expected,
    actualQty: actual,
    deltaQty: delta,
    inferredMissedDays: inferredMissedDays,
    loggedBy: actor.name,
    note: String(body.note || note)
  });

  return {
    ok: true,
    eventType: eventType,
    expectedQty: expected,
    actualQty: actual,
    deltaQty: delta,
    inferredMissedDays: inferredMissedDays
  };
}

// ---------------------------------------------------------------------------
// DAILY TRIGGER: REFILL ALERTS, WEEKLY CHECK-INS & FOLLOW-UP REMINDERS
// ---------------------------------------------------------------------------

/**
 * Runs automatically every morning (scheduled by setupFamilyHealth).
 * - <= 3 days left (configurable per med): urgent ntfy.sh push + optional email
 * - 4..7 days left (at weekly check interval): "buy soon" push instead of check-in
 * - > 7 days left & >= 7 days since last verification: weekly pill-count check-in push
 * - Doctor follow-up tomorrow (1 day prior): follow-up reminder push
 */
function runDailyNotifications() {
  var today = todayIso_();
  var profiles = loadAllProfiles_();
  var profileMap = {};
  var familyEmails = [];
  profiles.forEach(function(p) {
    profileMap[p.userId.toLowerCase()] = p;
    if (p.active && (p.role === 'Admin' || p.role === 'Family') && p.email) {
      familyEmails.push(p.email);
    }
  });

  var familyTopic = getConfig_('NTFY_FAMILY_TOPIC');
  var enableEmail = String(getConfig_('ENABLE_EMAIL_BACKUP')).toLowerCase() === 'true';
  var medSheet = getSheet_('Medicines');
  var medRows = readTabRowsWithIndex_('Medicines');

  var stats = { urgentSent: 0, buySoonSent: 0, checkinSent: 0, followUpSent: 0, insuranceSent: 0 };
  var emailLines = [];

  medRows.forEach(function(item) {
    var m = item.obj;
    if (String(m.Status || '').trim() !== 'Active') return;
    if (String(m['Med Type'] || '').trim() === 'Cream/Ointment') return;

    var owner = profileMap[String(m.UserID || '').toLowerCase()];
    if (!owner || !owner.active) return;

    var computed = computeMedicineState_(m, today);
    if (computed.daysRemaining === null) return;

    var unit = getUnitLabel_(m['Med Type']);
    var lastAlertDate = normalizeDateStr_(m['Last Alert Date']);
    var lastCheckinDate = normalizeDateStr_(m['Last Checkin Date']);
    var targetTopic = chooseNotifyTopic_(owner, familyTopic);

    // 1. Urgent refill alert: <= Refill Alert Days (default 3 days before empty through 0)
    if (computed.alertLevel === 'urgent' && lastAlertDate !== today) {
      var urgencyText = computed.daysRemaining === 0
        ? 'OUT OF STOCK (0 days left)'
        : (computed.daysRemaining === 1 ? '1 day left' : computed.daysRemaining + ' days left');
      var title = 'Refill Needed: ' + owner.name + ' - ' + m['Medicine Name'];
      var msg = owner.name + '\'s ' + m['Medicine Name'] + ' has ' + urgencyText +
        ' (~' + computed.remainingQty + ' ' + unit + ' left). Please arrange a refill.';
      var priority = computed.daysRemaining <= 1 ? 'high' : 'default';

      if (targetTopic) sendNtfy_(targetTopic, title, msg, priority, 'warning,pill');
      emailLines.push('[REFILL] ' + msg);
      updateRowByMap_(medSheet, item.rowNumber, { 'Last Alert Date': today });
      stats.urgentSent++;
      return;
    }

    var checkinCooldownOk = !lastCheckinDate || diffCalendarDays_(today, lastCheckinDate) >= 7;

    // 2. Buy-soon warning when 4..7 days remain & 7 days have passed since last check
    if (computed.alertLevel === 'buy_soon' && computed.daysSinceCheck >= 7 && checkinCooldownOk) {
      var bsTitle = 'Buy Soon: ' + owner.name + ' - ' + m['Medicine Name'];
      var bsMsg = owner.name + '\'s ' + m['Medicine Name'] + ' has ~' + computed.daysRemaining +
        ' days left (~' + computed.remainingQty + ' ' + unit + '). Plan to buy a refill soon.';
      if (targetTopic) sendNtfy_(targetTopic, bsTitle, bsMsg, 'default', 'shopping_cart,pill');
      emailLines.push('[BUY SOON] ' + bsMsg);
      updateRowByMap_(medSheet, item.rowNumber, { 'Last Checkin Date': today });
      stats.buySoonSent++;
      return;
    }

    // 3. Weekly pill-count check-in ONLY when > 7 days remain and >= 7 days since last check
    if (computed.alertLevel === 'verify_due' && checkinCooldownOk) {
      var chkTitle = 'Weekly Pill Check: ' + owner.name;
      var chkMsg = 'Does ' + owner.name + ' have about ' + computed.remainingQty + ' ' + unit +
        ' of ' + m['Medicine Name'] + ' left? Open Family Health to confirm or update the count.';
      if (targetTopic) sendNtfy_(targetTopic, chkTitle, chkMsg, 'low', 'clipboard,pill');
      emailLines.push('[WEEKLY CHECK] ' + chkMsg);
      updateRowByMap_(medSheet, item.rowNumber, { 'Last Checkin Date': today });
      stats.checkinSent++;
    }
  });

  // 4. Doctor Follow-Up Reminders (1 day before scheduled follow-up)
  var props = PropertiesService.getScriptProperties();
  var sentFollowUpsKey = 'SENT_FOLLOWUPS_' + today;
  var sentFollowUps = {};
  try { sentFollowUps = JSON.parse(props.getProperty(sentFollowUpsKey) || '{}'); } catch (e) {}

  var records = readTabObjects_('Medical Records');
  records.forEach(function(r) {
    var fDate = normalizeDateStr_(r['FollowUp Date']);
    if (!fDate) return;
    var daysUntil = diffCalendarDays_(fDate, today);
    if (daysUntil !== 1) return;
    if (sentFollowUps[r.RecordID]) return;

    var owner = profileMap[String(r.UserID || '').toLowerCase()];
    if (!owner || !owner.active) return;

    var label = r.Specialty ? (r['Visit Type'] + ' (' + r.Specialty + ')') : (r['Visit Type'] || 'Doctor');
    var clinic = r['Doctor / Clinic'] ? (' at ' + r['Doctor / Clinic']) : '';
    var title = 'Follow-Up Tomorrow: ' + owner.name;
    var msg = owner.name + ' has a ' + label + ' follow-up tomorrow (' + fDate + ')' + clinic + '.';
    var targetTopic = chooseNotifyTopic_(owner, familyTopic);

    if (targetTopic) sendNtfy_(targetTopic, title, msg, 'default', 'calendar,hospital');
    emailLines.push('[FOLLOW-UP] ' + msg);
    sentFollowUps[r.RecordID] = true;
    stats.followUpSent++;
  });
  props.setProperty(sentFollowUpsKey, JSON.stringify(sentFollowUps));

  // 5. Insurance Renewal Reminders (7 days and 1 day before renewal)
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  if (ss.getSheetByName('Insurance')) {
    var sentInsGroups = {};
    readTabObjects_('Insurance').forEach(function(ins) {
      var rDate = normalizeDateStr_(ins['Renewal Date']);
      if (!rDate) return;
      var daysUntil = diffCalendarDays_(rDate, today);
      if (daysUntil !== 7 && daysUntil !== 1) return;
      var dedupeKey = String(ins.SharedGroupID || ins.InsuranceID || '');
      if (sentInsGroups[dedupeKey] || sentFollowUps['INS_' + dedupeKey]) return;

      var owner = profileMap[String(ins.UserID || '').toLowerCase()];
      if (!owner || !owner.active) return;
      var title = 'Insurance Renewal: ' + (ins['Insurance Agency'] || 'Health Policy');
      var msg = (ins['Covered Members'] || owner.name) + ' — policy #' + (ins['Policy Number'] || 'N/A') +
        ' renews in ' + daysUntil + (daysUntil === 1 ? ' day' : ' days') + ' (' + rDate + ').';
      var targetTopic = chooseNotifyTopic_(owner, familyTopic);
      if (targetTopic) sendNtfy_(targetTopic, title, msg, 'default', 'shield,calendar');
      emailLines.push('[INSURANCE] ' + msg);
      sentInsGroups[dedupeKey] = true;
      sentFollowUps['INS_' + dedupeKey] = true;
      stats.insuranceSent++;
    });
    props.setProperty(sentFollowUpsKey, JSON.stringify(sentFollowUps));
  }

  // Optional backup email digest to Family / Admin members
  if (enableEmail && emailLines.length > 0 && familyEmails.length > 0) {
    MailApp.sendEmail({
      to: familyEmails.join(','),
      subject: 'Family Health Daily Digest (' + today + ')',
      body: 'Daily Family Health notifications:\n\n' + emailLines.join('\n\n')
    });
  }

  Logger.log('Daily notifications summary: ' + JSON.stringify(stats));
  return stats;
}

function chooseNotifyTopic_(owner, familyTopic) {
  // Elder alerts always go to the shared family topic (and owner's own topic if set)
  if (owner.role === 'Elder') {
    if (owner.ntfyTopic && familyTopic && owner.ntfyTopic !== familyTopic) {
      return [familyTopic, owner.ntfyTopic];
    }
    return familyTopic || owner.ntfyTopic || '';
  }
  return owner.ntfyTopic || familyTopic || '';
}

function sendNtfy_(topicOrList, title, message, priority, tags) {
  var topics = Array.isArray(topicOrList) ? topicOrList : [topicOrList];
  var server = getConfig_('NTFY_SERVER').replace(/\/$/, '');
  var appUrl = getConfig_('APP_URL');

  topics.forEach(function(topic) {
    if (!topic) return;
    var headers = {
      'Title': title,
      'Priority': priority || 'default'
    };
    if (tags) headers['Tags'] = tags;
    if (appUrl) headers['Click'] = appUrl;

    try {
      UrlFetchApp.fetch(server + '/' + encodeURIComponent(topic), {
        method: 'post',
        contentType: 'text/plain; charset=utf-8',
        headers: headers,
        payload: message,
        muteHttpExceptions: true
      });
    } catch (e) {
      Logger.log('ntfy error for topic ' + topic + ': ' + e.message);
    }
  });
}

// ---------------------------------------------------------------------------
// MEDICINE MATH (SHARED FORMULA)
// ---------------------------------------------------------------------------

function computeMedicineState_(m, today) {
  var medType = String(m['Med Type'] || 'Pill/Tablet').trim();
  var rawCourse = String(m['Course Type'] || 'Ongoing').trim().toLowerCase();
  var courseType = (rawCourse === 'course' || rawCourse === 'single course') ? 'Course' : 'Ongoing';
  var isSingleCourse = courseType === 'Course';
  var status = String(m.Status || 'Active').trim();
  var dailyDose = toNumber_(m['Daily Dose']);
  var baseInventory = toNumber_(m.Inventory);
  var inventoryAsOf = normalizeDateStr_(m['Inventory As Of']) || today;
  var lastVerifiedDate = normalizeDateStr_(m['Last Verified Date']) || inventoryAsOf;
  var alertDays = Math.max(1, Math.round(toNumber_(m['Refill Alert Days']) || toNumber_(getConfig_('DEFAULT_REFILL_ALERT_DAYS')) || 3));
  var weeklyDays = Math.max(1, Math.round(toNumber_(getConfig_('WEEKLY_CHECKIN_DAYS')) || 7));

  if (medType === 'Cream/Ointment' || dailyDose <= 0) {
    return {
      courseType: courseType,
      dailyDose: dailyDose,
      baseInventory: baseInventory,
      inventoryAsOf: inventoryAsOf,
      lastVerifiedDate: lastVerifiedDate,
      alertDays: alertDays,
      remainingQty: baseInventory,
      daysRemaining: null,
      depletionDate: '',
      daysSinceCheck: diffCalendarDays_(today, lastVerifiedDate),
      alertLevel: 'none'
    };
  }

  var daysElapsed = Math.max(0, diffCalendarDays_(today, inventoryAsOf));
  var remainingQty = Math.max(0, round2_(baseInventory - (daysElapsed * dailyDose)));
  var daysRemaining = remainingQty <= 0 ? 0 : Math.floor(remainingQty / dailyDose);
  var depletionDate = addCalendarDays_(today, daysRemaining);
  var daysSinceCheck = Math.max(0, diffCalendarDays_(today, lastVerifiedDate));

  var alertLevel = 'ok';
  if (status !== 'Active') {
    alertLevel = 'none';
  } else if (isSingleCourse) {
    // Single fixed course (e.g., 5 days, 1 week, 2 weeks): NEVER send refill reminders or weekly nags!
    alertLevel = daysRemaining <= 0 ? 'course_done' : 'course_active';
  } else if (daysRemaining <= alertDays) {
    alertLevel = 'urgent';
  } else if (daysRemaining <= 7) {
    alertLevel = 'buy_soon';
  } else if (daysSinceCheck >= weeklyDays) {
    alertLevel = 'verify_due';
  }

  return {
    courseType: courseType,
    dailyDose: dailyDose,
    baseInventory: baseInventory,
    inventoryAsOf: inventoryAsOf,
    lastVerifiedDate: lastVerifiedDate,
    alertDays: alertDays,
    remainingQty: remainingQty,
    daysRemaining: daysRemaining,
    depletionDate: depletionDate,
    daysSinceCheck: daysSinceCheck,
    alertLevel: alertLevel
  };
}

// ---------------------------------------------------------------------------
// SHEET & DRIVE HELPERS
// ---------------------------------------------------------------------------

function normalizeRole_(rawRole) {
  var s = String(rawRole || '').trim();
  var lower = s.toLowerCase();
  if (lower === 'admin') return 'Admin';
  if (lower === 'family' || lower === 'caregiver') return 'Family';
  if (lower === 'elder' || lower === 'parent') return 'Elder';
  if (lower === 'viewer' || lower === 'user') return 'Viewer';
  return s || 'Elder';
}

function loadAllProfiles_() {
  var rows = readTabObjects_('Profiles');
  return rows.map(function(r) {
    var activeRaw = r.Active;
    var active = (activeRaw === '' || activeRaw === undefined) ? true :
      (activeRaw === true || String(activeRaw).toLowerCase() === 'true' || String(activeRaw) === '1');
    return {
      userId: String(r.UserID || '').trim(),
      name: String(r.Name || '').trim(),
      role: normalizeRole_(r.Role),
      pin: String(r.Pin || '').trim(),
      email: String(r.Email || '').trim(),
      ntfyTopic: String(r.NtfyTopic || '').trim(),
      active: active,
      cloudProvider: String(r.CloudProvider || 'Google Drive').trim(),
      cloudFolder: String(r.CloudFolder || '').trim(),
      driveFolderUrl: String(r.DriveFolderUrl || '').trim()
    };
  }).filter(function(p) { return p.userId && p.name; });
}

function getPublicProfiles_() {
  return loadAllProfiles_()
    .filter(function(p) { return p.active; })
    .map(function(p) {
      return {
        userId: p.userId,
        name: p.name,
        role: p.role,
        needsPinSetup: isPinResetRequired_(p.pin)
      };
    });
}

function findProfileById_(profiles, userId) {
  var target = String(userId || '').trim().toLowerCase();
  for (var i = 0; i < profiles.length; i++) {
    if (profiles[i].userId.toLowerCase() === target) return profiles[i];
  }
  return null;
}

function appendCheckinLog_(entry) {
  var sheet = getSheet_('Checkin Logs');
  appendRowByMap_(sheet, {
    'LogID': generateId_('LOG'),
    'MedID': entry.medId,
    'UserID': entry.userId,
    'Date': entry.date,
    'Event Type': entry.eventType,
    'Expected Qty': entry.expectedQty,
    'Actual Qty': entry.actualQty,
    'Delta Qty': entry.deltaQty,
    'Inferred Missed Days': entry.inferredMissedDays,
    'Logged By': entry.loggedBy,
    'Note': entry.note
  });
}

function getSheet_(tabName) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(tabName);
  if (!sheet) {
    throw new Error('Sheet "' + tabName + '" not found. Run setupFamilyHealth() first.');
  }
  return sheet;
}

function readTabObjects_(tabName) {
  return readTabRowsWithIndex_(tabName).map(function(item) { return item.obj; });
}

function readTabRowsWithIndex_(tabName) {
  var sheet = getSheet_(tabName);
  var lastRow = sheet.getLastRow();
  var lastCol = sheet.getLastColumn();
  if (lastRow < 2 || lastCol < 1) return [];

  var values = sheet.getRange(1, 1, lastRow, lastCol).getValues();
  var headers = values[0];
  var out = [];

  for (var r = 1; r < values.length; r++) {
    var row = values[r];
    var isEmpty = row.every(function(cell) { return cell === '' || cell === null; });
    if (isEmpty) continue;
    var obj = {};
    for (var c = 0; c < headers.length; c++) {
      obj[String(headers[c])] = row[c];
    }
    out.push({ rowNumber: r + 1, obj: obj });
  }
  return out;
}

function findRowById_(sheet, idHeader, idValue) {
  var lastRow = sheet.getLastRow();
  var lastCol = sheet.getLastColumn();
  if (lastRow < 2) return null;
  var values = sheet.getRange(1, 1, lastRow, lastCol).getValues();
  var headers = values[0];
  var idCol = headers.indexOf(idHeader);
  if (idCol === -1) return null;

  var target = String(idValue).trim().toLowerCase();
  for (var r = 1; r < values.length; r++) {
    if (String(values[r][idCol] || '').trim().toLowerCase() === target) {
      var obj = {};
      for (var c = 0; c < headers.length; c++) {
        obj[String(headers[c])] = values[r][c];
      }
      return { rowNumber: r + 1, obj: obj };
    }
  }
  return null;
}

function ensureColumns_(sheet, columnNames) {
  var lastCol = Math.max(1, sheet.getLastColumn());
  var headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
  (columnNames || []).forEach(function(colName) {
    if (headers.indexOf(colName) === -1) {
      headers.push(colName);
      sheet.getRange(1, headers.length).setValue(colName);
    }
  });
}

function appendRowByMap_(sheet, map) {
  var headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  var row = headers.map(function(h) {
    return map.hasOwnProperty(h) ? map[h] : '';
  });
  sheet.appendRow(row);
}

function updateRowByMap_(sheet, rowNumber, map) {
  var headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  var rowRange = sheet.getRange(rowNumber, 1, 1, headers.length);
  var current = rowRange.getValues()[0];
  headers.forEach(function(h, idx) {
    if (map.hasOwnProperty(h)) {
      current[idx] = map[h];
    }
  });
  rowRange.setValues([current]);
}

function getOrCreateRootFolder_() {
  var name = getConfig_('DRIVE_FOLDER_NAME');
  var folders = DriveApp.getFoldersByName(name);
  if (folders.hasNext()) return folders.next();
  return DriveApp.createFolder(name);
}

function getOrCreateUserFolder_(userName) {
  var root = getOrCreateRootFolder_();
  var safeName = String(userName || 'Family').replace(/[\\/:*?"<>|]/g, '_');
  var subs = root.getFoldersByName(safeName);
  if (subs.hasNext()) return subs.next();
  return root.createFolder(safeName);
}

function getOrCreateSubFolder_(parentFolder, subName) {
  var safe = String(subName || 'Summaries').replace(/[\\/:*?"<>|]/g, '_');
  var subs = parentFolder.getFoldersByName(safe);
  if (subs.hasNext()) return subs.next();
  return parentFolder.createFolder(safe);
}

function ensureDailyTrigger_() {
  var triggers = ScriptApp.getProjectTriggers();
  var exists = triggers.some(function(t) {
    return t.getHandlerFunction() === 'runDailyNotifications';
  });
  if (!exists) {
    ScriptApp.newTrigger('runDailyNotifications')
      .timeBased()
      .everyDays(1)
      .atHour(8)
      .create();
  }
}

function ensureBiMonthlyTrigger_() {
  var triggers = ScriptApp.getProjectTriggers();
  var exists = triggers.some(function(t) {
    return t.getHandlerFunction() === 'runBiMonthlySummaries';
  });
  if (!exists) {
    // Runs on the 1st of every month at 9 AM; executes on odd months (every 2 months)
    ScriptApp.newTrigger('runBiMonthlySummaries')
      .timeBased()
      .onMonthDay(1)
      .atHour(9)
      .create();
  }
}

// ---------------------------------------------------------------------------
// BI-MONTHLY & FILTERED SUMMARY PDF GENERATION (SAVED TO GOOGLE DRIVE)
// ---------------------------------------------------------------------------

function escapeHtmlGas_(str) {
  return String(str === null || str === undefined ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Generates and saves a Medical Summary PDF (Bi-Monthly, Filtered by selected visit IDs,
 * or Full) directly into "Family Health Scans/<UserName>/Bi-Monthly Summaries/".
 */
function handleSaveSummaryPdf_(actor, body) {
  var profiles = loadAllProfiles_();
  var target = findProfileById_(profiles, body.targetUserId);
  if (!target || !canViewProfile_(actor, target)) {
    return { ok: false, error: 'You do not have permission to generate a summary for this profile.' };
  }

  var mode = String(body.mode || 'bimonthly').toLowerCase();
  var recordIds = Array.isArray(body.recordIds) ? body.recordIds : [];
  var result = generateAndSaveSummaryPdf_(target, mode, recordIds);
  return Object.assign({ ok: true }, result);
}

/**
 * Scheduled bi-monthly job (runs on the 1st of odd months: Jan, Mar, May, Jul, Sep, Nov —
 * or immediately for all active profiles when called with forceAll === true).
 */
function runBiMonthlySummaries(forceAll) {
  var isManual = forceAll === true;
  var now = new Date();
  var monthNum = parseInt(Utilities.formatDate(now, Session.getScriptTimeZone(), 'M'), 10);
  var runPeriodKey = Utilities.formatDate(now, Session.getScriptTimeZone(), 'yyyy-MM');
  var props = PropertiesService.getScriptProperties();

  if (!isManual) {
    // Bi-monthly schedule: run on odd months (1, 3, 5, 7, 9, 11), covering the previous 2 months
    if (monthNum % 2 === 0) {
      return { skipped: true, reason: 'Even month — next bi-monthly summary runs next month.' };
    }
    if (props.getProperty('LAST_BIMONTHLY_RUN_KEY') === runPeriodKey) {
      return { skipped: true, reason: 'Already generated for ' + runPeriodKey };
    }
  }

  var profiles = loadAllProfiles_().filter(function(p) { return p.active; });
  var generated = [];
  profiles.forEach(function(p) {
    try {
      var res = generateAndSaveSummaryPdf_(p, 'bimonthly', []);
      generated.push({ userId: p.userId, name: p.name, fileUrl: res.fileUrl, fileName: res.fileName });
    } catch (e) {
      Logger.log('Bi-monthly summary error for ' + p.name + ': ' + e.message);
    }
  });

  if (!isManual) {
    props.setProperty('LAST_BIMONTHLY_RUN_KEY', runPeriodKey);
  }

  if (generated.length > 0) {
    var topic = getConfig_('NTFY_FAMILY_TOPIC');
    if (topic) {
      sendNtfy_(
        topic,
        'Bi-Monthly Medical Summaries Saved',
        'Generated ' + generated.length + ' bi-monthly medical summary PDFs in Google Drive ("Bi-Monthly Summaries" folders).',
        'default',
        'file_folder,clipboard'
      );
    }
  }

  return { generatedCount: generated.length, period: runPeriodKey, reports: generated };
}

function generateAndSaveSummaryPdf_(profile, mode, recordIds) {
  var today = todayIso_();
  var sixtyDaysAgo = addCalendarDays_(today, -60);
  var ss = SpreadsheetApp.getActiveSpreadsheet();

  var allRecords = readTabObjects_('Medical Records').filter(function(r) {
    return sameId_(r.UserID, profile.userId);
  }).map(function(r) {
    return {
      recordId: r.RecordID || '',
      date: normalizeDateStr_(r.Date),
      visitType: r['Visit Type'] || 'General',
      specialty: r.Specialty || '',
      doctorClinic: r['Doctor / Clinic'] || '',
      symptoms: r.Symptoms || 'No symptoms',
      notes: r.Notes || '',
      followUpDate: normalizeDateStr_(r['FollowUp Date']),
      fileUrl: r['File URL'] || ''
    };
  }).sort(function(a, b) { return (b.date || '').localeCompare(a.date || ''); });

  var filteredRecords = allRecords;
  var periodTitle = 'Full Medical Summary';
  var fileSuffix = 'Full_Summary_' + today;
  var folderName = 'Bi-Monthly Summaries';

  if (mode === 'filtered' && Array.isArray(recordIds) && recordIds.length > 0) {
    var idSet = {};
    recordIds.forEach(function(id) { idSet[String(id).trim().toLowerCase()] = true; });
    filteredRecords = allRecords.filter(function(r) {
      return Boolean(idSet[String(r.recordId).toLowerCase()]);
    });
    periodTitle = 'Filtered Doctor Summary (' + filteredRecords.length + ' Selected Visit' + (filteredRecords.length === 1 ? '' : 's') + ')';
    fileSuffix = 'Filtered_Summary_' + today;
  } else if (mode === 'bimonthly') {
    filteredRecords = allRecords.filter(function(r) {
      return r.date && r.date >= sixtyDaysAgo;
    });
    periodTitle = 'Bi-Monthly Summary (' + sixtyDaysAgo + ' to ' + today + ')';
    fileSuffix = 'BiMonthly_Summary_' + sixtyDaysAgo + '_to_' + today;
  }

  var activeMeds = readTabObjects_('Medicines').filter(function(m) {
    return sameId_(m.UserID, profile.userId) && String(m.Status || 'Active') === 'Active';
  }).map(function(m) {
    var computed = computeMedicineState_(m, today);
    return {
      medicineName: m['Medicine Name'] || '',
      medType: m['Med Type'] || 'Pill/Tablet',
      dailyDose: computed.dailyDose,
      timing: m.Timing || '',
      foodTiming: m['Food Timing'] || '',
      notes: m.Notes || '',
      inventory: computed.baseInventory,
      remainingQty: computed.remainingQty,
      daysRemaining: computed.daysRemaining
    };
  });

  var policies = [];
  if (ss.getSheetByName('Insurance')) {
    policies = readTabObjects_('Insurance').filter(function(ins) {
      return sameId_(ins.UserID, profile.userId);
    }).map(function(ins) {
      return {
        legalName: ins['Legal Name'] || getOfficialLegalName_(profile),
        insuranceAgency: ins['Insurance Agency'] || '',
        policyName: ins['Policy Name'] || '',
        policyNumber: ins['Policy Number'] || '',
        memberId: ins['Member ID / UHID'] || '',
        tpaName: ins['TPA Name'] || '',
        sumInsured: ins['Sum Insured'] || '',
        renewalDate: normalizeDateStr_(ins['Renewal Date']),
        helplinePhone: ins['Helpline Phone'] || ''
      };
    });
  }

  var html = buildSummaryHtml_(profile, filteredRecords, activeMeds, policies, periodTitle, today);
  var safeName = profile.name.replace(/[^a-zA-Z0-9]+/g, '_');
  var fileName = safeName + '_' + fileSuffix + '.pdf';

  var userFolder = getOrCreateUserFolder_(profile.name);
  var summaryFolder = getOrCreateSubFolder_(userFolder, folderName);
  var shareWithLink = String(getConfig_('SHARE_SCANS_WITH_LINK')).toLowerCase() === 'true';

  var pdfBlob = Utilities.newBlob(html, MimeType.HTML, fileName.replace(/\.pdf$/i, '.html'))
    .getAs(MimeType.PDF)
    .setName(fileName);

  // Replace existing file with the same name for the same day/period to keep Drive tidy
  var existing = summaryFolder.getFilesByName(fileName);
  while (existing.hasNext()) {
    try { existing.next().setTrashed(true); } catch (e) {}
  }

  var pdfFile = summaryFolder.createFile(pdfBlob);
  if (shareWithLink) {
    pdfFile.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  }

  var meta = {
    lastFileUrl: pdfFile.getUrl(),
    lastFileName: fileName,
    lastPeriodTitle: periodTitle,
    lastGeneratedDate: today,
    folderUrl: summaryFolder.getUrl()
  };
  PropertiesService.getScriptProperties().setProperty(
    'BIMONTHLY_META_' + String(profile.userId).toUpperCase(),
    JSON.stringify(meta)
  );

  return {
    fileUrl: pdfFile.getUrl(),
    fileName: fileName,
    folderUrl: summaryFolder.getUrl(),
    periodTitle: periodTitle,
    visitCount: filteredRecords.length,
    medCount: activeMeds.length
  };
}

function buildSummaryHtml_(profile, records, activeMeds, policies, periodTitle, today) {
  var legalName = getOfficialLegalName_(profile);
  var nameHeader = escapeHtmlGas_(profile.name) +
    (legalName && legalName.toLowerCase() !== profile.name.toLowerCase()
      ? ' <span style="font-size:13px;color:#555;font-weight:normal;">(' + escapeHtmlGas_(legalName) + ')</span>'
      : '');

  var insRows = policies.length === 0 ? '' :
    '<h2 style="font-size:15px;color:#1e3a8a;border-bottom:1px solid #e5e7eb;padding-bottom:4px;margin-top:18px;">Medical Insurance (' + policies.length + ')</h2>' +
    policies.map(function(p) {
      return '<div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:8px 10px;margin-bottom:8px;font-size:12px;">' +
        '<div style="font-weight:bold;font-size:13px;color:#111;">' + escapeHtmlGas_(p.insuranceAgency) + (p.policyName ? ' — ' + escapeHtmlGas_(p.policyName) : '') + '</div>' +
        '<div><strong>Policy #:</strong> ' + escapeHtmlGas_(p.policyNumber || '—') + (p.memberId ? ' &nbsp;|&nbsp; <strong>Member ID:</strong> ' + escapeHtmlGas_(p.memberId) : '') + '</div>' +
        '<div><strong>Insured:</strong> ' + escapeHtmlGas_(p.legalName) + (p.tpaName ? ' &nbsp;|&nbsp; <strong>TPA:</strong> ' + escapeHtmlGas_(p.tpaName) : '') + '</div>' +
        '<div style="color:#475569;">' + (p.sumInsured ? 'Sum Insured: ' + escapeHtmlGas_(p.sumInsured) + ' • ' : '') + (p.renewalDate ? 'Valid till: ' + escapeHtmlGas_(p.renewalDate) + ' • ' : '') + (p.helplinePhone ? 'Helpline: ' + escapeHtmlGas_(p.helplinePhone) : '') + '</div>' +
      '</div>';
    }).join('');

  var medRows = activeMeds.length === 0
    ? '<tr><td colspan="4" style="padding:8px;color:#6b7280;text-align:center;">No active medicines recorded</td></tr>'
    : activeMeds.map(function(m) {
        var unit = getUnitLabel_(m.medType);
        var dose = m.dailyDose > 0 ? (m.dailyDose + ' ' + unit + '/day') : 'As needed';
        var when = [m.timing, m.foodTiming].filter(Boolean).join(' • ') || '—';
        var stock = (m.medType !== 'Cream/Ointment' && m.daysRemaining !== null)
          ? (m.remainingQty + ' ' + unit + ' (~' + m.daysRemaining + 'd)')
          : (m.inventory + ' ' + unit);
        return '<tr>' +
          '<td style="padding:6px 8px;border-top:1px solid #e5e7eb;font-weight:bold;">' + escapeHtmlGas_(m.medicineName) + (m.notes ? '<div style="font-weight:normal;font-size:11px;color:#6b7280;">' + escapeHtmlGas_(m.notes) + '</div>' : '') + '</td>' +
          '<td style="padding:6px 8px;border-top:1px solid #e5e7eb;">' + escapeHtmlGas_(dose) + '</td>' +
          '<td style="padding:6px 8px;border-top:1px solid #e5e7eb;">' + escapeHtmlGas_(when) + '</td>' +
          '<td style="padding:6px 8px;border-top:1px solid #e5e7eb;">' + escapeHtmlGas_(stock) + '</td>' +
        '</tr>';
      }).join('');

  var visitRows = records.length === 0
    ? '<p style="font-size:12px;color:#6b7280;">No doctor visits recorded in this period.</p>'
    : records.map(function(r) {
        var title = r.specialty ? (r.visitType + ' (' + r.specialty + ')') : (r.visitType + ' Visit');
        return '<div style="border-top:1px solid #e5e7eb;padding:8px 0;font-size:12px;">' +
          '<div style="font-weight:bold;color:#111;">' + escapeHtmlGas_(r.date) + ' — ' + escapeHtmlGas_(title) + (r.doctorClinic ? ' • ' + escapeHtmlGas_(r.doctorClinic) : '') + '</div>' +
          '<div style="margin-top:2px;"><strong>Symptoms:</strong> ' + escapeHtmlGas_(r.symptoms) + '</div>' +
          (r.notes ? '<div style="margin-top:2px;color:#374151;"><strong>Notes:</strong> ' + escapeHtmlGas_(r.notes) + '</div>' : '') +
          (r.followUpDate ? '<div style="margin-top:2px;color:#0f766e;"><strong>Follow-Up:</strong> ' + escapeHtmlGas_(r.followUpDate) + '</div>' : '') +
        '</div>';
      }).join('');

  return '<!DOCTYPE html><html><head><meta charset="UTF-8"><style>body{font-family:Arial,Helvetica,sans-serif;color:#111827;margin:24px;line-height:1.45;}table{width:100%;border-collapse:collapse;font-size:12px;}th{text-align:left;padding:6px 8px;background:#f3f4f6;color:#374151;font-size:11px;text-transform:uppercase;}</style></head><body>' +
    '<div style="border-bottom:2px solid #2563eb;padding-bottom:10px;margin-bottom:14px;">' +
      '<div style="font-size:11px;text-transform:uppercase;color:#2563eb;font-weight:bold;letter-spacing:0.05em;">Family Health Tracker • ' + escapeHtmlGas_(periodTitle) + '</div>' +
      '<h1 style="margin:4px 0 2px;font-size:22px;">' + nameHeader + '</h1>' +
      '<div style="font-size:11px;color:#6b7280;">Generated on ' + escapeHtmlGas_(today) + '</div>' +
    '</div>' +
    insRows +
    '<h2 style="font-size:15px;color:#1e3a8a;border-bottom:1px solid #e5e7eb;padding-bottom:4px;margin-top:18px;">Active Medicines (' + activeMeds.length + ')</h2>' +
    '<table><thead><tr><th>Medicine</th><th>Dose</th><th>Timing</th><th>Stock</th></tr></thead><tbody>' + medRows + '</tbody></table>' +
    '<h2 style="font-size:15px;color:#1e3a8a;border-bottom:1px solid #e5e7eb;padding-bottom:4px;margin-top:18px;">Doctor Visits (' + records.length + ')</h2>' +
    visitRows +
    '</body></html>';
}

function getConfig_(key) {
  var prop = PropertiesService.getScriptProperties().getProperty(key);
  if (prop !== null && prop !== undefined && prop !== '') return prop;
  return DEFAULTS[key] !== undefined ? DEFAULTS[key] : '';
}

function jsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function generateId_(prefix) {
  return prefix + '-' + Utilities.getUuid().replace(/-/g, '').slice(0, 8).toUpperCase();
}

function sameId_(a, b) {
  return String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
}

function toNumber_(val) {
  var n = parseFloat(val);
  return isNaN(n) ? 0 : n;
}

function round2_(n) { return Math.round(n * 100) / 100; }
function round1_(n) { return Math.round(n * 10) / 10; }

function getUnitLabel_(medType) {
  if (medType === 'Liquid/Tonic') return 'ml';
  if (medType === 'Cream/Ointment') return 'tubes';
  return 'pills';
}

function todayIso_() {
  return Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
}

function normalizeDateStr_(val) {
  if (!val) return '';
  if (val instanceof Date && !isNaN(val.getTime())) {
    return Utilities.formatDate(val, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  }
  var s = String(val).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  var parsed = new Date(s);
  if (!isNaN(parsed.getTime())) {
    return Utilities.formatDate(parsed, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  }
  return '';
}

function parseIsoUtcMs_(iso) {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  var p = iso.split('-');
  return Date.UTC(parseInt(p[0], 10), parseInt(p[1], 10) - 1, parseInt(p[2], 10));
}

function diffCalendarDays_(isoA, isoB) {
  var msA = parseIsoUtcMs_(isoA);
  var msB = parseIsoUtcMs_(isoB);
  if (msA === null || msB === null) return 0;
  return Math.round((msA - msB) / 86400000);
}

function addCalendarDays_(iso, days) {
  var ms = parseIsoUtcMs_(iso);
  if (ms === null) return '';
  var d = new Date(ms + (days * 86400000));
  var y = d.getUTCFullYear();
  var m = String(d.getUTCMonth() + 1).padStart(2, '0');
  var day = String(d.getUTCDate()).padStart(2, '0');
  return y + '-' + m + '-' + day;
}
