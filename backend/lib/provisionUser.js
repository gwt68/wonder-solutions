/* ==================================================================
 * provisionUser.js - create a user and buy them a number
 * ==================================================================
 * Used by the admin "new user" form and by invite links, so the two
 * paths cannot drift apart.
 * ================================================================== */

const bcrypt = require('bcryptjs');
const twilio = require('twilio');
const pool = require('../db/pool');

function twilioClient() {
  const sid = (process.env.TWILIO_ACCOUNT_SID || '').trim();
  const token = (process.env.TWILIO_AUTH_TOKEN || '').trim();
  if (!sid || !token) throw new Error('Twilio credentials are not configured');
  return twilio(sid, token);
}

async function createUserWithNumber({ username, password, name, phone, email, area_code }) {
  const wanted = (username || '').trim();
  if (!wanted) {
    const e = new Error('A username is required');
    e.status = 400;
    throw e;
  }

  // Check the name is free BEFORE buying anything. A number bought for a
  // signup that then fails is still billed every month, and nobody owns it.
  const { rows: taken } = await pool.query(
    'SELECT 1 FROM users WHERE LOWER(username) = LOWER($1)',
    [wanted]
  );
  if (taken.length) {
    const e = new Error('That username is already taken');
    e.status = 409;
    throw e;
  }

  const client = twilioClient();
  const available = await client.availablePhoneNumbers('US').local.list({ areaCode: area_code, limit: 1 });
  if (!available.length) {
    const e = new Error('No numbers available for that area code');
    e.status = 400;
    throw e;
  }

  const purchased = await client.incomingPhoneNumbers.create({
    phoneNumber: available[0].phoneNumber,
    smsUrl: `${process.env.BASE_URL}/voice/sms-incoming`,
    voiceUrl: `${process.env.BASE_URL}/voice/incoming`,
    statusCallback: `${process.env.BASE_URL}/voice/incoming-status`,
    statusCallbackMethod: 'POST',
  });

  if (process.env.TWILIO_MESSAGING_SERVICE_SID) {
    try {
      await client.messaging.v1
        .services(process.env.TWILIO_MESSAGING_SERVICE_SID)
        .phoneNumbers.create({ phoneNumberSid: purchased.sid });
    } catch (msgErr) {
      console.error('Could not add new number to Messaging Service (needs manual A2P registration):', msgErr.message);
    }
  }

  try {
    const hash = await bcrypt.hash(password, 10);
    const { rows } = await pool.query(
      `INSERT INTO users (username, password_hash, name, phone, email, twilio_phone_number, twilio_phone_sid)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, username, name, phone, email, twilio_phone_number, is_admin, created_at`,
      [wanted, hash, name || null, phone || null, email || null, purchased.phoneNumber, purchased.sid]
    );
    return rows[0];
  } catch (err) {
    // Two people can still race past the check above. Give the number back
    // rather than paying for one that belongs to nobody.
    try {
      await client.incomingPhoneNumbers(purchased.sid).remove();
      console.error('Released', purchased.phoneNumber, 'after a failed signup');
    } catch (releaseErr) {
      console.error(
        'COULD NOT RELEASE', purchased.phoneNumber,
        '- release it by hand in the Twilio console:', releaseErr.message
      );
    }
    throw err;
  }
}

module.exports = { createUserWithNumber };
