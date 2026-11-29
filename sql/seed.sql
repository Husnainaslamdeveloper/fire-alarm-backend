-- ============================================================================
-- Smart Fire Alarm System — Clean Production Seed SQL Data
-- Contains ONLY 1 Admin Account, 1 Default Homeowner User, and System Settings
-- Zero fake panels, zero fake sensors, zero fake incidents
-- ============================================================================

-- 1. USERS (1 Admin + 1 Homeowner User)
INSERT INTO users (id, full_name, email, password_hash, role, location_name, street_address, unit_number, city, postal_code, primary_phone, secondary_phone, latitude, longitude, account_status, verified, shift_label, created_at)
VALUES
(1, 'Husnain (Admin)', 'admin@smartfire.pk', 'Admin1234', 'admin', 'Central Monitoring HQ', 'Plot 10, Gulberg III', 'Floor 4', 'Lahore', '54660', '+92 300 0000111', '+92 42 111222333', 31.5102, 74.3441, 'Active', 1, 'Shift A • 08:00–16:00 PKT (Lead)', datetime('now')),
(2, 'Husnain Aslam', 'husnain.aslam@example.com', 'Pass1234', 'user', 'My Home', 'House 14-B, St 4, DHA Phase 5', 'Ground', 'Lahore', '54792', '+92 300 1234567', '', 31.4697, 74.4111, 'Active', 1, NULL, datetime('now'));

-- 2. ADMIN SETTINGS (W-19)
INSERT INTO admin_settings (setting_key, setting_value)
VALUES
('sla_confirm_fire_seconds', '60'),
('sla_final_decision_seconds', '300'),
('non_fire_sound_enabled', 'true'),
('fire_sound_always_on', 'true'),
('incident_email_recipient', 'dispatch@smartfire.pk, supervisor@smartfire.pk'),
('panel_offline_threshold_seconds', '45'),
('offline_reminder_interval_minutes', '15');
