-- ============================================================================
-- SMART FIRE ALARM SYSTEM - MYSQL WORKBENCH FULL SCHEMA & SEED SCRIPT
-- Database Name: firealarm_db
-- Compatible with: MySQL Workbench 8.0+, XAMPP / phpMyAdmin, MariaDB, DBeaver
-- ============================================================================
-- HOW TO OPEN IN MYSQL WORKBENCH:
-- 1. Open MySQL Workbench and connect to your Local Instance (localhost:3306).
-- 2. Click File -> Open SQL Script... -> select this file:
--    d:\FireAlarm\backend\sql\mysql_workbench_firealarm.sql
-- 3. Click the Lightning Bolt icon (Execute) to create `firealarm_db`,
--    all 14 tables, 4 immutability triggers, and seed data.
-- 4. Refresh the Schemas panel on the left to inspect `firealarm_db`.
-- ============================================================================

CREATE DATABASE IF NOT EXISTS `firealarm_db`
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;

USE `firealarm_db`;

SET FOREIGN_KEY_CHECKS = 0;

DROP TABLE IF EXISTS `admin_settings`;
DROP TABLE IF EXISTS `admin_notifications`;
DROP TABLE IF EXISTS `audit_logs`;
DROP TABLE IF EXISTS `history_events`;
DROP TABLE IF EXISTS `incident_notes`;
DROP TABLE IF EXISTS `incident_timeline`;
DROP TABLE IF EXISTS `incident_sensors`;
DROP TABLE IF EXISTS `incidents`;
DROP TABLE IF EXISTS `sensors`;
DROP TABLE IF EXISTS `floors`;
DROP TABLE IF EXISTS `panels`;
DROP TABLE IF EXISTS `user_devices`;
DROP TABLE IF EXISTS `otp_codes`;
DROP TABLE IF EXISTS `users`;

SET FOREIGN_KEY_CHECKS = 1;

-- ============================================================================
-- 1. TABLE: users (Homeowners, Admin Console Operators, Super Admins)
-- ============================================================================
CREATE TABLE `users` (
  `id` VARCHAR(64) NOT NULL PRIMARY KEY,
  `role` ENUM('HOMEOWNER', 'ADMIN', 'OPERATOR') NOT NULL DEFAULT 'HOMEOWNER',
  `name` VARCHAR(120) NOT NULL,
  `email` VARCHAR(160) NOT NULL UNIQUE,
  `phone` VARCHAR(40) NOT NULL DEFAULT '',
  `password_hash` VARCHAR(255) NOT NULL,
  `emergency_contact` VARCHAR(60) DEFAULT '',
  `status` ENUM('ACTIVE', 'LOCKED', 'INVITED', 'DEACTIVATED') NOT NULL DEFAULT 'ACTIVE',
  `failed_login_attempts` INT NOT NULL DEFAULT 0,
  `locked_until` DATETIME NULL,
  `notif_fire_alarm` TINYINT(1) NOT NULL DEFAULT 1,
  `notif_offline_fault` TINYINT(1) NOT NULL DEFAULT 1,
  `notif_low_battery` TINYINT(1) NOT NULL DEFAULT 1,
  `notif_sound_scheme` VARCHAR(60) NOT NULL DEFAULT 'SIREN_CRITICAL',
  `last_login_at` VARCHAR(64) NULL,
  `created_at` VARCHAR(64) NOT NULL
) ENGINE=InnoDB;

-- ============================================================================
-- 2. TABLE: otp_codes (6-digit OTP verification & 5-minute expiry)
-- ============================================================================
CREATE TABLE `otp_codes` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `email` VARCHAR(160) NOT NULL,
  `code` VARCHAR(10) NOT NULL,
  `purpose` ENUM('REGISTER', 'RESET_PASSWORD', 'ADMIN_RESET') NOT NULL,
  `expires_at` VARCHAR(64) NOT NULL,
  `consumed` TINYINT(1) NOT NULL DEFAULT 0,
  `created_at` VARCHAR(64) NOT NULL
) ENGINE=InnoDB;

-- ============================================================================
-- 3. TABLE: user_devices (Multi-device FCM/APNs push registration - SYS-14)
-- ============================================================================
CREATE TABLE `user_devices` (
  `id` VARCHAR(64) NOT NULL PRIMARY KEY,
  `user_id` VARCHAR(64) NOT NULL,
  `platform` ENUM('IOS', 'ANDROID', 'TABLET', 'WEB') NOT NULL,
  `device_name` VARCHAR(120) NOT NULL,
  `push_token` VARCHAR(255) NOT NULL,
  `last_seen_at` VARCHAR(64) NOT NULL,
  CONSTRAINT `fk_user_devices_user` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE
) ENGINE=InnoDB;

-- ============================================================================
-- 4. TABLE: panels (Smart Fire Alarm Control Panels - US-ONB, US-PNL, US-DSH)
-- ============================================================================
CREATE TABLE `panels` (
  `id` VARCHAR(64) NOT NULL PRIMARY KEY,
  `user_id` VARCHAR(64) NOT NULL,
  `name` VARCHAR(140) NOT NULL,
  `site_address` VARCHAR(255) NOT NULL DEFAULT '',
  `city` VARCHAR(80) NOT NULL DEFAULT 'Lahore',
  `panel_uid` VARCHAR(64) NOT NULL UNIQUE,
  `link_hex_code` VARCHAR(16) NOT NULL UNIQUE,
  `qr_code_payload` VARCHAR(255) NOT NULL,
  `status` ENUM('NORMAL', 'WARNING', 'ALERT', 'OFFLINE') NOT NULL DEFAULT 'NORMAL',
  `ac_power_ok` TINYINT(1) NOT NULL DEFAULT 1,
  `backup_battery_pct` INT NOT NULL DEFAULT 98,
  `backup_battery_mv` INT NOT NULL DEFAULT 2990,
  `gsm_signal_dbm` INT NOT NULL DEFAULT -65,
  `wifi_connected` TINYINT(1) NOT NULL DEFAULT 1,
  `siren_silenced` TINYINT(1) NOT NULL DEFAULT 0,
  `firmware_version` VARCHAR(32) NOT NULL DEFAULT 'v2.4.1',
  `last_heartbeat_at` VARCHAR(64) NOT NULL,
  `offline_since` VARCHAR(64) NULL,
  `created_at` VARCHAR(64) NOT NULL,
  CONSTRAINT `fk_panels_user` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE
) ENGINE=InnoDB;

-- ============================================================================
-- 5. TABLE: floors (Floors per Panel; Ground Floor auto-created - SYS-06)
-- ============================================================================
CREATE TABLE `floors` (
  `id` VARCHAR(64) NOT NULL PRIMARY KEY,
  `panel_id` VARCHAR(64) NOT NULL,
  `name` VARCHAR(120) NOT NULL,
  `floor_order` INT NOT NULL DEFAULT 0,
  `is_default` TINYINT(1) NOT NULL DEFAULT 0,
  `created_at` VARCHAR(64) NOT NULL,
  CONSTRAINT `fk_floors_panel` FOREIGN KEY (`panel_id`) REFERENCES `panels`(`id`) ON DELETE CASCADE
) ENGINE=InnoDB;

-- ============================================================================
-- 6. TABLE: sensors (Smoke, Heat, CO, Multi, MCP Manual Call Point - US-SNS)
-- ============================================================================
CREATE TABLE `sensors` (
  `id` VARCHAR(64) NOT NULL PRIMARY KEY,
  `panel_id` VARCHAR(64) NOT NULL,
  `floor_id` VARCHAR(64) NOT NULL,
  `name` VARCHAR(120) NOT NULL,
  `type` ENUM('SMOKE', 'HEAT', 'CO', 'MULTI', 'MCP') NOT NULL DEFAULT 'SMOKE',
  `hex_address` CHAR(2) NOT NULL,
  `uid_hex` CHAR(8) NOT NULL,
  `status` ENUM('ONLINE', 'OFFLINE', 'FAULT', 'LOW_BATTERY', 'ALARM', 'TEST') NOT NULL DEFAULT 'ONLINE',
  `battery_mv` INT NOT NULL DEFAULT 3000,
  `battery_pct` INT NOT NULL DEFAULT 100,
  `signal_dbm` INT NOT NULL DEFAULT -62,
  `smoke_obscuration_pct` DECIMAL(5,2) NOT NULL DEFAULT 0.10,
  `temperature_c` DECIMAL(5,2) NOT NULL DEFAULT 24.00,
  `last_tested_at` VARCHAR(64) NULL,
  `last_seen_at` VARCHAR(64) NOT NULL,
  `created_at` VARCHAR(64) NOT NULL,
  UNIQUE KEY `uq_panel_sensor_hex` (`panel_id`, `hex_address`),
  CONSTRAINT `fk_sensors_panel` FOREIGN KEY (`panel_id`) REFERENCES `panels`(`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_sensors_floor` FOREIGN KEY (`floor_id`) REFERENCES `floors`(`id`) ON DELETE CASCADE
) ENGINE=InnoDB;

-- ============================================================================
-- 7. TABLE: incidents (Active & Historical Fire Incidents - US-ALR, US-ADM)
-- ============================================================================
CREATE TABLE `incidents` (
  `id` VARCHAR(64) NOT NULL PRIMARY KEY,
  `incident_number` VARCHAR(32) NOT NULL UNIQUE,
  `panel_id` VARCHAR(64) NOT NULL,
  `user_id` VARCHAR(64) NOT NULL,
  `status` ENUM('ACTIVE', 'ACKNOWLEDGED', 'DISPATCHED', 'RESOLVED', 'FALSE_ALARM') NOT NULL DEFAULT 'ACTIVE',
  `severity` ENUM('CRITICAL', 'HIGH', 'WARNING') NOT NULL DEFAULT 'CRITICAL',
  `triggered_floor_name` VARCHAR(120) NOT NULL,
  `triggered_sensor_summary` VARCHAR(255) NOT NULL,
  `smoke_obscuration_pct` DECIMAL(5,2) NOT NULL DEFAULT 3.80,
  `siren_state` VARCHAR(32) NOT NULL DEFAULT 'SOUNDING',
  `acknowledged_by` VARCHAR(120) NULL,
  `acknowledged_at` VARCHAR(64) NULL,
  `dispatched_by` VARCHAR(120) NULL,
  `dispatched_at` VARCHAR(64) NULL,
  `resolved_by` VARCHAR(120) NULL,
  `resolved_at` VARCHAR(64) NULL,
  `resolution_reason` VARCHAR(255) NULL,
  `started_at` VARCHAR(64) NOT NULL,
  `updated_at` VARCHAR(64) NOT NULL,
  CONSTRAINT `fk_incidents_panel` FOREIGN KEY (`panel_id`) REFERENCES `panels`(`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_incidents_user` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE
) ENGINE=InnoDB;

-- ============================================================================
-- 8. TABLE: incident_sensors (Multi-sensor correlation per incident)
-- ============================================================================
CREATE TABLE `incident_sensors` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `incident_id` VARCHAR(64) NOT NULL,
  `sensor_id` VARCHAR(64) NOT NULL,
  `sensor_name` VARCHAR(120) NOT NULL,
  `sensor_hex` CHAR(2) NOT NULL,
  `floor_name` VARCHAR(120) NOT NULL,
  `reading_value` VARCHAR(64) NOT NULL,
  `triggered_at` VARCHAR(64) NOT NULL,
  CONSTRAINT `fk_inc_sensors_incident` FOREIGN KEY (`incident_id`) REFERENCES `incidents`(`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_inc_sensors_sensor` FOREIGN KEY (`sensor_id`) REFERENCES `sensors`(`id`) ON DELETE CASCADE
) ENGINE=InnoDB;

-- ============================================================================
-- 9. TABLE: incident_timeline (Chronological PKT event log per incident)
-- ============================================================================
CREATE TABLE `incident_timeline` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `incident_id` VARCHAR(64) NOT NULL,
  `event_code` VARCHAR(40) NOT NULL,
  `title` VARCHAR(160) NOT NULL,
  `detail` TEXT NOT NULL,
  `actor_name` VARCHAR(120) NOT NULL DEFAULT 'System',
  `occurred_at` VARCHAR(64) NOT NULL,
  CONSTRAINT `fk_inc_timeline_incident` FOREIGN KEY (`incident_id`) REFERENCES `incidents`(`id`) ON DELETE CASCADE
) ENGINE=InnoDB;

-- ============================================================================
-- 10. TABLE: incident_notes (Append-Only Immutable Operator Notes - SYS-16)
-- ============================================================================
CREATE TABLE `incident_notes` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `incident_id` VARCHAR(64) NOT NULL,
  `author_id` VARCHAR(64) NOT NULL,
  `author_name` VARCHAR(120) NOT NULL,
  `author_role` VARCHAR(40) NOT NULL,
  `note_text` TEXT NOT NULL,
  `created_at` VARCHAR(64) NOT NULL,
  CONSTRAINT `fk_inc_notes_incident` FOREIGN KEY (`incident_id`) REFERENCES `incidents`(`id`) ON DELETE CASCADE
) ENGINE=InnoDB;

-- ============================================================================
-- 11. TABLE: history_events (Homeowner & Panel Event History - US-HIS)
-- ============================================================================
CREATE TABLE `history_events` (
  `id` VARCHAR(64) NOT NULL PRIMARY KEY,
  `panel_id` VARCHAR(64) NOT NULL,
  `user_id` VARCHAR(64) NOT NULL,
  `incident_id` VARCHAR(64) NULL,
  `category` ENUM('FIRE', 'FAULT', 'OFFLINE', 'TEST', 'SYSTEM') NOT NULL,
  `severity` ENUM('CRITICAL', 'WARNING', 'INFO', 'SUCCESS') NOT NULL,
  `title` VARCHAR(160) NOT NULL,
  `subtitle` VARCHAR(255) NOT NULL,
  `floor_name` VARCHAR(120) DEFAULT '',
  `sensor_name` VARCHAR(120) DEFAULT '',
  `sensor_hex` VARCHAR(8) DEFAULT '',
  `duration_sec` INT DEFAULT 0,
  `resolved_by` VARCHAR(120) DEFAULT '',
  `occurred_at` VARCHAR(64) NOT NULL,
  CONSTRAINT `fk_history_panel` FOREIGN KEY (`panel_id`) REFERENCES `panels`(`id`) ON DELETE CASCADE
) ENGINE=InnoDB;

-- ============================================================================
-- 12. TABLE: audit_logs (Immutable System & Operator Audit Trail - SYS-13)
-- ============================================================================
CREATE TABLE `audit_logs` (
  `id` VARCHAR(64) NOT NULL PRIMARY KEY,
  `actor_id` VARCHAR(64) NOT NULL,
  `actor_name` VARCHAR(120) NOT NULL,
  `actor_email` VARCHAR(160) NOT NULL,
  `actor_role` VARCHAR(40) NOT NULL,
  `action_type` VARCHAR(64) NOT NULL,
  `target_type` VARCHAR(64) NOT NULL,
  `target_id` VARCHAR(64) NOT NULL,
  `summary` TEXT NOT NULL,
  `ip_address` VARCHAR(45) NOT NULL DEFAULT '192.168.1.10',
  `created_at` VARCHAR(64) NOT NULL
) ENGINE=InnoDB;

-- ============================================================================
-- 13. TABLE: admin_notifications (Admin Console Notification Center - W-17)
-- ============================================================================
CREATE TABLE `admin_notifications` (
  `id` VARCHAR(64) NOT NULL PRIMARY KEY,
  `category` ENUM('FIRE', 'OFFLINE', 'FAULT', 'SYSTEM') NOT NULL,
  `severity` ENUM('CRITICAL', 'WARNING', 'INFO') NOT NULL,
  `title` VARCHAR(160) NOT NULL,
  `body` TEXT NOT NULL,
  `incident_id` VARCHAR(64) NULL,
  `panel_id` VARCHAR(64) NULL,
  `is_read` TINYINT(1) NOT NULL DEFAULT 0,
  `created_at` VARCHAR(64) NOT NULL
) ENGINE=InnoDB;

-- ============================================================================
-- 14. TABLE: admin_settings (Admin Console Settings - W-19)
-- ============================================================================
CREATE TABLE `admin_settings` (
  `key` VARCHAR(80) NOT NULL PRIMARY KEY,
  `value` VARCHAR(255) NOT NULL,
  `updated_by` VARCHAR(120) NOT NULL DEFAULT 'System',
  `updated_at` VARCHAR(64) NOT NULL
) ENGINE=InnoDB;

-- ============================================================================
-- IMMUTABILITY TRIGGERS (SYS-13 & SYS-16)
-- ============================================================================
DELIMITER $$

CREATE TRIGGER `trg_incident_notes_no_update`
BEFORE UPDATE ON `incident_notes`
FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000'
    SET MESSAGE_TEXT = 'SYS-16: incident_notes are append-only and cannot be updated';
END$$

CREATE TRIGGER `trg_incident_notes_no_delete`
BEFORE DELETE ON `incident_notes`
FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000'
    SET MESSAGE_TEXT = 'SYS-16: incident_notes are append-only and cannot be deleted';
END$$

CREATE TRIGGER `trg_audit_logs_no_update`
BEFORE UPDATE ON `audit_logs`
FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000'
    SET MESSAGE_TEXT = 'SYS-13: audit_logs are immutable and cannot be updated';
END$$

CREATE TRIGGER `trg_audit_logs_no_delete`
BEFORE DELETE ON `audit_logs`
FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000'
    SET MESSAGE_TEXT = 'SYS-13: audit_logs are immutable and cannot be deleted';
END$$

DELIMITER ;

-- ============================================================================
-- SEED DATA (Matching Figma Screens M-01..M-51 & W-01..W-21)
-- ============================================================================
INSERT INTO `users` VALUES
('usr-home-1', 'HOMEOWNER', 'Tariq Aslam', 'tariq.aslam@gmail.com', '+92 300 4128890', 'Home@123', '+92 321 9988112', 'ACTIVE', 0, NULL, 1, 1, 1, 'SIREN_CRITICAL', '2026-11-04 14:30:00 PKT', '2026-08-12 10:00:00 PKT'),
('usr-home-2', 'HOMEOWNER', 'Kamran Malik', 'kamran.malik@outlook.com', '+92 321 8451120', 'Home@123', '+92 300 1122334', 'ACTIVE', 0, NULL, 1, 1, 1, 'SIREN_CRITICAL', '2026-11-04 13:15:00 PKT', '2026-09-01 11:30:00 PKT'),
('usr-home-3', 'HOMEOWNER', 'Dr. Ayesha Siddiqui', 'ayesha.siddiqui@clinic.pk', '+92 333 5519082', 'Home@123', '+92 333 5519000', 'ACTIVE', 0, NULL, 1, 1, 1, 'SIREN_CRITICAL', '2026-11-03 19:20:00 PKT', '2026-09-14 09:15:00 PKT'),
('usr-home-4', 'HOMEOWNER', 'Faisal Raza', 'faisal.raza@industrie.pk', '+92 301 7744001', 'Home@123', '+92 301 7744009', 'ACTIVE', 0, NULL, 1, 1, 1, 'SIREN_CRITICAL', '2026-11-04 11:00:00 PKT', '2026-10-02 15:40:00 PKT'),
('usr-home-5', 'HOMEOWNER', 'Zainab Hussain', 'zainab.hussain@gmail.com', '+92 345 2290184', 'Home@123', '+92 345 2290100', 'ACTIVE', 0, NULL, 1, 1, 1, 'SIREN_CRITICAL', '2026-11-02 18:10:00 PKT', '2026-10-10 12:00:00 PKT'),
('usr-adm-1',  'ADMIN',     'Omar Farooq (Lead Op)', 'admin@firealarm.pk', '+92 300 8001122', 'Admin@123', '1122', 'ACTIVE', 0, NULL, 1, 1, 1, 'CONSOLE_CHIME', '2026-11-04 14:40:00 PKT', '2026-07-01 08:00:00 PKT'),
('usr-adm-2',  'OPERATOR',  'Hina Javed (Dispatch Op)', 'hina.javed@firealarm.pk', '+92 321 8003344', 'Admin@123', '1122', 'ACTIVE', 0, NULL, 1, 1, 1, 'CONSOLE_CHIME', '2026-11-04 14:10:00 PKT', '2026-07-15 09:00:00 PKT'),
('usr-adm-3',  'OPERATOR',  'Bilal_Ahmed (Night Shift)', 'bilal.ahmed@firealarm.pk', '+92 333 8005566', 'Admin@123', '1122', 'ACTIVE', 0, NULL, 1, 1, 1, 'CONSOLE_CHIME', '2026-11-04 07:55:00 PKT', '2026-08-01 20:00:00 PKT'),
('usr-adm-4',  'OPERATOR',  'Sana Mir (SOC Analyst)', 'sana.mir@firealarm.pk', '+92 345 8007788', 'Admin@123', '1122', 'INVITED', 0, NULL, 1, 1, 1, 'CONSOLE_CHIME', NULL, '2026-11-01 10:00:00 PKT'),
('usr-adm-5',  'OPERATOR',  'Usman_Ghani (Former Op)', 'usman.ghani@firealarm.pk', '+92 300 8009900', 'Admin@123', '1122', 'DEACTIVATED', 0, NULL, 0, 0, 0, 'CONSOLE_CHIME', '2026-10-15 17:00:00 PKT', '2026-06-01 09:00:00 PKT');

INSERT INTO `panels` VALUES
('pnl-1', 'usr-home-1', 'Aslam Residence', 'House 42-B, Street 7, DHA Phase 5', 'Lahore', 'PNL-PK-8F2A', '8F2A9C01', 'SFAS://PANEL/PNL-PK-8F2A/8F2A9C01', 'ALERT',   1, 98, 2990, -64, 1, 0, 'v2.4.1', '2026-11-04 14:42:10 PKT', NULL, '2026-08-12 10:15:00 PKT'),
('pnl-2', 'usr-home-1', 'Gulberg Office',  'Plaza 18, Main Boulevard Gulberg III', 'Lahore', 'PNL-PK-41C9', '41C9B712', 'SFAS://PANEL/PNL-PK-41C9/41C9B712', 'NORMAL',  1, 94, 2950, -68, 1, 0, 'v2.4.1', '2026-11-04 14:42:05 PKT', NULL, '2026-08-20 12:00:00 PKT'),
('pnl-3', 'usr-home-1', 'Bedian Farmhouse','Plot 9, Bedian Road', 'Lahore', 'PNL-PK-90D1', '90D1E455', 'SFAS://PANEL/PNL-PK-90D1/90D1E455', 'OFFLINE', 0, 42, 2760, -95, 0, 0, 'v2.3.8', '2026-11-04 12:18:00 PKT', '2026-11-04 12:20:00 PKT', '2026-09-05 16:00:00 PKT'),
('pnl-4', 'usr-home-2', 'Malik Villa',     'Sector F-7/2, Street 14, House 8', 'Islamabad', 'PNL-PK-55B2', '55B2D304', 'SFAS://PANEL/PNL-PK-55B2/55B2D304', 'ALERT',   1, 91, 2920, -66, 1, 0, 'v2.4.1', '2026-11-04 14:41:58 PKT', NULL, '2026-09-01 11:45:00 PKT'),
('pnl-5', 'usr-home-3', 'Siddiqui Medical Center', 'Block 4, Clifton', 'Karachi', 'PNL-PK-31A0', '31A0F882', 'SFAS://PANEL/PNL-PK-31A0/31A0F882', 'WARNING', 1, 88, 2890, -70, 1, 0, 'v2.4.1', '2026-11-04 14:42:00 PKT', NULL, '2026-09-14 09:30:00 PKT'),
('pnl-6', 'usr-home-4', 'Raza Textile Warehouse', 'Sundar Industrial Estate Gate 2', 'Lahore', 'PNL-PK-77E4', '77E4C190', 'SFAS://PANEL/PNL-PK-77E4/77E4C190', 'OFFLINE', 0, 19, 2680, -99, 0, 0, 'v2.3.9', '2026-11-04 11:05:00 PKT', '2026-11-04 11:07:00 PKT', '2026-10-02 16:00:00 PKT'),
('pnl-7', 'usr-home-5', 'Hussain Residency', 'Model Town Block C, House 119', 'Lahore', 'PNL-PK-62F8', '62F8A011', 'SFAS://PANEL/PNL-PK-62F8/62F8A011', 'NORMAL',  1, 99, 3000, -60, 1, 0, 'v2.4.1', '2026-11-04 14:42:12 PKT', NULL, '2026-10-10 12:30:00 PKT'),
('pnl-8', 'usr-home-2', 'Blue Area Corporate Suite', 'Jinnah Avenue Tower 3', 'Islamabad', 'PNL-PK-19C3', '19C3B408', 'SFAS://PANEL/PNL-PK-19C3/19C3B408', 'NORMAL',  1, 96, 2970, -63, 1, 0, 'v2.4.1', '2026-11-04 14:42:08 PKT', NULL, '2026-10-18 14:00:00 PKT');

INSERT INTO `floors` VALUES
('flr-1', 'pnl-1', 'Ground Floor', 0, 1, '2026-08-12 10:15:00 PKT'),
('flr-2', 'pnl-1', '1st Floor',    1, 0, '2026-08-12 10:20:00 PKT'),
('flr-3', 'pnl-1', 'Basement',     2, 0, '2026-08-12 10:25:00 PKT'),
('flr-4', 'pnl-2', 'Ground Floor', 0, 1, '2026-08-20 12:00:00 PKT'),
('flr-5', 'pnl-3', 'Ground Floor', 0, 1, '2026-09-05 16:00:00 PKT'),
('flr-6', 'pnl-4', 'Ground Floor', 0, 1, '2026-09-01 11:45:00 PKT'),
('flr-7', 'pnl-5', 'Ground Floor', 0, 1, '2026-09-14 09:30:00 PKT'),
('flr-8', 'pnl-6', 'Ground Floor', 0, 1, '2026-10-02 16:00:00 PKT');

INSERT INTO `sensors` VALUES
('sns-1', 'pnl-1', 'flr-1', 'Main Kitchen Smoke',   'SMOKE', '01', 'A1008F01', 'ALARM',       2980, 96, -61, 4.20, 58.50, '2026-11-01 10:00:00 PKT', '2026-11-04 14:42:10 PKT', '2026-08-12 10:30:00 PKT'),
('sns-2', 'pnl-1', 'flr-1', 'Dining Hall Heat',     'HEAT',  '02', 'A1008F02', 'ALARM',       2960, 92, -63, 2.90, 64.00, '2026-11-01 10:00:00 PKT', '2026-11-04 14:42:10 PKT', '2026-08-12 10:32:00 PKT'),
('sns-3', 'pnl-1', 'flr-1', 'Living Lounge Smoke',  'SMOKE', '03', 'A1008F03', 'ONLINE',      3000, 100,-59, 0.12, 25.00, '2026-11-01 10:00:00 PKT', '2026-11-04 14:42:10 PKT', '2026-08-12 10:35:00 PKT'),
('sns-4', 'pnl-1', 'flr-1', 'Entrance Hallway MCP', 'MCP',   '04', 'A1008F04', 'ONLINE',      2990, 98, -60, 0.00, 24.50, '2026-11-01 10:00:00 PKT', '2026-11-04 14:42:10 PKT', '2026-08-12 10:38:00 PKT'),
('sns-5', 'pnl-1', 'flr-2', 'Master Bedroom Smoke', 'SMOKE', '05', 'A1008F05', 'ONLINE',      2950, 90, -65, 0.10, 23.50, '2026-11-01 10:00:00 PKT', '2026-11-04 14:42:10 PKT', '2026-08-12 10:40:00 PKT'),
('sns-6', 'pnl-1', 'flr-2', 'Kids Room Multi',      'MULTI', '06', 'A1008F06', 'LOW_BATTERY', 2680, 18, -71, 0.14, 24.00, '2026-11-01 10:00:00 PKT', '2026-11-04 14:42:10 PKT', '2026-08-12 10:42:00 PKT'),
('sns-7', 'pnl-1', 'flr-3', 'Generator Room CO',    'CO',    '07', 'A1008F07', 'ONLINE',      2910, 82, -74, 0.08, 27.00, '2026-11-01 10:00:00 PKT', '2026-11-04 14:42:10 PKT', '2026-08-12 10:45:00 PKT'),
('sns-8', 'pnl-1', 'flr-3', 'Storage Room Smoke',   'SMOKE', '08', 'A1008F08', 'OFFLINE',     2720, 30, -95, 0.00, 26.00, '2026-10-25 10:00:00 PKT', '2026-11-04 11:10:00 PKT', '2026-08-12 10:48:00 PKT');

INSERT INTO `incidents` VALUES
('inc-2045', '#INC-2045', 'pnl-1', 'usr-home-1', 'ACTIVE',       'CRITICAL', 'Ground Floor', 'Main Kitchen Smoke (01) + Dining Hall Heat (02)', 4.20, 'SOUNDING', 'Omar Farooq (Lead Op)', '2026-11-04 14:39:15 PKT', NULL, NULL, NULL, NULL, NULL, '2026-11-04 14:38:42 PKT', '2026-11-04 14:39:15 PKT'),
('inc-2044', '#INC-2044', 'pnl-4', 'usr-home-2', 'DISPATCHED',   'CRITICAL', 'Ground Floor', 'Server Room Smoke (01)', 3.65, 'SILENCED', 'Hina Javed (Dispatch Op)', '2026-11-04 14:21:10 PKT', 'Hina Javed (Dispatch Op)', '2026-11-04 14:23:05 PKT', NULL, NULL, NULL, '2026-11-04 14:20:30 PKT', '2026-11-04 14:23:05 PKT'),
('inc-2043', '#INC-2043', 'pnl-2', 'usr-home-1', 'RESOLVED',     'HIGH',     'Ground Floor', 'Pantry Smoke (02)', 2.80, 'NORMAL', 'Omar Farooq (Lead Op)', '2026-11-03 18:12:00 PKT', 'Omar Farooq (Lead Op)', '2026-11-03 18:15:00 PKT', 'Omar Farooq (Lead Op)', '2026-11-03 18:40:00 PKT', 'Verified minor kitchen toaster smoke; ventilated & reset.', '2026-11-03 18:10:22 PKT', '2026-11-03 18:40:00 PKT'),
('inc-2041', '#INC-2041', 'pnl-5', 'usr-home-3', 'FALSE_ALARM',  'WARNING',  'Ground Floor', 'Lobby Smoke Detector (01)', 1.95, 'NORMAL', 'Bilal_Ahmed (Night Shift)', '2026-11-01 22:05:10 PKT', NULL, NULL, 'Bilal_Ahmed (Night Shift)', '2026-11-01 22:18:45 PKT', 'Dust ingress during renovation confirmed by homeowner.', '2026-11-01 22:04:00 PKT', '2026-11-01 22:18:45 PKT');

INSERT INTO `incident_notes` (`incident_id`, `author_id`, `author_name`, `author_role`, `note_text`, `created_at`) VALUES
('inc-2045', 'usr-adm-1', 'Omar Farooq (Lead Op)', 'ADMIN', 'Called homeowner Tariq Aslam (+92 300 4128890). Confirmed heavy smoke in Ground Floor kitchen. Preparing Rescue 1122 dispatch.', '2026-11-04 14:39:40 PKT'),
('inc-2044', 'usr-adm-2', 'Hina Javed (Dispatch Op)', 'OPERATOR', 'Rescue 1122 Station F-7 notified. Fire tender en route (ETA 6 mins).', '2026-11-04 14:23:20 PKT');

INSERT INTO `admin_settings` VALUES
('sound_alert_enabled',    'true',  'Omar Farooq (Lead Op)', '2026-11-04 10:00:00 PKT'),
('escalation_timeout_sec', '120',   'Omar Farooq (Lead Op)', '2026-11-04 10:00:00 PKT'),
('heartbeat_interval_sec', '30',    'System',                '2026-11-04 10:00:00 PKT'),
('offline_threshold_sec',  '90',    'System',                '2026-11-04 10:00:00 PKT'),
('timezone',               'Asia/Karachi (PKT UTC+5)', 'System', '2026-11-04 10:00:00 PKT');
