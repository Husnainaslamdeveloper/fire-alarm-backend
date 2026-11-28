-- ============================================================================
-- Smart Fire Alarm System — Seed SQL Data (Matches All 77 Figma Artboards)
-- ============================================================================

-- 1. USERS & OPERATORS
INSERT INTO users (id, full_name, email, password_hash, role, location_name, street_address, unit_number, city, postal_code, primary_phone, secondary_phone, latitude, longitude, account_status, verified, shift_label, created_at)
VALUES
(1, 'Husnain (Admin)', 'admin@smartfire.pk', 'Admin1234', 'admin', 'Central Monitoring HQ', 'Plot 10, Gulberg III', 'Floor 4', 'Lahore', '54660', '+92 300 0000111', '+92 42 111222333', 31.5102, 74.3441, 'Active', 1, 'Shift A • 08:00–16:00 PKT (Lead)', '2026-10-01T08:00:00Z'),
(2, 'Husnain Aslam', 'husnain.aslam@example.com', 'Pass1234', 'user', 'Aslam Residence', 'House 14-B, St 4, DHA Phase 5', 'Ground', 'Lahore', '54792', '+92 300 1234567', '+92 321 7654321', 31.4697, 74.4111, 'Active', 1, NULL, '2026-10-14T10:30:00Z'),
(3, 'Tariq Malik', 'tariq.malik@example.com', 'Pass1234', 'user', 'Malik Villa', 'Plot 88, Street 12, F-7/3', 'Main Villa', 'Islamabad', '44000', '+92 301 9876543', '+92 333 4567890', 33.7215, 73.0581, 'Active', 1, NULL, '2026-10-16T14:15:00Z'),
(4, 'Zainab Raza', 'zainab.raza@example.com', 'Pass1234', 'user', 'Bedian Farmhouse', 'Plot 12, Bedian Road', 'Farmhouse A', 'Lahore', '54810', '+92 322 1112233', '+92 300 9998877', 31.4180, 74.5012, 'Active', 1, NULL, '2026-10-18T09:00:00Z'),
(5, 'Kamran Siddiqui', 'kamran@example.com', 'Pass1234', 'user', 'Karachi Clifton', 'Apt 402, Emerald Tower, Block 4, Clifton', 'Apt 402', 'Karachi', '75600', '+92 300 5556677', '+92 321 4445566', 24.8138, 67.0303, 'Active', 1, NULL, '2026-10-20T11:45:00Z'),
(6, 'Saad Qureshi', 'saad.inactive@example.com', 'Pass1234', 'user', 'Bahria Enclave House', 'House 41, Sector C, Bahria Enclave', 'Unit 1', 'Islamabad', '44000', '+92 345 2223344', '', 33.6844, 73.2210, 'Inactive', 1, NULL, '2026-10-22T16:20:00Z'),
(7, 'Omar Farooq', 'omar.deleted@example.com', 'Pass1234', 'user', 'Model Town Residence', 'House 5, Block C, Model Town', 'Ground', 'Lahore', '54700', '+92 302 8887766', '+92 321 8887766', 31.4820, 74.3290, 'Deleted', 1, NULL, '2026-09-12T12:00:00Z'),
(8, 'Sarah Khan', 'sarah.operator@smartfire.pk', 'Admin1234', 'operator', 'Central Monitoring HQ', 'Gulberg III', 'Floor 4', 'Lahore', '54660', '+92 300 0000222', '', 31.5102, 74.3441, 'Active', 1, 'Shift B • 16:00–00:00 PKT', '2026-10-05T08:00:00Z'),
(9, 'Bilal Ahmed', 'bilal.operator@smartfire.pk', 'Admin1234', 'operator', 'Central Monitoring HQ', 'Gulberg III', 'Floor 4', 'Lahore', '54660', '+92 300 0000333', '', 31.5102, 74.3441, 'Active', 1, 'Shift C • 00:00–08:00 PKT', '2026-10-05T08:00:00Z'),
(10, 'Usman Tariq', 'usman.supervisor@smartfire.pk', 'Admin1234', 'supervisor', 'Central Monitoring HQ', 'Gulberg III', 'Floor 4', 'Lahore', '54660', '+92 300 0000444', '', 31.5102, 74.3441, 'Active', 1, '24/7 Escalation Supervisor (P2)', '2026-10-05T08:00:00Z');

-- 2. LOGGED-IN FAMILY DEVICES (US-AUTH-04 / FD-37)
INSERT INTO user_devices (id, user_id, device_name, phone_number, access_role, platform, push_token, is_current, biometric_enabled, critical_alerts_enabled, dnd_override_enabled, battery_unrestricted, last_active_at)
VALUES
(1, 2, 'Husnain Aslam (This Phone • Admin)', '+92 300 1234567', 'primary', 'iOS 18.1', 'ExponentPushToken[pk-husnain-iphone16]', 1, 1, 1, 1, 1, '2026-11-04T18:08:00Z'),
(2, 2, 'Sara Khan (Family Phone)', '+92 302 1112233', 'guest', 'Android 15', 'ExponentPushToken[pk-ayesha-s24]', 0, 1, 1, 1, 1, '2026-11-04T17:55:00Z'),
(3, 2, 'Ahmed (Guard Phone)', '+92 333 5550000', 'guest', 'Android 14', 'ExponentPushToken[pk-home-ipad]', 0, 0, 1, 1, 1, '2026-11-04T16:40:00Z');

-- 3. PANELS (US-PNL-01..09 / FD-08..FD-18 / W-12)
INSERT INTO panels (id, panel_uid, user_id, panel_name, street_address, city, latitude, longitude, link_address_32bit, status, wifi_ssid, firmware_version, last_seen_at, offline_since, last_reminder_at, created_at)
VALUES
(1, 'AS-48210', 2, 'My Home', 'House 12, Street 5, DHA', 'Lahore', 31.4697, 74.4111, '0x7F4A9C21', 'Working', 'Aslam-Fiber-5G', 'v2.4.1-PK', '2026-11-04T18:08:40Z', NULL, NULL, '2026-10-14T10:35:00Z'),
(2, 'AS-41092', 2, 'Office', 'Plot 44, Blue Area, F-6', 'Islamabad', 33.7215, 73.0581, '0x3B9E1044', 'Working', 'Office-Net-PK', 'v2.4.1-PK', '2026-11-04T18:08:35Z', NULL, NULL, '2026-10-19T12:00:00Z'),
(3, 'PNL-PK-55B2', 3, 'Malik Villa', 'Plot 88, Street 12, F-7/3', 'Islamabad', 33.7215, 73.0581, '0x9A12D408', 'In Alarm', 'Malik-Home-WiFi', 'v2.4.1-PK', '2026-11-04T18:08:30Z', NULL, NULL, '2026-10-16T14:20:00Z'),
(4, 'PNL-PK-90D1', 4, 'Bedian Farmhouse', 'Plot 12, Bedian Road', 'Lahore', 31.4180, 74.5012, '0x55C0E219', 'Offline', 'Farmhouse-TP-Link', 'v2.4.0-PK', '2026-11-04T17:42:10Z', '2026-11-04T17:42:10Z', '2026-11-04T17:57:10Z', '2026-10-18T09:10:00Z'),
(5, 'PNL-PK-31A0', 5, 'Karachi Clifton', 'Apt 402, Emerald Tower, Clifton', 'Karachi', 24.8138, 67.0303, '0x11E8A772', 'Working', 'Clifton-StormFiber', 'v2.4.1-PK', '2026-11-04T18:08:38Z', NULL, NULL, '2026-10-20T11:50:00Z'),
(6, 'PNL-PK-09E4', 7, 'Model Town Residence (Archived)', 'House 5, Block C, Model Town', 'Lahore', 31.4820, 74.3290, '0x00000000', 'Deleted', 'ModelTown-WiFi', 'v2.3.9-PK', '2026-10-10T09:00:00Z', NULL, NULL, '2026-09-12T12:05:00Z'),
(7, 'AS-48211', NULL, 'Unlinked Factory Panel #1', 'House 12, Street 5, DHA', 'Lahore', 31.4697, 74.4111, NULL, 'Working', 'Factory-Ready', 'v2.4.1-PK', '2026-11-04T18:08:00Z', NULL, NULL, '2026-11-01T00:00:00Z'),
(8, 'PNL-PK-77FF', NULL, 'Unlinked Factory Panel #2', 'Plot 10, Gulberg', 'Lahore', 31.5102, 74.3441, NULL, 'Offline', 'Not Connected', 'v2.4.1-PK', '2026-11-03T12:00:00Z', '2026-11-03T12:00:00Z', NULL, '2026-11-01T00:00:00Z'),
(9, 'ASPNL000000', NULL, 'Alert Shepherd Panel #0', 'Factory Provisioned', 'Lahore', 31.4697, 74.4111, NULL, 'Working', 'Alert Shephard', 'v2.5.0-RF', '2026-11-04T18:08:00Z', NULL, NULL, '2026-11-01T00:00:00Z'),
(10, 'ASPNL000001', NULL, 'Alert Shepherd Panel #1', 'Factory Provisioned', 'Lahore', 31.4697, 74.4111, NULL, 'Working', 'Alert Shephard', 'v2.5.0-RF', '2026-11-04T18:08:00Z', NULL, NULL, '2026-11-01T00:00:00Z'),
(11, 'ASPNL000002', NULL, 'Alert Shepherd Panel #2', 'Factory Provisioned', 'Lahore', 31.4697, 74.4111, NULL, 'Working', 'Alert Shephard', 'v2.5.0-RF', '2026-11-04T18:08:00Z', NULL, NULL, '2026-11-01T00:00:00Z');

-- 4. FLOORS (FD-19..FD-24 / W-13)
INSERT INTO floors (id, panel_id, floor_name, sort_order)
VALUES
(1, 1, '1st Floor', 1),
(2, 1, 'Ground Floor', 2),
(3, 1, '2nd Floor', 3),
(4, 2, '1st Floor', 1),
(5, 3, 'Ground Floor', 1),
(6, 3, 'First Floor', 2),
(7, 4, 'Main Farmhouse Level', 1),
(8, 5, 'Apartment Level 4', 1);

-- 5. SENSORS & CALL POINTS (FD-19..FD-28 / W-09 / W-13)
INSERT INTO sensors (id, panel_id, floor_id, hex_address, room_name, device_type, status, battery_voltage, battery_percent, last_test_result, paired_via, last_updated_at, offline_since)
VALUES
-- My Home (AS-48210) - 1st Floor & Ground Floor devices matching Final Design 5
(1, 1, 1, '01', 'Kitchen Sensor', 'smoke', 'Online', 3.22, 92, 'Passed', 'app', '2026-11-04T17:45:00Z', NULL),
(2, 1, 1, '02', 'Bedroom Sensor', 'smoke', 'Online', 3.15, 85, 'Passed', 'app', '2026-11-04T17:45:00Z', NULL),
(3, 1, 2, '03', 'Kitchen Gas Sensor', 'gas', 'Online', 3.04, 74, 'Passed', 'app', '2026-11-04T17:44:00Z', NULL),
(4, 1, 2, '04', 'Main Door Call Point', 'call', 'Online', 2.98, 68, 'Passed', 'app', '2026-11-04T17:50:00Z', NULL),
-- Office (AS-41092)
(9, 2, 4, '01', 'Server Room Sensor', 'smoke', 'Online', 3.26, 95, 'Passed', 'app', '2026-11-04T17:00:00Z', NULL),
(10, 2, 4, '02', 'Reception Call Point', 'call', 'Online', 3.20, 90, 'Passed', 'app', '2026-11-04T17:00:00Z', NULL),
-- Malik Villa (PNL-PK-55B2)
(12, 3, 5, '01', 'Main Kitchen', 'smoke', 'Online', 3.22, 92, 'Passed', 'app', '2026-11-04T18:05:00Z', NULL),
(13, 3, 6, '02', 'Lounge', 'smoke', 'In Alarm', 3.19, 89, 'Passed', 'app', '2026-11-04T18:07:49Z', NULL),
-- Bedian Farmhouse (PNL-PK-90D1)
(14, 4, 7, '01', 'Dining Hall', 'smoke', 'Offline', 3.05, 72, 'Passed', 'app', '2026-11-04T17:42:10Z', '2026-11-04T17:42:10Z'),
(15, 4, 7, '02', 'Generator Shed', 'gas', 'Offline', 2.95, 58, 'Passed', 'app', '2026-11-04T17:42:10Z', '2026-11-04T17:42:10Z'),
-- Karachi Clifton (PNL-PK-31A0)
(16, 5, 8, '01', 'Kitchen', 'smoke', 'Online', 3.27, 96, 'Passed', 'app', '2026-11-04T17:15:00Z', NULL),
(17, 5, 8, '02', 'Master Suite', 'smoke', 'Online', 3.24, 93, 'Passed', 'app', '2026-11-04T17:15:00Z', NULL);

-- 6. INCIDENTS (W-06, W-08, W-09)
INSERT INTO incidents (id, incident_code, panel_id, user_id, status, siren_silenced, siren_silenced_at, ivr_call_status, ivr_key_pressed, push_sent, email_sent, handled_by, acknowledged_by, acknowledged_at, closed_by, closed_at, outcome, close_reason, raised_at, confirmed_fire_at)
VALUES
(1, '#INC-2045', 1, 2, 'User Confirmed Fire', 0, NULL, 'Answered - Pressed 1', '1', 1, 1, 'Husnain (Admin)', 'Husnain (Admin)', '2026-11-04T18:08:44Z', NULL, NULL, NULL, NULL, '2026-11-04T18:08:12Z', '2026-11-04T18:08:29Z'),
(2, '#INC-2044', 3, 3, 'New', 0, NULL, 'Ringing', NULL, 1, 1, 'Unassigned', NULL, NULL, NULL, NULL, NULL, NULL, '2026-11-04T18:07:49Z', NULL),
(3, '#INC-2043', 5, 5, 'Closed', 1, '2026-11-04T17:53:40Z', 'Answered - Pressed 2', '2', 1, 1, 'System (IVR Auto-Close)', 'System', '2026-11-04T17:54:03Z', 'System (IVR Key 2)', '2026-11-04T17:54:03Z', 'False Alarm', 'Homeowner pressed 2 on automated verification call (cooking steam in kitchen).', '2026-11-04T17:53:10Z', NULL),
(4, '#INC-2041', 1, 2, 'Closed', 1, '2026-10-28T15:11:30Z', 'Answered - Pressed 2', '2', 1, 1, 'Husnain (Admin)', 'Husnain (Admin)', '2026-10-28T15:11:45Z', 'Husnain (Admin)', '2026-10-28T15:12:10Z', 'False Alarm', 'Confirmed toaster smoke in Ground Floor Kitchen; homeowner ventilated room and verified safe.', '2026-10-28T15:10:05Z', NULL);

-- 7. INCIDENT SENSORS
INSERT INTO incident_sensors (incident_id, sensor_id, floor_name, room_name, hex_address, triggered_at)
VALUES
(1, 1, 'Ground Floor', 'Kitchen', '01', '2026-11-04T18:08:42Z'),
(1, 5, 'Ground Floor', 'Unnamed (Addr 06)', '06', '2026-11-04T18:08:12Z'),
(2, 13, 'First Floor', 'Lounge', '02', '2026-11-04T18:07:49Z'),
(3, 16, 'Apartment Level 4', 'Kitchen', '01', '2026-11-04T17:53:10Z'),
(4, 1, 'Ground Floor', 'Kitchen', '01', '2026-10-28T15:10:05Z');

-- 8. INCIDENT TIMELINE (#INC-2045 & #INC-2044)
INSERT INTO incident_timeline (incident_id, actor, event_type, description, tone, created_at)
VALUES
(1, 'System', 'alarm_raised', 'Fire Alarm Raised (Sensor 01 Kitchen & Sensor 06)', 'info', '2026-11-04T18:08:12Z'),
(1, 'System', 'notifications_sent', 'Push Notification sent (3 family devices) & Incident Email dispatched', 'success', '2026-11-04T18:08:12Z'),
(1, 'System', 'ivr_placed', 'Automated Call Placed to Primary +92 300 1234567', 'info', '2026-11-04T18:08:13Z'),
(1, 'Homeowner', 'ivr_answered', 'Call Answered by Homeowner (Husnain Aslam)', 'info', '2026-11-04T18:08:21Z'),
(1, 'Homeowner', 'ivr_pressed_1', 'USER PRESSED 1 → CONFIRMED REAL FIRE! (1-Min Action SLA Started)', 'danger', '2026-11-04T18:08:29Z'),
(1, 'Husnain (Admin)', 'acknowledged', 'Acknowledged by Admin Husnain (Sound Stopped)', 'success', '2026-11-04T18:08:44Z'),
(2, 'System', 'alarm_raised', 'Fire Alarm Raised (First Floor → Lounge • Addr 02)', 'danger', '2026-11-04T18:07:49Z'),
(2, 'System', 'ivr_placed', 'Automated Verification Call Ringing on +92 301 9876543...', 'warning', '2026-11-04T18:07:50Z'),
(3, 'System', 'alarm_raised', 'Fire Alarm Raised (Kitchen • Addr 01)', 'info', '2026-11-04T17:53:10Z'),
(3, 'Homeowner', 'ivr_pressed_2', 'User pressed 2 (False Alarm) — Incident auto-closed by system', 'success', '2026-11-04T17:54:03Z');

-- 9. IMMUTABLE INCIDENT NOTES (#INC-2045)
INSERT INTO incident_notes (incident_id, author_name, author_role, note_text, created_at)
VALUES
(1, 'Husnain (Admin)', 'Admin', 'Spoke with homeowner on primary phone. Small stove grease fire in Ground Floor Kitchen; family evacuated safely.', '2026-11-04T18:08:55Z'),
(1, 'System', 'System', 'Homeowner silenced local siren via Mobile App (M-36).', '2026-11-04T18:09:04Z');

-- 10. HISTORY EVENTS (FD-33 History List)
INSERT INTO history_events (id, panel_id, user_id, event_type, title, location_text, outcome_text, duration_text, details_json, created_at)
VALUES
(1, 1, 2, 'fire_alarm', 'Fire Alarm Triggered', '1st Floor • Kitchen Sensor', 'Triggered', '2:14 PM', '{"floor":"1st Floor","room":"Kitchen Sensor"}', '2026-11-04T14:14:00Z'),
(2, 1, 2, 'siren_silenced', 'Siren Silenced', 'My Home • Silenced from App', 'Silenced', '2:16 PM', '{"panel":"My Home"}', '2026-11-04T14:16:00Z'),
(3, 1, 2, 'account', 'Low Battery (15%)', 'Ground Floor • Main Door Call Point', '15%', '11:02 AM', '{"device":"Main Door Call Point","battery":15}', '2026-11-04T11:02:00Z'),
(4, 1, 2, 'panel_offline', 'Panel Offline', 'My Home panel disconnected from Wi-Fi', 'Offline', '8:15 PM', '{"panelUid":"AS-48210"}', '2026-11-03T20:15:00Z'),
(5, 1, 2, 'self_test', 'System Test Passed', 'My Home • All 4 devices Passed', 'All Passed', '6:00 PM', '{"passed":4,"failed":0}', '2026-11-03T18:00:00Z'),
(6, 1, 2, 'account', 'Device Added', '1st Floor • Guest Bedroom', 'Paired', '5:30 PM', '{"floor":"1st Floor","room":"Guest Bedroom"}', '2026-11-03T17:30:00Z');

-- 11. IMMUTABLE LEGAL AUDIT LOGS (W-16)
INSERT INTO audit_logs (actor_name, actor_role, action_type, incident_code, panel_uid, details, created_at)
VALUES
('Husnain (Admin)', 'Admin', 'INCIDENT_ACKNOWLEDGED', '#INC-2045', 'PNL-PK-8F2A', 'Admin Husnain acknowledged incident #INC-2045; browser alarm muted.', '2026-11-04T18:08:44Z'),
('Husnain Aslam (User)', 'Homeowner', 'IVR_CONFIRM_FIRE_KEY_1', '#INC-2045', 'PNL-PK-8F2A', 'Automated call to +92 300 1234567 answered; user pressed Key 1 (Confirmed Real Fire). 1-minute SLA timer started.', '2026-11-04T18:08:29Z'),
('System', 'System', 'ALARM_DISPATCH_STARTED', '#INC-2045', 'PNL-PK-8F2A', 'Fire alarm received from PNL-PK-8F2A (Addr 01 Kitchen). Push (3 phones), Incident Email, and IVR Call initiated simultaneously.', '2026-11-04T18:08:12Z'),
('System', 'System', 'ALARM_DISPATCH_STARTED', '#INC-2044', 'PNL-PK-55B2', 'Fire alarm received from PNL-PK-55B2 (Addr 02 Lounge). Push, Email, and IVR Call started.', '2026-11-04T18:07:49Z'),
('Kamran Siddiqui (User)', 'Homeowner', 'IVR_FALSE_ALARM_KEY_2', '#INC-2043', 'PNL-PK-31A0', 'User pressed Key 2 on automated verification call. Incident #INC-2043 automatically closed as False Alarm.', '2026-11-04T17:54:03Z'),
('System', 'System', 'PANEL_OFFLINE_DETECTED', '—', 'PNL-PK-90D1', 'Heartbeat lost for >45s on PNL-PK-90D1 (Bedian Farmhouse). N-02 notification sent; 15-min reminder scheduled.', '2026-11-04T17:42:10Z'),
('Omar Farooq (User)', 'Homeowner', 'ACCOUNT_DELETED_RETENTION', '—', 'PNL-PK-09E4', 'User deleted account from mobile app. App data & push tokens purged; customer record marked Deleted and preserved for legal retention (SYS-13).', '2026-10-10T09:00:00Z'),
('Husnain (Admin)', 'Admin', 'ADMIN_LOGIN', '—', '—', 'Admin Husnain signed in to Web Monitoring Console from 192.168.1.10.', '2026-11-04T16:00:00Z');

-- 12. ADMIN NOTIFICATIONS (W-17)
INSERT INTO admin_notifications (category, title, body, incident_id, panel_id, target_screen, is_read, created_at)
VALUES
('user_confirmed', 'URGENT: User Pressed 1 (Real Fire) on #INC-2045', 'Aslam Residence (PNL-PK-8F2A) • Ground Floor → Kitchen • Act within 1-minute SLA!', 1, 1, 'W-09', 0, '2026-11-04T18:08:29Z'),
('new_incident', 'New Fire Alarm Raised (#INC-2044)', 'Malik Villa (PNL-PK-55B2) • First Floor → Lounge • Automated IVR call ringing.', 2, 3, 'W-09', 0, '2026-11-04T18:07:49Z'),
('sla_timer', '5-Minute Decision Timer Active (#INC-2045)', 'Written resolution reason required before SLA countdown expires.', 1, 1, 'W-09', 0, '2026-11-04T18:08:45Z'),
('offline_alert', 'Panel Offline > 25m: Bedian Farmhouse (PNL-PK-90D1)', '15-minute homeowner push reminder #2 sent automatically.', NULL, 4, 'W-15', 0, '2026-11-04T17:57:10Z'),
('system', 'Auto-Closed False Alarm (#INC-2043)', 'Karachi Clifton (PNL-PK-31A0) • Homeowner pressed Key 2 on verification call.', 3, 5, 'W-08', 1, '2026-11-04T17:54:03Z');

-- 13. ADMIN SETTINGS (W-19)
INSERT INTO admin_settings (setting_key, setting_value)
VALUES
('sla_confirm_fire_seconds', '60'),
('sla_final_decision_seconds', '300'),
('non_fire_sound_enabled', 'true'),
('fire_sound_always_on', 'true'),
('incident_email_recipient', 'dispatch@smartfire.pk, supervisor@smartfire.pk'),
('panel_offline_threshold_seconds', '45'),
('offline_reminder_interval_minutes', '15');
