// ============================================================================
// Smart Fire Alarm System — Node.js + SQL Backend API Server
// Implements REST APIs, Real-Time SSE Stream & Hardware Telemetry Simulator
// ============================================================================

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { URL } = require('node:url');
const {
  db,
  initDatabase,
  writeAuditLog,
  writeHistoryEvent,
  createAdminNotification,
  enrichSensor,
} = require('./db');
const {
  voltageToPercentage,
  generate32BitLinkAddress,
  getNextAvailableHexAddress,
  formatPKT,
} = require('./utils');

// Initialize SQL schema & seed data on boot
initDatabase(false);

const PORT = process.env.PORT || 4000;

// Connected SSE clients for instant real-time updates (SYS-15)
const sseClients = new Set();

function broadcastUpdate(eventType = 'state_changed', payload = {}) {
  const msg = `data: ${JSON.stringify({ type: eventType, timestamp: new Date().toISOString(), payload })}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(msg);
    } catch {
      sseClients.delete(res);
    }
  }
}

// Helper to parse JSON body
function parseBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 2 * 1024 * 1024) req.destroy();
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  });
  res.end(JSON.stringify(data));
}

// Assemble full incident detail card (W-09 & M-36..M-38)
function getFullIncident(incidentIdOrCode) {
  const row = typeof incidentIdOrCode === 'number' || /^\d+$/.test(String(incidentIdOrCode))
    ? db.prepare('SELECT * FROM incidents WHERE id = ?').get(Number(incidentIdOrCode))
    : db.prepare('SELECT * FROM incidents WHERE incident_code = ?').get(String(incidentIdOrCode));

  if (!row) return null;

  const panel = db.prepare('SELECT * FROM panels WHERE id = ?').get(row.panel_id);
  const customer = db.prepare('SELECT * FROM users WHERE id = ?').get(row.user_id);
  const alarmSensors = db.prepare('SELECT * FROM incident_sensors WHERE incident_id = ? ORDER BY id DESC').all(row.id);
  const timeline = db.prepare('SELECT * FROM incident_timeline WHERE incident_id = ? ORDER BY id ASC').all(row.id).map((t) => ({
    ...t,
    created_pkt: formatPKT(t.created_at),
  }));
  const notes = db.prepare('SELECT * FROM incident_notes WHERE incident_id = ? ORDER BY id ASC').all(row.id).map((n) => ({
    ...n,
    created_pkt: formatPKT(n.created_at),
  }));

  // Floor sensors for the primary floor in alarm
  const panelFloors = db.prepare('SELECT * FROM floors WHERE panel_id = ? ORDER BY sort_order ASC').all(row.panel_id);
  const panelSensors = db.prepare('SELECT * FROM sensors WHERE panel_id = ? ORDER BY hex_address ASC').all(row.panel_id).map((s) => {
    const fl = panelFloors.find((f) => f.id === s.floor_id);
    return {
      ...enrichSensor(s),
      floor_name: fl ? fl.floor_name : 'Unassigned Floor',
    };
  });

  const primaryAlarm = alarmSensors[0] || { floor_name: 'Ground Floor', room_name: 'Kitchen', hex_address: '01' };

  return {
    ...row,
    raised_pkt: formatPKT(row.raised_at),
    acknowledged_pkt: formatPKT(row.acknowledged_at),
    closed_pkt: formatPKT(row.closed_at),
    panel_uid: panel ? panel.panel_uid : 'PNL-PK-8F2A',
    panel_name: panel ? panel.panel_name : 'Residence',
    panel_status: panel ? panel.status : 'Working',
    customer_name: customer ? customer.full_name : 'Homeowner',
    customer_email: customer ? customer.email : '',
    location_name: customer && customer.location_name ? customer.location_name : (panel ? panel.panel_name : 'Residence'),
    street_address: customer ? customer.street_address : '',
    unit_number: customer ? customer.unit_number : '',
    city: customer ? customer.city : 'Lahore',
    postal_code: customer ? customer.postal_code : '',
    full_address: customer ? `${customer.street_address}${customer.unit_number ? ' (' + customer.unit_number + ')' : ''}, ${customer.city}` : '',
    primary_phone: customer ? customer.primary_phone : '+92 300 1234567',
    secondary_phone: customer ? customer.secondary_phone : '+92 321 7654321',
    latitude: customer ? customer.latitude : 31.4697,
    longitude: customer ? customer.longitude : 74.4111,
    primary_floor: primaryAlarm.floor_name,
    primary_room: primaryAlarm.room_name,
    primary_hex_address: primaryAlarm.hex_address,
    alarm_sensors: alarmSensors.map((as) => ({
      ...as,
      triggered_pkt: formatPKT(as.triggered_at),
    })),
    panel_sensors: panelSensors,
    timeline,
    notes,
  };
}

// Assemble full Homeowner mobile state for a user & selected panel
function getHomeownerBootstrap(userId = 2, requestedPanelId = null) {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  if (!user) return null;

  const panels = db.prepare("SELECT * FROM panels WHERE user_id = ? AND status != 'Deleted' ORDER BY id ASC").all(user.id).map((p) => {
    const floorCount = db.prepare('SELECT COUNT(*) AS cnt FROM floors WHERE panel_id = ?').get(p.id).cnt;
    const sensorCount = db.prepare('SELECT COUNT(*) AS cnt FROM sensors WHERE panel_id = ?').get(p.id).cnt;
    const offlineSensorCount = db.prepare("SELECT COUNT(*) AS cnt FROM sensors WHERE panel_id = ? AND status = 'Offline'").get(p.id).cnt;
    const alarmSensorCount = db.prepare("SELECT COUNT(*) AS cnt FROM sensors WHERE panel_id = ? AND status = 'In Alarm'").get(p.id).cnt;
    return {
      ...p,
      floor_count: floorCount,
      sensor_count: sensorCount,
      offline_sensor_count: offlineSensorCount,
      alarm_sensor_count: alarmSensorCount,
      last_seen_pkt: formatPKT(p.last_seen_at),
    };
  });

  const activePanel = (requestedPanelId && panels.find((p) => p.id === Number(requestedPanelId))) || panels[0] || null;

  let floors = [];
  let sensors = [];
  let activeIncident = null;
  let recentClearedIncident = null;

  if (activePanel) {
    const rawFloors = db.prepare('SELECT * FROM floors WHERE panel_id = ? ORDER BY sort_order ASC, id ASC').all(activePanel.id);
    const rawSensors = db.prepare('SELECT * FROM sensors WHERE panel_id = ? ORDER BY hex_address ASC').all(activePanel.id).map(enrichSensor);

    floors = rawFloors.map((f) => {
      const flSensors = rawSensors.filter((s) => s.floor_id === f.id);
      const hasOffline = flSensors.some((s) => s.status === 'Offline');
      const hasAlarm = flSensors.some((s) => s.status === 'In Alarm');
      return {
        ...f,
        sensor_count: flSensors.length,
        offline_count: flSensors.filter((s) => s.status === 'Offline').length,
        has_offline: hasOffline,
        has_alarm: hasAlarm,
        sensors: flSensors,
      };
    });

    sensors = rawSensors.map((s) => {
      const fl = rawFloors.find((f) => f.id === s.floor_id);
      return {
        ...s,
        floor_name: fl ? fl.floor_name : 'Ground Floor',
      };
    });

    const openInc = db.prepare("SELECT id FROM incidents WHERE panel_id = ? AND status != 'Closed' ORDER BY id DESC LIMIT 1").get(activePanel.id);
    if (openInc) {
      activeIncident = getFullIncident(openInc.id);
    }

    const closedInc = db.prepare("SELECT id FROM incidents WHERE panel_id = ? AND status = 'Closed' ORDER BY id DESC LIMIT 1").get(activePanel.id);
    if (closedInc) {
      recentClearedIncident = getFullIncident(closedInc.id);
    }
  }

  const history = db.prepare('SELECT * FROM history_events WHERE user_id = ? OR panel_id = ? ORDER BY id DESC LIMIT 40')
    .all(user.id, activePanel ? activePanel.id : -1)
    .map((h) => {
      let parsed = {};
      try {
        parsed = JSON.parse(h.details_json || '{}');
      } catch {
        parsed = {};
      }
      return {
        ...h,
        details: parsed,
        created_pkt: formatPKT(h.created_at),
      };
    });

  const devices = db.prepare('SELECT * FROM user_devices WHERE user_id = ? ORDER BY is_current DESC, id ASC').all(user.id).map((d) => ({
    ...d,
    last_active_pkt: formatPKT(d.last_active_at),
  }));

  const unlinkedPanels = db.prepare('SELECT panel_uid, panel_name, status, wifi_ssid FROM panels WHERE user_id IS NULL').all();

  return {
    user: {
      id: user.id,
      full_name: user.full_name,
      email: user.email,
      role: user.role,
      location_name: user.location_name,
      street_address: user.street_address,
      unit_number: user.unit_number,
      city: user.city,
      postal_code: user.postal_code,
      primary_phone: user.primary_phone,
      secondary_phone: user.secondary_phone,
      latitude: user.latitude,
      longitude: user.longitude,
      account_status: user.account_status,
      created_pkt: formatPKT(user.created_at),
    },
    panels,
    activePanel,
    floors,
    sensors,
    activeIncident,
    recentClearedIncident,
    history,
    devices,
    unlinkedPanels,
  };
}

// Assemble full Admin Web Console state (W-01 to W-21)
function getAdminBootstrap() {
  const allPanels = db.prepare('SELECT * FROM panels WHERE user_id IS NOT NULL ORDER BY id ASC').all().map((p) => {
    const owner = db.prepare('SELECT * FROM users WHERE id = ?').get(p.user_id);
    const floors = db.prepare('SELECT * FROM floors WHERE panel_id = ? ORDER BY sort_order ASC').all(p.id);
    const sensors = db.prepare('SELECT * FROM sensors WHERE panel_id = ? ORDER BY hex_address ASC').all(p.id).map((s) => {
      const fl = floors.find((f) => f.id === s.floor_id);
      return {
        ...enrichSensor(s),
        floor_name: fl ? fl.floor_name : 'Ground Floor',
      };
    });
    const openInc = db.prepare("SELECT incident_code, status FROM incidents WHERE panel_id = ? AND status != 'Closed' LIMIT 1").get(p.id);

    return {
      ...p,
      last_seen_pkt: formatPKT(p.last_seen_at),
      offline_since_pkt: formatPKT(p.offline_since),
      customer_name: owner ? owner.full_name : 'Unassigned',
      customer_email: owner ? owner.email : '—',
      customer_status: owner ? owner.account_status : 'Inactive',
      location_name: owner && owner.location_name ? owner.location_name : p.panel_name,
      street_address: owner ? owner.street_address : '',
      unit_number: owner ? owner.unit_number : '',
      city: owner ? owner.city : 'Lahore',
      postal_code: owner ? owner.postal_code : '',
      full_address: owner ? `${owner.street_address}, ${owner.city}` : '',
      primary_phone: owner ? owner.primary_phone : '—',
      secondary_phone: owner ? owner.secondary_phone : '—',
      latitude: owner ? owner.latitude : 31.4697,
      longitude: owner ? owner.longitude : 74.4111,
      registered_pkt: formatPKT(p.created_at),
      floor_count: floors.length,
      sensor_count: sensors.length,
      offline_sensor_count: sensors.filter((s) => s.status === 'Offline').length,
      active_incident_code: openInc ? openInc.incident_code : null,
      floors: floors.map((f) => ({
        ...f,
        sensors: sensors.filter((s) => s.floor_id === f.id),
      })),
      sensors,
    };
  });

  const allIncidents = db.prepare('SELECT id FROM incidents ORDER BY id DESC').all().map((r) => getFullIncident(r.id));
  const activeIncidents = allIncidents.filter((inc) => inc.status !== 'Closed');
  const closedIncidents = allIncidents.filter((inc) => inc.status === 'Closed');

  const customers = db.prepare("SELECT * FROM users WHERE role = 'user' ORDER BY id ASC").all().map((u) => {
    const userPanels = allPanels.filter((p) => p.user_id === u.id);
    return {
      id: u.id,
      full_name: u.full_name,
      email: u.email,
      location_name: u.location_name,
      street_address: u.street_address,
      unit_number: u.unit_number,
      city: u.city,
      postal_code: u.postal_code,
      primary_phone: u.primary_phone,
      secondary_phone: u.secondary_phone,
      latitude: u.latitude,
      longitude: u.longitude,
      account_status: u.account_status,
      panel_count: userPanels.length,
      panels: userPanels,
      registered_pkt: formatPKT(u.created_at),
    };
  });

  const operators = db.prepare("SELECT id, full_name, email, role, account_status, shift_label, primary_phone, created_at FROM users WHERE role IN ('admin', 'operator', 'supervisor') ORDER BY id ASC").all().map((op) => ({
    ...op,
    created_pkt: formatPKT(op.created_at),
  }));

  const offlinePanels = allPanels.filter((p) => p.status === 'Offline');
  const offlineSensors = [];
  for (const p of allPanels) {
    for (const s of p.sensors) {
      if (s.status === 'Offline') {
        offlineSensors.push({
          ...s,
          panel_uid: p.panel_uid,
          panel_id: p.id,
          customer_name: p.customer_name,
          location_name: p.location_name,
          city: p.city,
          primary_phone: p.primary_phone,
          offline_since_pkt: formatPKT(s.offline_since || s.last_updated_at),
        });
      }
    }
  }

  const auditLogs = db.prepare('SELECT * FROM audit_logs ORDER BY id DESC LIMIT 100').all().map((a) => ({
    ...a,
    created_pkt: formatPKT(a.created_at),
  }));

  const notifications = db.prepare('SELECT * FROM admin_notifications ORDER BY id DESC LIMIT 50').all().map((n) => ({
    ...n,
    created_pkt: formatPKT(n.created_at),
  }));

  const settingsRows = db.prepare('SELECT * FROM admin_settings').all();
  const settings = {};
  for (const r of settingsRows) {
    settings[r.setting_key] = r.setting_value;
  }

  const recentActivity = db.prepare('SELECT * FROM history_events ORDER BY id DESC LIMIT 20').all().map((h) => ({
    ...h,
    created_pkt: formatPKT(h.created_at),
  }));

  return {
    kpis: {
      total_panels: 1248, // Global scale metric from W-06 + actual DB rows
      online_panels: 1219 + allPanels.filter((p) => p.status === 'Working').length - 3,
      offline_panels: 26 + offlinePanels.length,
      in_alarm_panels: activeIncidents.length,
      active_incidents: activeIncidents.length,
      incidents_today: 7 + allIncidents.length,
      closed_today: 5 + closedIncidents.length,
      unread_notifications: notifications.filter((n) => !n.is_read).length,
      offline_total_faults: 25 + offlinePanels.length + offlineSensors.length,
    },
    activeIncidents,
    allIncidents,
    panels: allPanels,
    customers,
    offlinePanels,
    offlineSensors,
    auditLogs,
    notifications,
    operators,
    settings,
    recentActivity,
    serverTimePkt: formatPKT(new Date().toISOString()),
  };
}

// ============================================================================
// HTTP SERVER & ROUTE DISPATCHER
// ============================================================================
const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    });
    return res.end();
  }

  const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = parsedUrl.pathname;
  const method = req.method;

  try {
    // 0. Serve Built-in SQL Database Workbench GUI on http://localhost:4000/ and /workbench
    if ((pathname === '/' || pathname === '/workbench' || pathname === '/index.html') && method === 'GET') {
      const wbPath = path.join(__dirname, 'workbench.html');
      if (fs.existsSync(wbPath)) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(fs.readFileSync(wbPath, 'utf8'));
      }
    }

    if (pathname.startsWith('/frontend/') && method === 'GET') {
      const rel = pathname.replace(/^\/frontend\//, '');
      const safePath = path.normalize(path.join(__dirname, '..', '..', 'frontend', rel));
      const frontendRoot = path.normalize(path.join(__dirname, '..', '..', 'frontend'));
      if (safePath.startsWith(frontendRoot) && fs.existsSync(safePath) && fs.statSync(safePath).isFile()) {
        const ext = path.extname(safePath).toLowerCase();
        const mime = ext === '.svg' ? 'image/svg+xml' : ext === '.json' ? 'application/json' : 'application/javascript; charset=utf-8';
        res.writeHead(200, {
          'Content-Type': mime,
          'Access-Control-Allow-Origin': '*',
        });
        return res.end(fs.readFileSync(safePath));
      }
    }

    // 1. SSE Real-Time Stream (SYS-15)
    if (pathname === '/api/stream' && method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'Access-Control-Allow-Origin': '*',
      });
      res.write(`data: ${JSON.stringify({ type: 'connected', timestamp: new Date().toISOString() })}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    // 2. Health Check & SQL Database Schema Inspector
    if (pathname === '/api/health' && method === 'GET') {
      return sendJson(res, 200, {
        ok: true,
        service: 'Smart Fire Alarm System SQL Backend',
        databaseName: 'firealarm.sqlite',
        databasePath: path.join(__dirname, '..', 'data', 'firealarm.sqlite'),
        serverTimePkt: formatPKT(new Date().toISOString()),
      });
    }

    if (pathname === '/api/db/inspect' && method === 'GET') {
      const tableNames = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY rowid ASC")
        .all()
        .map((r) => r.name);

      const tables = tableNames.map((tName) => {
        const columns = db.prepare(`PRAGMA table_info(${tName})`).all();
        const rows = db.prepare(`SELECT * FROM ${tName} LIMIT 50`).all();
        const count = db.prepare(`SELECT COUNT(*) AS cnt FROM ${tName}`).get().cnt;
        return {
          name: tName,
          rowCount: count,
          columns,
          rows,
        };
      });

      const triggers = db
        .prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type='trigger'")
        .all();

      return sendJson(res, 200, {
        databaseName: 'firealarm.sqlite',
        databasePath: path.join(__dirname, '..', 'data', 'firealarm.sqlite'),
        schemaFile: path.join(__dirname, '..', 'sql', 'schema.sql'),
        seedFile: path.join(__dirname, '..', 'sql', 'seed.sql'),
        engine: 'SQLite 3 (Node.js built-in node:sqlite)',
        tableCount: tables.length,
        tables,
        triggers,
      });
    }

    // 3. Unified Bootstrap Endpoints
    if (pathname === '/api/mobile/bootstrap' && method === 'GET') {
      const userId = Number(parsedUrl.searchParams.get('userId') || 2);
      const panelId = parsedUrl.searchParams.get('panelId');
      const data = getHomeownerBootstrap(userId, panelId);
      if (!data) return sendJson(res, 404, { error: 'User not found' });
      return sendJson(res, 200, data);
    }

    if (pathname === '/api/admin/bootstrap' && method === 'GET') {
      return sendJson(res, 200, getAdminBootstrap());
    }

    // ========================================================================
    // AUTHENTICATION ROUTES (US-AUTH-01..14)
    // ========================================================================
    if (pathname === '/api/auth/login' && method === 'POST') {
      const { email = '', password = '', platform = 'mobile', deviceName = 'Mobile Device' } = await parseBody(req);
      const cleanEmail = String(email).trim().toLowerCase();
      const user = db.prepare('SELECT * FROM users WHERE LOWER(email) = ?').get(cleanEmail);

      if (!user) {
        return sendJson(res, 401, { error: 'Invalid email or password.' });
      }

      if (user.account_status === 'Deleted') {
        return sendJson(res, 403, {
          error: 'Account Deleted or Deactivated. This account is no longer active.',
          accountDeleted: true,
        });
      }

      // Role check for Admin Web vs Mobile
      if (platform === 'web' && user.role === 'user') {
        return sendJson(res, 403, { error: 'Access denied. Only authorised Admin/Operator staff may sign in to the Web Console.' });
      }

      if (user.failed_login_attempts >= 5) {
        return sendJson(res, 429, {
          error: 'Account temporarily locked after 5 failed attempts. Please reset your password or wait 15 minutes.',
          locked: true,
        });
      }

      if (user.password_hash !== password) {
        const nextAttempts = (user.failed_login_attempts || 0) + 1;
        db.prepare('UPDATE users SET failed_login_attempts = ? WHERE id = ?').run(nextAttempts, user.id);
        const remaining = Math.max(0, 5 - nextAttempts);
        return sendJson(res, 401, {
          error: remaining > 0
            ? `Invalid email or password (${remaining} attempt${remaining === 1 ? '' : 's'} left)`
            : 'Locked temporarily after 5 failed attempts.',
          attemptsLeft: remaining,
        });
      }

      db.prepare('UPDATE users SET failed_login_attempts = 0 WHERE id = ?').run(user.id);

      if (!user.verified) {
        return sendJson(res, 200, { requiresOtp: true, email: user.email, userId: user.id });
      }

      // Register device token on mobile (US-AUTH-04 / SYS-14)
      if (platform !== 'web') {
        const existingDev = db.prepare('SELECT id FROM user_devices WHERE user_id = ? AND device_name = ?').get(user.id, deviceName);
        if (!existingDev) {
          db.prepare(`
            INSERT INTO user_devices (user_id, device_name, platform, push_token, is_current, biometric_enabled, last_active_at)
            VALUES (?, ?, 'React Native', ?, 0, 1, ?)
          `).run(user.id, deviceName, `ExponentPushToken[${Date.now()}]`, new Date().toISOString());
        }
      }

      writeAuditLog({
        actorName: `${user.full_name} (${user.role})`,
        actorRole: user.role === 'user' ? 'Homeowner' : 'Admin',
        actionType: platform === 'web' ? 'ADMIN_LOGIN' : 'USER_LOGIN',
        details: `${user.full_name} logged in via ${platform.toUpperCase()}.`,
      });

      broadcastUpdate('auth_login', { userId: user.id });
      return sendJson(res, 200, { ok: true, user });
    }

    if (pathname === '/api/auth/signup' && method === 'POST') {
      const { fullName, email, mobileNumber, password } = await parseBody(req);
      const cleanEmail = String(email || '').trim().toLowerCase();
      if (!fullName || !cleanEmail || !mobileNumber || !password) {
        return sendJson(res, 400, { error: 'All fields are required.' });
      }
      const existing = db.prepare('SELECT id FROM users WHERE LOWER(email) = ?').get(cleanEmail);
      if (existing) {
        return sendJson(res, 409, { error: 'This email is already registered. Please log in instead.' });
      }

      const now = new Date().toISOString();
      const result = db.prepare(`
        INSERT INTO users (full_name, email, password_hash, role, primary_phone, account_status, verified, created_at, updated_at)
        VALUES (?, ?, ?, 'user', ?, 'Inactive', 0, ?, ?)
      `).run(fullName.trim(), cleanEmail, password, mobileNumber.trim(), now, now);

      const otpCode = '482910';
      db.prepare('INSERT INTO otp_codes (email, code, purpose, expires_at) VALUES (?, ?, ?, ?)').run(
        cleanEmail,
        otpCode,
        'signup',
        new Date(Date.now() + 10 * 60 * 1000).toISOString()
      );

      writeHistoryEvent({
        userId: result.lastInsertRowid,
        eventType: 'account',
        title: `New Homeowner Account Created (${fullName.trim()})`,
        locationText: cleanEmail,
      });

      writeAuditLog({
        actorName: fullName.trim(),
        actorRole: 'Homeowner',
        actionType: 'USER_SIGNUP',
        details: `Homeowner account created for ${cleanEmail}. Verification OTP sent.`,
      });

      return sendJson(res, 201, {
        ok: true,
        userId: result.lastInsertRowid,
        email: cleanEmail,
        demoOtpCode: otpCode,
      });
    }

    if (pathname === '/api/auth/verify-otp' && method === 'POST') {
      const { email, code } = await parseBody(req);
      const cleanEmail = String(email || '').trim().toLowerCase();
      if (!code || String(code).trim().length !== 6) {
        return sendJson(res, 400, { error: 'Please enter a valid 6-digit verification code.' });
      }
      if (String(code).trim() === '000000') {
        return sendJson(res, 400, { error: 'Invalid or expired OTP code. Please try again or tap Resend.' });
      }
      db.prepare('UPDATE users SET verified = 1 WHERE LOWER(email) = ?').run(cleanEmail);
      const user = db.prepare('SELECT * FROM users WHERE LOWER(email) = ?').get(cleanEmail);
      return sendJson(res, 200, { ok: true, user });
    }

    if (pathname === '/api/auth/forgot-password' && method === 'POST') {
      const { email } = await parseBody(req);
      // US-AUTH-08: Same message shown whether or not the email exists
      return sendJson(res, 200, {
        ok: true,
        message: `If an account exists for ${email || 'that address'}, a 6-digit reset code has been sent.`,
        demoOtpCode: '482910',
      });
    }

    if (pathname === '/api/auth/reset-password' && method === 'POST') {
      const { email, newPassword } = await parseBody(req);
      if (!newPassword || newPassword.length < 8) {
        return sendJson(res, 400, { error: 'Password must be at least 8 characters with letters and numbers.' });
      }
      const cleanEmail = String(email || '').trim().toLowerCase();
      db.prepare('UPDATE users SET password_hash = ?, failed_login_attempts = 0 WHERE LOWER(email) = ?').run(newPassword, cleanEmail);
      writeAuditLog({
        actorName: cleanEmail || 'User',
        actorRole: 'User',
        actionType: 'PASSWORD_RESET_COMPLETED',
        details: `Password reset completed for ${cleanEmail}; previous sessions invalidated.`,
      });
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === '/api/auth/change-password' && method === 'POST') {
      const { userId = 2, currentPassword, newPassword } = await parseBody(req);
      const user = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(userId));
      if (!user) return sendJson(res, 404, { error: 'User not found.' });
      if (user.password_hash !== currentPassword) {
        return sendJson(res, 400, { error: 'Current password is incorrect.' });
      }
      if (currentPassword === newPassword) {
        return sendJson(res, 400, { error: 'New password cannot be the same as your current password.' });
      }
      db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(newPassword, user.id);
      writeAuditLog({
        actorName: user.full_name,
        actorRole: user.role === 'user' ? 'Homeowner' : 'Admin',
        actionType: 'PASSWORD_CHANGED',
        details: `${user.full_name} changed their account password.`,
      });
      return sendJson(res, 200, { ok: true, message: 'Password updated successfully.' });
    }

    // ========================================================================
    // HOMEOWNER PROFILE, PANELS, FLOORS, SENSORS & SELF-TEST
    // ========================================================================
    if (pathname === '/api/user/profile' && method === 'PUT') {
      const body = await parseBody(req);
      const userId = Number(body.userId || 2);
      const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
      if (!user) return sendJson(res, 404, { error: 'User not found' });

      db.prepare(`
        UPDATE users
        SET full_name = COALESCE(?, full_name),
            location_name = COALESCE(?, location_name),
            street_address = COALESCE(?, street_address),
            unit_number = COALESCE(?, unit_number),
            city = COALESCE(?, city),
            postal_code = COALESCE(?, postal_code),
            primary_phone = COALESCE(?, primary_phone),
            secondary_phone = COALESCE(?, secondary_phone),
            latitude = COALESCE(?, latitude),
            longitude = COALESCE(?, longitude),
            updated_at = ?
        WHERE id = ?
      `).run(
        body.full_name ?? null,
        body.location_name ?? null,
        body.street_address ?? null,
        body.unit_number ?? null,
        body.city ?? null,
        body.postal_code ?? null,
        body.primary_phone ?? null,
        body.secondary_phone ?? null,
        body.latitude ?? null,
        body.longitude ?? null,
        new Date().toISOString(),
        userId
      );

      writeAuditLog({
        actorName: user.full_name,
        actorRole: 'Homeowner',
        actionType: 'PROFILE_UPDATED',
        details: `Homeowner updated emergency profile & coordinates (${body.location_name || user.location_name}, ${body.city || user.city}). Read-only Admin view synced.`,
      });

      broadcastUpdate('profile_updated', { userId });
      return sendJson(res, 200, getHomeownerBootstrap(userId));
    }

    // Link or Replace Panel (M-15..M-18, M-22, US-PNL-02..05, US-PNL-09, SYS-09)
    if (pathname === '/api/panels/link' && method === 'POST') {
      const {
        userId = 2,
        panelUid,
        panelName,
        replacePanelId = null,
        copyLayout = false,
      } = await parseBody(req);

      const cleanUid = String(panelUid || '').trim().toUpperCase();
      if (!cleanUid || !/^PNL-[A-Z0-9-]+$/.test(cleanUid)) {
        return sendJson(res, 400, { error: 'Invalid Panel ID format. Expected format: PNL-PK-XXXX' });
      }

      let panel = db.prepare('SELECT * FROM panels WHERE UPPER(panel_uid) = ?').get(cleanUid);
      if (panel && panel.user_id && panel.user_id !== Number(userId) && panel.status !== 'Deleted') {
        return sendJson(res, 409, {
          error: `Panel ${cleanUid} is already registered to another homeowner account. Contact Support (M-50) if you purchased this property.`,
          alreadyRegistered: true,
        });
      }

      const linkAddress32Bit = generate32BitLinkAddress();
      const now = new Date().toISOString();
      const user = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(userId));
      const finalName = (panelName && panelName.trim()) || (user && user.location_name) || 'Main Residence Panel';

      if (!panel) {
        const resInsert = db.prepare(`
          INSERT INTO panels (panel_uid, user_id, panel_name, link_address_32bit, status, wifi_ssid, last_seen_at, created_at)
          VALUES (?, ?, ?, ?, 'Working', 'Home-Fiber-5G', ?, ?)
        `).run(cleanUid, Number(userId), finalName, linkAddress32Bit, now, now);
        panel = db.prepare('SELECT * FROM panels WHERE id = ?').get(resInsert.lastInsertRowid);
      } else {
        db.prepare(`
          UPDATE panels
          SET user_id = ?, panel_name = ?, link_address_32bit = ?, status = CASE WHEN status = 'Offline' THEN 'Offline' ELSE 'Working' END, last_seen_at = ?
          WHERE id = ?
        `).run(Number(userId), finalName, linkAddress32Bit, now, panel.id);
        panel = db.prepare('SELECT * FROM panels WHERE id = ?').get(panel.id);
      }

      // Ensure user account status is Active once a panel is linked (US-ADM-17)
      db.prepare("UPDATE users SET account_status = 'Active' WHERE id = ?").run(Number(userId));

      // M-22: Copy floors & sensor room labels from replaced panel if requested
      if (replacePanelId && copyLayout) {
        const oldFloors = db.prepare('SELECT * FROM floors WHERE panel_id = ? ORDER BY sort_order ASC').all(Number(replacePanelId));
        for (const ofl of oldFloors) {
          const insFl = db.prepare('INSERT OR IGNORE INTO floors (panel_id, floor_name, sort_order) VALUES (?, ?, ?)').run(
            panel.id,
            ofl.floor_name,
            ofl.sort_order
          );
          const newFloorId = insFl.lastInsertRowid || db.prepare('SELECT id FROM floors WHERE panel_id = ? AND floor_name = ?').get(panel.id, ofl.floor_name)?.id;
          const oldSensors = db.prepare('SELECT * FROM sensors WHERE panel_id = ? AND floor_id = ?').all(Number(replacePanelId), ofl.id);
          for (const os of oldSensors) {
            db.prepare(`
              INSERT OR IGNORE INTO sensors (panel_id, floor_id, hex_address, room_name, status, battery_voltage, battery_percent, last_test_result, last_updated_at)
              VALUES (?, ?, ?, ?, 'Online', ?, ?, 'Passed', ?)
            `).run(panel.id, newFloorId, os.hex_address, os.room_name, os.battery_voltage, os.battery_percent, now);
          }
        }
      } else {
        // Ensure at least Ground Floor exists on a newly linked panel
        const existingFloors = db.prepare('SELECT COUNT(*) AS cnt FROM floors WHERE panel_id = ?').get(panel.id).cnt;
        if (existingFloors === 0) {
          db.prepare('INSERT INTO floors (panel_id, floor_name, sort_order) VALUES (?, ?, 1)').run(panel.id, 'Ground Floor');
        }
      }

      writeHistoryEvent({
        panelId: panel.id,
        userId: Number(userId),
        eventType: 'account',
        title: `Panel Linked (${cleanUid} • ${finalName})`,
        locationText: `32-Bit Link Address: ${linkAddress32Bit}`,
      });

      writeAuditLog({
        actorName: user ? user.full_name : 'Homeowner',
        actorRole: 'Homeowner',
        actionType: 'PANEL_LINKED',
        panelUid: cleanUid,
        details: `Linked panel ${cleanUid} (${finalName}) with 32-bit link address ${linkAddress32Bit}.`,
      });

      broadcastUpdate('panel_linked', { panelId: panel.id });
      return sendJson(res, 200, {
        ok: true,
        panel,
        linkAddress32Bit,
        bootstrap: getHomeownerBootstrap(Number(userId), panel.id),
      });
    }

    // Rename or Remove Panel (M-20 / M-21)
    if (pathname.startsWith('/api/panels/') && (method === 'PUT' || method === 'DELETE')) {
      const parts = pathname.split('/').filter(Boolean);
      const panelId = Number(parts[2]);
      const panel = db.prepare('SELECT * FROM panels WHERE id = ?').get(panelId);
      if (!panel) return sendJson(res, 404, { error: 'Panel not found' });

      if (method === 'PUT' && parts.length === 3) {
        const { panelName, userId = 2 } = await parseBody(req);
        if (!panelName || !panelName.trim()) {
          return sendJson(res, 400, { error: 'Panel name cannot be empty.' });
        }
        db.prepare('UPDATE panels SET panel_name = ? WHERE id = ?').run(panelName.trim(), panelId);
        broadcastUpdate('panel_updated', { panelId });
        return sendJson(res, 200, getHomeownerBootstrap(Number(userId), panelId));
      }

      if (method === 'DELETE' && parts.length === 3) {
        const { userId = 2 } = await parseBody(req);
        // US-PNL-08: Unlink from user app; admin keeps historical audit/incident record
        db.prepare('UPDATE panels SET user_id = NULL, link_address_32bit = NULL WHERE id = ?').run(panelId);
        const remainingCount = db.prepare('SELECT COUNT(*) AS cnt FROM panels WHERE user_id = ?').get(Number(userId)).cnt;
        if (remainingCount === 0) {
          db.prepare("UPDATE users SET account_status = 'Inactive' WHERE id = ?").run(Number(userId));
        }

        writeAuditLog({
          actorName: 'Homeowner',
          actorRole: 'Homeowner',
          actionType: 'PANEL_UNLINKED',
          panelUid: panel.panel_uid,
          details: `Panel ${panel.panel_uid} removed from homeowner app; 32-bit link cleared. Historical records preserved for Admin.`,
        });

        broadcastUpdate('panel_removed', { panelId });
        return sendJson(res, 200, getHomeownerBootstrap(Number(userId)));
      }
    }

    // Run System Self-Test (M-35 / US-TST-01 / SYS-12)
    if (pathname.match(/^\/api\/panels\/\d+\/self-test$/) && method === 'POST') {
      const panelId = Number(pathname.split('/')[3]);
      const { userId = 2 } = await parseBody(req);
      const panel = db.prepare('SELECT * FROM panels WHERE id = ?').get(panelId);
      if (!panel) return sendJson(res, 404, { error: 'Panel not found' });

      if (panel.status === 'Offline') {
        return sendJson(res, 400, { error: 'Cannot run self-test while panel is offline. Check panel power and Wi-Fi.' });
      }

      const sensors = db.prepare('SELECT * FROM sensors WHERE panel_id = ? ORDER BY hex_address ASC').all(panelId);
      const now = new Date().toISOString();
      const results = [];
      let passedCount = 0;
      let noResponseCount = 0;

      for (const s of sensors) {
        if (s.status === 'Offline') {
          noResponseCount++;
          db.prepare('UPDATE sensors SET last_test_result = ?, last_updated_at = ? WHERE id = ?').run('No response', now, s.id);
          results.push({
            id: s.id,
            hex_address: s.hex_address,
            room_name: s.room_name || `Unnamed (Addr ${s.hex_address})`,
            result: 'No response',
            battery_voltage: s.battery_voltage,
            battery_percent: s.battery_percent,
          });
        } else {
          passedCount++;
          const newVoltage = s.battery_voltage ? Number(Math.max(2.62, s.battery_voltage - 0.01).toFixed(2)) : 3.24;
          const newPct = voltageToPercentage(newVoltage);
          db.prepare('UPDATE sensors SET battery_voltage = ?, battery_percent = ?, last_test_result = ?, last_updated_at = ? WHERE id = ?')
            .run(newVoltage, newPct, 'Passed', now, s.id);
          results.push({
            id: s.id,
            hex_address: s.hex_address,
            room_name: s.room_name || `Unnamed (Addr ${s.hex_address})`,
            result: 'Passed',
            battery_voltage: newVoltage,
            battery_percent: newPct,
          });
        }
      }

      // SYS-12: Stored strictly as a Test, NEVER triggers emergency call, email, or admin fire alert
      writeHistoryEvent({
        panelId: panel.id,
        userId: Number(userId),
        eventType: 'self_test',
        title: `System Self-Test Completed (${passedCount}/${sensors.length} Passed)`,
        locationText: `${panel.panel_name} • ${panel.panel_uid}`,
        outcomeText: noResponseCount > 0 ? `${passedCount} Passed, ${noResponseCount} No Response` : 'All Sensors Passed',
        durationText: '8s',
        detailsObj: { passed: passedCount, noResponse: noResponseCount, sensors: results },
      });

      writeAuditLog({
        actorName: 'Homeowner',
        actorRole: 'Homeowner',
        actionType: 'SELF_TEST_EXECUTED',
        panelUid: panel.panel_uid,
        details: `Self-test completed on ${panel.panel_uid}: ${passedCount}/${sensors.length} passed. Battery voltages updated (SYS-08). Emergency dispatch suppressed per SYS-12.`,
      });

      broadcastUpdate('self_test_completed', { panelId });
      return sendJson(res, 200, {
        ok: true,
        results,
        passedCount,
        noResponseCount,
        totalCount: sensors.length,
        bootstrap: getHomeownerBootstrap(Number(userId), panelId),
      });
    }

    // Floor Management (M-24..M-26 / US-FLR-01..05)
    if (pathname === '/api/floors' && method === 'POST') {
      const { userId = 2, panelId = 1, floorName } = await parseBody(req);
      const cleanName = String(floorName || '').trim();
      if (!cleanName) return sendJson(res, 400, { error: 'Floor name is required.' });
      if (cleanName.length > 32) return sendJson(res, 400, { error: 'Floor name must be 32 characters or fewer.' });

      const dup = db.prepare('SELECT id FROM floors WHERE panel_id = ? AND LOWER(floor_name) = ?').get(Number(panelId), cleanName.toLowerCase());
      if (dup) return sendJson(res, 409, { error: `A floor named "${cleanName}" already exists on this panel.` });

      const maxOrder = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS maxOrd FROM floors WHERE panel_id = ?').get(Number(panelId)).maxOrd;
      db.prepare('INSERT INTO floors (panel_id, floor_name, sort_order) VALUES (?, ?, ?)').run(Number(panelId), cleanName, maxOrder + 1);

      broadcastUpdate('floor_created', { panelId });
      return sendJson(res, 201, getHomeownerBootstrap(Number(userId), Number(panelId)));
    }

    if (pathname === '/api/floors/reorder' && method === 'PUT') {
      const { userId = 2, panelId = 1, floorIds = [] } = await parseBody(req);
      floorIds.forEach((fId, idx) => {
        db.prepare('UPDATE floors SET sort_order = ? WHERE id = ? AND panel_id = ?').run(idx + 1, Number(fId), Number(panelId));
      });
      broadcastUpdate('floors_reordered', { panelId });
      return sendJson(res, 200, getHomeownerBootstrap(Number(userId), Number(panelId)));
    }

    if (pathname.startsWith('/api/floors/') && (method === 'PUT' || method === 'DELETE')) {
      const floorId = Number(pathname.split('/')[3]);
      const floor = db.prepare('SELECT * FROM floors WHERE id = ?').get(floorId);
      if (!floor) return sendJson(res, 404, { error: 'Floor not found' });

      if (method === 'PUT') {
        const { userId = 2, floorName } = await parseBody(req);
        const cleanName = String(floorName || '').trim();
        if (!cleanName) return sendJson(res, 400, { error: 'Floor name is required.' });
        const dup = db.prepare('SELECT id FROM floors WHERE panel_id = ? AND LOWER(floor_name) = ? AND id != ?')
          .get(floor.panel_id, cleanName.toLowerCase(), floorId);
        if (dup) return sendJson(res, 409, { error: `A floor named "${cleanName}" already exists.` });

        db.prepare('UPDATE floors SET floor_name = ? WHERE id = ?').run(cleanName, floorId);
        broadcastUpdate('floor_renamed', { floorId });
        return sendJson(res, 200, getHomeownerBootstrap(Number(userId), floor.panel_id));
      }

      if (method === 'DELETE') {
        const { userId = 2 } = await parseBody(req);
        // US-FLR-04: Block deleting a floor if it still has sensors assigned
        const sensorCount = db.prepare('SELECT COUNT(*) AS cnt FROM sensors WHERE floor_id = ?').get(floorId).cnt;
        if (sensorCount > 0) {
          return sendJson(res, 400, {
            error: `Cannot delete "${floor.floor_name}" while ${sensorCount} sensor${sensorCount === 1 ? ' is' : 's are'} assigned to it. Please move or delete the sensors first (US-FLR-04).`,
            hasSensors: true,
          });
        }
        db.prepare('DELETE FROM floors WHERE id = ?').run(floorId);
        broadcastUpdate('floor_deleted', { floorId });
        return sendJson(res, 200, getHomeownerBootstrap(Number(userId), floor.panel_id));
      }
    }

    // Sensor Pairing & CRUD (M-28..M-34 / US-SNS-01..11 / SYS-08..10)
    if (pathname === '/api/sensors/pair' && method === 'POST') {
      const {
        userId = 2,
        panelId = 1,
        floorId,
        roomName,
        pairedVia = 'app',
      } = await parseBody(req);

      const panel = db.prepare('SELECT * FROM panels WHERE id = ?').get(Number(panelId));
      if (!panel) return sendJson(res, 404, { error: 'Panel not found' });
      if (panel.status === 'Offline') {
        return sendJson(res, 400, { error: 'Panel is offline. Reconnect panel to Wi-Fi before pairing a sensor.' });
      }

      const existingAddresses = db.prepare('SELECT hex_address FROM sensors WHERE panel_id = ?').all(panel.id).map((r) => r.hex_address);
      if (existingAddresses.length >= 254) {
        return sendJson(res, 400, {
          error: 'Maximum hardware limit reached: All 254 addresses (01 to FE) are already in use on this panel (US-SNS-07).',
          limitReached: true,
        });
      }

      const nextHex = getNextAvailableHexAddress(existingAddresses);
      const targetFloor = floorId
        ? db.prepare('SELECT * FROM floors WHERE id = ?').get(Number(floorId))
        : db.prepare('SELECT * FROM floors WHERE panel_id = ? ORDER BY sort_order ASC LIMIT 1').get(panel.id);

      const initialVoltage = 3.27;
      const initialPct = voltageToPercentage(initialVoltage);
      const now = new Date().toISOString();

      const resInsert = db.prepare(`
        INSERT INTO sensors (panel_id, floor_id, hex_address, room_name, status, battery_voltage, battery_percent, last_test_result, paired_via, last_updated_at)
        VALUES (?, ?, ?, ?, 'Online', ?, ?, 'Passed', ?, ?)
      `).run(
        panel.id,
        targetFloor ? targetFloor.id : null,
        nextHex,
        roomName && roomName.trim() ? roomName.trim() : null,
        initialVoltage,
        initialPct,
        pairedVia,
        now
      );

      const newSensor = enrichSensor(db.prepare('SELECT * FROM sensors WHERE id = ?').get(resInsert.lastInsertRowid));
      writeAuditLog({
        actorName: pairedVia === 'physical_button' ? 'Panel Hardware Switch' : 'Homeowner App',
        actorRole: 'Homeowner',
        actionType: 'SENSOR_PAIRED',
        panelUid: panel.panel_uid,
        details: `Sensor Addr ${nextHex} paired (${newSensor.display_name}) on ${targetFloor ? targetFloor.floor_name : 'Ground Floor'} • Initial battery ${initialVoltage}V (${initialPct}%).`,
      });

      broadcastUpdate('sensor_paired', { sensor: newSensor });
      return sendJson(res, 201, {
        ok: true,
        sensor: {
          ...newSensor,
          floor_name: targetFloor ? targetFloor.floor_name : 'Ground Floor',
        },
        bootstrap: getHomeownerBootstrap(Number(userId), panel.id),
      });
    }

    if (pathname.startsWith('/api/sensors/') && (method === 'PUT' || method === 'DELETE')) {
      const sensorId = Number(pathname.split('/')[3]);
      const sensor = db.prepare('SELECT * FROM sensors WHERE id = ?').get(sensorId);
      if (!sensor) return sendJson(res, 404, { error: 'Sensor not found' });

      if (method === 'PUT') {
        const { userId = 2, roomName, floorId } = await parseBody(req);
        if (!roomName || !roomName.trim()) {
          return sendJson(res, 400, { error: 'Room name is required.' });
        }
        db.prepare('UPDATE sensors SET room_name = ?, floor_id = COALESCE(?, floor_id), last_updated_at = ? WHERE id = ?')
          .run(roomName.trim(), floorId ? Number(floorId) : null, new Date().toISOString(), sensorId);

        broadcastUpdate('sensor_updated', { sensorId });
        return sendJson(res, 200, getHomeownerBootstrap(Number(userId), sensor.panel_id));
      }

      if (method === 'DELETE') {
        const { userId = 2 } = await parseBody(req);
        db.prepare('DELETE FROM sensors WHERE id = ?').run(sensorId);
        broadcastUpdate('sensor_deleted', { sensorId });
        return sendJson(res, 200, getHomeownerBootstrap(Number(userId), sensor.panel_id));
      }
    }

    // Silence Siren from Mobile App (M-36 -> M-37 / US-ALR-03)
    if (pathname.match(/^\/api\/incidents\/\d+\/silence-siren$/) && method === 'POST') {
      const incidentId = Number(pathname.split('/')[3]);
      const { userId = 2 } = await parseBody(req);
      const inc = db.prepare('SELECT * FROM incidents WHERE id = ?').get(incidentId);
      if (!inc) return sendJson(res, 404, { error: 'Incident not found' });

      const now = new Date().toISOString();
      db.prepare('UPDATE incidents SET siren_silenced = 1, siren_silenced_at = ? WHERE id = ?').run(now, incidentId);

      db.prepare(`
        INSERT INTO incident_timeline (incident_id, actor, event_type, description, tone, created_at)
        VALUES (?, 'Homeowner', 'siren_silenced', 'Homeowner silenced local siren from Mobile App (M-36). Alarm remains active.', 'warning', ?)
      `).run(incidentId, now);

      writeHistoryEvent({
        panelId: inc.panel_id,
        userId: Number(userId),
        eventType: 'siren_silenced',
        title: `Siren Silenced from Mobile App (${inc.incident_code})`,
        locationText: 'Alarm remains open until panel clears',
        outcomeText: 'Siren Muted',
      });

      const panel = db.prepare('SELECT panel_uid FROM panels WHERE id = ?').get(inc.panel_id);
      writeAuditLog({
        actorName: 'Homeowner (App)',
        actorRole: 'Homeowner',
        actionType: 'SIREN_SILENCED',
        incidentCode: inc.incident_code,
        panelUid: panel ? panel.panel_uid : '—',
        details: `Homeowner silenced local panel siren via Mobile App on ${inc.incident_code}.`,
      });

      broadcastUpdate('siren_silenced', { incidentId });
      return sendJson(res, 200, {
        ok: true,
        incident: getFullIncident(incidentId),
        bootstrap: getHomeownerBootstrap(Number(userId), inc.panel_id),
      });
    }

    // Remove Logged-in Family Device (M-46 / US-SET-04)
    if (pathname.startsWith('/api/devices/') && method === 'DELETE') {
      const deviceId = Number(pathname.split('/')[3]);
      const { userId = 2 } = await parseBody(req);
      db.prepare('DELETE FROM user_devices WHERE id = ?').run(deviceId);
      return sendJson(res, 200, getHomeownerBootstrap(Number(userId)));
    }

    // Delete User Account with Legal Retention (M-47 / US-SET-05 / SYS-13)
    if (pathname === '/api/user/account' && method === 'DELETE') {
      const { userId = 2, password } = await parseBody(req);
      const user = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(userId));
      if (!user) return sendJson(res, 404, { error: 'User not found' });
      if (password && user.password_hash !== password) {
        return sendJson(res, 400, { error: 'Incorrect password. Account deletion cancelled.' });
      }

      const now = new Date().toISOString();
      // SYS-13: Mark customer as Deleted, unlink panels & purge push tokens, but KEEP customer record, incidents & audit logs!
      db.prepare("UPDATE users SET account_status = 'Deleted', deleted_at = ? WHERE id = ?").run(now, user.id);
      db.prepare("UPDATE panels SET status = 'Deleted', link_address_32bit = NULL WHERE user_id = ?").run(user.id);
      db.prepare('DELETE FROM user_devices WHERE user_id = ?').run(user.id);

      writeAuditLog({
        actorName: user.full_name,
        actorRole: 'Homeowner',
        actionType: 'ACCOUNT_DELETED_RETENTION',
        details: `Homeowner ${user.full_name} (${user.email}) deleted app account. App sessions & push tokens purged; full legal record preserved as Deleted (SYS-13).`,
      });

      broadcastUpdate('account_deleted', { userId: user.id });
      return sendJson(res, 200, { ok: true });
    }

    // ========================================================================
    // ADMIN WEB CONSOLE ROUTES (W-06 to W-21 / US-ADM-01..27)
    // ========================================================================
    // Acknowledge Incident (W-09 / US-ADM-06)
    if (pathname.match(/^\/api\/admin\/incidents\/\d+\/acknowledge$/) && method === 'POST') {
      const incidentId = Number(pathname.split('/')[4]);
      const { adminName = 'Husnain (Admin)' } = await parseBody(req);
      const inc = db.prepare('SELECT * FROM incidents WHERE id = ?').get(incidentId);
      if (!inc) return sendJson(res, 404, { error: 'Incident not found' });

      const now = new Date().toISOString();
      const nextStatus = inc.status === 'New' ? 'Acknowledged' : inc.status;
      db.prepare(`
        UPDATE incidents
        SET status = ?, acknowledged_by = ?, acknowledged_at = ?, handled_by = ?
        WHERE id = ?
      `).run(nextStatus, adminName, now, adminName, incidentId);

      db.prepare(`
        INSERT INTO incident_timeline (incident_id, actor, event_type, description, tone, created_at)
        VALUES (?, ?, 'acknowledged', ?, 'success', ?)
      `).run(incidentId, adminName, `Acknowledged by ${adminName} (Browser Alarm Sound Stopped)`, now);

      const panel = db.prepare('SELECT panel_uid FROM panels WHERE id = ?').get(inc.panel_id);
      writeAuditLog({
        actorName: adminName,
        actorRole: 'Admin',
        actionType: 'INCIDENT_ACKNOWLEDGED',
        incidentCode: inc.incident_code,
        panelUid: panel ? panel.panel_uid : '—',
        details: `${adminName} acknowledged incident ${inc.incident_code}.`,
      });

      broadcastUpdate('incident_acknowledged', { incidentId });
      return sendJson(res, 200, {
        ok: true,
        incident: getFullIncident(incidentId),
        adminBootstrap: getAdminBootstrap(),
      });
    }

    // Log Manual Call Attempt (W-09 / US-ADM-08)
    if (pathname.match(/^\/api\/admin\/incidents\/\d+\/manual-call$/) && method === 'POST') {
      const incidentId = Number(pathname.split('/')[4]);
      const { adminName = 'Husnain (Admin)', phoneLabel = 'Primary', phoneNumber = '+92 300 1234567', callResult = 'Answered' } = await parseBody(req);
      const inc = db.prepare('SELECT * FROM incidents WHERE id = ?').get(incidentId);
      if (!inc) return sendJson(res, 404, { error: 'Incident not found' });

      const now = new Date().toISOString();
      const tone = callResult === 'Answered' ? 'success' : 'warning';
      const desc = `Manual Operator Call (${phoneLabel} ${phoneNumber}) by ${adminName} → Result: ${callResult}`;

      db.prepare(`
        INSERT INTO incident_timeline (incident_id, actor, event_type, description, tone, created_at)
        VALUES (?, ?, 'manual_call', ?, ?, ?)
      `).run(incidentId, adminName, desc, tone, now);

      if (callResult === 'No Answer' && inc.status === 'Acknowledged') {
        db.prepare("UPDATE incidents SET status = 'Unreachable' WHERE id = ?").run(incidentId);
      }

      const panel = db.prepare('SELECT panel_uid FROM panels WHERE id = ?').get(inc.panel_id);
      writeAuditLog({
        actorName: adminName,
        actorRole: 'Admin',
        actionType: 'MANUAL_CALL_LOGGED',
        incidentCode: inc.incident_code,
        panelUid: panel ? panel.panel_uid : '—',
        details: desc,
      });

      broadcastUpdate('manual_call_logged', { incidentId });
      return sendJson(res, 200, {
        ok: true,
        incident: getFullIncident(incidentId),
        adminBootstrap: getAdminBootstrap(),
      });
    }

    // Add Immutable Incident Note (W-09 / US-ADM-11)
    if (pathname.match(/^\/api\/admin\/incidents\/\d+\/notes$/) && method === 'POST') {
      const incidentId = Number(pathname.split('/')[4]);
      const { authorName = 'Husnain (Admin)', noteText = '' } = await parseBody(req);
      if (!noteText.trim()) return sendJson(res, 400, { error: 'Note text cannot be empty.' });

      const inc = db.prepare('SELECT * FROM incidents WHERE id = ?').get(incidentId);
      if (!inc) return sendJson(res, 404, { error: 'Incident not found' });

      const now = new Date().toISOString();
      db.prepare(`
        INSERT INTO incident_notes (incident_id, author_name, author_role, note_text, created_at)
        VALUES (?, ?, 'Admin', ?, ?)
      `).run(incidentId, authorName, noteText.trim(), now);

      const panel = db.prepare('SELECT panel_uid FROM panels WHERE id = ?').get(inc.panel_id);
      writeAuditLog({
        actorName: authorName,
        actorRole: 'Admin',
        actionType: 'INCIDENT_NOTE_ADDED',
        incidentCode: inc.incident_code,
        panelUid: panel ? panel.panel_uid : '—',
        details: `Immutable note added to ${inc.incident_code}: "${noteText.trim()}"`,
      });

      broadcastUpdate('incident_note_added', { incidentId });
      return sendJson(res, 201, {
        ok: true,
        incident: getFullIncident(incidentId),
        adminBootstrap: getAdminBootstrap(),
      });
    }

    // Close Incident with Outcome & Written Reason (W-10 / US-ADM-10 -> M-38 All Clear)
    if (pathname.match(/^\/api\/admin\/incidents\/\d+\/close$/) && method === 'POST') {
      const incidentId = Number(pathname.split('/')[4]);
      const {
        adminName = 'Husnain (Admin)',
        outcome = 'False Alarm',
        reason = '',
        notes = '',
      } = await parseBody(req);

      if (!reason || reason.trim().length < 10) {
        return sendJson(res, 400, { error: 'A written resolution reason of at least 10 characters is required (US-ADM-10).' });
      }

      const inc = db.prepare('SELECT * FROM incidents WHERE id = ?').get(incidentId);
      if (!inc) return sendJson(res, 404, { error: 'Incident not found' });

      const now = new Date().toISOString();
      db.prepare(`
        UPDATE incidents
        SET status = 'Closed',
            siren_silenced = 1,
            closed_by = ?,
            closed_at = ?,
            handled_by = ?,
            outcome = ?,
            close_reason = ?
        WHERE id = ?
      `).run(adminName, now, adminName, outcome, reason.trim(), incidentId);

      // Clear alarm state on panel & sensors
      db.prepare("UPDATE panels SET status = 'Working', last_seen_at = ? WHERE id = ?").run(now, inc.panel_id);
      db.prepare("UPDATE sensors SET status = 'Online', last_updated_at = ? WHERE panel_id = ? AND status = 'In Alarm'").run(now, inc.panel_id);

      db.prepare(`
        INSERT INTO incident_timeline (incident_id, actor, event_type, description, tone, created_at)
        VALUES (?, ?, 'closed', ?, 'success', ?)
      `).run(incidentId, adminName, `Incident Closed as "${outcome}" — Reason: ${reason.trim()}`, now);

      if (notes && notes.trim()) {
        db.prepare(`
          INSERT INTO incident_notes (incident_id, author_name, author_role, note_text, created_at)
          VALUES (?, ?, 'Admin', ?, ?)
        `).run(incidentId, adminName, `[Closing Note] ${notes.trim()}`, now);
      }

      const panel = db.prepare('SELECT * FROM panels WHERE id = ?').get(inc.panel_id);
      writeHistoryEvent({
        panelId: inc.panel_id,
        userId: inc.user_id,
        eventType: 'fire_alarm',
        title: `Incident Closed: ${outcome} (${inc.incident_code})`,
        locationText: panel ? `${panel.panel_name} • ${panel.panel_uid}` : inc.incident_code,
        outcomeText: outcome,
        durationText: 'Resolved',
        detailsObj: { incidentCode: inc.incident_code, outcome, reason: reason.trim(), closedBy: adminName },
      });

      writeAuditLog({
        actorName: adminName,
        actorRole: 'Admin',
        actionType: 'INCIDENT_CLOSED',
        incidentCode: inc.incident_code,
        panelUid: panel ? panel.panel_uid : '—',
        details: `Closed ${inc.incident_code} with outcome "${outcome}". Reason: "${reason.trim()}"`,
      });

      broadcastUpdate('incident_closed', { incidentId });
      return sendJson(res, 200, {
        ok: true,
        incident: getFullIncident(incidentId),
        adminBootstrap: getAdminBootstrap(),
      });
    }

    // Mark All Admin Notifications Read (W-17 / US-ADM-21)
    if (pathname === '/api/admin/notifications/mark-all-read' && method === 'POST') {
      db.prepare('UPDATE admin_notifications SET is_read = 1').run();
      return sendJson(res, 200, getAdminBootstrap());
    }

    // Manage Operators (W-18 / US-ADM-22)
    if (pathname === '/api/admin/operators' && method === 'POST') {
      const { fullName, email, role = 'operator', shiftLabel = 'Shift A • 08:00–16:00 PKT' } = await parseBody(req);
      if (!fullName || !email) return sendJson(res, 400, { error: 'Operator name and email are required.' });
      const cleanEmail = String(email).trim().toLowerCase();
      const exists = db.prepare('SELECT id FROM users WHERE LOWER(email) = ?').get(cleanEmail);
      if (exists) return sendJson(res, 409, { error: 'An account with this email already exists.' });

      db.prepare(`
        INSERT INTO users (full_name, email, password_hash, role, location_name, account_status, verified, shift_label, created_at)
        VALUES (?, ?, 'Admin1234', ?, 'Central Monitoring HQ', 'Active', 1, ?, ?)
      `).run(fullName.trim(), cleanEmail, role, shiftLabel, new Date().toISOString());

      writeAuditLog({
        actorName: 'Husnain (Admin)',
        actorRole: 'Admin',
        actionType: 'OPERATOR_INVITED',
        details: `Created ${role} account for ${fullName.trim()} (${cleanEmail}) on ${shiftLabel}.`,
      });

      return sendJson(res, 201, getAdminBootstrap());
    }

    if (pathname.match(/^\/api\/admin\/operators\/\d+\/toggle$/) && method === 'POST') {
      const opId = Number(pathname.split('/')[4]);
      const op = db.prepare('SELECT * FROM users WHERE id = ?').get(opId);
      if (!op) return sendJson(res, 404, { error: 'Operator not found' });
      const nextStatus = op.account_status === 'Active' ? 'Inactive' : 'Active';
      db.prepare('UPDATE users SET account_status = ? WHERE id = ?').run(nextStatus, opId);

      writeAuditLog({
        actorName: 'Husnain (Admin)',
        actorRole: 'Admin',
        actionType: nextStatus === 'Active' ? 'OPERATOR_REACTIVATED' : 'OPERATOR_DEACTIVATED',
        details: `${op.full_name} (${op.email}) status changed to ${nextStatus}.`,
      });

      return sendJson(res, 200, getAdminBootstrap());
    }

    // Update Admin Console & SLA Settings (W-19 / US-ADM-24..26)
    if (pathname === '/api/admin/settings' && method === 'PUT') {
      const body = await parseBody(req);
      const now = new Date().toISOString();

      if (body.adminName) {
        db.prepare("UPDATE users SET full_name = ? WHERE role = 'admin' AND id = 1").run(body.adminName.trim());
      }

      const allowedKeys = [
        'sla_confirm_fire_seconds',
        'sla_final_decision_seconds',
        'non_fire_sound_enabled',
        'incident_email_recipient',
        'panel_offline_threshold_seconds',
      ];
      for (const k of allowedKeys) {
        if (body[k] !== undefined) {
          db.prepare(`
            INSERT INTO admin_settings (setting_key, setting_value, updated_at)
            VALUES (?, ?, ?)
            ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = excluded.updated_at
          `).run(k, String(body[k]), now);
        }
      }

      writeAuditLog({
        actorName: body.adminName || 'Husnain (Admin)',
        actorRole: 'Admin',
        actionType: 'ADMIN_SETTINGS_UPDATED',
        details: `Updated console SLA timers & notification settings (1-min SLA: ${body.sla_confirm_fire_seconds || 60}s, 5-min SLA: ${body.sla_final_decision_seconds || 300}s).`,
      });

      broadcastUpdate('admin_settings_updated', {});
      return sendJson(res, 200, getAdminBootstrap());
    }

    // ========================================================================
    // HARDWARE PANEL TELEMETRY SIMULATOR (SYS-01..12)
    // ========================================================================
    // 1. Simulate Fire Alarm from Panel Sensor (SYS-01, SYS-02)
    if (pathname === '/api/simulator/trigger-fire' && method === 'POST') {
      const { panelId = 1, sensorId = null } = await parseBody(req);
      const panel = db.prepare('SELECT * FROM panels WHERE id = ?').get(Number(panelId));
      if (!panel || !panel.user_id) {
        // SYS-01: Messages from unknown or unlinked panels are rejected and logged
        writeAuditLog({
          actorName: 'Telemetry Gateway',
          actorRole: 'System',
          actionType: 'UNLINKED_PANEL_REJECTED',
          panelUid: panel ? panel.panel_uid : 'UNKNOWN',
          details: 'Rejected fire telemetry packet from unlinked/unknown panel (SYS-01).',
        });
        return sendJson(res, 400, { error: 'Messages from unlinked panels are rejected and logged (SYS-01).' });
      }

      const sensor = sensorId
        ? db.prepare('SELECT * FROM sensors WHERE id = ? AND panel_id = ?').get(Number(sensorId), panel.id)
        : db.prepare('SELECT * FROM sensors WHERE panel_id = ? ORDER BY hex_address ASC LIMIT 1').get(panel.id);

      const floor = sensor && sensor.floor_id
        ? db.prepare('SELECT * FROM floors WHERE id = ?').get(sensor.floor_id)
        : { floor_name: 'Ground Floor' };

      const roomLabel = sensor && sensor.room_name ? sensor.room_name : `Unnamed (Addr ${sensor ? sensor.hex_address : '01'})`;
      const hexAddr = sensor ? sensor.hex_address : '01';
      const now = new Date().toISOString();

      // Mark panel & sensor In Alarm + capture battery voltage (SYS-08)
      db.prepare("UPDATE panels SET status = 'In Alarm', last_seen_at = ?, offline_since = NULL WHERE id = ?").run(now, panel.id);
      if (sensor) {
        const v = sensor.battery_voltage || 3.24;
        db.prepare("UPDATE sensors SET status = 'In Alarm', battery_voltage = ?, battery_percent = ?, last_updated_at = ? WHERE id = ?")
          .run(v, voltageToPercentage(v), now, sensor.id);
      }

      // SYS-02: Repeated alarms from several sensors of the same panel are added to the SAME open incident
      let incident = db.prepare("SELECT * FROM incidents WHERE panel_id = ? AND status != 'Closed' ORDER BY id DESC LIMIT 1").get(panel.id);

      if (!incident) {
        const nextNum = 2046 + db.prepare('SELECT COUNT(*) AS cnt FROM incidents').get().cnt;
        const incCode = `#INC-${nextNum}`;
        const ins = db.prepare(`
          INSERT INTO incidents (incident_code, panel_id, user_id, status, siren_silenced, ivr_call_status, push_sent, email_sent, raised_at)
          VALUES (?, ?, ?, 'New', 0, 'Ringing', 1, 1, ?)
        `).run(incCode, panel.id, panel.user_id, now);
        incident = db.prepare('SELECT * FROM incidents WHERE id = ?').get(ins.lastInsertRowid);

        db.prepare(`
          INSERT INTO incident_timeline (incident_id, actor, event_type, description, tone, created_at)
          VALUES
          (?, 'System', 'alarm_raised', ?, 'danger', ?),
          (?, 'System', 'notifications_sent', 'Push Notification (N-01), Incident Email (SYS-05) & Automated IVR Call (SYS-03) started simultaneously', 'info', ?)
        `).run(
          incident.id,
          `Fire Alarm Raised: ${panel.panel_uid} (${floor.floor_name} → ${roomLabel} • Addr ${hexAddr})`,
          now,
          incident.id,
          now
        );

        createAdminNotification({
          category: 'new_incident',
          title: `CRITICAL FIRE ALARM: ${incCode} (${panel.panel_name})`,
          body: `${floor.floor_name} → ${roomLabel} (Sensor Addr ${hexAddr}) • IVR Verification Call Ringing`,
          incidentId: incident.id,
          panelId: panel.id,
          targetScreen: 'W-09',
        });

        writeAuditLog({
          actorName: 'System',
          actorRole: 'System',
          actionType: 'ALARM_DISPATCH_STARTED',
          incidentCode: incCode,
          panelUid: panel.panel_uid,
          details: `Fire alarm raised on ${panel.panel_uid} (${floor.floor_name} → ${roomLabel}). Single incident ${incCode} created; Push, Email, and IVR call started simultaneously (SYS-02).`,
        });
      } else {
        // Re-enable siren if a new sensor triggers on an existing open incident
        db.prepare('UPDATE incidents SET siren_silenced = 0 WHERE id = ?').run(incident.id);
        db.prepare(`
          INSERT INTO incident_timeline (incident_id, actor, event_type, description, tone, created_at)
          VALUES (?, 'System', 'sensor_spread', ?, 'danger', ?)
        `).run(incident.id, `Additional Sensor Triggered: ${floor.floor_name} → ${roomLabel} (Addr ${hexAddr})`, now);
      }

      // Add to incident_sensors if not already listed
      const alreadyInList = db.prepare('SELECT id FROM incident_sensors WHERE incident_id = ? AND hex_address = ?').get(incident.id, hexAddr);
      if (!alreadyInList) {
        db.prepare(`
          INSERT INTO incident_sensors (incident_id, sensor_id, floor_name, room_name, hex_address, triggered_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(incident.id, sensor ? sensor.id : null, floor.floor_name, roomLabel, hexAddr, now);
      }

      broadcastUpdate('fire_alarm_triggered', { incidentId: incident.id, panelId: panel.id });
      return sendJson(res, 200, {
        ok: true,
        incident: getFullIncident(incident.id),
        adminBootstrap: getAdminBootstrap(),
        mobileBootstrap: getHomeownerBootstrap(panel.user_id, panel.id),
      });
    }

    // 2. Simulate Automated IVR Call Key Press (SYS-03, SYS-04: Press 1 = Fire, Press 2 = False Alarm)
    if (pathname === '/api/simulator/ivr-response' && method === 'POST') {
      const { incidentId = 1, keyPressed = '1' } = await parseBody(req);
      const inc = db.prepare('SELECT * FROM incidents WHERE id = ?').get(Number(incidentId));
      if (!inc) return sendJson(res, 404, { error: 'Incident not found' });

      const panel = db.prepare('SELECT * FROM panels WHERE id = ?').get(inc.panel_id);
      const now = new Date().toISOString();

      if (String(keyPressed) === '1') {
        // SYS-04: Press 1 raises priority message to admin (act within 1 minute) & status becomes User Confirmed Fire
        db.prepare(`
          UPDATE incidents
          SET status = 'User Confirmed Fire',
              ivr_call_status = 'Answered - Pressed 1',
              ivr_key_pressed = '1',
              confirmed_fire_at = ?
          WHERE id = ?
        `).run(now, inc.id);

        db.prepare(`
          INSERT INTO incident_timeline (incident_id, actor, event_type, description, tone, created_at)
          VALUES (?, 'Homeowner (IVR)', 'ivr_pressed_1', 'USER PRESSED 1 → CONFIRMED REAL FIRE! (1-Minute Admin SLA Countdown Started)', 'danger', ?)
        `).run(inc.id, now);

        createAdminNotification({
          category: 'user_confirmed',
          title: `USER CONFIRMED FIRE (Pressed 1) — ${inc.incident_code}`,
          body: `Act within 1 minute! ${panel ? panel.panel_name : ''} (${panel ? panel.panel_uid : ''})`,
          incidentId: inc.id,
          panelId: inc.panel_id,
          targetScreen: 'W-09',
        });

        writeAuditLog({
          actorName: 'Homeowner (IVR Key 1)',
          actorRole: 'Homeowner',
          actionType: 'IVR_CONFIRM_FIRE_KEY_1',
          incidentCode: inc.incident_code,
          panelUid: panel ? panel.panel_uid : '—',
          details: `User pressed Key 1 on automated verification call for ${inc.incident_code}. Status escalated to User Confirmed Fire.`,
        });
      } else if (String(keyPressed) === '2') {
        // SYS-04: Press 2 discards the alarm and closes the incident automatically as False Alarm
        db.prepare(`
          UPDATE incidents
          SET status = 'Closed',
              siren_silenced = 1,
              ivr_call_status = 'Answered - Pressed 2',
              ivr_key_pressed = '2',
              closed_by = 'System (IVR Key 2)',
              closed_at = ?,
              handled_by = 'System (IVR Auto-Close)',
              outcome = 'False Alarm',
              close_reason = 'Homeowner pressed 2 on automated verification call (Confirmed False Alarm).'
          WHERE id = ?
        `).run(now, inc.id);

        db.prepare("UPDATE panels SET status = 'Working', last_seen_at = ? WHERE id = ?").run(now, inc.panel_id);
        db.prepare("UPDATE sensors SET status = 'Online', last_updated_at = ? WHERE panel_id = ? AND status = 'In Alarm'").run(now, inc.panel_id);

        db.prepare(`
          INSERT INTO incident_timeline (incident_id, actor, event_type, description, tone, created_at)
          VALUES (?, 'Homeowner (IVR)', 'ivr_pressed_2', 'User pressed 2 (False Alarm) — Incident auto-closed by system (SYS-04)', 'success', ?)
        `).run(inc.id, now);

        writeHistoryEvent({
          panelId: inc.panel_id,
          userId: inc.user_id,
          eventType: 'fire_alarm',
          title: `False Alarm Auto-Closed (${inc.incident_code})`,
          locationText: panel ? `${panel.panel_name} • ${panel.panel_uid}` : inc.incident_code,
          outcomeText: 'False Alarm (IVR Key 2)',
          durationText: 'Auto-Resolved',
        });

        writeAuditLog({
          actorName: 'Homeowner (IVR Key 2)',
          actorRole: 'Homeowner',
          actionType: 'IVR_FALSE_ALARM_KEY_2',
          incidentCode: inc.incident_code,
          panelUid: panel ? panel.panel_uid : '—',
          details: `User pressed Key 2 on automated verification call. Incident ${inc.incident_code} auto-closed as False Alarm (SYS-04).`,
        });
      }

      broadcastUpdate('ivr_response', { incidentId: inc.id, keyPressed });
      return sendJson(res, 200, {
        ok: true,
        incident: getFullIncident(inc.id),
        adminBootstrap: getAdminBootstrap(),
        mobileBootstrap: getHomeownerBootstrap(inc.user_id, inc.panel_id),
      });
    }

    // 3. Simulate Panel or Sensor Offline / Back Online (SYS-06, SYS-07, N-02..N-05)
    if (pathname === '/api/simulator/toggle-offline' && method === 'POST') {
      const { panelId = 1, sensorId = null } = await parseBody(req);
      const now = new Date().toISOString();
      const panel = db.prepare('SELECT * FROM panels WHERE id = ?').get(Number(panelId));
      if (!panel) return sendJson(res, 404, { error: 'Panel not found' });

      if (sensorId) {
        const s = db.prepare('SELECT * FROM sensors WHERE id = ?').get(Number(sensorId));
        if (!s) return sendJson(res, 404, { error: 'Sensor not found' });
        const nextStatus = s.status === 'Offline' ? 'Online' : 'Offline';
        db.prepare('UPDATE sensors SET status = ?, offline_since = ?, last_updated_at = ? WHERE id = ?')
          .run(nextStatus, nextStatus === 'Offline' ? now : null, now, s.id);

        writeHistoryEvent({
          panelId: panel.id,
          userId: panel.user_id,
          eventType: nextStatus === 'Offline' ? 'sensor_offline' : 'sensor_online',
          title: `Sensor ${s.hex_address} (${s.room_name || 'Unnamed'}) ${nextStatus === 'Offline' ? 'Went Offline (N-04)' : 'Back Online (N-05)'}`,
          locationText: `${panel.panel_name} • Addr ${s.hex_address}`,
          outcomeText: nextStatus,
        });
      } else {
        const nextStatus = panel.status === 'Offline' ? 'Working' : 'Offline';
        db.prepare('UPDATE panels SET status = ?, offline_since = ?, last_seen_at = ? WHERE id = ?')
          .run(nextStatus, nextStatus === 'Offline' ? now : null, now, panel.id);

        writeHistoryEvent({
          panelId: panel.id,
          userId: panel.user_id,
          eventType: nextStatus === 'Offline' ? 'panel_offline' : 'panel_online',
          title: nextStatus === 'Offline'
            ? `Panel Disconnected (${panel.panel_uid}) — Reminder every 15m (N-02)`
            : `Panel Connected (${panel.panel_uid}) — Protection Active (N-03)`,
          locationText: panel.panel_name,
          outcomeText: nextStatus,
        });

        writeAuditLog({
          actorName: 'System',
          actorRole: 'System',
          actionType: nextStatus === 'Offline' ? 'PANEL_OFFLINE_DETECTED' : 'PANEL_RECONNECTED',
          panelUid: panel.panel_uid,
          details: `Panel ${panel.panel_uid} transitioned to ${nextStatus}.`,
        });
      }

      broadcastUpdate('connectivity_changed', { panelId: panel.id, sensorId });
      return sendJson(res, 200, {
        ok: true,
        adminBootstrap: getAdminBootstrap(),
        mobileBootstrap: getHomeownerBootstrap(panel.user_id || 2, panel.id),
      });
    }

    // 4. Reset Demo Database to Initial Figma State
    if (pathname === '/api/simulator/reset' && method === 'POST') {
      initDatabase(true);
      broadcastUpdate('db_reset', {});
      return sendJson(res, 200, {
        ok: true,
        adminBootstrap: getAdminBootstrap(),
        mobileBootstrap: getHomeownerBootstrap(2, 1),
      });
    }

    // ========================================================================
    // OFFICIAL HARDWARE PANEL IOT TELEMETRY GATEWAY (SYS-01..SYS-15)
    // Allows real Wi-Fi/GSM Fire Control Panels (ESP32/STM32) to push live
    // heartbeats, 8-bit sensor readings (01-FE), battery voltages, and alarms
    // ========================================================================
    if (pathname === '/api/hardware/telemetry' && method === 'POST') {
      const {
        panelUid,
        linkAddress32Bit,
        packetType = 'HEARTBEAT', // 'HEARTBEAT' | 'SENSOR_READING' | 'FIRE_ALARM'
        sensorHex,
        batteryVoltage,
        sensorStatus = 'Online',
      } = await parseBody(req);

      const panel = db.prepare('SELECT * FROM panels WHERE UPPER(panel_uid) = UPPER(?)').get(String(panelUid || '').trim());
      if (!panel) return sendJson(res, 404, { error: 'Unknown Hardware Panel UID' });
      if (linkAddress32Bit && panel.link_address_32bit && panel.link_address_32bit !== linkAddress32Bit) {
        return sendJson(res, 403, { error: 'Invalid 32-bit Link Address (SYS-09)' });
      }

      const now = new Date().toISOString();
      db.prepare("UPDATE panels SET status = 'Working', offline_since = NULL, last_seen_at = ? WHERE id = ?").run(now, panel.id);

      if (sensorHex) {
        const cleanHex = String(sensorHex).toUpperCase().padStart(2, '0');
        const volt = batteryVoltage !== undefined ? Number(batteryVoltage) : 3.1;
        const pct = voltageToPercentage(volt);
        db.prepare(`
          UPDATE sensors
          SET status = ?, battery_voltage = ?, battery_percent = ?, last_updated_at = ?
          WHERE panel_id = ? AND UPPER(hex_address) = ?
        `).run(sensorStatus, volt, pct, now, panel.id, cleanHex);
      }

      broadcastUpdate('hardware_telemetry_received', {
        panelUid: panel.panel_uid,
        packetType,
        sensorHex: sensorHex || null,
      });

      return sendJson(res, 200, {
        ok: true,
        panelUid: panel.panel_uid,
        linkAddress32Bit: panel.link_address_32bit,
        receivedAtPkt: formatPKT(now),
      });
    }

    return sendJson(res, 404, { error: `Route ${method} ${pathname} not found` });
  } catch (err) {
    console.error('[API Error]', err);
    return sendJson(res, 500, { error: err.message || 'Internal Server Error' });
  }
});

server.listen(PORT, () => {
  console.log(`====================================================================`);
  console.log(`🔥 Smart Fire Alarm SQL Backend running on http://localhost:${PORT}`);
  console.log(`   • Admin Bootstrap : http://localhost:${PORT}/api/admin/bootstrap`);
  console.log(`   • Mobile Bootstrap: http://localhost:${PORT}/api/mobile/bootstrap`);
  console.log(`   • SQL DB Inspector: http://localhost:${PORT}/api/db/inspect`);
  console.log(`   • Live SSE Stream : http://localhost:${PORT}/api/stream`);
  console.log(`====================================================================`);
});
