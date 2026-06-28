'use strict';

const nodemailer = require('nodemailer');
const path = require('path');

const LOGO_PATH = path.join(__dirname, 'opnturf_logo_white_bg.png');
const LOGO_CID  = 'opnturf-logo';

// ─── Transport factory ────────────────────────────────────────────────────────
function createTransport() {
  if (process.env.EMAIL_PROVIDER === 'ses') {
    const { SESClient } = require('@aws-sdk/client-ses');
    const ses = new SESClient({ region: process.env.AWS_REGION || 'us-east-1' });
    return nodemailer.createTransport({
      SES: { ses, aws: require('@aws-sdk/client-ses') },
    });
  }
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST || 'localhost',
    port: Number(process.env.SMTP_PORT) || 1025,
    secure: false,
    ignoreTLS: true,
  });
}

const transporter = createTransport();

const FROM    = process.env.EMAIL_FROM || 'noreply@opnturf.com';
const APP_URL = process.env.APP_URL    || 'http://localhost:4200';
const BRAND   = process.env.BRAND_NAME || 'OPN Turf';

const logoAttachment = {
  filename: 'logo.png',
  path: LOGO_PATH,
  cid: LOGO_CID,
};

// ─── Base layout ─────────────────────────────────────────────────────────────
// Key compatibility decisions:
//   - No <style> block (stripped by Gmail, GMX, Orange, ProtonMail) — everything inline
//   - bgcolor attributes alongside CSS background (Outlook uses the attribute)
//   - Solid #1A3A0A header (no gradient — Outlook doesn't support linear-gradient)
//   - border instead of box-shadow (Gmail/Outlook/Yahoo don't support box-shadow)
//   - No overflow:hidden (Outlook/Yahoo don't support it)
//   - No rgba() (Outlook/GMX/Orange) — hex only
//   - No min-width (Outlook) — removed
//   - <hr> replaced with table border-top row
//   - mso-line-height-rule:exactly on all line-height declarations
//   - Preheader uses max-height+opacity layering, not only display:none
function layout(bodyHtml, { preheader = '' } = {}) {
  // Preheader: layered hiding — display:none + font-size:1px + line-height:0
  // Avoids opacity/max-height/overflow which are unsupported in Outlook/Yahoo/AOL
  const preheaderHtml = preheader
    ? `<div style="display:none;font-size:1px;color:#f2f2f2;line-height:0;mso-hide:all;">${preheader}${'&nbsp;&zwnj;'.repeat(60)}</div>`
    : '';

  return `<!DOCTYPE html>
<html lang="en" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:v="urn:schemas-microsoft-com:vml">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="X-UA-Compatible" content="IE=edge">
<title>${BRAND}</title>
<!--[if mso]>
<noscript><xml><o:OfficeDocumentSettings><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml></noscript>
<style>td,th,div,p,a,h1,h2,h3{font-family:Arial,Helvetica,sans-serif!important;}</style>
<![endif]-->
</head>
<body style="margin:0;padding:0;font-family:Arial,Helvetica,sans-serif;" bgcolor="#f2f2f2">
${preheaderHtml}

<!-- Outer wrapper -->
<table width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f2f2f2" style="background:#f2f2f2;">
<tr><td align="center" style="padding:32px 16px;">

  <!-- Card — border instead of box-shadow (Gmail/Outlook/Yahoo don't support box-shadow) -->
  <table width="600" cellpadding="0" cellspacing="0" border="0" style="width:600px;background:#ffffff;border-radius:12px;border:1px solid #d8d0c0;">

    <!-- Header — solid bgcolor (Outlook ignores linear-gradient; bgcolor attr is the Outlook fallback) -->
    <tr>
      <td bgcolor="#1A3A0A" style="background:#1A3A0A;padding:28px 40px;text-align:center;border-radius:12px 12px 0 0;">
        <img src="cid:${LOGO_CID}" alt="${BRAND}" width="240" height="53" style="display:block;margin:0 auto;max-width:100%;border:0;">
      </td>
    </tr>

    <!-- Body -->
    <tr>
      <td bgcolor="#ffffff" style="padding:40px 40px 32px;color:#1A1A1A;font-size:15px;line-height:1.7;mso-line-height-rule:exactly;font-family:Arial,Helvetica,sans-serif;background:#ffffff;">
        ${bodyHtml}
      </td>
    </tr>

    <!-- Divider — table border-top instead of <hr> (better cross-client support) -->
    <tr>
      <td style="padding:0;border-top:1px solid #E8E0D0;font-size:0;line-height:0;">&nbsp;</td>
    </tr>

    <!-- Footer -->
    <tr>
      <td bgcolor="#FFFDF7" style="padding:24px 40px;background:#FFFDF7;border-radius:0 0 12px 12px;text-align:center;font-family:Arial,Helvetica,sans-serif;">
        <p style="margin:0 0 6px;font-size:13px;color:#888888;">&copy; ${new Date().getFullYear()} ${BRAND} &mdash; All rights reserved.</p>
        <p style="margin:0;font-size:12px;color:#aaaaaa;line-height:1.6;mso-line-height-rule:exactly;">
          You received this email because it is associated with your ${BRAND} account.<br>
          If you did not request this, you can safely ignore it.
        </p>
      </td>
    </tr>

  </table><!-- /Card -->

</td></tr>
</table><!-- /Outer -->
</body>
</html>`;
}

// ─── Reusable snippets ────────────────────────────────────────────────────────
function btn(label, url, color = '#3A7D0A') {
  // Outer full-width table moves spacing to td padding (margin on table is stripped by Gmail)
  return `<table width="100%" cellpadding="0" cellspacing="0" border="0">
    <tr>
      <td align="center" style="padding:28px 0;">
        <table cellpadding="0" cellspacing="0" border="0">
          <tr>
            <td align="center" bgcolor="${color}" style="background:${color};border-radius:24px;height:40px;" height="40">
              <a href="${url}" style="display:inline-block;padding:0 32px;height:40px;line-height:40px;mso-line-height-rule:exactly;font-family:Arial,Helvetica,sans-serif;font-size:15px;font-weight:700;color:#ffffff;text-decoration:none;border-radius:24px;">${label}</a>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>`;
}

function fallbackLink(label, url) {
  return `<p style="margin:12px 0 0;font-size:13px;color:#888888;text-align:center;font-family:Arial,Helvetica,sans-serif;">
    Or copy this link into your browser:<br>
    <a href="${url}" style="color:#3A7D0A;font-size:12px;">${url}</a>
  </p>`;
}

function infoRow(label, value) {
  return `<tr>
    <td style="padding:9px 14px;font-size:14px;font-weight:700;color:#555555;font-family:Arial,Helvetica,sans-serif;border-bottom:1px solid #E8E0D0;">${label}</td>
    <td style="padding:9px 14px;font-size:14px;color:#1A1A1A;font-family:Arial,Helvetica,sans-serif;border-bottom:1px solid #E8E0D0;">${value}</td>
  </tr>`;
}

function infoTable(rows) {
  return `<table cellpadding="0" cellspacing="0" border="0" width="100%"
    style="background:#FFFDF7;border:1px solid #E8E0D0;border-radius:8px;margin:20px 0;">
    <tr>
      <td colspan="2" style="font-size:0;line-height:0;padding:0;border-bottom:1px solid #E8E0D0;"></td>
    </tr>
    ${rows}
  </table>`;
}

// ─── Core send ────────────────────────────────────────────────────────────────
async function sendEmail(to, subject, html, extraAttachments = []) {
  return transporter.sendMail({
    from: FROM,
    to,
    subject,
    html,
    attachments: [logoAttachment, ...extraAttachments],
  });
}

// ─── 1. Email verification ────────────────────────────────────────────────────
async function sendVerificationEmail(to, token, name = '') {
  const link = `${APP_URL}/verify-email?token=${token}`;
  const greeting = name ? `Hi ${name},` : 'Hi there,';
  const html = layout(`
    <h2 style="margin:0 0 16px;font-size:22px;color:#1A3A0A;font-family:Arial,Helvetica,sans-serif;font-weight:800;"">Verify your email address</h2>
    <p style="margin:0 0 12px;font-family:Arial,Helvetica,sans-serif;">${greeting}</p>
    <p style="margin:0 0 20px;font-family:Arial,Helvetica,sans-serif;">Welcome to <strong>${BRAND}</strong>! Before you can start booking, please confirm your email address by clicking the button below.</p>
    ${btn('Verify My Email', link)}
    ${fallbackLink('Verify My Email', link)}
    <p style="margin:20px 0 0;font-size:13px;color:#888888;text-align:center;font-family:Arial,Helvetica,sans-serif;">This link expires in <strong>24 hours</strong>.</p>
  `, { preheader: `Confirm your email to activate your ${BRAND} account.` });
  return sendEmail(to, `Verify your email — ${BRAND}`, html);
}

// ─── 2. Password reset ────────────────────────────────────────────────────────
async function sendPasswordResetEmail(to, token, name = '') {
  const link = `${APP_URL}/reset-password?token=${token}`;
  const greeting = name ? `Hi ${name},` : 'Hi there,';
  const html = layout(`
    <h2 style="margin:0 0 16px;font-size:22px;color:#1A3A0A;font-family:Arial,Helvetica,sans-serif;font-weight:800;">Reset your password</h2>
    <p style="margin:0 0 12px;font-family:Arial,Helvetica,sans-serif;">${greeting}</p>
    <p style="margin:0 0 20px;font-family:Arial,Helvetica,sans-serif;">We received a request to reset the password for your <strong>${BRAND}</strong> account. Click below to choose a new password.</p>
    ${btn('Reset My Password', link, '#C75000')}
    ${fallbackLink('Reset My Password', link)}
    <p style="margin:20px 0 0;font-size:13px;color:#888888;text-align:center;font-family:Arial,Helvetica,sans-serif;">
      This link expires in <strong>1 hour</strong>.<br>
      If you did not request a password reset, no action is needed &mdash; your account is safe.
    </p>
  `, { preheader: `Reset your ${BRAND} password — link expires in 1 hour.` });
  return sendEmail(to, `Password reset request — ${BRAND}`, html);
}

// ─── 3. Reservation confirmation ─────────────────────────────────────────────
async function sendReservationConfirmation(to, { name, spaceName, facilityName, date, startTime, endTime, cost }) {
  const greeting = name ? `Hi ${name},` : 'Hi there,';
  const costRow = cost != null ? infoRow('Cost', `<strong>$${Number(cost).toFixed(2)}</strong>`) : '';
  const html = layout(`
    <h2 style="margin:0 0 16px;font-size:22px;color:#1A3A0A;font-family:Arial,Helvetica,sans-serif;font-weight:800;">Booking confirmed!</h2>
    <p style="margin:0 0 20px;font-family:Arial,Helvetica,sans-serif;">${greeting} Your reservation at <strong>${BRAND}</strong> is confirmed. See you there!</p>
    ${infoTable(`
      ${infoRow('Space',    `<strong>${spaceName}</strong>`)}
      ${infoRow('Facility', facilityName)}
      ${infoRow('Date',     date)}
      ${infoRow('Time',     `${startTime} &ndash; ${endTime}`)}
      ${costRow}
    `)}
    <p style="margin:0;font-size:14px;color:#555555;font-family:Arial,Helvetica,sans-serif;">Need to cancel? Log in to your account and manage your bookings from the reservations page.</p>
    ${btn('View My Reservations', `${APP_URL}/`)}
  `, { preheader: `Your ${spaceName} booking at ${facilityName} is confirmed.` });
  return sendEmail(to, `Booking confirmed — ${spaceName} at ${facilityName}`, html);
}

// ─── 4. Reservation cancellation ─────────────────────────────────────────────
async function sendReservationCancellation(to, { name, spaceName, facilityName, date, startTime, endTime }) {
  const greeting = name ? `Hi ${name},` : 'Hi there,';
  const html = layout(`
    <h2 style="margin:0 0 16px;font-size:22px;color:#B00020;font-family:Arial,Helvetica,sans-serif;font-weight:800;">Reservation cancelled</h2>
    <p style="margin:0 0 20px;font-family:Arial,Helvetica,sans-serif;">${greeting} Your reservation has been cancelled. Here are the details of the cancelled booking:</p>
    ${infoTable(`
      ${infoRow('Space',    spaceName)}
      ${infoRow('Facility', facilityName)}
      ${infoRow('Date',     date)}
      ${infoRow('Time',     `${startTime} &ndash; ${endTime}`)}
      ${infoRow('Status',   '<span style="color:#B00020;font-weight:700;">Cancelled</span>')}
    `)}
    <p style="margin:0 0 12px;font-size:14px;color:#555555;font-family:Arial,Helvetica,sans-serif;">If you would like to book another time, head back to the reservations page.</p>
    ${btn('Browse Available Times', `${APP_URL}/`)}
    <p style="margin:8px 0 0;font-size:13px;color:#888888;text-align:center;font-family:Arial,Helvetica,sans-serif;">If this cancellation was unexpected, please contact your facility administrator.</p>
  `, { preheader: `Your ${spaceName} booking at ${facilityName} has been cancelled.` });
  return sendEmail(to, `Reservation cancelled — ${spaceName} at ${facilityName}`, html);
}

// ─── 5. User added to account ─────────────────────────────────────────────────
async function sendUserAddedToAccount(to, { name, accountName, role, loginUrl }) {
  const greeting = name ? `Hi ${name},` : 'Hi there,';
  const roleLabel = (role || 'USER').replace(/_/g, ' ');
  const html = layout(`
    <h2 style="margin:0 0 16px;font-size:22px;color:#1A3A0A;font-family:Arial,Helvetica,sans-serif;font-weight:800;">You have been added to an account</h2>
    <p style="margin:0 0 20px;font-family:Arial,Helvetica,sans-serif;">${greeting} You now have access to <strong>${accountName}</strong> on <strong>${BRAND}</strong>.</p>
    ${infoTable(`
      ${infoRow('Account',   `<strong>${accountName}</strong>`)}
      ${infoRow('Your Role', `<span style="background:#E8F5E9;color:#2E7D32;padding:2px 10px;border-radius:12px;font-size:13px;font-weight:700;">${roleLabel}</span>`)}
    `)}
    <p style="margin:0 0 20px;font-size:14px;color:#555555;font-family:Arial,Helvetica,sans-serif;">Log in to view available spaces, make reservations, and manage your bookings.</p>
    ${btn('Log In to Your Account', loginUrl || `${APP_URL}/login`)}
    <p style="margin:8px 0 0;font-size:13px;color:#888888;text-align:center;font-family:Arial,Helvetica,sans-serif;">If you were not expecting this, contact the account administrator.</p>
  `, { preheader: `You have been granted access to ${accountName} on ${BRAND}.` });
  return sendEmail(to, `You have been added to ${accountName} — ${BRAND}`, html);
}

// ─── 6. Admin: new booking notification ───────────────────────────────────────
async function sendAdminBookingNotification(to, { adminName, userName, userEmail, spaceName, facilityName, date, startTime, endTime, cost }) {
  const greeting = adminName ? `Hi ${adminName},` : 'Hi,';
  const costRow = cost != null ? infoRow('Revenue', `<strong>$${Number(cost).toFixed(2)}</strong>`) : '';
  const html = layout(`
    <h2 style="margin:0 0 16px;font-size:22px;color:#1A3A0A;font-family:Arial,Helvetica,sans-serif;font-weight:800;">New booking received</h2>
    <p style="margin:0 0 20px;font-family:Arial,Helvetica,sans-serif;">${greeting} A new reservation has just been made at your facility.</p>
    ${infoTable(`
      ${infoRow('Space',     `<strong>${spaceName}</strong>`)}
      ${infoRow('Facility',  facilityName)}
      ${infoRow('Date',      date)}
      ${infoRow('Time',      `${startTime} &ndash; ${endTime}`)}
      ${infoRow('Booked By', `${userName} &lt;${userEmail}&gt;`)}
      ${costRow}
    `)}
    ${btn('View Reservations', `${APP_URL}/availability`)}
  `, { preheader: `New booking: ${spaceName} by ${userName} on ${date}.` });
  return sendEmail(to, `New booking — ${spaceName} on ${date}`, html);
}

// ─── 7. Guest booking confirmation (with .ics attachment) ────────────────────
function buildIcs({ uid, summary, description, location, start, end }) {
  const fmt = d => d.toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//OpnTurf//EN', 'CALSCALE:GREGORIAN', 'METHOD:REQUEST',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `DTSTAMP:${fmt(new Date())}`,
    `DTSTART:${fmt(new Date(start))}`,
    `DTEND:${fmt(new Date(end))}`,
    `SUMMARY:${summary}`,
    `DESCRIPTION:${description}`,
    `LOCATION:${location || ''}`,
    'STATUS:CONFIRMED',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');
}

async function sendGuestBookingConfirmation(to, { guestName, spaceName, facilityName, facilityAddress, start, end, manageUrl, cost, availabilityId }) {
  const startDate = new Date(start);
  const endDate   = new Date(end);
  const dateStr   = startDate.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
  const startStr  = startDate.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  const endStr    = endDate.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  const costRow   = cost != null ? infoRow('Estimated Cost', `<strong>$${Number(cost).toFixed(2)}</strong>`) : '';

  const html = layout(`
    <h2 style="margin:0 0 16px;font-size:22px;color:#1A3A0A;font-family:Arial,Helvetica,sans-serif;font-weight:800;">Booking confirmed!</h2>
    <p style="margin:0 0 20px;font-family:Arial,Helvetica,sans-serif;">Hi ${guestName}, your booking is confirmed. A calendar invite is attached below.</p>
    ${infoTable(`
      ${infoRow('Space',    `<strong>${spaceName}</strong>`)}
      ${infoRow('Facility', facilityName)}
      ${infoRow('Date',     dateStr)}
      ${infoRow('Time',     `${startStr} &ndash; ${endStr}`)}
      ${costRow}
    `)}
    ${btn('Manage Your Booking', manageUrl)}
    <p style="margin:0;font-size:13px;color:#888888;text-align:center;font-family:Arial,Helvetica,sans-serif;">
      Use the link above to view or cancel your booking.<br>
      Cancellations are free if made at least 24 hours before the slot.
    </p>
  `, { preheader: `Your ${spaceName} booking at ${facilityName} on ${dateStr} is confirmed.` });

  const ics = buildIcs({
    uid: `opnturf-avail-${availabilityId}@opnturf.com`,
    summary: `${spaceName} at ${facilityName}`,
    description: `Booking managed at: ${manageUrl}`,
    location: facilityAddress || facilityName,
    start, end
  });

  return sendEmail(to, `Booking confirmed — ${spaceName} at ${facilityName}`, html, [
    { filename: 'booking.ics', content: ics, contentType: 'text/calendar' }
  ]);
}

async function sendInviteEmail(to, { accountName, inviteUrl, role }) {
  const roleLabel = role === 'ACCOUNT_ADMIN' ? 'Account Admin' : 'Member';
  const html = branded({
    title: `You're invited to join ${accountName}`,
    body: `
      <p>You have been invited to join <strong>${accountName}</strong> on ${BRAND} as a <strong>${roleLabel}</strong>.</p>
      <p>Click the button below to accept your invitation. The link expires in 7 days.</p>
    `,
    cta: { label: 'Accept Invitation', url: inviteUrl }
  });
  return sendEmail(to, `You're invited to join ${accountName} on ${BRAND}`, html);
}

module.exports = {
  sendEmail,
  sendVerificationEmail,
  sendPasswordResetEmail,
  sendReservationConfirmation,
  sendReservationCancellation,
  sendUserAddedToAccount,
  sendAdminBookingNotification,
  sendGuestBookingConfirmation,
  sendInviteEmail,
  buildIcs,
};
