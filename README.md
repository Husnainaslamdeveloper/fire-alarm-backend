# fire-alarm-backend

**Smart Fire Alarm System — Real-Time SQL Backend, SSE Telemetry Engine & Built-in SQL Workbench**

This repository contains the official Node.js + SQLite (`node:sqlite`) backend for the **Smart Fire Alarm & Central Monitoring System** (`v0.1`), supporting both the **24/7 Web Admin Monitoring Console (`W-01`–`W-21`)** and the **Homeowner Mobile & Tablet Application (`M-01`–`M-51` + `N-01`–`N-05`)**.

---

## 🚀 Quick Start

```bash
# 1. Install dependencies (zero external binary compilation required; uses Node.js 24 native SQLite)
npm install

# 2. Start the server in development watch mode (Port 4000)
npm run dev
```

Once running, the backend exposes:
- **SQL Database Workbench GUI**: `http://localhost:4000/workbench` (or `http://localhost:4000/`)
- **Admin Console Bootstrap API**: `http://localhost:4000/api/admin/bootstrap`
- **Mobile App Bootstrap API**: `http://localhost:4000/api/mobile/bootstrap`
- **Live Server-Sent Events (SSE) Telemetry Stream**: `http://localhost:4000/api/stream`
- **SQL Database Inspector JSON**: `http://localhost:4000/api/db/inspect`
- **IoT Hardware Panel Telemetry Gateway**: `POST http://localhost:4000/api/hardware/telemetry`

---

## 🗄️ SQL Database Architecture (14 Relational Tables)

The SQL database is automatically created and seeded at `sql/firealarm.sqlite` on startup using [`sql/schema.sql`](./sql/schema.sql) and [`sql/seed.sql`](./sql/seed.sql). A MySQL Workbench-compatible export is also provided in [`sql/mysql_workbench_firealarm.sql`](./sql/mysql_workbench_firealarm.sql).

| # | Table Name | Purpose & Requirements Traceability |
|---|---|---|
| 1 | `users` | Homeowner, Admin, and Operator accounts, lockouts, and notification preferences (`US-AUTH-01..14`, `US-SET-01..07`) |
| 2 | `user_sessions` | Multi-device session tokens allowing multiple family phones to stay signed in simultaneously (`US-AUTH-04`) |
| 3 | `password_reset_otps` | 6-digit verification codes with 10-minute expiry (`US-AUTH-07..10`) |
| 4 | `panels` | Registered fire alarm panels (`PNL-PK-8F2A`, etc.), Wi-Fi SSID, heartbeat, GPS coordinates, and contact numbers (`US-ONB-01..06`, `US-ADM-13..16`) |
| 5 | `floors` | Household floor groupings (`Ground Floor`, `First Floor`, `Basement`) with sort order (`US-FLR-01..05`) |
| 6 | `sensors` | Wireless smoke/heat sensors with hardware hex addresses (`01`–`08`), battery %, and status (`US-SEN-01..07`) |
| 7 | `incidents` | Fire alarm incidents (`#INC-2045`, `#INC-2044`, etc.), SLA countdown timestamps, IVR status, and closing outcomes (`US-ADM-04..10`) |
| 8 | `incident_sensors` | Mapping of triggered sensors per incident (`SYS-02`) |
| 9 | `incident_timeline` | Chronological automated & manual operator event log per incident (`US-ADM-06..08`) |
| 10 | `incident_notes` | Permanent, immutable operator notes (`US-ADM-09`) |
| 11 | `audit_logs` | Append-only legal audit trail protected by SQLite `BEFORE UPDATE` and `BEFORE DELETE` triggers (`US-ADM-21`) |
| 12 | `system_activity` | Real-time activity stream for Admin (`W-06`) and Homeowner (`M-23` / `M-40`) |
| 13 | `admin_notifications` | Unread & historical console notifications (`W-17`) |
| 14 | `self_test_runs` | Diagnostic self-test results across panel, siren, and sensors (`M-35`) |

---

## 🔑 Default Credentials

- **Web Admin Console (`W-01`)**:
  - **Email**: `admin@smartfire.pk`
  - **Password**: `Admin@123`
- **Mobile Homeowner App (`M-03`)**:
  - **Email**: `husnain.aslam@gmail.com`
  - **Password**: `Password123`

---

## 📡 Key REST & Real-Time Endpoints

### Authentication (`W-01`–`W-05`, `M-03`–`M-10`)
- `POST /api/auth/login` — Authenticate Homeowner or Admin/Operator (enforces 5-attempt lockout per `US-AUTH-02`)
- `POST /api/auth/signup` — Create new Homeowner account (`M-04`, mobile only)

### Admin Console (`W-06`–`W-21`)
- `GET /api/admin/bootstrap` — Complete KPIs, active/historical incidents, panels, customers, offline faults, audit logs, and notifications
- `POST /api/admin/incidents/:id/acknowledge` — Acknowledge active incident & mute repeating console siren (`W-07` / `W-09`)
- `POST /api/admin/incidents/:id/manual-call` — Log manual operator call outcome (`Answered`, `No Answer`, `Busy`) (`W-09`)
- `POST /api/admin/incidents/:id/notes` — Append immutable incident note (`W-09`)
- `POST /api/admin/incidents/:id/close` — Close incident with mandatory outcome & written reason; sets Homeowner App to All Clear (`W-10` → `M-38`)
- `POST /api/admin/notifications/read-all` — Mark all admin notifications read (`W-17`)

### Mobile Homeowner App (`M-11`–`M-51`)
- `GET /api/mobile/bootstrap` — User profile, active panels, floors, sensors, active incident, and event history
- `POST /api/mobile/panels` — Register new panel & GPS location (`M-13`–`M-18`)
- `POST /api/mobile/floors` / `PUT /api/mobile/floors/:id` / `DELETE /api/mobile/floors/:id` — Manage household floors (`M-24`–`M-29`)
- `POST /api/mobile/sensors` / `PUT /api/mobile/sensors/:id` / `DELETE /api/mobile/sensors/:id` — Pair, rename, move, or remove sensors (`M-30`–`M-34`)
- `POST /api/mobile/self-test` — Run diagnostic self-test across all sensors (`M-35`)
- `POST /api/mobile/incidents/:id/silence` — Silence local panel siren while keeping monitoring incident open (`M-36` / `M-37`)
- `PUT /api/mobile/profile` & `PUT /api/mobile/preferences` — Update homeowner profile & push/email toggles (`M-42`–`M-46`)
- `POST /api/mobile/account/delete` — Anonymize PII while retaining panel/incident records (`M-47` / `W-14`)

### Hardware Telemetry & Simulation (`SYS-01`–`SYS-12`)
- `POST /api/hardware/telemetry` — Official IoT Panel webhook for `heartbeat`, `fire_alarm`, `sensor_fault`, and `siren_silenced`
- `POST /api/simulator/trigger-fire` — Trigger live fire alarm (`SYS-02`)
- `POST /api/simulator/ivr-response` — Simulate IVR Key `1` (Real Fire) or Key `2` (False Alarm Auto-Close) (`SYS-03` / `SYS-04`)
- `POST /api/simulator/toggle-offline` — Toggle panel online/offline state (`SYS-06`)
- `POST /api/simulator/reset` — Reset SQL database to clean Figma seed state
- `POST /api/db/query` — Execute SQL queries from the built-in SQL Workbench (`http://localhost:4000/workbench`)
