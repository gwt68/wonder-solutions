const express = require('express');
const router = express.Router();
const twilio = require('twilio');
const pool = require('../db/pool');

function twilioClient() {
  const sid = (process.env.TWILIO_ACCOUNT_SID || '').trim();
  const token = (process.env.TWILIO_AUTH_TOKEN || '').trim();
  return twilio(sid, token);
}

const SMS_TERMINAL_STATUSES = ['delivered', 'undelivered', 'failed'];

/**
 * Twilio's status callback frequently arrives with an ErrorCode and no
 * ErrorMessage, which used to leave the literal string "see Twilio error
 * code" in front of the user. These are the codes this account actually
 * sees; anything else falls back to whatever Twilio sent, then to the
 * bare code.
 */
const TWILIO_ERRORS = {
  '21610': 'Recipient replied STOP and is unsubscribed',
  '21612': 'This number cannot be reached from the sending number',
  '21614': 'Not a valid mobile number',
  '30001': 'Queue overflow - the message waited too long and was dropped',
  '30002': 'Account suspended',
  '30003': 'Handset unreachable - phone off or out of coverage',
  '30004': 'Message blocked by the carrier',
  '30005': 'Unknown number - this handset does not exist',
  '30006': 'Landline or a number that cannot receive texts',
  '30007': 'Carrier filtered the message as spam',
  '30008': 'Unknown error at the carrier',
  '30010': 'Message price exceeded the account maximum',
  '30022': 'Daily message limit reached for this number',
  '30032': 'Toll-free number is not verified',
  '30034': 'Number is not registered for A2P 10DLC'
};

function errorText(code, message) {
  if (!code) return null;
  const known = TWILIO_ERRORS[String(code)];
  if (known) return `${code}: ${known}`;
  if (message) return `${code}: ${message}`;
  return `${code}: delivery failed`;
}
const CALL_TERMINAL_STATUSES = ['completed', 'busy', 'no-answer', 'canceled', 'failed'];

// Twilio posts here as an SMS/MMS moves through queued -> sent -> delivered/undelivered/failed.
// Not behind requireAuth — Twilio can't send our login token.
router.post('/sms-status', async (req, res) => {
  const { MessageSid, MessageStatus, ErrorCode, ErrorMessage } = req.body;
  try {
    if (MessageSid) {
      await pool.query(
        `UPDATE sends SET delivery_status = $1,
                error_message = COALESCE($2, error_message)
          WHERE twilio_sid = $3`,
        [MessageStatus, errorText(ErrorCode, ErrorMessage), MessageSid]
      );

      // 30005 is a number that does not exist, 30006 a landline, 21610 someone
      // ever work, so the contact is flagged and skipped on future sends.
      if (ErrorCode === '30005' || ErrorCode === '30006' || ErrorCode === '21610') {
        await pool.query(
          `UPDATE contacts SET undeliverable_code = $1, undeliverable_at = NOW()
             WHERE id = (SELECT contact_id FROM sends WHERE twilio_sid = $2)`,
          [String(ErrorCode), MessageSid]
        ).catch((e) => console.error('could not flag contact:', e.message));
      }

      if (SMS_TERMINAL_STATUSES.includes(MessageStatus)) {
        try {
          const msg = await twilioClient().messages(MessageSid).fetch();
          if (msg.price != null) {
            await pool.query(
              `UPDATE sends SET cost = $1, cost_unit = $2 WHERE twilio_sid = $3`,
              [Math.abs(parseFloat(msg.price)), msg.priceUnit || 'USD', MessageSid]
            );
            console.log(`Price recorded for message ${MessageSid}: ${msg.price} ${msg.priceUnit}`);
          } else {
            console.log(`Price not yet available for message ${MessageSid} (status: ${MessageStatus})`);
          }
        } catch (priceErr) {
          console.error('Could not fetch message price:', priceErr.message);
        }
      }
    }
  } catch (err) {
    console.error('sms-status webhook error:', err);
  }
  res.status(200).end();
});

// Twilio posts here as a call moves through ringing -> answered/no-answer -> completed,
// including call duration and (if machine detection is on) whether a person or
// voicemail/answering machine picked up.
router.post('/call-status', async (req, res) => {
  const { CallSid, CallStatus, CallDuration, AnsweredBy } = req.body;
  try {
    if (CallSid) {
      await pool.query(
        `UPDATE sends SET
           delivery_status = $1,
           call_duration = COALESCE($2::int, call_duration),
           answered_by = COALESCE($3, answered_by)
         WHERE twilio_sid = $4`,
        [CallStatus, CallDuration || null, AnsweredBy || null, CallSid]
      );

      if (CALL_TERMINAL_STATUSES.includes(CallStatus)) {
        try {
          const call = await twilioClient().calls(CallSid).fetch();
          if (call.price != null) {
            await pool.query(
              `UPDATE sends SET cost = $1, cost_unit = $2 WHERE twilio_sid = $3`,
              [Math.abs(parseFloat(call.price)), call.priceUnit || 'USD', CallSid]
            );
            console.log(`Price recorded for call ${CallSid}: ${call.price} ${call.priceUnit}`);
          } else {
            console.log(`Price not yet available for call ${CallSid} (status: ${CallStatus})`);
          }
        } catch (priceErr) {
          console.error('Could not fetch call price:', priceErr.message);
        }
      }
    }
  } catch (err) {
    console.error('call-status webhook error:', err);
  }
  res.status(200).end();
});

// Called on an interval from server.js — catches up on cost for any recent
// sends where Twilio hadn't finalized pricing yet at the time of the original webhook.
async function retryMissingCosts() {
  try {
    const { rows } = await pool.query(
      `SELECT id, twilio_sid, method, status, created_at FROM sends
       WHERE cost IS NULL AND twilio_sid IS NOT NULL AND status = 'sent'
         AND created_at > NOW() - INTERVAL '24 hours'
       ORDER BY created_at ASC
       LIMIT 50`
    );
    console.log(`retryMissingCosts (price check): found ${rows.length} send(s) still missing price`);
    if (!rows.length) return;

    const client = twilioClient();
    for (const row of rows) {
      try {
        const resource = row.method === 'call' ? await client.calls(row.twilio_sid).fetch() : await client.messages(row.twilio_sid).fetch();
        if (resource.price != null) {
          await pool.query(
            `UPDATE sends SET cost = $1, cost_unit = $2 WHERE id = $3`,
            [Math.abs(parseFloat(resource.price)), resource.priceUnit || 'USD', row.id]
          );
          console.log(`Price recorded on retry for send ${row.id}: ${resource.price} ${resource.priceUnit}`);
        } else {
          console.log(`Price still not available for send ${row.id} (method: ${row.method}, sent: ${row.created_at})`);
        }
      } catch (err) {
        console.error(`Retry price fetch failed for send ${row.id} (method: ${row.method}, twilio_sid: ${row.twilio_sid}):`, err.message);
      }
    }
  } catch (err) {
    console.error('retryMissingCosts error:', err);
  }
}

module.exports = { router, retryMissingCosts };
