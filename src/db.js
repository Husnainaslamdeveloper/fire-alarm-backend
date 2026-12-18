// ============================================================================
// Smart Fire Alarm System — SQL Database Layer (Node Built-in SQLite + SQL DDL)
// ============================================================================

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { voltageToPercentage, formatPKT } = require('./utils');

const DB_DIR = path.join(__dirname, '..', 'data');
const DB_PATH = path.join(DB_DIR, 'firealarm.sqlite');
const SCHEMA_PATH = path.join(__dirname, '..', 'sql', 'schema.sql');
const SEED_PATH = path.join(__dirname, '..', 'sql', 'seed.sql');

if (!fs.existsSync(DB_DIR)) {
  fs.mkdirSync(DB_DIR, { recursive: true });
}

const db = new DatabaseSync(DB_PATH);

function initDatabase(forceReset = false) {
  if (forceReset) {
    db.exec(`
      PRAGMA foreign_keys = OFF;
      DROP TRIGGER IF EXISTS trg_incident_notes_no_update;
      DROP TRIGGER IF EXISTS trg_incident_notes_no_delete;
      DROP TRIGGER IF EXISTS trg_audit_logs_no_update;
      DROP TRIGGER IF EXISTS trg_audit_logs_no_delete;
      DROP TABLE IF EXISTS admin_settings;
      DROP TABLE IF EXISTS admin_notifications;
      DROP TABLE IF EXISTS audit_logs;
      DROP TABLE IF EXISTS history_events;
      DROP TABLE IF EXISTS incident_notes;
      DROP TABLE IF EXISTS incident_timeline;
      DROP TABLE IF EXISTS incident_sensors;
      DROP TABLE IF EXISTS incidents;
      DROP TABLE IF EXISTS sensors;
      DROP TABLE IF EXISTS floors;
      DROP TABLE IF EXISTS panel_members;
      DROP TABLE IF EXISTS panels;
      DROP TABLE IF EXISTS user_devices;
      DROP TABLE IF EXISTS otp_codes;
      DROP TABLE IF EXISTS users;
      PRAGMA foreign_keys = ON;
    `);
  }

  const schemaSql = fs.readFileSync(SCHEMA_PATH, 'utf8');
  db.exec(schemaSql);

  // Safe non-destructive migrations for existing SQLite files (Alert Shepherd FD-01..FD-41)
  const safeAlters = [
    "ALTER TABLE user_devices ADD COLUMN phone_number TEXT DEFAULT '+92 301 7654321'",
    "ALTER TABLE user_devices ADD COLUMN access_role TEXT NOT NULL DEFAULT 'primary'",
    "ALTER TABLE panels ADD COLUMN street_address TEXT DEFAULT 'House 12, Street 5, DHA'",
    "ALTER TABLE panels ADD COLUMN manual_address TEXT DEFAULT ''",
    "ALTER TABLE panels ADD COLUMN city TEXT DEFAULT 'Lahore'",
    "ALTER TABLE panels ADD COLUMN latitude REAL DEFAULT 31.4697",
    "ALTER TABLE panels ADD COLUMN longitude REAL DEFAULT 74.4111",
    "ALTER TABLE panels ADD COLUMN main_address TEXT DEFAULT NULL",
    "ALTER TABLE sensors ADD COLUMN device_type TEXT NOT NULL DEFAULT 'smoke'",
    "ALTER TABLE users ADD COLUMN deleted_original_email TEXT DEFAULT NULL",
  ];
  for (const sql of safeAlters) {
    try {
      db.exec(sql);
    } catch {
      // Column already exists
    }
  }

  // Per-user persistent notifications (Read/Unread/Delete + Unread Numeric Badge)
  db.exec(`
    CREATE TABLE IF NOT EXISTS user_notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      panel_id INTEGER DEFAULT NULL,
      panel_uid TEXT DEFAULT '',
      event_type TEXT NOT NULL DEFAULT 'system',
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      tone TEXT NOT NULL DEFAULT 'info',
      target_screen TEXT NOT NULL DEFAULT 'FD-15',
      meta_json TEXT DEFAULT '{}',
      is_read INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
  `);

  // Soft-deleted panel history snapshots so Admin Panels Directory "Deleted" tab shows removed panels
  db.exec(`
    CREATE TABLE IF NOT EXISTS deleted_panels (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      panel_id INTEGER DEFAULT NULL,
      panel_uid TEXT NOT NULL,
      panel_name TEXT NOT NULL DEFAULT '',
      owner_user_id INTEGER DEFAULT NULL,
      owner_name TEXT DEFAULT '',
      owner_email TEXT DEFAULT '',
      owner_phone TEXT DEFAULT '',
      city TEXT DEFAULT '',
      street_address TEXT DEFAULT '',
      main_address TEXT DEFAULT '',
      sensor_count INTEGER NOT NULL DEFAULT 0,
      floor_count INTEGER NOT NULL DEFAULT 0,
      deleted_by_name TEXT DEFAULT '',
      deleted_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  // Clean up any legacy fake seed push tokens (ExponentPushToken[pri-*] / [sec-*]) so Expo Push API never errors
  try {
    db.exec("DELETE FROM user_devices WHERE push_token LIKE 'ExponentPushToken[pri-%' OR push_token LIKE 'ExponentPushToken[sec-%'");
  } catch {}

  // Migrate any legacy 'secondary' members to 'guest' (only Primary & Guest roles exist)
  try {
    db.exec("UPDATE panel_members SET access_role = 'guest' WHERE access_role = 'secondary'");
  } catch {}

  // Migrate legacy dummy admin@smartfire.pk & dispatch@smartfire.pk defaults to real alertshepherd@gmail.com
  try {
    const dummyAdmin = db.prepare("SELECT id FROM users WHERE id = 1 AND LOWER(email) = 'admin@smartfire.pk'").get();
    if (dummyAdmin) {
      const collision = db.prepare("SELECT id FROM users WHERE LOWER(email) = 'alertshepherd@gmail.com' AND id != 1").get();
      if (!collision) {
        db.prepare("UPDATE users SET email = 'alertshepherd@gmail.com' WHERE id = 1").run();
        console.log('[SQL] Migrated Primary Admin email from dummy admin@smartfire.pk -> alertshepherd@gmail.com');
      }
    }
    db.prepare(
      "UPDATE admin_settings SET setting_value = 'alertshepherd@gmail.com' WHERE setting_key = 'incident_email_recipient' AND LOWER(setting_value) LIKE '%smartfire.pk%'"
    ).run();
  } catch {}

  const countRow = db.prepare('SELECT COUNT(*) AS cnt FROM users').get();
  if (!countRow || countRow.cnt === 0) {
    const seedSql = fs.readFileSync(SEED_PATH, 'utf8');
    db.exec(seedSql);
    console.log('[SQL] Initialized schema.sql and populated seed.sql into firealarm.sqlite');
  }

  const nowIso = new Date().toISOString();

  // Ensure panel_members table exists & backfill Primary Owners for all linked panels
  db.exec(`
    CREATE TABLE IF NOT EXISTS panel_members (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      panel_id INTEGER NOT NULL,
      user_id INTEGER DEFAULT NULL,
      member_email TEXT NOT NULL,
      member_name TEXT NOT NULL DEFAULT '',
      member_phone TEXT DEFAULT '',
      access_role TEXT NOT NULL DEFAULT 'secondary' CHECK (access_role IN ('primary', 'secondary', 'guest')),
      added_by_user_id INTEGER DEFAULT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(panel_id, member_email),
      FOREIGN KEY (panel_id) REFERENCES panels(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
    );
  `);

  const linkedPanels = db
    .prepare(`
      SELECT p.id AS panel_id, p.user_id, u.email, u.full_name, u.primary_phone
      FROM panels p
      JOIN users u ON u.id = p.user_id
      WHERE p.user_id IS NOT NULL AND p.status != 'Deleted'
    `)
    .all();

  const upsertPrimaryStmt = db.prepare(`
    INSERT OR IGNORE INTO panel_members (panel_id, user_id, member_email, member_name, member_phone, access_role, added_by_user_id, created_at)
    VALUES (?, ?, ?, ?, ?, 'primary', ?, ?)
  `);
  for (const lp of linkedPanels) {
    upsertPrimaryStmt.run(
      lp.panel_id,
      lp.user_id,
      String(lp.email || '').trim().toLowerCase(),
      lp.full_name || 'Primary Owner',
      lp.primary_phone || '',
      lp.user_id,
      nowIso
    );
  }

  // Archive any legacy Deleted user rows that still occupy their original email (prevents UNIQUE constraint error on re-signup)
  const legacyDeleted = db
    .prepare("SELECT id, email FROM users WHERE account_status = 'Deleted' AND email NOT LIKE 'deleted_%'")
    .all();
  for (const du of legacyDeleted) {
    const orig = String(du.email || '').trim().toLowerCase();
    const archived = `deleted_${du.id}_${Date.now()}_${orig}`;
    db.prepare('UPDATE users SET deleted_original_email = COALESCE(deleted_original_email, ?), email = ? WHERE id = ?').run(
      orig,
      archived,
      du.id
    );
  }
}

// SYS-11 / US-ADM-20: Permanent, non-editable server-side legal audit logger
function writeAuditLog({ actorName = 'System', actorRole = 'System', actionType, incidentCode = '—', panelUid = '—', details }) {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO audit_logs (actor_name, actor_role, action_type, incident_code, panel_uid, details, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(actorName, actorRole, actionType, incidentCode, panelUid, details, now);
}

// Helper to append a user/panel history event (US-HIS-01)
function writeHistoryEvent({ panelId = null, userId = null, eventType, title, locationText = '', outcomeText = '', durationText = '', detailsObj = {} }) {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO history_events (panel_id, user_id, event_type, title, location_text, outcome_text, duration_text, details_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(panelId, userId, eventType, title, locationText, outcomeText, durationText, JSON.stringify(detailsObj || {}), now);
}

// Helper to create an admin notification (W-17 / US-ADM-21)
function createAdminNotification({ category, title, body, incidentId = null, panelId = null, targetScreen = 'W-09' }) {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO admin_notifications (category, title, body, incident_id, panel_id, target_screen, is_read, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 0, ?)
  `).run(category, title, body, incidentId, panelId, targetScreen, now);
}

// Helper to create a persistent per-user notification (FD-32 Read/Unread + Bell Badge)
function createUserNotification({
  userId,
  panelId = null,
  panelUid = '',
  eventType = 'system',
  title,
  body = '',
  tone = 'info',
  targetScreen = 'FD-15',
  meta = {},
}) {
  if (!userId || !title) return null;
  const now = new Date().toISOString();
  const info = db
    .prepare(`
      INSERT INTO user_notifications (user_id, panel_id, panel_uid, event_type, title, body, tone, target_screen, meta_json, is_read, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
    `)
    .run(
      Number(userId),
      panelId ? Number(panelId) : null,
      String(panelUid || ''),
      String(eventType || 'system'),
      String(title),
      String(body || ''),
      String(tone || 'info'),
      String(targetScreen || 'FD-15'),
      JSON.stringify(meta || {}),
      now
    );
  return Number(info.lastInsertRowid);
}

function createNotificationsForPanelMembers(panelId, payload) {
  const memberIds = getPanelMemberUserIds(panelId);
  for (const uid of memberIds) {
    createUserNotification({ ...payload, userId: uid, panelId });
  }
  return memberIds.length;
}

// Enrich sensor rows with recalculated SYS-08 battery percentage, combined Panel-Sensor ID (e.g. ASPNL000000-S01), device type label & PKT time
function enrichSensor(s, panelUidOverride = null) {
  if (!s) return null;
  const computedPct = s.battery_voltage !== null && s.battery_voltage !== undefined
    ? voltageToPercentage(s.battery_voltage)
    : (s.battery_percent ?? 92);
  const rawType = String(s.device_type || 'smoke').toLowerCase();
  const normType = rawType.includes('call') ? 'call' : rawType.includes('gas') ? 'gas' : 'smoke';
  const typeLabel = normType === 'call' ? 'Call Point' : normType === 'gas' ? 'Gas Sensor' : 'Smoke Sensor';
  const hex2 = String(s.hex_address || '01').toUpperCase().padStart(2, '0');
  let pUid = panelUidOverride || s.panel_uid || null;
  if (!pUid && s.panel_id) {
    const pRow = db.prepare('SELECT panel_uid FROM panels WHERE id = ?').get(s.panel_id);
    pUid = pRow ? pRow.panel_uid : `PNL-${s.panel_id}`;
  }
  const combinedSensorUid = `${pUid || 'PANEL'}-S${hex2}`;
  return {
    ...s,
    panel_uid: pUid,
    hex_address: hex2,
    rf_slot_hex: `0x${hex2}`,
    sensor_uid: combinedSensorUid,
    device_type: normType,
    device_type_label: typeLabel,
    battery_percent: computedPct,
    display_name: s.room_name && s.room_name.trim() ? s.room_name : `${typeLabel} (${combinedSensorUid})`,
    is_unnamed: !s.room_name || !s.room_name.trim(),
    last_updated_pkt: formatPKT(s.last_updated_at),
  };
}

// Get a user's access role ('primary' | 'secondary' | 'guest' | null) on a specific panel
function getUserRoleForPanel(panelId, userId) {
  if (!panelId || !userId) return null;
  const panel = db.prepare('SELECT id, user_id FROM panels WHERE id = ?').get(Number(panelId));
  if (!panel) return null;
  if (Number(panel.user_id) === Number(userId)) return 'primary';
  const user = db.prepare('SELECT id, email FROM users WHERE id = ?').get(Number(userId));
  const emailLower = user && user.email ? String(user.email).trim().toLowerCase() : '';
  const member = db
    .prepare('SELECT access_role FROM panel_members WHERE panel_id = ? AND (user_id = ? OR LOWER(member_email) = ?)')
    .get(Number(panelId), Number(userId), emailLower);
  return member ? member.access_role : null;
}

// Get all user IDs (Primary + Secondary + Guest) linked to a specific panel (for real-time WebSocket broadcasts)
function getPanelMemberUserIds(panelId) {
  if (!panelId) return [];
  const ids = new Set();
  const panel = db.prepare('SELECT user_id FROM panels WHERE id = ?').get(Number(panelId));
  if (panel && panel.user_id) ids.add(Number(panel.user_id));
  const rows = db.prepare('SELECT user_id, member_email FROM panel_members WHERE panel_id = ?').all(Number(panelId));
  for (const r of rows) {
    if (r.user_id) {
      ids.add(Number(r.user_id));
    } else if (r.member_email) {
      const u = db.prepare('SELECT id FROM users WHERE LOWER(email) = ?').get(String(r.member_email).trim().toLowerCase());
      if (u && u.id) ids.add(Number(u.id));
    }
  }
  return Array.from(ids);
}

module.exports = {
  db,
  initDatabase,
  writeAuditLog,
  writeHistoryEvent,
  createAdminNotification,
  createUserNotification,
  createNotificationsForPanelMembers,
  enrichSensor,
  getUserRoleForPanel,
  getPanelMemberUserIds,
};
