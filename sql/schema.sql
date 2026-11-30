-- ============================================================================
-- Smart Fire Alarm System — SQL Database Schema (v0.1)
-- Covers User Stories: US-AUTH, US-ONB, US-PNL, US-DSH, US-OFF, US-FLR,
-- US-SNS, US-TST, US-ALR, US-NTF, US-HIS, US-SET, US-ADM, SYS-01..17
-- ============================================================================

PRAGMA foreign_keys = ON;

-- 1. USERS & OPERATORS (Homeowners + Admin/Operator/Supervisor staff)
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    full_name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin', 'operator', 'supervisor')),
    location_name TEXT DEFAULT '',
    street_address TEXT DEFAULT '',
    unit_number TEXT DEFAULT '',
    city TEXT DEFAULT '',
    postal_code TEXT DEFAULT '',
    primary_phone TEXT DEFAULT '',
    secondary_phone TEXT DEFAULT '',
    latitude REAL DEFAULT 31.4697,
    longitude REAL DEFAULT 74.4111,
    account_status TEXT NOT NULL DEFAULT 'Active' CHECK (account_status IN ('Active', 'Inactive', 'Deleted')),
    verified INTEGER NOT NULL DEFAULT 1,
    failed_login_attempts INTEGER NOT NULL DEFAULT 0,
    locked_until TEXT DEFAULT NULL,
    shift_label TEXT DEFAULT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    deleted_at TEXT DEFAULT NULL
);

-- 2. OTP VERIFICATION CODES (US-AUTH-07, US-AUTH-09)
CREATE TABLE IF NOT EXISTS otp_codes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL,
    code TEXT NOT NULL,
    purpose TEXT NOT NULL DEFAULT 'signup' CHECK (purpose IN ('signup', 'reset')),
    attempts INTEGER NOT NULL DEFAULT 0,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 3. LOGGED-IN FAMILY DEVICES & PUSH TOKENS (US-AUTH-04, US-SET-04, SYS-14, FD-37)
CREATE TABLE IF NOT EXISTS user_devices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    device_name TEXT NOT NULL,
    phone_number TEXT DEFAULT '+92 301 7654321',
    access_role TEXT NOT NULL DEFAULT 'primary' CHECK (access_role IN ('primary', 'guest')),
    platform TEXT NOT NULL DEFAULT 'iOS',
    push_token TEXT NOT NULL,
    is_current INTEGER NOT NULL DEFAULT 0,
    biometric_enabled INTEGER NOT NULL DEFAULT 0,
    critical_alerts_enabled INTEGER NOT NULL DEFAULT 1,
    dnd_override_enabled INTEGER NOT NULL DEFAULT 1,
    battery_unrestricted INTEGER NOT NULL DEFAULT 1,
    last_active_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (user_id) REFERENCES users(id)
);

-- 4. HARDWARE FIRE CONTROL PANELS (US-PNL-01..09, SYS-06, SYS-09, FD-08..FD-18)
CREATE TABLE IF NOT EXISTS panels (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    panel_uid TEXT NOT NULL UNIQUE,
    user_id INTEGER DEFAULT NULL,
    panel_name TEXT NOT NULL DEFAULT 'My Home',
    street_address TEXT DEFAULT 'House 12, Street 5, DHA',
    city TEXT DEFAULT 'Lahore',
    latitude REAL DEFAULT 31.4697,
    longitude REAL DEFAULT 74.4111,
    main_address TEXT DEFAULT NULL,
    link_address_32bit TEXT DEFAULT NULL,
    status TEXT NOT NULL DEFAULT 'Working' CHECK (status IN ('Working', 'Fault', 'In Alarm', 'Offline', 'Inactive', 'Deleted')),
    wifi_ssid TEXT DEFAULT 'Home-Fiber-5G',
    firmware_version TEXT DEFAULT 'v2.4.1-PK',
    last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
    offline_since TEXT DEFAULT NULL,
    last_reminder_at TEXT DEFAULT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (user_id) REFERENCES users(id)
);

-- 4B. PER-PANEL ACCESS MEMBERS (Primary Owner, Multiple Secondary Users & Guests per Panel — FD-37 / US-34)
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

-- 5. HOUSEHOLD FLOORS (US-FLR-01..05)
CREATE TABLE IF NOT EXISTS floors (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    panel_id INTEGER NOT NULL,
    floor_name TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(panel_id, floor_name),
    FOREIGN KEY (panel_id) REFERENCES panels(id) ON DELETE CASCADE
);

-- 6. WIRELESS SMOKE/GAS SENSORS & CALL POINTS (8-Bit Hex Address 01..FE, FD-19..FD-28)
CREATE TABLE IF NOT EXISTS sensors (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    panel_id INTEGER NOT NULL,
    floor_id INTEGER DEFAULT NULL,
    hex_address TEXT NOT NULL,
    room_name TEXT DEFAULT NULL,
    device_type TEXT NOT NULL DEFAULT 'smoke' CHECK (device_type IN ('smoke', 'gas', 'call')),
    status TEXT NOT NULL DEFAULT 'Online' CHECK (status IN ('Online', 'Offline', 'In Alarm')),
    battery_voltage REAL DEFAULT NULL,
    battery_percent INTEGER DEFAULT NULL,
    last_test_result TEXT DEFAULT 'Passed' CHECK (last_test_result IN ('Passed', 'Failed', 'No response', 'Pending')),
    paired_via TEXT NOT NULL DEFAULT 'app' CHECK (paired_via IN ('app', 'physical_button')),
    last_updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    offline_since TEXT DEFAULT NULL,
    UNIQUE(panel_id, hex_address),
    FOREIGN KEY (panel_id) REFERENCES panels(id) ON DELETE CASCADE,
    FOREIGN KEY (floor_id) REFERENCES floors(id) ON DELETE SET NULL
);

-- 7. FIRE ALARM INCIDENTS (US-ALR-01..07, US-ADM-03..12, SYS-02..05)
CREATE TABLE IF NOT EXISTS incidents (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    incident_code TEXT NOT NULL UNIQUE,
    panel_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'New' CHECK (status IN ('New', 'Acknowledged', 'User Confirmed Fire', 'False Alarm', 'Unreachable', 'Closed')),
    siren_silenced INTEGER NOT NULL DEFAULT 0,
    siren_silenced_at TEXT DEFAULT NULL,
    ivr_call_status TEXT NOT NULL DEFAULT 'Ringing',
    ivr_key_pressed TEXT DEFAULT NULL,
    push_sent INTEGER NOT NULL DEFAULT 1,
    email_sent INTEGER NOT NULL DEFAULT 1,
    handled_by TEXT DEFAULT 'Unassigned',
    acknowledged_by TEXT DEFAULT NULL,
    acknowledged_at TEXT DEFAULT NULL,
    closed_by TEXT DEFAULT NULL,
    closed_at TEXT DEFAULT NULL,
    outcome TEXT DEFAULT NULL,
    close_reason TEXT DEFAULT NULL,
    raised_at TEXT NOT NULL DEFAULT (datetime('now')),
    confirmed_fire_at TEXT DEFAULT NULL,
    FOREIGN KEY (panel_id) REFERENCES panels(id),
    FOREIGN KEY (user_id) REFERENCES users(id)
);

-- 8. SENSORS IN ALARM PER INCIDENT (Multi-sensor spread tracking US-ALR-04)
CREATE TABLE IF NOT EXISTS incident_sensors (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    incident_id INTEGER NOT NULL,
    sensor_id INTEGER DEFAULT NULL,
    floor_name TEXT NOT NULL,
    room_name TEXT NOT NULL,
    hex_address TEXT NOT NULL,
    triggered_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (incident_id) REFERENCES incidents(id) ON DELETE CASCADE
);

-- 9. INCIDENT AUTOMATED & MANUAL CALL TIMELINE (US-ADM-07, US-ADM-08)
CREATE TABLE IF NOT EXISTS incident_timeline (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    incident_id INTEGER NOT NULL,
    actor TEXT NOT NULL DEFAULT 'System',
    event_type TEXT NOT NULL,
    description TEXT NOT NULL,
    tone TEXT NOT NULL DEFAULT 'info' CHECK (tone IN ('info', 'danger', 'success', 'warning')),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (incident_id) REFERENCES incidents(id) ON DELETE CASCADE
);

-- 10. IMMUTABLE INCIDENT NOTES (US-ADM-11: Cannot be edited or deleted)
CREATE TABLE IF NOT EXISTS incident_notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    incident_id INTEGER NOT NULL,
    author_name TEXT NOT NULL,
    author_role TEXT NOT NULL DEFAULT 'Admin',
    note_text TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (incident_id) REFERENCES incidents(id)
);

CREATE TRIGGER IF NOT EXISTS trg_incident_notes_no_update
BEFORE UPDATE ON incident_notes
BEGIN
    SELECT RAISE(ABORT, 'Incident notes are immutable and cannot be edited (US-ADM-11).');
END;

CREATE TRIGGER IF NOT EXISTS trg_incident_notes_no_delete
BEFORE DELETE ON incident_notes
BEGIN
    SELECT RAISE(ABORT, 'Incident notes are immutable and cannot be deleted (US-ADM-11).');
END;

-- 11. USER & PANEL EVENT HISTORY (US-HIS-01..02, US-TST-01, SYS-12)
CREATE TABLE IF NOT EXISTS history_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    panel_id INTEGER DEFAULT NULL,
    user_id INTEGER DEFAULT NULL,
    event_type TEXT NOT NULL CHECK (event_type IN ('fire_alarm', 'self_test', 'siren_silenced', 'panel_offline', 'panel_online', 'sensor_offline', 'sensor_online', 'account')),
    title TEXT NOT NULL,
    location_text TEXT DEFAULT '',
    outcome_text TEXT DEFAULT '',
    duration_text TEXT DEFAULT '',
    details_json TEXT DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 12. IMMUTABLE LEGAL AUDIT LOG (US-ADM-20, SYS-11, SYS-13: Never editable or deletable)
CREATE TABLE IF NOT EXISTS audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    actor_name TEXT NOT NULL,
    actor_role TEXT NOT NULL DEFAULT 'System',
    action_type TEXT NOT NULL,
    incident_code TEXT DEFAULT '—',
    panel_uid TEXT DEFAULT '—',
    details TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TRIGGER IF NOT EXISTS trg_audit_logs_no_update
BEFORE UPDATE ON audit_logs
BEGIN
    SELECT RAISE(ABORT, 'Legal audit log entries are permanent and cannot be modified (US-ADM-20 / SYS-11).');
END;

CREATE TRIGGER IF NOT EXISTS trg_audit_logs_no_delete
BEFORE DELETE ON audit_logs
BEGIN
    SELECT RAISE(ABORT, 'Legal audit log entries are permanent and cannot be deleted (US-ADM-20 / SYS-11).');
END;

-- 13. ADMIN NOTIFICATIONS CENTER (W-17 / US-ADM-21)
CREATE TABLE IF NOT EXISTS admin_notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    category TEXT NOT NULL CHECK (category IN ('new_incident', 'user_confirmed', 'sla_timer', 'offline_alert', 'system')),
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    incident_id INTEGER DEFAULT NULL,
    panel_id INTEGER DEFAULT NULL,
    target_screen TEXT NOT NULL DEFAULT 'W-09',
    is_read INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 14. ADMIN CONSOLE & SLA TIMER SETTINGS (W-19 / US-ADM-09, US-ADM-25..26)
CREATE TABLE IF NOT EXISTS admin_settings (
    setting_key TEXT PRIMARY KEY,
    setting_value TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
