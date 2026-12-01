// backend/routes/signup.js
//
// PUBLIC route — no auth. Receives opt-ins from the website form at
// https://www.wondersolutionsny.com/signup.html
//
// Stores the consent proof verbatim (exact wording shown, timestamp,
// source URL, IP). That record is what you produce if a complaint is
// ever filed.

const express = require('express');
const router = express.Router();
const pool = require('../db/pool');
const { createUserWithNumber } = require('../lib/provisionUser');

// Which account new website signups belong to.
// Your account is user id 4.
const SIGNUP_USER_ID = parseInt(process.env.SIGNUP_USER_ID || '4', 10);

// Only allow the real site to post here.
const ALLOWED_ORIGINS = [
  'https://www.wondersolutionsny.com',
  'https://wondersolutionsny.com',
];

router.use((req, res, next) => {
  const origin = req.headers.origin;
  if (ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

function toE164(raw) {
  const digits = (raw || '').replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return null;
}

router.post('/', async (req, res) => {
  const { name, phone, list, consent, consentText, consentAt, source } = req.body || {};

  if (!consent) {
    return res.status(400).json({ error: 'Consent is required' });
  }
  const phoneE164 = toE164(phone);
  if (!phoneE164) {
    return res.status(400).json({ error: 'Enter a valid 10-digit US mobile number' });
  }
  if (!name || !name.trim()) {
    return res.status(400).json({ error: 'Name is required' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Reuse an existing contact if this number is already on file.
    const { rows: existing } = await client.query(
      `SELECT id FROM contacts
       WHERE user_id = $1
         AND RIGHT(REGEXP_REPLACE(phone_number, '\\D', '', 'g'), 10)
             = RIGHT($2, 10)
       LIMIT 1`,
      [SIGNUP_USER_ID, phoneE164]
    );

    let contactId;
    if (existing.length) {
      contactId = existing[0].id;
    } else {
      const { rows: inserted } = await client.query(
        `INSERT INTO contacts (user_id, name, phone_number, preferred_method, methods)
         VALUES ($1, $2, $3, 'sms', ARRAY['sms','call'])
         RETURNING id`,
        [SIGNUP_USER_ID, name.trim(), phoneE164]
      );
      contactId = inserted[0].id;
    }

    await client.query(
      `INSERT INTO consent_records
         (user_id, contact_id, name, phone_number, list_name,
          consent_text, consent_at, source_url, ip_address, user_agent)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        SIGNUP_USER_ID,
        contactId,
        name.trim(),
        phoneE164,
        list || null,
        consentText || '(consent text not supplied by form)',
        consentAt ? new Date(consentAt) : new Date(),
        source || null,
        req.headers['x-forwarded-for'] || req.ip || null,
        req.headers['user-agent'] || null,
      ]
    );

    await client.query('COMMIT');
    res.status(201).json({ ok: true });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('signup error:', err);
    res.status(500).json({ error: 'Could not save your signup. Please try again.' });
  } finally {
    client.release();
  }
});


// --- Invite links ---------------------------------------------------
// PUBLIC. Someone with a valid invite token picks their own username and
// password; the account and its phone number are created here.

// Check a link before showing the form.
router.get('/invite/:token', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT name FROM user_invites
        WHERE token = $1 AND used_at IS NULL AND expires_at > NOW()`,
      [req.params.token]
    );
    if (!rows.length) {
      return res.status(404).json({ error: 'That invite link has expired or has already been used.' });
    }
    res.json({ valid: true, name: rows[0].name || '' });
  } catch (err) {
    console.error('invite lookup failed:', err);
    res.status(500).json({ error: 'Could not check that invite link.' });
  }
});

// Claim a link and create the account.
router.post('/invite/:token', async (req, res) => {
  const username = (req.body.username || '').trim();
  const password = req.body.password || '';
  if (username.length < 3) return res.status(400).json({ error: 'Username must be at least 3 characters.' });
  if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters.' });

  let invite = null;
  try {
    // Mark it used first, so two people opening the same link cannot both
    // get an account (and we never buy two phone numbers for one invite).
    const { rows } = await pool.query(
      `UPDATE user_invites SET used_at = NOW()
        WHERE token = $1 AND used_at IS NULL AND expires_at > NOW()
        RETURNING id, name, area_code`,
      [req.params.token]
    );
    if (!rows.length) {
      return res.status(404).json({ error: 'That invite link has expired or has already been used.' });
    }
    invite = rows[0];

    const user = await createUserWithNumber({
      username,
      password,
      name: invite.name || username,
      area_code: invite.area_code,
    });

    await pool.query('UPDATE user_invites SET created_user_id = $1 WHERE id = $2', [user.id, invite.id]);
    res.status(201).json({ ok: true, username: user.username, phone: user.twilio_phone_number });
  } catch (err) {
    // Hand the link back so they can retry with a different username.
    if (invite) {
      try {
        await pool.query('UPDATE user_invites SET used_at = NULL WHERE id = $1', [invite.id]);
      } catch (e) { console.error('could not release invite:', e); }
    }
    if (err.code === '23505' || /duplicate key/i.test(err.message || '')) {
      return res.status(409).json({ error: 'That username is already taken. Pick another one.' });
    }
    console.error('invite signup failed:', err);
    res.status(err.status || 500).json({ error: err.message || 'Could not finish setting up the account.' });
  }
});

module.exports = router;
