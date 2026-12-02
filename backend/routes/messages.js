const express = require('express');
const router = express.Router();
const multer = require('multer');
const pool = require('../db/pool');
const { generateForMessage } = require('../lib/mmsMedia');
const { requireAuth } = require('./auth');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 16 * 1024 * 1024 } });

// Twilio's <Play> only handles MP3, WAV, AIFF, GSM and u-law. Anything else
// uploads fine but fails silently when someone actually calls, so reject early.
const PLAYABLE_AUDIO = [
  'audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/wave', 'audio/x-wav',
  'audio/vnd.wave', 'audio/aiff', 'audio/x-aiff', 'audio/x-aifc',
  'audio/gsm', 'audio/x-gsm', 'audio/basic', 'audio/ulaw',
];

function rejectUnplayableAudio(req, res, next) {
  if (!req.file) return next();
  const type = (req.file.mimetype || '').toLowerCase();
  const name = (req.file.originalname || '').toLowerCase();
  if (PLAYABLE_AUDIO.includes(type)) return next();
  // Some browsers report a generic type, so fall back to the extension.
  if (/\.(mp3|wav|wave|aif|aiff|aifc|gsm|ulaw|au)$/.test(name)) return next();
  return res.status(400).json({
    error: `That file type won't play on phone calls. Please upload an MP3 or WAV file.`,
  });
}

function scopeParam(req) {
  return req.userId;
}

router.get('/', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, title, type, text_content, audio_url, audio_mime_type,
              (audio_data IS NOT NULL) AS has_uploaded_audio,
              (image_data IS NOT NULL) AS has_image, created_at
              FROM messages WHERE ($1::int IS NULL OR user_id = $1)
         AND is_variant = FALSE AND is_reply IS NOT TRUE
       ORDER BY created_at DESC`,
      [scopeParam(req)]
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch messages' });
  }
});

router.post('/', requireAuth, async (req, res) => {
  const { title, type, text_content, audio_url } = req.body;
  if (!type) return res.status(400).json({ error: 'type is required' });
  try {
    const { rows } = await pool.query(
      `INSERT INTO messages (title, type, text_content, audio_url, user_id)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, title, type, text_content, audio_url,
                 (audio_data IS NOT NULL) AS has_uploaded_audio,
                 (image_data IS NOT NULL) AS has_image, created_at`,
      [title || null, type, text_content || null, audio_url || null, req.userId]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to create message' });
  }
});

router.get('/replies', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT m.id, m.text_content, m.from_phone_number, m.created_at, m.read_at, m.reply_contact_id,
              COALESCE(NULLIF(TRIM(CONCAT_WS(' ', c.first_name, c.last_name)), ''), c.name) AS contact_name
       FROM messages m
       LEFT JOIN contacts c ON c.id = m.reply_contact_id
       WHERE m.is_reply = TRUE AND ($1::int IS NULL OR m.user_id = $1)
       ORDER BY m.created_at DESC`,
      [scopeParam(req)]
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch replies' });
  }
});

router.get('/replies/unread-count', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT COUNT(*) FROM messages WHERE is_reply = TRUE AND read_at IS NULL AND ($1::int IS NULL OR user_id = $1)`,
      [scopeParam(req)]
    );
    res.json({ count: parseInt(rows[0].count, 10) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch unread count' });
  }
});

router.get('/conversation/:contactId', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT 'in' AS direction, id, text_content AS text, created_at
       FROM messages
       WHERE is_reply = TRUE AND reply_contact_id = $1 AND ($2::int IS NULL OR user_id = $2)
       UNION ALL
       SELECT 'out' AS direction, s.id, m.text_content AS text, COALESCE(s.sent_at, s.created_at) AS created_at
       FROM sends s
       JOIN messages m ON m.id = s.message_id
       WHERE s.contact_id = $1 AND ($2::int IS NULL OR s.user_id = $2)
         AND m.type IN ('sms', 'voice_note') AND m.text_content IS NOT NULL AND m.text_content != ''
       ORDER BY created_at ASC`,
      [req.params.contactId, scopeParam(req)]
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch conversation' });
  }
});

router.post('/:id/reply', requireAuth, async (req, res) => {
  const { body } = req.body;
  if (!body || !body.trim()) return res.status(400).json({ error: 'body is required' });
  try {
    const { rows } = await pool.query(
      `SELECT reply_contact_id FROM messages WHERE id = $1 AND is_reply = TRUE AND ($2::int IS NULL OR user_id = $2)`,
      [req.params.id, scopeParam(req)]
    );
    if (!rows.length || !rows[0].reply_contact_id) {
      return res.status(400).json({ error: 'No linked contact to reply to' });
    }
    const { createSendBatch } = require('./sends');
    const message = await pool.query(
      `INSERT INTO messages (title, type, text_content, user_id) VALUES ('Reply', 'sms', $1, $2) RETURNING id`,
      [body.trim(), req.userId]
    );
    const result = await createSendBatch({
      message_id: message.rows[0].id,
      recipients: [{ contact_id: rows[0].reply_contact_id, methods: ['sms'] }],
      userId: req.userId,
      isConversationReply: true,
    });
    res.status(201).json(result);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message || 'Failed to send reply' });
  }
});

router.put('/:id/mark-read', requireAuth, async (req, res) => {
  try {
    await pool.query(
      `UPDATE messages SET read_at = NOW() WHERE id = $1 AND is_reply = TRUE AND ($2::int IS NULL OR user_id = $2)`,
      [req.params.id, scopeParam(req)]
    );
    res.status(204).end();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to mark as read' });
  }
});

router.post('/upload', requireAuth, upload.single('audio'), rejectUnplayableAudio, async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No audio file was uploaded' });
  const title = req.body.title || req.file.originalname;
  try {
    const { rows } = await pool.query(
      `INSERT INTO messages (title, type, audio_data, audio_mime_type, user_id)
       VALUES ($1, 'voice_note', $2, $3, $4)
       RETURNING id, title, type, text_content, audio_url,
                 (audio_data IS NOT NULL) AS has_uploaded_audio,
                 (image_data IS NOT NULL) AS has_image, created_at`,
      [title, req.file.buffer, req.file.mimetype, req.userId]
    );
    res.status(201).json(rows[0]);
    // Build the picture-message copy in the background: the upload has
    // already been answered, and a failure here must not lose the audio.
    generateForMessage(rows[0].id).catch(() => {});
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to save uploaded audio' });
  }
});

router.post('/upload-image', requireAuth, upload.single('image'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No image file was uploaded' });
  const title = req.body.title || req.file.originalname;
  try {
    const { rows } = await pool.query(
      `INSERT INTO messages (title, type, image_data, image_mime_type, user_id)
       VALUES ($1, 'image', $2, $3, $4)
       RETURNING id, title, type, text_content, audio_url,
                 (audio_data IS NOT NULL) AS has_uploaded_audio,
                 (image_data IS NOT NULL) AS has_image, created_at`,
      [title, req.file.buffer, req.file.mimetype, req.userId]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to save uploaded image' });
  }
});

// Creates a new message that reuses another message's audio/image data,
// but with its own separate caption — used when sending a saved recording
// with a one-off caption, without altering the original saved recording.
router.post('/:id/clone-with-caption', requireAuth, async (req, res) => {
  const { text_content, title } = req.body;
  try {
    const { rows } = await pool.query(
            `INSERT INTO messages (title, type, text_content, audio_data, audio_mime_type, image_data, image_mime_type, audio_url, user_id, is_variant)
       SELECT $1, type, $2, audio_data, audio_mime_type, image_data, image_mime_type, audio_url, $3, TRUE
       FROM messages WHERE id = $4 AND ($5::int IS NULL OR user_id = $5)
       RETURNING id, title, type, text_content, audio_url,
                 (audio_data IS NOT NULL) AS has_uploaded_audio,
                 (image_data IS NOT NULL) AS has_image, created_at`,
      [title || null, text_content || null, req.userId, req.params.id, scopeParam(req)]
    );
    if (!rows.length) return res.status(404).json({ error: 'Source message not found' });
    res.status(201).json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to clone message' });
  }
});

router.put('/:id', requireAuth, async (req, res) => {
  const { title, text_content } = req.body;
  try {
    const { rows } = await pool.query(
      `UPDATE messages SET title = COALESCE($1, title), text_content = COALESCE($2, text_content)
       WHERE id = $3 AND ($4::int IS NULL OR user_id = $4)
       RETURNING id, title, type, text_content, audio_url,
                 (audio_data IS NOT NULL) AS has_uploaded_audio,
                 (image_data IS NOT NULL) AS has_image, created_at`,
      [title, text_content, req.params.id, scopeParam(req)]
    );
    if (!rows.length) return res.status(404).json({ error: 'Message not found' });
    res.json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to update message' });
  }
});

router.put('/:id/audio', requireAuth, upload.single('audio'), rejectUnplayableAudio, async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No audio file was uploaded' });
  try {
    const { rows } = await pool.query(
      `UPDATE messages SET audio_data = $1, audio_mime_type = $2, audio_url = NULL
       WHERE id = $3 AND ($4::int IS NULL OR user_id = $4)
       RETURNING id, title, type, text_content, audio_url,
                 (audio_data IS NOT NULL) AS has_uploaded_audio,
                 (image_data IS NOT NULL) AS has_image, created_at`,
      [req.file.buffer, req.file.mimetype, req.params.id, scopeParam(req)]
    );
    if (!rows.length) return res.status(404).json({ error: 'Message not found' });
    res.json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to save trimmed audio' });
  }
});

router.get('/:id/audio', async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT audio_data, audio_mime_type, audio_url FROM messages WHERE id = $1', [req.params.id]
    );
    if (!rows.length) return res.status(404).end();
    const msg = rows[0];
    if (msg.audio_data) {
      res.set('Content-Type', msg.audio_mime_type || 'audio/mpeg');
      return res.send(msg.audio_data);
    }
    if (msg.audio_url) {
      const sid = (process.env.TWILIO_ACCOUNT_SID || '').trim();
      const token = (process.env.TWILIO_AUTH_TOKEN || '').trim();
      if (!sid || !token) return res.status(500).json({ error: 'Server is missing Twilio credentials' });
      const auth = Buffer.from(`${sid}:${token}`).toString('base64');
      const twilioRes = await fetch(msg.audio_url, { headers: { Authorization: `Basic ${auth}` } });
      if (!twilioRes.ok) {
        const body = await twilioRes.text().catch(() => '');
        return res.status(502).json({ error: 'Could not fetch recording from Twilio', twilioStatus: twilioRes.status, twilioBody: body.slice(0, 300) });
      }
      res.set('Content-Type', twilioRes.headers.get('content-type') || 'audio/mpeg');
      const buffer = Buffer.from(await twilioRes.arrayBuffer());
      return res.send(buffer);
    }
    res.status(404).end();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load audio' });
  }
});

// The first few seconds only, so a caller can tell recordings apart without
// sitting through the whole thing. Twilio records 8 kHz mono MP3 at roughly
// 4 KB a second, so cutting by byte count lands close enough to five seconds.
const PREVIEW_BYTES = 5 * 4000;

// The compressed copy that goes out over MMS, built when the recording
// is saved. Twilio and Telnyx fetch this URL directly, so it stays
// public like the other media routes.
router.get('/:id/mms', async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT mms_media, mms_media_mime FROM messages WHERE id = $1', [req.params.id]
    );
    if (!rows.length || !rows[0].mms_media) return res.status(404).end();
    res.set('Content-Type', rows[0].mms_media_mime || 'audio/mpeg');
    return res.send(rows[0].mms_media);
  } catch (err) {
    console.error('mms media fetch failed:', err);
    res.status(500).end();
  }
});

router.get('/:id/audio/preview', async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT audio_data, audio_mime_type, audio_url FROM messages WHERE id = $1', [req.params.id]
    );
    if (!rows.length) return res.status(404).end();
    const msg = rows[0];
    if (msg.audio_data) {
      res.set('Content-Type', msg.audio_mime_type || 'audio/mpeg');
      return res.send(msg.audio_data.subarray(0, PREVIEW_BYTES));
    }
    if (msg.audio_url) {
      const sid = (process.env.TWILIO_ACCOUNT_SID || '').trim();
      const token = (process.env.TWILIO_AUTH_TOKEN || '').trim();
      if (!sid || !token) return res.status(500).json({ error: 'Server is missing Twilio credentials' });
      const auth = Buffer.from(`${sid}:${token}`).toString('base64');
      const twilioRes = await fetch(msg.audio_url, {
        headers: { Authorization: `Basic ${auth}`, Range: `bytes=0-${PREVIEW_BYTES - 1}` },
      });
      if (!twilioRes.ok && twilioRes.status !== 206) return res.status(502).end();
      res.set('Content-Type', twilioRes.headers.get('content-type') || 'audio/mpeg');
      const buffer = Buffer.from(await twilioRes.arrayBuffer());
      return res.send(buffer.subarray(0, PREVIEW_BYTES));
    }
    res.status(404).end();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load the preview' });
  }
});

router.get('/:id/image', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT image_data, image_mime_type FROM messages WHERE id = $1', [req.params.id]);
    if (!rows.length || !rows[0].image_data) return res.status(404).end();
    res.set('Content-Type', rows[0].image_mime_type || 'image/jpeg');
    res.send(rows[0].image_data);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load image' });
  }
});

router.delete('/:id', requireAuth, async (req, res) => {
  try {
    await pool.query('DELETE FROM messages WHERE id = $1 AND ($2::int IS NULL OR user_id = $2)', [req.params.id, scopeParam(req)]);
    res.status(204).end();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to delete message' });
  }
});

router.post('/bulk-delete', requireAuth, async (req, res) => {
  const { ids } = req.body;
  if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: 'ids array is required' });
  try {
    const { rowCount } = await pool.query(
      'DELETE FROM messages WHERE id = ANY($1::int[]) AND ($2::int IS NULL OR user_id = $2)',
      [ids, scopeParam(req)]
    );
    res.json({ deleted: rowCount });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to delete messages' });
  }
});

module.exports = router;
