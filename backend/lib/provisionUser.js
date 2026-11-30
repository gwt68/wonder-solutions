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

  const hash = await bcrypt.hash(password, 10);
  const { rows } = await pool.query(
    `INSERT INTO users (username, password_hash, name, phone, email, twilio_phone_number, twilio_phone_sid)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id, username, name, phone, email, twilio_phone_number, is_admin, created_at`,
    [username.trim(), hash, name || null, phone || null, email || null, purchased.phoneNumber, purchased.sid]
  );
  return rows[0];
}

module.exports = { createUserWithNumber };
