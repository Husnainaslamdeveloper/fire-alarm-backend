// ============================================================================
// Alert Shepherd — Gmail SMTP Email Service (Nodemailer)
// Reads GMAIL_USER and GMAIL_APP_PASSWORD from backend/.env
// ============================================================================

const fs = require('node:fs');
const path = require('node:path');
const nodemailer = require('nodemailer');

function loadEnvFile() {
  const envPath = path.join(__dirname, '..', '.env');
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key && process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

loadEnvFile();

function isGmailConfigured() {
  const user = (process.env.GMAIL_USER || '').trim();
  const pass = (process.env.GMAIL_APP_PASSWORD || '').replace(/\s+/g, '');
  return Boolean(user && user.includes('@') && pass && pass.length >= 16);
}

function getTransporter() {
  const user = (process.env.GMAIL_USER || '').trim();
  const pass = (process.env.GMAIL_APP_PASSWORD || '').replace(/\s+/g, '');
  return nodemailer.createTransport({
    host: 'smtp.gmail.com',
    port: 587,
    secure: false, // STARTTLS on Port 587 (open on both local PC and Hetzner Cloud)
    family: 4,     // Force IPv4 so IPv6 SMTP never times out on cloud servers
    tls: {
      rejectUnauthorized: false,
    },
    auth: { user, pass },
  });
}

async function sendOtpEmail({ to, code, purpose = 'signup', fullName = '' }) {
  const fromName = process.env.EMAIL_FROM_NAME || 'Alert Shepherd';
  const gmailUser = (process.env.GMAIL_USER || '').trim();

  if (!isGmailConfigured()) {
    console.warn(`[MAILER] Gmail SMTP not configured in backend/.env. OTP for ${to} (${purpose}): ${code}`);
    return {
      sent: false,
      reason: 'Gmail SMTP credentials missing in backend/.env (GMAIL_USER & GMAIL_APP_PASSWORD)',
    };
  }

  const isReset = purpose === 'reset';
  const subject = isReset
    ? `Alert Shepherd — Your Password Reset Code: ${code}`
    : `Alert Shepherd — Verify Your Account: ${code}`;

  const greeting = fullName ? `Hi ${fullName},` : 'Hi,';
  const intro = isReset
    ? 'We received a request to reset your Alert Shepherd password. Enter the 6-digit code below in the app:'
    : 'Welcome to Alert Shepherd! Enter the 6-digit verification code below in the app to activate your account:';

  const html = `
    <div style="font-family: Inter, -apple-system, Segoe UI, sans-serif; max-width: 480px; margin: 0 auto; padding: 24px; background: #F8FAFC; border-radius: 16px;">
      <div style="background: #FFFFFF; border: 1px solid #E2E8F0; border-radius: 16px; padding: 28px; text-align: center;">
        <div style="display: inline-block; width: 48px; height: 48px; line-height: 48px; border-radius: 24px; background: #DC2626; color: #FFFFFF; font-size: 24px; font-weight: 900; margin-bottom: 12px;">🔥</div>
        <h2 style="margin: 0 0 8px; color: #0F172A; font-size: 22px; font-weight: 900;">Alert Shepherd</h2>
        <p style="margin: 0 0 18px; color: #475569; font-size: 14px; line-height: 1.5;">${greeting}<br/>${intro}</p>
        <div style="background: #EFF6FF; border: 2px solid #93C5FD; border-radius: 14px; padding: 16px; margin: 18px 0;">
          <span style="font-size: 32px; font-weight: 900; letter-spacing: 8px; color: #2563EB;">${code}</span>
        </div>
        <p style="margin: 14px 0 0; color: #64748B; font-size: 12px;">This code expires in 60 seconds. If you didn't request this, you can safely ignore this email.</p>
      </div>
    </div>
  `;

  try {
    const transporter = getTransporter();
    await transporter.sendMail({
      from: `"${fromName}" <${gmailUser}>`,
      to,
      subject,
      text: `${greeting}\n\n${intro}\n\nYour 6-digit code: ${code}\n\nThis code expires in 60 seconds.`,
      html,
    });
    console.log(`[MAILER] ✓ Sent ${purpose} OTP email to ${to}`);
    return { sent: true };
  } catch (err) {
    console.error(`[MAILER] ✗ Failed to send email to ${to}:`, err.message);
    return { sent: false, reason: err.message };
  }
}

async function sendPanelActivityEmail({
  to,
  primaryName = 'Homeowner',
  panelUid = 'ASPNL000000',
  panelName = 'My Home',
  actorName = 'Secondary User',
  actorEmail = '',
  actorRole = 'secondary',
  actionTitle = 'Panel Operation Performed',
  targetDetails = '',
  timestampPkt = '',
}) {
  const fromName = process.env.EMAIL_FROM_NAME || 'Alert Shepherd';
  const gmailUser = (process.env.GMAIL_USER || '').trim();

  if (!isGmailConfigured() || !to || !to.includes('@')) {
    console.warn(`[MAILER] Panel activity email skipped/logged for ${to}: ${actionTitle} on ${panelUid} by ${actorName}`);
    return { sent: false, reason: 'Gmail not configured or invalid recipient' };
  }

  const roleBadge = String(actorRole || 'secondary').toUpperCase();
  const subject = `Alert Shepherd — ${actionTitle} on ${panelName} (${panelUid})`;
  const html = `
    <div style="font-family: Inter, -apple-system, Segoe UI, sans-serif; max-width: 520px; margin: 0 auto; padding: 24px; background: #F8FAFC; border-radius: 16px;">
      <div style="background: #FFFFFF; border: 1px solid #E2E8F0; border-radius: 16px; padding: 26px;">
        <div style="display: flex; align-items: center; margin-bottom: 14px;">
          <div style="display: inline-block; width: 42px; height: 42px; line-height: 42px; text-align: center; border-radius: 21px; background: #DC2626; color: #FFFFFF; font-size: 20px; font-weight: 900;">🛡️</div>
          <div style="margin-left: 12px;">
            <h2 style="margin: 0; color: #0F172A; font-size: 19px; font-weight: 900;">Alert Shepherd Security Notice</h2>
            <p style="margin: 2px 0 0; color: #64748B; font-size: 12px;">Primary Panel Owner Notification</p>
          </div>
        </div>
        <p style="margin: 0 0 14px; color: #334155; font-size: 14px; line-height: 1.5;">
          Hi <strong>${primaryName}</strong>,<br/>
          An operation was just performed on your panel <strong>${panelName} (${panelUid})</strong>:
        </p>
        <div style="background: #EFF6FF; border: 1.5px solid #93C5FD; border-radius: 12px; padding: 14px; margin-bottom: 16px;">
          <div style="font-size: 15px; font-weight: 900; color: #1E40AF; margin-bottom: 6px;">${actionTitle}</div>
          <div style="font-size: 13px; color: #1E293B; line-height: 1.5;">
            <strong>Panel:</strong> ${panelName} (${panelUid})<br/>
            ${targetDetails ? `<strong>Details:</strong> ${targetDetails}<br/>` : ''}
            <strong>Performed By:</strong> ${actorName}${actorEmail ? ` (${actorEmail})` : ''} — <span style="color: #2563EB; font-weight: 800;">${roleBadge}</span><br/>
            ${timestampPkt ? `<strong>Time (PKT):</strong> ${timestampPkt}` : ''}
          </div>
        </div>
        <p style="margin: 0; color: #64748B; font-size: 12px;">
          You are receiving this email because you are the Primary Owner of panel <strong>${panelUid}</strong>. You can manage Guest access per panel in the Alert Shepherd app under <em>Users &amp; Access</em>.
        </p>
      </div>
    </div>
  `;

  try {
    const transporter = getTransporter();
    await transporter.sendMail({
      from: `"${fromName}" <${gmailUser}>`,
      to,
      subject,
      text: `Hi ${primaryName},\n\n${actionTitle} on ${panelName} (${panelUid}).\nDetails: ${targetDetails}\nPerformed By: ${actorName} (${actorEmail}) [${roleBadge}]\nTime: ${timestampPkt}`,
      html,
    });
    console.log(`[MAILER] ✓ Sent Panel Activity email to Primary Owner ${to} (${actionTitle} on ${panelUid})`);
    return { sent: true };
  } catch (err) {
    console.error(`[MAILER] ✗ Failed to send Panel Activity email to ${to}:`, err.message);
    return { sent: false, reason: err.message };
  }
}

async function sendPanelInviteEmail({
  to,
  memberName = 'User',
  ownerName = 'Homeowner',
  panelUid = 'ASPNL000001',
  panelName = 'My Home',
  accessRole = 'secondary',
}) {
  const fromName = process.env.EMAIL_FROM_NAME || 'Alert Shepherd';
  const gmailUser = (process.env.GMAIL_USER || '').trim();
  if (!isGmailConfigured() || !to || !to.includes('@')) {
    return { sent: false, reason: 'Gmail not configured or invalid recipient' };
  }
  const roleBadge = String(accessRole || 'secondary').toUpperCase();
  const subject = `Alert Shepherd — You have been added to ${panelName} (${panelUid}) as ${roleBadge}`;
  const html = `
    <div style="font-family: Inter, -apple-system, Segoe UI, sans-serif; max-width: 520px; margin: 0 auto; padding: 24px; background: #F8FAFC; border-radius: 16px;">
      <div style="background: #FFFFFF; border: 1px solid #E2E8F0; border-radius: 16px; padding: 26px;">
        <h2 style="margin: 0 0 10px; color: #0F172A; font-size: 20px; font-weight: 900;">🔥 Alert Shepherd Panel Access</h2>
        <p style="margin: 0 0 14px; color: #334155; font-size: 14px; line-height: 1.5;">
          Hi <strong>${memberName}</strong>,<br/>
          <strong>${ownerName}</strong> has granted your account (<strong>${to}</strong>) <strong>${roleBadge}</strong> access to panel <strong>${panelName} (${panelUid})</strong>.
        </p>
        <p style="margin: 0; color: #64748B; font-size: 12.5px;">
          Sign in to the Alert Shepherd mobile app with your email (<strong>${to}</strong>) to view live panel status and receive emergency alerts.
        </p>
      </div>
    </div>
  `;
  try {
    const transporter = getTransporter();
    await transporter.sendMail({
      from: `"${fromName}" <${gmailUser}>`,
      to,
      subject,
      text: `Hi ${memberName},\n\n${ownerName} has granted your account (${to}) ${roleBadge} access to panel ${panelName} (${panelUid}).`,
      html,
    });
    return { sent: true };
  } catch (err) {
    return { sent: false, reason: err.message };
  }
}

async function sendFireAlarmEmail({
  to,
  recipientName = 'Homeowner',
  incidentCode = '#INC-2046',
  panelUid = 'ASPNL000001',
  panelName = 'My Home',
  city = 'Lahore',
  floorName = '1st Floor',
  sensorName = 'Sensor',
  sensorAddress = '0x01',
  timestampPkt = '',
}) {
  const fromName = process.env.EMAIL_FROM_NAME || 'Alert Shepherd';
  const gmailUser = (process.env.GMAIL_USER || '').trim();
  if (!isGmailConfigured() || !to || !to.includes('@')) {
    return { sent: false, reason: 'Gmail not configured or invalid recipient' };
  }
  const subject = `🚨 CRITICAL FIRE ALARM: ${panelName} (${panelUid}) — ${floorName} • ${sensorName}`;
  const html = `
    <div style="font-family: Inter, -apple-system, Segoe UI, sans-serif; max-width: 520px; margin: 0 auto; padding: 24px; background: #FEF2F2; border-radius: 16px;">
      <div style="background: #FFFFFF; border: 2px solid #DC2626; border-radius: 16px; padding: 26px;">
        <h2 style="margin: 0 0 10px; color: #DC2626; font-size: 21px; font-weight: 900;">🚨 EMERGENCY FIRE ALARM TRIGGERED</h2>
        <p style="margin: 0 0 14px; color: #334155; font-size: 14px; line-height: 1.5;">
          Hi <strong>${recipientName}</strong>,<br/>
          An active Fire Alarm has been triggered on your monitored panel:
        </p>
        <div style="background: #FEF2F2; border: 1.5px solid #FCA5A5; border-radius: 12px; padding: 14px; margin-bottom: 14px; font-size: 13.5px; color: #7F1D1D; line-height: 1.6;">
          <strong>Incident ID:</strong> ${incidentCode}<br/>
          <strong>Panel:</strong> ${panelName} (${panelUid}) • ${city}<br/>
          <strong>Location:</strong> ${floorName} • ${sensorName} (${sensorAddress})<br/>
          ${timestampPkt ? `<strong>Time (PKT):</strong> ${timestampPkt}` : ''}
        </div>
        <p style="margin: 0; color: #64748B; font-size: 12px;">
          Open the Alert Shepherd app immediately to verify the alarm or silence the local panel siren.
        </p>
      </div>
    </div>
  `;
  try {
    const transporter = getTransporter();
    await transporter.sendMail({
      from: `"${fromName}" <${gmailUser}>`,
      to,
      subject,
      text: `EMERGENCY FIRE ALARM TRIGGERED!\nIncident: ${incidentCode}\nPanel: ${panelName} (${panelUid}) - ${city}\nLocation: ${floorName} - ${sensorName} (${sensorAddress})\nTime: ${timestampPkt}`,
      html,
    });
    return { sent: true };
  } catch (err) {
    return { sent: false, reason: err.message };
  }
}

async function sendOperatorWelcomeEmail({ to, fullName = 'Operator', password = '' }) {
  const fromName = process.env.EMAIL_FROM_NAME || 'Alert Shepherd';
  const gmailUser = (process.env.GMAIL_USER || '').trim();
  if (!isGmailConfigured() || !to || !to.includes('@')) {
    return { sent: false, reason: 'Gmail not configured or invalid recipient' };
  }
  const subject = `Alert Shepherd — Your Monitoring Operator Account Credentials`;
  const html = `
    <div style="font-family: Inter, -apple-system, Segoe UI, sans-serif; max-width: 520px; margin: 0 auto; padding: 24px; background: #F8FAFC; border-radius: 16px;">
      <div style="background: #FFFFFF; border: 1px solid #E2E8F0; border-radius: 16px; padding: 26px;">
        <h2 style="margin: 0 0 10px; color: #0F172A; font-size: 20px; font-weight: 900;">🛡️ Alert Shepherd Operator Account</h2>
        <p style="margin: 0 0 14px; color: #334155; font-size: 14px; line-height: 1.5;">
          Hi <strong>${fullName}</strong>,<br/>
          An Administrator has created your Monitoring Operator account for the Alert Shepherd Admin Console.
        </p>
        <div style="background: #EFF6FF; border: 1.5px solid #93C5FD; border-radius: 12px; padding: 14px; margin-bottom: 14px; font-size: 13.5px; color: #1E293B; line-height: 1.6;">
          <strong>Console URL:</strong> https://admin.alertshepherd.com<br/>
          <strong>Email:</strong> ${to}<br/>
          <strong>Temporary Password:</strong> ${password}<br/>
          <strong>Role:</strong> OPERATOR
        </div>
        <p style="margin: 0; color: #64748B; font-size: 12px;">
          Please sign in and keep your credentials secure.
        </p>
      </div>
    </div>
  `;
  try {
    const transporter = getTransporter();
    await transporter.sendMail({
      from: `"${fromName}" <${gmailUser}>`,
      to,
      subject,
      text: `Hi ${fullName},\n\nYour Alert Shepherd Operator account is ready.\nURL: https://admin.alertshepherd.com\nEmail: ${to}\nPassword: ${password}\nRole: OPERATOR`,
      html,
    });
    console.log(`[MAILER] ✓ Sent Operator welcome email to ${to}`);
    return { sent: true };
  } catch (err) {
    console.error(`[MAILER] ✗ Failed to send Operator welcome email to ${to}:`, err.message);
    return { sent: false, reason: err.message };
  }
}

async function sendPanelStatusEmail({
  to,
  recipientName = 'Homeowner',
  panelUid = 'ASPNL000001',
  panelName = 'My Home',
  city = 'Lahore',
  isOnline = false,
  timestampPkt = '',
}) {
  const fromName = process.env.EMAIL_FROM_NAME || 'Alert Shepherd';
  const gmailUser = (process.env.GMAIL_USER || '').trim();
  if (!isGmailConfigured() || !to || !to.includes('@')) {
    return { sent: false, reason: 'Gmail not configured or invalid recipient' };
  }
  const subject = isOnline
    ? `🟢 Panel Back Online — ${panelName} (${panelUid})`
    : `🔴 Panel Offline Alert — ${panelName} (${panelUid})`;
  const accent = isOnline ? '#16A34A' : '#DC2626';
  const bg = isOnline ? '#F0FDF4' : '#FEF2F2';
  const border = isOnline ? '#86EFAC' : '#FCA5A5';
  const headline = isOnline ? '🟢 Panel Back Online' : '🔴 Panel Disconnected / Offline';
  const bodyMsg = isOnline
    ? `Your Alert Shepherd panel <strong>${panelName} (${panelUid})</strong> has reconnected to Wi-Fi and 24/7 monitoring is active again.`
    : `Your Alert Shepherd panel <strong>${panelName} (${panelUid})</strong> lost power or Wi-Fi connection. Please check the panel power supply and home Wi-Fi router immediately.`;

  const html = `
    <div style="font-family: Inter, -apple-system, Segoe UI, sans-serif; max-width: 520px; margin: 0 auto; padding: 24px; background: ${bg}; border-radius: 16px;">
      <div style="background: #FFFFFF; border: 2px solid ${accent}; border-radius: 16px; padding: 26px;">
        <h2 style="margin: 0 0 10px; color: ${accent}; font-size: 20px; font-weight: 900;">${headline}</h2>
        <p style="margin: 0 0 14px; color: #334155; font-size: 14px; line-height: 1.5;">
          Hi <strong>${recipientName}</strong>,<br/>${bodyMsg}
        </p>
        <div style="background: ${bg}; border: 1.5px solid ${border}; border-radius: 12px; padding: 14px; font-size: 13.5px; color: #1E293B; line-height: 1.6;">
          <strong>Panel:</strong> ${panelName} (${panelUid}) • ${city}<br/>
          <strong>Status:</strong> ${isOnline ? 'Online (Working)' : 'Offline (No Heartbeat)'}<br/>
          ${timestampPkt ? `<strong>Time (PKT):</strong> ${timestampPkt}` : ''}
        </div>
      </div>
    </div>
  `;
  try {
    const transporter = getTransporter();
    await transporter.sendMail({
      from: `"${fromName}" <${gmailUser}>`,
      to,
      subject,
      text: `${headline}\nPanel: ${panelName} (${panelUid}) - ${city}\nStatus: ${isOnline ? 'Online' : 'Offline'}\nTime: ${timestampPkt}`,
      html,
    });
    console.log(`[MAILER] ✓ Sent Panel ${isOnline ? 'Online' : 'Offline'} email to ${to} (${panelUid})`);
    return { sent: true };
  } catch (err) {
    console.error(`[MAILER] ✗ Failed to send Panel ${isOnline ? 'Online' : 'Offline'} email to ${to}:`, err.message);
    return { sent: false, reason: err.message };
  }
}

module.exports = {
  isGmailConfigured,
  sendOtpEmail,
  sendPanelActivityEmail,
  sendPanelInviteEmail,
  sendFireAlarmEmail,
  sendOperatorWelcomeEmail,
  sendPanelStatusEmail,
};
