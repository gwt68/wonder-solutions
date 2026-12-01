const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const twilio = require('twilio');
const pool = require('../db/pool');
const { requireAuth, requireAdmin, requirePerm } = require('./auth');
const crypto = require('crypto');
const { createUserWithNumber } = require('../lib/provisionUser');

router.use(requireAuth, requirePerm('can_manage_users'));

const PERM_FLAGS = [
  'can_send', 'can_send_mms', 'can_send_voice', 'can_use_group_chat',
  'can_view_all_history', 'can_view_called_in', 'can_retry_failed',
  'can_call_in', 'can_use_conferences', 'can_manage_users', 'can_view_costs',
];

function twilioClient() {
  return twilio((process.env.TWILIO_ACCOUNT_SID || '').trim(), (process.env.TWILIO_AUTH_TOKEN || '').trim());
}

router.get('/', async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT u.id, u.username, u.name, u.phone, u.email, u.twilio_phone_number, u.is_admin, u.created_at,
             COALESCE(s.total_cost, 0) AS total_cost,
             u.can_send, u.can_send_mms, u.can_send_voice, u.can_use_group_chat,
             u.can_view_all_history, u.can_view_called_in, u.can_retry_failed,
             u.can_call_in, u.can_use_conferences, u.can_manage_users, u.can_view_costs,
             u.call_in_pin
      FROM users u
      LEFT JOIN (
        SELECT user_id, SUM(cost) AS total_cost FROM sends WHERE cost IS NOT NULL GROUP BY user_id
      ) s ON s.user_id = u.id
      ORDER BY u.created_at ASC
    `);
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch users' });
  }
});

router.post('/', async (req, res) => {
  const { username, password, name, phone, email, area_code } = req.body;
  if (!username || username.trim().length < 2) return res.status(400).json({ error: 'Username must be at least 2 characters' });
  if (!password || password.length < 4) return res.status(400).json({ error: 'Password must be at least 4 characters' });

  try {
    const user = await createUserWithNumber({ username, password, name, phone, email, area_code });
    res.status(201).json(user);
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'That username is already taken' });
    console.error(err);
    res.status(err.status || 500).json({ error: err.message || 'Failed to create user' });
  }
});

// A one-time link that lets someone set up their own login. The number is
// bought when they finish, not when the link is made, so an unused invite
// costs nothing.
router.post('/invite', async (req, res) => {
  const { name, area_code } = req.body;
  if (!/^\d{3}$/.test(String(area_code || ''))) {
    return res.status(400).json({ error: 'A three digit area code is required' });
  }
  try {
    const token = crypto.randomBytes(24).toString('hex');
    const { rows } = await pool.query(
      `INSERT INTO user_invites (token, name, area_code, created_by, expires_at)
       VALUES ($1, $2, $3, $4, NOW() + INTERVAL '7 days')
       RETURNING token, expires_at`,
      [token, name || null, String(area_code), req.userId]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not create the invite' });
  }
});

// Cost report. Admin only - ordinary users must never see spend.
// Outgoing broadcasts are priced on `sends`; inbound calls and conference
// legs are priced on `call_ins`, so the two are unioned into one list.
const COST_ITEMS = `
  WITH items AS (
    SELECT s.user_id,
           CASE s.method
             WHEN 'sms' THEN 'text'
             WHEN 'call' THEN 'call'
             WHEN 'voice_note' THEN 'mms'
             ELSE COALESCE(s.method, 'other')
           END AS kind,
           ABS(s.cost) AS cost,
           COALESCE(s.sent_at, s.created_at) AS at
      FROM sends s
     WHERE s.status = 'sent'
    UNION ALL
    SELECT ci.user_id,
           CASE WHEN ci.conference_id IS NOT NULL THEN 'conference' ELSE 'called_in' END AS kind,
           ABS(ci.cost) AS cost,
           ci.started_at AS at
      FROM call_ins ci
  )
`;

const COST_WHERE = `
   WHERE ($1::int IS NULL OR items.user_id = $1)
     AND ($2::timestamptz IS NULL OR items.at >= $2)
     AND ($3::timestamptz IS NULL OR items.at <= $3)
`;

router.get('/costs', async (req, res) => {
  if (!req.isAdmin) return res.status(403).json({ error: 'Admins only' });
  const { from, to, user_id } = req.query;
  const scope = user_id && user_id !== 'all' ? parseInt(user_id, 10) : null;
  const params = [Number.isNaN(scope) ? null : scope, from || null, to || null];

  try {
    const [byType, byUser] = await Promise.all([
      pool.query(
        `${COST_ITEMS}
         SELECT items.kind,
                COUNT(*)::int AS count,
                COALESCE(SUM(items.cost), 0) AS cost,
                COUNT(*) FILTER (WHERE items.cost IS NULL)::int AS pending
           FROM items ${COST_WHERE}
          GROUP BY items.kind
          ORDER BY COALESCE(SUM(items.cost), 0) DESC`,
        params
      ),
      pool.query(
        `${COST_ITEMS}
         SELECT items.user_id,
                u.username,
                COUNT(*)::int AS count,
                COALESCE(SUM(items.cost), 0) AS cost,
                COUNT(*) FILTER (WHERE items.cost IS NULL)::int AS pending
           FROM items LEFT JOIN users u ON u.id = items.user_id
           ${COST_WHERE}
          GROUP BY items.user_id, u.username
          ORDER BY COALESCE(SUM(items.cost), 0) DESC`,
        params
      ),
    ]);

    const total = byType.rows.reduce((sum, r) => sum + parseFloat(r.cost || 0), 0);
    const pending = byType.rows.reduce((sum, r) => sum + (r.pending || 0), 0);
    res.json({ byType: byType.rows, byUser: byUser.rows, total, pending });
  } catch (err) {
    console.error('cost report error:', err);
    res.status(500).json({ error: 'Failed to work out the costs' });
  }
});

// The individual broadcasts and calls behind a figure in the cost report.
// Sends are rolled up per broadcast; each inbound call stands on its own.
router.get('/costs/detail', async (req, res) => {
  if (!req.isAdmin) return res.status(403).json({ error: 'Admins only' });
  const { from, to, user_id, kind } = req.query;
  const scoped = user_id && user_id !== 'all' ? parseInt(user_id, 10) : null;
  const params = [
    Number.isNaN(scoped) ? null : scoped,
    from || null,
    to || null,
    kind && kind !== 'all' ? kind : null,
  ];

  const started = Date.now();
  console.log('cost detail: asked for', JSON.stringify({ user_id: params[0], kind: params[3], from: params[1], to: params[2] }));
  try {
    const { rows } = await pool.query(
      `WITH send_items AS (
         SELECT COALESCE(s.batch_id::text, 'legacy-' || s.id::text) AS ref,
                s.user_id,
                CASE s.method
                  WHEN 'sms' THEN 'text'
                  WHEN 'call' THEN 'call'
                  WHEN 'voice_note' THEN 'mms'
                  ELSE COALESCE(s.method, 'other')
                END AS kind,
                ABS(s.cost) AS cost,
                COALESCE(s.sent_at, s.created_at) AS at,
                m.title AS label
           FROM sends s JOIN messages m ON m.id = s.message_id
          WHERE s.status = 'sent'
       ),
       call_items AS (
         SELECT 'callin-' || ci.id::text AS ref,
                ci.user_id,
                CASE WHEN ci.conference_id IS NOT NULL THEN 'conference' ELSE 'called_in' END AS kind,
                ABS(ci.cost) AS cost,
                ci.started_at AS at,
                ci.from_phone_number AS label
           FROM call_ins ci
       ),
       items AS (SELECT * FROM send_items UNION ALL SELECT * FROM call_items)
       SELECT items.ref,
              items.kind,
              MIN(items.label) AS label,
              MIN(items.user_id) AS user_id,
              MIN(u.username) AS username,
              COUNT(*)::int AS count,
              COALESCE(SUM(items.cost), 0) AS cost,
              COUNT(*) FILTER (WHERE items.cost IS NULL)::int AS pending,
              MAX(items.at) AS at
         FROM items LEFT JOIN users u ON u.id = items.user_id
        WHERE ($1::int IS NULL OR items.user_id = $1)
          AND ($2::timestamptz IS NULL OR items.at >= $2)
          AND ($3::timestamptz IS NULL OR items.at <= $3)
          AND ($4::text IS NULL OR items.kind = $4)
        GROUP BY items.ref, items.kind
        ORDER BY MAX(items.at) DESC
        LIMIT 300`,
      params
    );
    console.log(`cost detail: ${rows.length} row(s) in ${Date.now() - started}ms`);
    res.json(rows);
  } catch (err) {
    console.error('cost detail error after', Date.now() - started, 'ms:', err);
    res.status(500).json({ error: 'Failed to load the breakdown' });
  }
});

router.put('/:id', async (req, res) => {
  const { username, password, name, phone, email } = req.body;
  if (!username || username.trim().length < 2) return res.status(400).json({ error: 'Username must be at least 2 characters' });
  if (password && password.length < 4) return res.status(400).json({ error: 'Password must be at least 4 characters' });

  try {
    let query, params;
    if (password) {
      const hash = await bcrypt.hash(password, 10);
      query = `UPDATE users SET username = $1, name = $2, phone = $3, email = $4, password_hash = $5 WHERE id = $6
                RETURNING id, username, name, phone, email, twilio_phone_number, is_admin, created_at`;
      params = [username.trim(), name || null, phone || null, email || null, hash, req.params.id];
    } else {
      query = `UPDATE users SET username = $1, name = $2, phone = $3, email = $4 WHERE id = $5
                RETURNING id, username, name, phone, email, twilio_phone_number, is_admin, created_at`;
      params = [username.trim(), name || null, phone || null, email || null, req.params.id];
    }
    const { rows } = await pool.query(query, params);
    if (!rows.length) return res.status(404).json({ error: 'User not found' });
    res.json(rows[0]);
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'That username is already taken' });
    console.error(err);
    res.status(500).json({ error: 'Failed to update user' });
  }
});

router.post('/:id/reassign-number', async (req, res) => {
  const { area_code } = req.body;
  if (!area_code) return res.status(400).json({ error: 'area_code is required' });
  try {
    const client = twilioClient();
    const available = await client.availablePhoneNumbers('US').local.list({ areaCode: area_code, limit: 1 });
    if (!available.length) return res.status(400).json({ error: 'No numbers available for that area code' });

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
        console.error('Could not add reassigned number to Messaging Service:', msgErr.message);
      }
    }

    const { rows } = await pool.query(
      `UPDATE users SET twilio_phone_number = $1, twilio_phone_sid = $2 WHERE id = $3
       RETURNING id, username, twilio_phone_number`,
      [purchased.phoneNumber, purchased.sid, req.params.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'User not found' });
    res.json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message || 'Failed to reassign number' });
  }
});

router.post('/:id/clear-pin', async (req, res) => {
  try {
    const { rows } = await pool.query(
      'UPDATE users SET call_in_pin = NULL WHERE id = $1 RETURNING id, call_in_pin', [req.params.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'User not found' });
    res.json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to clear PIN' });
  }
});

router.patch('/:id/permissions', async (req, res) => {
  const updates = [];
  const params = [];
  let n = 1;
  for (const flag of PERM_FLAGS) {
    if (typeof req.body[flag] === 'boolean') {
      updates.push(`${flag} = $${n++}`);
      params.push(req.body[flag]);
    }
  }
  if (!updates.length) return res.status(400).json({ error: 'No permission fields given' });
  params.push(req.params.id);
  try {
    const { rows } = await pool.query(
      `UPDATE users SET ${updates.join(', ')} WHERE id = $${n} RETURNING id, ${PERM_FLAGS.join(', ')}`,
      params
    );
    if (!rows.length) return res.status(404).json({ error: 'User not found' });
    res.json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to update permissions' });
  }
});

router.delete('/:id', async (req, res) => {
  try {
    const { rows: remaining } = await pool.query('SELECT COUNT(*) FROM users');
    if (parseInt(remaining[0].count, 10) <= 1) {
      return res.status(400).json({ error: "Can't delete the last remaining user account" });
    }
    const { rows } = await pool.query('SELECT twilio_phone_sid FROM users WHERE id = $1', [req.params.id]);
    if (rows[0]?.twilio_phone_sid) {
      try {
        await twilioClient().incomingPhoneNumbers(rows[0].twilio_phone_sid).remove();
      } catch (twilioErr) {
        console.error('Failed to release Twilio number (continuing with user deletion):', twilioErr.message);
      }
    }
    await pool.query('DELETE FROM users WHERE id = $1', [req.params.id]);
    res.status(204).end();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to delete user' });
  }
});

module.exports = router;
