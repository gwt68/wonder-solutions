const express = require('express');
const router = express.Router();
const twilio = require('twilio');
const { DateTime } = require('luxon');
const pool = require('../db/pool');
const { generateForMessage, toMp3 } = require('../lib/mmsMedia');
const { createSendBatch } = require('./sends');
const { handleGroupPost, lookupGroupNumber } = require('./groupChat');

const VoiceResponse = twilio.twiml.VoiceResponse;
const BASE_URL = process.env.BASE_URL;

const SAY_OPTS = { voice: 'Polly.Stephen-Generative' };

// Applies the configured voice to every say() on this node. Argument order
// matters: twilio-node expects say(attributes, message) — passing the string
// first silently drops the attributes. No prosody override; the generative
// voice sets its own pacing.
function livelyVoice(node) {
  const originalSay = node.say.bind(node);
  node.say = (text, opts = {}) => originalSay({ ...SAY_OPTS, ...opts }, text);
  return node;
}

const KEY_LETTERS = {
  '2': ['A', 'B', 'C'], '3': ['D', 'E', 'F'], '4': ['G', 'H', 'I'],
  '5': ['J', 'K', 'L'], '6': ['M', 'N', 'O'], '7': ['P', 'Q', 'R', 'S'],
  '8': ['T', 'U', 'V'], '9': ['W', 'X', 'Y', 'Z'],
};

async function getUserByCalledNumber(calledNumber) {
  const { rows } = await pool.query('SELECT * FROM users WHERE twilio_phone_number = $1', [calledNumber]);
  return rows[0] || null;
}

async function getSession(callSid) {
  const { rows } = await pool.query('SELECT * FROM call_sessions WHERE call_sid = $1', [callSid]);
  return rows[0] || null;
}

async function updateSession(callSid, step, dataPatch = {}, attempts = null) {
  const { rows } = await pool.query(
    `UPDATE call_sessions
     SET step = $1, data = data || $2::jsonb, attempts = COALESCE($3, 0), updated_at = NOW()
     WHERE call_sid = $4
     RETURNING *`,
    [step, JSON.stringify(dataPatch), attempts, callSid]
  );
  return rows[0];
}

async function clearSession(callSid) {
  await pool.query('DELETE FROM call_sessions WHERE call_sid = $1', [callSid]);
}

async function getPin(userId) {
  const { rows } = await pool.query('SELECT call_in_pin FROM users WHERE id = $1', [userId]);
  return rows[0]?.call_in_pin || null;
}

const MAX_PIN_ATTEMPTS = 5;
const LOCKOUT_MINUTES = 15;

async function getTrustedPhone(userId, phone) {
  const { rows } = await pool.query(
    'SELECT * FROM trusted_phones WHERE user_id = $1 AND phone_number = $2',
    [userId, phone]
  );
  return rows[0] || null;
}

// Bumps the failure count and, on the threshold, stamps a lockout window.
async function registerFailedPin(userId, phone) {
  const { rows } = await pool.query(
    `UPDATE trusted_phones
        SET failed_attempts = failed_attempts + 1,
            locked_until = CASE WHEN failed_attempts + 1 >= $3
                                THEN NOW() + ($4 || ' minutes')::interval
                                ELSE locked_until END
      WHERE user_id = $1 AND phone_number = $2
      RETURNING failed_attempts, locked_until`,
    [userId, phone, MAX_PIN_ATTEMPTS, String(LOCKOUT_MINUTES)]
  );
  return rows[0] || null;
}

async function clearFailedPin(userId, phone) {
  await pool.query(
    'UPDATE trusted_phones SET failed_attempts = 0, locked_until = NULL WHERE user_id = $1 AND phone_number = $2',
    [userId, phone]
  );
}

// Fire-and-forget SMS to the account owner's personal phone.
async function notifyOwner(userId, body) {
  try {
    const { rows } = await pool.query('SELECT phone, twilio_phone_number FROM users WHERE id = $1', [userId]);
    const to = rows[0]?.phone;
    const from = rows[0]?.twilio_phone_number;
    if (!to || !from) return;
    const client = twilio((process.env.TWILIO_ACCOUNT_SID || '').trim(), (process.env.TWILIO_AUTH_TOKEN || '').trim());
    await client.messages.create({ to, from, body });
  } catch (err) {
    console.error('notifyOwner failed:', err.message);
  }
}

// Which menu "go back" returns to from each step.
const PARENT_STEP = {
  settings_menu: 'main_menu',
  saved_entry: 'broadcast_source',
  broadcast_message_by_id: 'saved_entry',
  broadcast_message_confirm: 'saved_entry',
  broadcast_message_select: 'saved_entry',
  broadcast_message_delete_confirm: 'saved_entry',
  trusted_menu: 'settings_menu',
  trusted_add_entry: 'trusted_menu',
  trusted_add_confirm: 'trusted_menu',
  trusted_remove_pick: 'trusted_menu',
  trusted_remove_confirm: 'trusted_menu',
  prefix_setting: 'settings_menu',
  pin_change_entry: 'settings_menu',
  pin_change_confirm: 'settings_menu',
  contacts_menu: 'main_menu',
  contact_phone_entry: 'contacts_menu',
  contact_phone_confirm: 'contacts_menu',
  contact_method_select: 'contacts_menu',
  contact_group_offer: 'contacts_menu',
  contact_group_list: 'contacts_menu',
  contact_lookup: 'contacts_menu',
  contact_lookup_action: 'contacts_menu',
  contact_lookup_method: 'contacts_menu',
  contact_lookup_group: 'contacts_menu',
  group_members_pick: 'contacts_menu',
  history_menu: 'main_menu',
  history_batch: 'history_menu',
  history_scheduled: 'history_menu',
  broadcast_source: 'main_menu',
  broadcast_message_select: 'broadcast_source',
  broadcast_target_select: 'broadcast_source',
  broadcast_contact_phone_entry: 'broadcast_target_select',
  broadcast_group_pick: 'broadcast_target_select',
  broadcast_method_select: 'broadcast_target_select',
  broadcast_when_select: 'broadcast_method_select',
  schedule_day: 'broadcast_when_select',
  schedule_date: 'schedule_day',
  schedule_time: 'schedule_day',
  schedule_ampm: 'schedule_day',
  schedule_confirm: 'schedule_day',
};

// Steps where the caller shouldn't be offered navigation — mid-authentication.
// The listening menu handles its own star and 0: the shared repeat
// re-prompts with the default finish key, which would quietly stop pound
// working as 'next' for the rest of the call.
const NO_NAV_STEPS = new Set(['pin_setup', 'pin_setup_confirm', 'pin_entry', 'pin_gate',
  'broadcast_message_select', 'broadcast_message_delete_confirm']);

// Re-renders whichever menu a step belongs to, so an action never dumps the
// caller back at the top by surprise.
async function showMenu(step, twiml, callSid, userId) {
  await updateSession(callSid, step);
  if (step === 'settings_menu') settingsMenu(twiml);
  else if (step === 'trusted_menu') trustedMenu(twiml);
  else if (step === 'contacts_menu') contactsMenu(twiml);
  else if (step === 'history_menu') historyMenu(twiml);
  else if (step === 'broadcast_source') broadcastSourcePrompt(twiml);
  else if (step === 'broadcast_target_select') broadcastTargetPrompt(twiml);
  else if (step === 'broadcast_method_select') broadcastMethodPrompt(twiml);
  else if (step === 'broadcast_when_select') broadcastWhenPrompt(twiml);
  else if (step === 'schedule_day') scheduleDayPrompt(twiml);
  else if (step === 'saved_entry') {
    const { rows } = await pool.query(
      'SELECT COUNT(*) AS total FROM messages WHERE user_id = $1 AND is_variant = FALSE', [userId]
    );
    savedEntryPrompt(twiml, parseInt(rows[0].total, 10));
  }
  else mainMenu(twiml);
}

// Pulls the spoken text back out of the generated TwiML so "repeat" can say
// it again without every prompt needing to register itself.
function extractSpoken(xml) {
  const parts = [...xml.matchAll(/<Say[^>]*>([\s\S]*?)<\/Say>/g)].map((m) => m[1]);
  return parts.join(' ').replace(/<[^>]+>/g, '').trim().slice(0, 900);
}

function gatherDigits(twiml, action, prompt, opts = {}) {
  const gather = livelyVoice(twiml.gather({
    numDigits: opts.numDigits, finishOnKey: opts.finishOnKey ?? '#',
    action, method: 'POST', timeout: opts.timeout ?? 8,
  }));
  const nav = opts.noNav ? '' : ' To go back, press star.';
  gather.say(`${prompt}${nav}`, SAY_OPTS);
  twiml.redirect(action.replace('/handle', '/repeat'));
  return twiml;
}

// Gathers digits with no spoken prompt, optionally playing an audio clip
// that the caller can interrupt at any moment by pressing digits.
function silentPinGather(twiml, playUrl) {
  const gather = twiml.gather({
    finishOnKey: '#',
    action: `${BASE_URL}/voice/handle`,
    method: 'POST',
    timeout: 30,
  });
  if (playUrl) gather.play(playUrl);
  else livelyVoice(gather).say('If you have a conference code, enter it now, followed by the pound sign.', SAY_OPTS);
  twiml.redirect(`${BASE_URL}/voice/repeat`);
  return twiml;
}

function pinSetupPrompt(twiml, lead) {
  const opener = lead
    || "Hi, and welcome to Wonder Solutions. Since this is your first time calling in, let's set up a PIN. You'll use it every time from now on.";
  gatherDigits(twiml, `${BASE_URL}/voice/handle`,
    `${opener} Choose a PIN, anywhere from four to eight digits, then press pound.`,
    { finishOnKey: '#', noNav: true });
}

function pinConfirmPrompt(twiml) {
  gatherDigits(twiml, `${BASE_URL}/voice/handle`,
    'Got it. Now enter the same PIN again to confirm, then press pound.',
    { finishOnKey: '#', noNav: true });
}

function pinEntryPrompt(twiml, retry = false) {
  const text = retry
    ? "That didn't match. Give it another try. Enter your PIN, then press pound."
        : 'Hi, and welcome to Wonder Solutions. Please enter your PIN, then press pound.';
  gatherDigits(twiml, `${BASE_URL}/voice/handle`, text, { finishOnKey: '#', noNav: true });
}

function say(twiml, text) {
  twiml.say(text, SAY_OPTS);
  return twiml;
}

async function getMatchingContactId(userId, callerNumber) {
  const { rows } = await pool.query(
    `SELECT id FROM contacts WHERE user_id = $2 AND regexp_replace(phone_number, '\\D', '', 'g') LIKE '%' || right(regexp_replace($1, '\\D', '', 'g'), 10)`,
    [callerNumber, userId]
  );
  return rows[0]?.id || null;
}

// Looks up the caller's own contact record and returns the audio URL for
// their most recent phone-based send, if any. Returns null if there's
// nothing on file for this caller.
async function getLastMessageAudioForCaller(userId, callerNumber) {
  const { rows: contactRows } = await pool.query(
    `SELECT id FROM contacts WHERE user_id = $2 AND regexp_replace(phone_number, '\\D', '', 'g') LIKE '%' || right(regexp_replace($1, '\\D', '', 'g'), 10)`,
    [callerNumber, userId]
  );
  if (!contactRows.length) return null;

  const { rows } = await pool.query(
    `SELECT m.id, m.audio_url, (m.audio_data IS NOT NULL) AS has_uploaded_audio
     FROM sends s JOIN messages m ON m.id = s.message_id
     WHERE s.contact_id = $1 AND s.method IN ('call', 'voice_note')
     ORDER BY s.sent_at DESC LIMIT 1`,
    [contactRows[0].id]
  );

  if (!rows.length || (!rows[0].audio_url && !rows[0].has_uploaded_audio)) return null;
  return { messageId: rows[0].id, url: `${BASE_URL}/api/messages/${rows[0].id}/audio` };
}

router.post('/incoming', async (req, res) => {
  const callSid = req.body.CallSid;
  const calledNumber = req.body.To;
  const callerNumber = req.body.From;
  const user = await getUserByCalledNumber(calledNumber);

  const twiml = livelyVoice(new VoiceResponse());

  if (!user) {
    say(twiml, 'This number is not configured. Goodbye.');
    twiml.hangup();
    return res.type('text/xml').send(twiml.toString());
  }

  await clearSession(callSid);

  const { rows: trustedRows } = await pool.query(
    'SELECT 1 FROM trusted_phones WHERE phone_number = $1 AND user_id = $2', [callerNumber, user.id]
  );
  let isTrusted = trustedRows.length > 0;
  if (isTrusted) {
    const { rows: ciPerm } = await pool.query(
      'SELECT is_admin, can_call_in FROM users WHERE id = $1', [user.id]
    );
    if (!ciPerm[0]?.is_admin && ciPerm[0]?.can_call_in !== true) isTrusted = false;
  }

  const matchedContactId = await getMatchingContactId(user.id, callerNumber);

  if (isTrusted) {
    const trustedRow = await getTrustedPhone(user.id, callerNumber);
    if (trustedRow?.locked_until && new Date(trustedRow.locked_until) > new Date()) {
      say(twiml, "This number is locked for a few more minutes after too many wrong PINs. Try again shortly.");
      twiml.hangup();
      return res.type('text/xml').send(twiml.toString());
    }

    await pool.query(
      `INSERT INTO call_ins (user_id, call_sid, from_phone_number, contact_id, is_trusted)
       VALUES ($1, $2, $3, $4, TRUE)`,
      [user.id, callSid, callerNumber, matchedContactId]
    );

    const existingPin = await getPin(user.id);
    await pool.query(
      `INSERT INTO call_sessions (call_sid, step, attempts, data, user_id) VALUES ($1, $2, 0, '{}', $3)`,
      [callSid, existingPin ? 'pin_entry' : 'pin_setup', user.id]
    );

    if (existingPin) pinEntryPrompt(twiml);
    else pinSetupPrompt(twiml);
    return res.type('text/xml').send(twiml.toString());
  }

  const lastAudio = await getLastMessageAudioForCaller(user.id, callerNumber);

  await pool.query(
    `INSERT INTO call_ins (user_id, call_sid, from_phone_number, contact_id, is_trusted, played_message_id)
     VALUES ($1, $2, $3, $4, FALSE, $5)`,
    [user.id, callSid, callerNumber, matchedContactId, lastAudio ? lastAudio.messageId : null]
  );

  await pool.query(
    `INSERT INTO call_sessions (call_sid, step, attempts, data, user_id) VALUES ($1, 'pin_gate', 0, '{}', $2)`,
    [callSid, user.id]
  );

  silentPinGather(twiml, lastAudio ? lastAudio.url : null);

  res.type('text/xml').send(twiml.toString());
});

router.post('/handle', async (req, res) => {
  const callSid = req.body.CallSid;
  const digits = req.body.Digits;
  const recordingUrl = req.body.RecordingUrl ? `${req.body.RecordingUrl}.mp3` : null;
  const session = await getSession(callSid);
  const twiml = livelyVoice(new VoiceResponse());

  if (!session) {
    say(twiml, 'Your session has expired. Goodbye.');
    twiml.hangup();
    return res.type('text/xml').send(twiml.toString());
  }
  const userId = session.user_id;

  if (!NO_NAV_STEPS.has(session.step)) {
    // Star steps back one level, the way most hotlines work. 9 is left
    // alone so list menus can use it for the previous item, and pressing
    // star repeatedly is how you reach the main menu.
    if (digits === '*') {
      const parent = PARENT_STEP[session.step] || 'main_menu';
      await showMenu(parent, twiml, callSid, userId);
      return res.type('text/xml').send(twiml.toString());
    }
    if (digits === '0' && session.data.last_prompt) {
      gatherDigits(twiml, `${BASE_URL}/voice/handle`, session.data.last_prompt, { noNav: true });
      return res.type('text/xml').send(twiml.toString());
    }
  }

  switch (session.step) {
    case 'pin_gate': {
      if (!digits) {
        silentPinGather(twiml, null);
        break;
      }
      // Admin now requires a trusted caller ID as well as the PIN, so entering
      // a PIN here no longer opens the menu — only conference codes are checked.
      const codeRow = await findConferenceCode(userId, digits);
      if (codeRow) {
        const conf = await getOrCreateConference(userId, codeRow);

        // Only let people in if they are in the allowed group, when one is set.
        if (conf.whitelistGroupId) {
          const { rows: allowed } = await pool.query(
            `SELECT 1 FROM contacts c JOIN contact_groups cg ON cg.contact_id = c.id
              WHERE c.user_id = $1 AND cg.group_id = $2
                AND right(regexp_replace(c.phone_number, '\\D', '', 'g'), 10)
                  = right(regexp_replace($3, '\\D', '', 'g'), 10)`,
            [userId, conf.whitelistGroupId, req.body.From]
          );
          if (!allowed.length) {
            say(twiml, 'This conference is not open to this number. Goodbye.');
            twiml.hangup();
            break;
          }
        }

        await pool.query(
          `UPDATE call_ins SET interrupted_with = 'conference_code', reached = 'conference', conference_id = $2, hold_started_at = NOW() WHERE call_sid = $1`,
          [callSid, conf.conferenceId]
        );

        if (conf.announceNames) {
          await updateSession(callSid, 'conference_name_record', { pending_conference_id: conf.conferenceId });
          say(twiml, 'Say your name after the beep, then press pound.');
          twiml.record({ action: `${BASE_URL}/voice/handle`, method: 'POST', finishOnKey: '#', maxLength: 6, playBeep: true, trim: 'trim-silence' });
          break;
        }

        const muted = await shouldArriveMuted(userId, conf, req.body.From);
        joinConference(twiml, conf.conferenceId, { isHost: false, startMode: conf.startMode, record: conf.record, muted });
        break;
      }
      silentPinGather(twiml, null);
      break;
    }

case 'pin_setup': {
      if (!digits) { pinSetupPrompt(twiml); break; }
      if (!/^\d{4,8}$/.test(digits)) {
        pinSetupPrompt(twiml, 'That needs to be between four and eight digits.');
        break;
      }
      await updateSession(callSid, 'pin_setup_confirm', { pending_pin: digits });
      pinConfirmPrompt(twiml);
      break;
    }

    case 'pin_setup_confirm': {
      if (!digits) { pinConfirmPrompt(twiml); break; }
      if (digits === session.data.pending_pin) {
        await pool.query('UPDATE users SET call_in_pin = $1 WHERE id = $2', [digits, userId]);
        await pool.query(`UPDATE call_ins SET reached = 'admin_menu' WHERE call_sid = $1`, [callSid]);
        await updateSession(callSid, 'main_menu');
        say(twiml, "Perfect, your PIN is set. Let's get started.");
        mainMenu(twiml);
      } else {
        await updateSession(callSid, 'pin_setup');
        pinSetupPrompt(twiml, "Those didn't match. No problem, let's start over.");
      }
      break;
    }

    case 'pin_entry': {
      const fromNumber = req.body.From;
      if (!digits) { pinEntryPrompt(twiml); break; }
      const correctPin = await getPin(userId);
      if (correctPin && digits === correctPin) {
        await clearFailedPin(userId, fromNumber);
        await pool.query(`UPDATE call_ins SET reached = 'admin_menu' WHERE call_sid = $1`, [callSid]);
        await updateSession(callSid, 'main_menu');
        mainMenu(twiml);
        break;
      }
      const state = await registerFailedPin(userId, fromNumber);
      if (state?.locked_until && new Date(state.locked_until) > new Date()) {
        say(twiml, "That's five tries now, so I'll lock things up for a bit. Give it fifteen minutes and try again. Goodbye.");
        twiml.hangup();
        notifyOwner(userId, `${state.failed_attempts} failed PIN attempts from ${fromNumber}. Admin access is locked for ${LOCKOUT_MINUTES} minutes.`);
      } else {
        pinEntryPrompt(twiml, true);
      }
      break;
    }

    case 'conference_host_pick': {
      const picked = await findConferenceCode(userId, digits);
      if (!picked) {
        gatherDigits(twiml, `${BASE_URL}/voice/handle`,
          'That code was not found. Enter the conference code, then press pound.', {});
        break;
      }
      await hostStartForCode(callSid, twiml, userId, picked);
      break;
    }

    case 'conference_name_record': {
      const cid = session.data.pending_conference_id;
      const conf = await getConferenceById(cid);
      if (recordingUrl) {
        // Play the name into the room, if the conference is already going.
        pool.query('SELECT twilio_conference_sid FROM conferences WHERE id = $1', [cid])
          .then(({ rows }) => {
            if (!rows[0]?.twilio_conference_sid) return;
            return confTwilioClient().conferences(rows[0].twilio_conference_sid)
              .update({ announceUrl: recordingUrl, announceMethod: 'GET' });
          })
          .catch((e) => console.error('could not announce name:', e.message));
      }
      const muted = await shouldArriveMuted(userId, conf, req.body.From);
      joinConference(twiml, cid, { isHost: false, startMode: conf?.startMode || 'admin', record: conf?.record !== false, muted });
      break;
    }

    case 'conference_created_join': {
      const record = digits === '1';
      await startHostLeg(callSid, twiml, {
        conferenceId: session.data.pending_conference_id,
        startMode: session.data.pending_conference_start_mode || 'admin',
      }, record);
      break;
    }

    case 'main_menu': {
      if (digits === '1') { await startBroadcastCategorySelect(callSid, twiml); }
      else if (digits === '2') { await startReview(callSid, twiml, userId); }
      else if (digits === '3') { await updateSession(callSid, 'contacts_menu'); contactsMenu(twiml); }
      else if (digits === '4') { await updateSession(callSid, 'history_menu'); historyMenu(twiml); }
      else if (digits === '5') { await updateSession(callSid, 'settings_menu'); settingsMenu(twiml); }
      else if (digits === '8') {
        const { rows: confPerm } = await pool.query(
          'SELECT is_admin, can_use_conferences FROM users WHERE id = $1', [userId]
        );
        if (!confPerm[0]?.is_admin && confPerm[0]?.can_use_conferences !== true) {
          say(twiml, 'Conferences are not available on this account.');
          mainMenu(twiml);
        } else {
          await startConferenceCreate(callSid, twiml, userId);
        }
      }
      else { mainMenu(twiml, true); }
      break;
    }

case 'contacts_menu': {
      if (digits === '1') { await updateSession(callSid, 'contact_phone_entry'); contactPhoneEntry(twiml); }
      else if (digits === '2') { await updateSession(callSid, 'contact_lookup'); lookupPrompt(twiml); }
      else if (digits === '3') {
        const groups = await announceGroups(twiml, userId);
        if (groups.length) {
          await updateSession(callSid, 'group_members_pick', { group_page: groups });
          gatherDigits(twiml, `${BASE_URL}/voice/handle`, "To hear who's in one, press its number.", { numDigits: 1 });
        } else {
          await updateSession(callSid, 'main_menu');
          mainMenu(twiml);
        }
      }
      else if (digits === '4') { await updateSession(callSid, 'contact_group_new_record'); newGroupRecordPrompt(twiml); }
      else { contactsMenu(twiml, true); }
      break;
    }

    case 'group_members_pick': {
      const groups = session.data.group_page || [];
      const g = groups[parseInt(digits, 10) - 1];
      if (!g) { await updateSession(callSid, 'main_menu'); mainMenu(twiml); break; }
      const { rows } = await pool.query(
        `SELECT c.name, c.first_name, c.last_name FROM contact_groups cg
           JOIN contacts c ON c.id = cg.contact_id
          WHERE cg.group_id = $1 ORDER BY c.first_name, c.name LIMIT 10`,
        [g.id]
      );
      const total = parseInt(g.members, 10);
      const names = rows.map((r) => [r.first_name, r.last_name].filter(Boolean).join(' ') || r.name || 'Unnamed').join('. ');
      say(twiml, `${g.name} — ${total} contact${total === 1 ? '' : 's'}. ${names}.` +
        (total > 10 ? ` And ${total - 10} more.` : ''));
      await updateSession(callSid, 'main_menu');
      say(twiml, "That's everyone.");
      mainMenu(twiml);
      break;
    }

    case 'contact_lookup': {
      if (!digits || digits.length < 10) { lookupPrompt(twiml, true); break; }
      const { rows } = await pool.query(
        `SELECT * FROM contacts WHERE user_id = $2
           AND regexp_replace(phone_number, '\\D', '', 'g') LIKE '%' || right(regexp_replace($1, '\\D', '', 'g'), 10)`,
        [digits, userId]
      );
      if (!rows.length) { lookupPrompt(twiml, true); break; }
      await describeContact(twiml, rows[0], userId);
      await updateSession(callSid, 'contact_lookup_action', { lookup_contact_id: rows[0].id });
      gatherDigits(twiml, `${BASE_URL}/voice/handle`,
        'To change how they get messages, press 1. To change their group, press 2.', { numDigits: 1 });
      break;
    }

    case 'contact_lookup_action': {
      if (digits === '1') {
        await updateSession(callSid, 'contact_lookup_method');
        methodSelect(twiml);
      } else if (digits === '2') {
        const groups = await pool.query('SELECT id, name FROM groups WHERE user_id = $1 ORDER BY id', [userId]);
        if (!groups.rows.length) { say(twiml, "You haven't got any groups yet."); await updateSession(callSid, 'main_menu'); mainMenu(twiml); break; }
        await updateSession(callSid, 'contact_lookup_group', { group_page: groups.rows });
        broadcastGroupList(twiml, groups.rows);
      } else {
        await updateSession(callSid, 'main_menu');
        mainMenu(twiml);
      }
      break;
    }

    case 'contact_lookup_method': {
      const methodMap = { '1': 'sms', '2': 'call', '3': 'voice_note' };
      const m = methodMap[digits];
      if (!m) { methodSelect(twiml, true); break; }
      await pool.query('UPDATE contacts SET preferred_method = $1, methods = ARRAY[$1::text] WHERE id = $2 AND user_id = $3',
        [m, session.data.lookup_contact_id, userId]);
      say(twiml, 'Updated.');
      await updateSession(callSid, 'main_menu');
      mainMenu(twiml);
      break;
    }

    case 'contact_lookup_group': {
      const groups = session.data.group_page || [];
      const g = groups[parseInt(digits, 10) - 1];
      if (!g) { broadcastGroupList(twiml, groups, true); break; }
      await pool.query(
        `INSERT INTO contact_groups (contact_id, group_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [session.data.lookup_contact_id, g.id]
      );
      say(twiml, `Added to ${g.name}.`);
      await updateSession(callSid, 'main_menu');
      mainMenu(twiml);
      break;
    }

case 'history_menu': {
      if (digits === '1') {
        const b = await announceBatch(twiml, userId, 0);
        if (b) {
          await updateSession(callSid, 'history_batch', { batch_index: 0 });
          gatherDigits(twiml, `${BASE_URL}/voice/handle`,
            'To hear the message, press 1. To hear which ones failed, press 2. For the one before it, press 3.', { numDigits: 1 });
        } else {
          await updateSession(callSid, 'main_menu');
          mainMenu(twiml);
        }
      } else if (digits === '2') {
        const { current } = await announceScheduled(twiml, userId, 0);
        if (current) {
          await updateSession(callSid, 'history_scheduled', { sched_index: 0, sched_batch_id: current.batch_id });
          gatherDigits(twiml, `${BASE_URL}/voice/handle`,
            'To change the time, press 1. To cancel it, press 2. For the next one, press 3.', { numDigits: 1 });
        } else {
          await updateSession(callSid, 'main_menu');
          mainMenu(twiml);
        }
      } else if (digits === '3') {
        const { rows } = await pool.query(
          `SELECT COUNT(DISTINCT batch_id) AS broadcasts, COUNT(*) AS total,
                  COUNT(*) FILTER (WHERE status = 'failed') AS failed
             FROM sends WHERE user_id = $1 AND sent_at::date = CURRENT_DATE`,
          [userId]
        );
        const r = rows[0];
        say(twiml, `Today you've sent ${r.broadcasts} broadcast${r.broadcasts === '1' ? '' : 's'} — ` +
          `${r.total} message${r.total === '1' ? '' : 's'} out, ${r.failed} didn't go through.`);
        await updateSession(callSid, 'main_menu');
        mainMenu(twiml);
      } else {
        historyMenu(twiml, true);
      }
      break;
    }

    case 'history_batch': {
      const idx = session.data.batch_index || 0;
      if (digits === '1') {
        const batches = await recentBatches(userId);
        const b = batches[idx];
        if (b?.message_id) {
          twiml.play(`${BASE_URL}/api/messages/${b.message_id}/audio`);
        } else {
          say(twiml, "There's no recording on that one.");
        }
        gatherDigits(twiml, `${BASE_URL}/voice/handle`,
          'To hear which ones failed, press 2. For the one before it, press 3.', { numDigits: 1 });
      } else if (digits === '2') {
        const batches = await recentBatches(userId);
        const b = batches[idx];
        const { rows } = await pool.query(
          `SELECT c.name, c.first_name, c.last_name, s.error_message, s.delivery_status
             FROM sends s LEFT JOIN contacts c ON c.id = s.contact_id
            WHERE s.batch_id = $1 AND s.status = 'failed' LIMIT 10`,
          [b.batch_id]
        );
        if (!rows.length) say(twiml, 'None of them failed.');
        else {
          const list = rows.map((r) => {
            const who = [r.first_name, r.last_name].filter(Boolean).join(' ') || r.name || 'A contact';
            return `${who} — ${r.delivery_status || r.error_message || 'no answer'}.`;
          }).join(' ');
          say(twiml, `${rows.length} didn't go through. ${list}`);
        }
        gatherDigits(twiml, `${BASE_URL}/voice/handle`, 'For the one before it, press 2.', { numDigits: 1 });
      } else if (digits === '3') {
        const next = idx + 1;
        const b = await announceBatch(twiml, userId, next);
        if (b) {
          await updateSession(callSid, 'history_batch', { batch_index: next });
          gatherDigits(twiml, `${BASE_URL}/voice/handle`,
            'To hear the message, press 1. To hear which ones failed, press 2. For the one before it, press 3.', { numDigits: 1 });
        } else {
          await updateSession(callSid, 'main_menu');
          mainMenu(twiml);
        }
      } else {
        await updateSession(callSid, 'main_menu');
        mainMenu(twiml);
      }
      break;
    }

    case 'history_scheduled': {
      const idx = session.data.sched_index || 0;
      if (digits === '1') {
        await updateSession(callSid, 'schedule_day', { editing_batch_id: session.data.sched_batch_id });
        scheduleDayPrompt(twiml);
      } else if (digits === '2') {
        await pool.query(
          `UPDATE sends SET status = 'canceled' WHERE batch_id = $1 AND status = 'scheduled'`,
          [session.data.sched_batch_id]
        );
        say(twiml, "Done, that one won't go out.");
        await updateSession(callSid, 'main_menu');
        mainMenu(twiml);
      } else if (digits === '3') {
        const next = idx + 1;
        const { current } = await announceScheduled(twiml, userId, next);
        if (current) {
          await updateSession(callSid, 'history_scheduled', { sched_index: next, sched_batch_id: current.batch_id });
          gatherDigits(twiml, `${BASE_URL}/voice/handle`,
            'To change the time, press 1. To cancel it, press 2. For the next one, press 3.', { numDigits: 1 });
        } else {
          await updateSession(callSid, 'main_menu');
          mainMenu(twiml);
        }
      } else {
        await updateSession(callSid, 'main_menu');
        mainMenu(twiml);
      }
      break;
    }

    case 'settings_menu': {
      if (digits === '1') { await updateSession(callSid, 'pin_change_entry'); pinChangeEntry(twiml); }
      else if (digits === '2') { await updateSession(callSid, 'trusted_menu'); trustedMenu(twiml); }
      else if (digits === '3') { await startPrefixSetting(callSid, twiml, userId); }
      else if (digits === '4') { await announceStatus(twiml, userId); }
      else { settingsMenu(twiml, true); }
      break;
    }

    case 'prefix_setting': {
      const modeMap = { '1': 'always', '2': 'never', '3': 'ask' };
      const mode = modeMap[digits];
      if (mode) {
        await pool.query('UPDATE users SET group_prefix_mode = $1 WHERE id = $2', [mode, userId]);
        await updateSession(callSid, 'main_menu');
        say(twiml, 'Got it.');
        mainMenu(twiml);
      } else {
        await startPrefixSetting(callSid, twiml, userId);
      }
      break;
    }

    case 'trusted_menu': {
      if (digits === '1') { await announceTrusted(twiml, userId); trustedMenu(twiml); }
      else if (digits === '2') { await updateSession(callSid, 'trusted_add_entry'); trustedAddPrompt(twiml); }
      else if (digits === '3') { await startTrustedRemove(callSid, twiml, userId, req.body.From); }
      else { trustedMenu(twiml, true); }
      break;
    }

    case 'trusted_add_entry': {
      if (digits && digits.length >= 10) {
        await updateSession(callSid, 'trusted_add_confirm', { pending_trusted: digits });
        gatherDigits(twiml, `${BASE_URL}/voice/handle`,
          `That's ${spokenDigits(digits)}. Press 1 to add it, 2 to enter it again.`, { numDigits: 1 });
      } else {
        trustedAddPrompt(twiml, true);
      }
      break;
    }

    case 'trusted_add_confirm': {
      if (digits === '1') {
        const num = session.data.pending_trusted;
        const formatted = num.length === 10 ? `+1${num}` : (num.startsWith('+') ? num : `+${num}`);
        await pool.query(
          `INSERT INTO trusted_phones (user_id, phone_number, label) VALUES ($1, $2, 'Added by phone')
           ON CONFLICT (user_id, phone_number) DO NOTHING`,
          [userId, formatted]
        );
        notifyOwner(userId, `${formatted} was just added as a trusted number. Wasn't you? Remove it from Settings.`);
        await updateSession(callSid, 'trusted_menu');
        say(twiml, "Added. I've texted you a heads-up too.");
        trustedMenu(twiml);
      } else {
        await updateSession(callSid, 'trusted_add_entry');
        trustedAddPrompt(twiml);
      }
      break;
    }

    case 'trusted_remove_pick': {
      const list = session.data.removable || [];
      const idx = parseInt(digits, 10) - 1;
      const target = list[idx];
      if (!target) { await startTrustedRemove(callSid, twiml, userId, req.body.From); break; }
      await updateSession(callSid, 'trusted_remove_confirm', { pending_remove_id: target.id, pending_remove_num: target.phone_number });
      gatherDigits(twiml, `${BASE_URL}/voice/handle`,
        `Remove ${spokenDigits(target.phone_number)}? Press 1 to remove it.`, { numDigits: 1 });
      break;
    }

    case 'trusted_remove_confirm': {
      if (digits === '1') {
        await pool.query('DELETE FROM trusted_phones WHERE id = $1 AND user_id = $2', [session.data.pending_remove_id, userId]);
        say(twiml, 'Done.');
      } else {
        say(twiml, 'Left it alone.');
      }
      await updateSession(callSid, 'main_menu');
      mainMenu(twiml);
      break;
    }

    case 'pin_change_entry': {
      if (digits && /^\d{4,8}$/.test(digits)) {
        await updateSession(callSid, 'pin_change_confirm', { pending_new_pin: digits });
        confirmNewPin(twiml, digits);
      } else {
        pinChangeEntry(twiml, true);
      }
      break;
    }

    case 'pin_change_confirm': {
      if (digits === '1') {
        await pool.query('UPDATE users SET call_in_pin = $1 WHERE id = $2', [session.data.pending_new_pin, userId]);
        await updateSession(callSid, 'main_menu');
        say(twiml, 'Your PIN has been updated.');
        mainMenu(twiml);
      } else {
        await updateSession(callSid, 'pin_change_entry');
        pinChangeEntry(twiml);
      }
      break;
    }

    case 'record_prompt': {
      if (recordingUrl) {
        await updateSession(callSid, 'record_review', { pending_recording_url: recordingUrl });
        recordReviewPrompt(twiml);
      } else {
        recordPrompt(twiml);
      }
      break;
    }

    case 'record_review': {
      if (digits === '1') {
        const { rows } = await pool.query(
          `INSERT INTO messages (title, type, audio_url, user_id) VALUES ($1, 'voice_note', $2, $3) RETURNING id`,
          [`Recorded by phone`, session.data.pending_recording_url, userId]
        );
        // Prepare the picture-message copy while the caller carries on,
        // so it is ready by the time they pick who to send it to.
        generateForMessage(rows[0].id).catch(() => {});
        if (session.data.for_broadcast) {
          await updateSession(callSid, 'broadcast_target_select', {
            broadcast_message_id: rows[0].id,
            broadcast_message_title: `Message ${rows[0].id}`,
          });
          say(twiml, `Nice. Saved as message ${spokenDigits(rows[0].id)}.`);
          broadcastTargetPrompt(twiml);
        } else {

          await updateSession(callSid, 'record_saved', { last_message_id: rows[0].id, saved_message_id: rows[0].id });
          say(twiml, `Saved as message ${spokenDigits(rows[0].id)}.`);
          recordSavedPrompt(twiml, rows[0].id);
        }
      } else if (digits === '2') {
        twiml.play(session.data.pending_recording_url);
        recordReviewPrompt(twiml);
      } else if (digits === '3') {
        await updateSession(callSid, 'record_prompt');
        recordPrompt(twiml);
      } else if (digits === '4') {
        await updateSession(callSid, 'main_menu');
        say(twiml, 'Cancelled.');
        mainMenu(twiml);
      } else {
        recordReviewPrompt(twiml, true);
      }
      break;
    }

    case 'record_saved': {
      const savedId = session.data.saved_message_id;
      if (!savedId) { await updateSession(callSid, 'main_menu'); mainMenu(twiml); break; }
      if (digits === '1') {
        await updateSession(callSid, 'broadcast_target_select', {
          broadcast_message_id: savedId,
          broadcast_message_title: `Message ${savedId}`,
        });
        broadcastTargetPrompt(twiml);
      } else if (digits === '2') {
        twiml.play(`${BASE_URL}/api/messages/${savedId}/audio/preview`);
        recordSavedPrompt(twiml, savedId);
      } else if (digits === '3') {
        await updateSession(callSid, 'main_menu');
        mainMenu(twiml);
      } else {
        recordSavedPrompt(twiml, savedId, true);
      }
      break;
    }



    case 'review_list': {
      const ids = session.data.message_ids || [];
      let index = session.data.review_index || 0;

      if (digits === '0') { await updateSession(callSid, 'main_menu'); mainMenu(twiml); break; }
      if (digits === '2') {
        const currentId = ids[index];
        await pool.query('DELETE FROM messages WHERE id = $1 AND user_id = $2', [currentId, userId]);
      }
      index += 1;
      if (index >= ids.length) {
        say(twiml, 'No more messages.');
        await updateSession(callSid, 'main_menu');
        mainMenu(twiml);
      } else {
        await updateSession(callSid, 'review_list', { review_index: index });
        await playReviewMessage(twiml, ids[index], index, ids.length);
      }
      break;
    }

    case 'contact_phone_entry': {
      if (digits && digits.length >= 10) {
        await updateSession(callSid, 'contact_phone_confirm', { pending_phone: digits });
        confirmPhone(twiml, digits);
      } else {
        contactPhoneEntry(twiml, true);
      }
      break;
    }

    case 'contact_phone_confirm': {
      if (digits === '1') { await updateSession(callSid, 'contact_method_select'); methodSelect(twiml); }
      else { await updateSession(callSid, 'contact_phone_entry'); contactPhoneEntry(twiml); }
      break;
    }

    case 'contact_name_offer': {
      if (digits === '1') {
        await updateSession(callSid, 'contact_name_entry_key', { name_buffer: '', name_current_key: null, name_cycle_count: 0 });
        nameEntryPrompt(twiml);
      } else {
        await updateSession(callSid, 'contact_method_select');
        methodSelect(twiml);
      }
      break;
    }

    case 'contact_name_entry_key': {
      if (!digits) {
        const k = session.data.name_current_key;
        const currentLetter = k ? KEY_LETTERS[k][(session.data.name_cycle_count - 1) % KEY_LETTERS[k].length] : '';
        gatherSingleKey(twiml, `${BASE_URL}/voice/handle`,
          currentLetter
            ? `Current letter ${currentLetter}. Press another key, star to erase, 0 for space, or pound to finish.`
            : 'Press a key to continue, or pound to finish.');
        break;
      }
      const result = processNameDigit(session.data, digits);
      if (result.finished) {
        const finalName = result.data.name_buffer.trim();
        await updateSession(callSid, 'contact_method_select', { pending_name: finalName || null });
        twiml.say(finalName ? `Name saved as ${finalName.split('').join(' ')}.` : 'No name entered.', SAY_OPTS);
        methodSelect(twiml);
      } else {
        await updateSession(callSid, 'contact_name_entry_key', result.data);
        gatherSingleKey(twiml, `${BASE_URL}/voice/handle`, result.feedback || undefined);
      }
      break;
    }

    case 'contact_method_select': {
      const methodMap = { '1': 'sms', '2': 'call', '3': 'voice_note' };
      const method = methodMap[digits];
      if (method) { await updateSession(callSid, 'contact_group_offer', { pending_method: method }); groupOffer(twiml); }
      else { methodSelect(twiml, true); }
      break;
    }

    case 'contact_group_offer': {
      if (digits === '1') {
        const groups = await pool.query('SELECT id, name FROM groups WHERE user_id = $1 ORDER BY id', [userId]);
        await updateSession(callSid, 'contact_group_list', { group_page: groups.rows });
        groupList(twiml, groups.rows);
      } else {
        await saveContact(callSid, twiml, null, userId);
      }
      break;
    }

    case 'contact_group_list': {
      const groupRows = session.data.group_page || [];
      if (digits === '9') { await updateSession(callSid, 'contact_group_new_record'); newGroupRecordPrompt(twiml); }
      // Unreachable: 0 is the system-wide repeat key. This menu needs a
      // different key for skipping before it can be offered again.
      else if (digits === '0') { await saveContact(callSid, twiml, null, userId); }
      else {
        const idx = parseInt(digits, 10) - 1;
        const group = groupRows[idx];
        if (group) await saveContact(callSid, twiml, group.id, userId);
        else groupList(twiml, groupRows, true);
      }
      break;
    }

    case 'contact_group_new_record': {
      if (recordingUrl) {
        const { rows } = await pool.query(
          `INSERT INTO groups (name, source, audio_label_url, user_id) VALUES ($1, 'phone_placeholder', $2, $3) RETURNING id`,
          [`New group`, recordingUrl, userId]
        );
        await saveContact(callSid, twiml, rows[0].id, userId);
      } else {
        newGroupRecordPrompt(twiml);
      }
      break;
    }

    case 'contact_saved_next': {
      if (digits === '1') { await updateSession(callSid, 'contact_phone_entry'); contactPhoneEntry(twiml); }
      else { await updateSession(callSid, 'main_menu'); mainMenu(twiml); }
      break;
    }

    case 'broadcast_source': {
      if (digits === '1') {
        await updateSession(callSid, 'record_prompt', { for_broadcast: true });
        recordPrompt(twiml);
      } else if (digits === '2') {
        const { rows } = await pool.query(
                              `SELECT id, title, text_content, audio_url, (audio_data IS NOT NULL) AS has_audio
             FROM messages WHERE user_id = $1 AND is_variant = FALSE ORDER BY created_at DESC LIMIT 20`,
          [userId]
        );
                if (!rows.length) {
          say(twiml, "You haven't got any saved messages yet.");
          await updateSession(callSid, 'main_menu');
          mainMenu(twiml);
          break;
        }
        const { rows: countRows } = await pool.query(
          'SELECT COUNT(*) AS total FROM messages WHERE user_id = $1 AND is_variant = FALSE', [userId]
        );
        const totalSaved = parseInt(countRows[0].total, 10);
        await updateSession(callSid, 'saved_entry', {
          broadcast_messages: rows, browse_index: 0, total_saved: totalSaved,
        });
        savedEntryPrompt(twiml, totalSaved);
      } else {
        broadcastSourcePrompt(twiml, true);
      }
      break;
    }

    case 'saved_entry': {
      const saved = session.data.broadcast_messages || [];
      if (digits === '1') {
        await updateSession(callSid, 'broadcast_message_by_id');
        messageIdPrompt(twiml);
      } else if (digits === '2') {
        if (!saved.length) {
          say(twiml, "You haven't got any saved messages yet.");
          await updateSession(callSid, 'main_menu');
          mainMenu(twiml);
          break;
        }
        // Said once, not before every message.
        say(twiml, `Playing your saved messages, newest first. While a message is playing ` +
          `you can press 1 to use it, 2 to hear it again, pound for the next one, ` +
          `9 for the previous one, or 7 to delete it.`);
        await updateSession(callSid, 'broadcast_message_select', { browse_index: 0 });
        browsePlay(twiml, saved[0]);
      } else {
        savedEntryPrompt(twiml, session.data.total_saved || saved.length, true);
      }
      break;
    }

    case 'broadcast_message_select': {
      const messages = session.data.broadcast_messages || [];
      let i = session.data.browse_index || 0;
      const current = messages[i];

      // Nothing to act on - a stale index, or the list went away. Go back
      // rather than throwing mid-call.
      if (!current) {
        await showMenu('saved_entry', twiml, callSid, userId);
        break;
      }

      if (digits === '*') {
        await showMenu('saved_entry', twiml, callSid, userId);
      } else if (!digits) {
        // A timeout, not a wrong key. Re-offer the keys without replaying
        // a recording that may run for minutes.
        gatherDigits(twiml, `${BASE_URL}/voice/handle`,
          'Still there? Press 1 to use this message, 2 to hear it again, ' +
          'pound for the next one, 9 for the previous one, or 7 to delete it.',
          { numDigits: 1, finishOnKey: '', noNav: true });
      } else if (digits === '1') {
        await updateSession(callSid, 'broadcast_target_select', {
          broadcast_message_id: current.id,
          broadcast_message_title: current.title,
          broadcast_message_has_audio: !!(current.audio_url || current.has_audio),
        });
        broadcastTargetPrompt(twiml);
      } else if (digits === '2' || digits === '0') {
        browsePlay(twiml, current);
      } else if (digits === '#') {
        i = (i + 1) % messages.length;
        await updateSession(callSid, 'broadcast_message_select', { browse_index: i });
        browsePlay(twiml, messages[i]);
      } else if (digits === '9') {
        i = (i - 1 + messages.length) % messages.length;
        await updateSession(callSid, 'broadcast_message_select', { browse_index: i });
        browsePlay(twiml, messages[i]);
      } else if (digits === '7') {
        // One misdial should not destroy a recording, so ask once.
        await updateSession(callSid, 'broadcast_message_delete_confirm', { browse_index: i });
        deleteConfirmPrompt(twiml, current);
      } else {
        browsePlay(twiml, current, true);
      }
      break;
    }

    case 'broadcast_message_delete_confirm': {
      const messages = session.data.broadcast_messages || [];
      const i = session.data.browse_index || 0;
      const doomed = messages[i];

      if (digits === '7' && doomed) {
        try {
          await pool.query('DELETE FROM messages WHERE id = $1 AND user_id = $2', [doomed.id, userId]);
        } catch (err) {
          // A message that has been broadcast is referenced by its sends,
          // so the database may refuse to remove it.
          console.error(`could not delete message ${doomed.id}:`, err.message);
          say(twiml, "I couldn't delete that one, it's been sent out already. You can remove it from the website.");
          await updateSession(callSid, 'broadcast_message_select', { browse_index: i });
          browsePlay(twiml, doomed);
          break;
        }

        const left = messages.filter((m) => m.id !== doomed.id);
        say(twiml, `Message ${spokenDigits(doomed.id).split(' ').join(', ')} deleted.`);

        if (!left.length) {
          say(twiml, 'That was your last saved message.');
          await updateSession(callSid, 'main_menu');
          mainMenu(twiml);
          break;
        }
        const next = Math.min(i, left.length - 1);
        await updateSession(callSid, 'broadcast_message_select', {
          broadcast_messages: left, browse_index: next,
          total_saved: Math.max((session.data.total_saved || left.length) - 1, left.length),
        });
        browsePlay(twiml, left[next]);
      } else if (doomed) {
        say(twiml, 'Kept.');
        await updateSession(callSid, 'broadcast_message_select', { browse_index: i });
        browsePlay(twiml, doomed);
      } else {
        await showMenu('saved_entry', twiml, callSid, userId);
      }
      break;
    }

    case 'broadcast_message_by_id': {
      if (!digits) { messageIdPrompt(twiml, true); break; }
      const { rows } = await pool.query(
        `SELECT id, title, text_content, audio_url, (audio_data IS NOT NULL) AS has_audio
           FROM messages WHERE id = $1 AND user_id = $2`,
        [parseInt(digits, 10), userId]
      );
      if (!rows.length) { messageIdPrompt(twiml, true); break; }
      const m = rows[0];
      await updateSession(callSid, 'broadcast_message_confirm', { picked_message: m });
      gatherDigits(twiml, `${BASE_URL}/voice/handle`,
        `That's "${m.title || 'Untitled'}", ${(m.audio_url || m.has_audio) ? 'a recording' : 'a text'}. ` +
        `To hear a preview, press 1. To use it, press 2. To enter a different I D, press 3.`,
        { numDigits: 1 });
      break;
    }

    case 'broadcast_message_confirm': {
      const m = session.data.picked_message;
      if (digits === '1') {
        // The opening seconds are enough to recognise it; no need to sit
        // through a four minute recording to check you typed the right I D.
        if (m.audio_url || m.has_audio) twiml.play(`${BASE_URL}/api/messages/${m.id}/audio/preview`);
        else if (m.text_content) say(twiml, m.text_content);
        else say(twiml, "There's nothing saved on that one.");
        gatherDigits(twiml, `${BASE_URL}/voice/handle`,
          'To use it, press 2. To hear the preview again, press 1. To enter a different I D, press 3.',
          { numDigits: 1 });
      } else if (digits === '2') {
        await updateSession(callSid, 'broadcast_target_select', {
          broadcast_message_id: m.id,
          broadcast_message_title: m.title,
          broadcast_message_has_audio: !!(m.audio_url || m.has_audio),
        });
        broadcastTargetPrompt(twiml);
      } else if (digits === '3') {
        await updateSession(callSid, 'broadcast_message_by_id');
        messageIdPrompt(twiml);
      } else {
        gatherDigits(twiml, `${BASE_URL}/voice/handle`,
          'To hear it, press 1. To go with it, press 2. To enter a different I D, press 3.', { numDigits: 1 });
      }
      break;
    }

    case 'broadcast_target_select': {
      if (digits === '1') { await updateSession(callSid, 'broadcast_contact_phone_entry'); broadcastContactPhoneEntry(twiml); }
      else if (digits === '2') {
        const groups = await pool.query('SELECT id, name FROM groups WHERE user_id = $1 ORDER BY id', [userId]);
        if (!groups.rows.length) { say(twiml, "You haven't got any groups yet."); broadcastTargetPrompt(twiml); }
        else { await updateSession(callSid, 'broadcast_group_pick', { group_page: groups.rows }); broadcastGroupList(twiml, groups.rows); }
      } else if (digits === '3') {
        await updateSession(callSid, 'broadcast_method_select', { broadcast_target: 'all' });
        broadcastMethodPrompt(twiml);
      } else {
        broadcastTargetPrompt(twiml, true);
      }
      break;
    }

    case 'broadcast_contact_phone_entry': {
      if (digits && digits.length >= 10) {
        const { rows } = await pool.query(
          `SELECT id, name, first_name, last_name FROM contacts
            WHERE user_id = $2 AND regexp_replace(phone_number, '\\D', '', 'g') LIKE '%' || right(regexp_replace($1, '\\D', '', 'g'), 10)`,
          [digits, userId]
        );
        if (rows.length) {
          const who = [rows[0].first_name, rows[0].last_name].filter(Boolean).join(' ') || rows[0].name || 'that contact';
          await updateSession(callSid, 'broadcast_method_select', {
            broadcast_target: 'contact', broadcast_contact_id: rows[0].id, broadcast_contact_name: who,
          });
          say(twiml, `That's ${who}.`);
          broadcastMethodPrompt(twiml);
        } else {
          broadcastContactPhoneEntry(twiml, true);
        }
      } else {
        broadcastContactPhoneEntry(twiml, true);
      }
      break;
    }

        case 'broadcast_group_pick': {
      const groupRows = session.data.group_page || [];
      const picked = [];
            (digits || '').split('*').forEach((chunk) => {
        if (!chunk) return;
        const g = groupRows[parseInt(chunk, 10) - 1];
        if (g && !picked.some((p) => p.id === g.id)) picked.push(g);
      });
      if (!picked.length) { broadcastGroupList(twiml, groupRows, true); break; }

      await updateSession(callSid, 'broadcast_method_select', {
        broadcast_target: 'group',
        broadcast_groups: picked,
        broadcast_group_id: picked[0].id,
        broadcast_group_name: picked[0].name,
      });
      say(twiml, picked.length === 1
        ? `Got it, ${picked[0].name}.`
        : `Got it — ${picked.map((g) => g.name).join(', ')}.`);
      broadcastMethodPrompt(twiml);
      break;
    }

    case 'broadcast_method_select': {
      const methodMap = { '1': 'assigned', '2': 'call', '3': 'sms', '4': 'voice_note' };
      const method = methodMap[digits];
            if (!method) { broadcastMethodPrompt(twiml, true); break; }
      if (method === 'voice_note' && session.data.broadcast_message_has_audio === false) {
        say(twiml, "That one's a text, so it can't go out as a voice note. Try a text or a phone call.");
        broadcastMethodPrompt(twiml);
        break;
      }
      await updateSession(callSid, 'broadcast_when_select', { broadcast_method: method });
      broadcastWhenPrompt(twiml);
      break;
    }

    case 'broadcast_when_select': {
      if (digits === '1') {
        await updateSession(callSid, 'broadcast_prefix_gate', { broadcast_scheduled_at: null });
        await runPrefixGate(callSid, twiml, userId);
      } else if (digits === '2') {
        await updateSession(callSid, 'schedule_day');
        scheduleDayPrompt(twiml);
      } else {
        broadcastWhenPrompt(twiml, true);
      }
      break;
    }

    case 'schedule_day': {
      if (!['1', '2', '3'].includes(digits)) { scheduleDayPrompt(twiml, true); break; }
      if (digits === '3') {
        await updateSession(callSid, 'schedule_date', { sched_day: digits });
        scheduleDatePrompt(twiml);
      } else {
        await updateSession(callSid, 'schedule_time', { sched_day: digits });
        scheduleTimePrompt(twiml);
      }
      break;
    }

    case 'schedule_date': {
      if (!/^\d{4}$/.test(digits || '')) { scheduleDatePrompt(twiml, true); break; }
      await updateSession(callSid, 'schedule_time', { sched_date: digits });
      scheduleTimePrompt(twiml);
      break;
    }

    case 'schedule_time': {
      if (!/^\d{4}$/.test(digits || '')) { scheduleTimePrompt(twiml, true); break; }
      const hh = parseInt(digits.slice(0, 2), 10);
      const mm = parseInt(digits.slice(2, 4), 10);
      if (hh < 1 || hh > 12 || mm > 59) { scheduleTimePrompt(twiml, true); break; }
      await updateSession(callSid, 'schedule_ampm', { sched_time: digits });
      scheduleAmPmPrompt(twiml);
      break;
    }

    case 'schedule_ampm': {
      if (!['1', '2'].includes(digits)) { scheduleAmPmPrompt(twiml, true); break; }
      const zone = await getUserTimezone(userId);
      const dt = buildScheduledDate(session.data.sched_day, session.data.sched_date, session.data.sched_time, digits, zone);
      if (!dt) {
        await updateSession(callSid, 'schedule_day');
        say(twiml, "That date didn't work out. Let's try again.");
        scheduleDayPrompt(twiml);
        break;
      }
      if (dt < DateTime.now().setZone(zone)) {
        await updateSession(callSid, 'schedule_day');
        say(twiml, "That time's already passed. Let's pick another.");
        scheduleDayPrompt(twiml);
        break;
      }
            await updateSession(callSid, 'schedule_confirm', { sched_ampm: digits, broadcast_scheduled_at: dt.toUTC().toISO() });
      gatherDigits(twiml, `${BASE_URL}/voice/handle`,
        `So that's ${dt.toFormat('cccc, LLLL d, yyyy')}, at ${dt.toFormat('h:mm')} ${digits === '1' ? 'A M' : 'P M'}. ` +
        `Press 1 if that's right, or 2 to enter it again.`,
        { numDigits: 1 });
      break;
    }

    case 'schedule_confirm': {
      if (digits === '1' && session.data.editing_batch_id) {
        const zone = await getUserTimezone(userId);
        const when = DateTime.fromISO(session.data.broadcast_scheduled_at).setZone(zone);
        await pool.query(
          `UPDATE sends SET scheduled_at = $1 WHERE batch_id = $2 AND status = 'scheduled'`,
          [when.toJSDate(), session.data.editing_batch_id]
        );
        say(twiml, `Updated — that's now going out ${when.toFormat("cccc 'at' h:mm a")}.`);
        await updateSession(callSid, 'main_menu', { editing_batch_id: null });
        mainMenu(twiml);
      } else if (digits === '1') {
        await updateSession(callSid, 'broadcast_prefix_gate');
        await runPrefixGate(callSid, twiml, userId);
      } else {
        await updateSession(callSid, 'schedule_day');
        scheduleDayPrompt(twiml);
      }
      break;
    }

        case 'broadcast_prefix_ask': {
      if (digits === '1' || digits === '2') {
        await updateSession(callSid, 'broadcast_confirm', { prefix_style: digits === '1' ? 'each' : 'none' });
        await broadcastConfirmPrompt(callSid, twiml, userId);
      } else {
        gatherDigits(twiml, `${BASE_URL}/voice/handle`,
          'Should this start with the group title? Press 1 for yes, 2 for no.', { numDigits: 1 });
      }
      break;
    }

    case 'broadcast_prefix_multi': {
      const groups = session.data.broadcast_groups || [];
      if (digits === '1') {
        await updateSession(callSid, 'broadcast_confirm', { prefix_style: 'each' });
        await broadcastConfirmPrompt(callSid, twiml, userId);
      } else if (digits === '3') {
        await updateSession(callSid, 'broadcast_confirm', { prefix_style: 'none' });
        await broadcastConfirmPrompt(callSid, twiml, userId);
      } else if (digits === '2') {
        await updateSession(callSid, 'broadcast_prefix_which');
        gatherDigits(twiml, `${BASE_URL}/voice/handle`,
          `Which title? ${groups.map((g, i) => `Press ${i + 1} for ${g.name}.`).join(' ')}`,
          { numDigits: 1 });
      } else {
        await updateSession(callSid, 'broadcast_prefix_multi');
        gatherDigits(twiml, `${BASE_URL}/voice/handle`,
          `To start each one with its own title, press 1. To use one title for all of them, press 2. ` +
          `To send with no title, press 3.`, { numDigits: 1 });
      }
      break;
    }

    case 'broadcast_prefix_which': {
      const groups = session.data.broadcast_groups || [];
      const g = groups[parseInt(digits, 10) - 1];
      if (!g) {
        gatherDigits(twiml, `${BASE_URL}/voice/handle`,
          `Which title? ${groups.map((x, i) => `Press ${i + 1} for ${x.name}.`).join(' ')}`,
          { numDigits: 1 });
        break;
      }
      await updateSession(callSid, 'broadcast_confirm', { prefix_style: 'single', prefix_group_name: g.name });
      await broadcastConfirmPrompt(callSid, twiml, userId);
      break;
    }

    case 'broadcast_confirm': {
      if (digits === '1') await executeBroadcast(callSid, twiml, userId);
      else {
        say(twiml, 'No worries, cancelled.');
        await updateSession(callSid, 'main_menu');
        mainMenu(twiml);
      }
      break;
    }

    case 'assign_group_phone_entry': {
      if (digits && digits.length >= 10) {
        const { rows } = await pool.query(
          'SELECT id, name FROM contacts WHERE phone_number = $1 AND user_id = $2', [digits, userId]
        );
        if (rows.length) {
          const groups = await pool.query('SELECT id, name FROM groups WHERE user_id = $1 ORDER BY id', [userId]);
          if (!groups.rows.length) {
            twiml.say('You have no groups yet. Create one first from the web portal, or by adding a new contact by phone.', SAY_OPTS);
            await updateSession(callSid, 'main_menu');
            mainMenu(twiml);
          } else {
            await updateSession(callSid, 'assign_group_select', { assign_contact_id: rows[0].id, group_page: groups.rows });
            twiml.say(`Found ${rows[0].name || 'that contact'}.`, SAY_OPTS);
            broadcastGroupList(twiml, groups.rows);
          }
        } else {
          twiml.say('No contact found with that number.', SAY_OPTS);
          assignGroupPhoneEntry(twiml);
        }
      } else {
        assignGroupPhoneEntry(twiml, true);
      }
      break;
    }

    case 'assign_group_select': {
      const groupRows = session.data.group_page || [];
      if (digits === '0') { await updateSession(callSid, 'main_menu'); mainMenu(twiml); }
      else {
        const idx = parseInt(digits, 10) - 1;
        const group = groupRows[idx];
        if (group) {
          await pool.query(
            `INSERT INTO contact_groups (contact_id, group_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
            [session.data.assign_contact_id, group.id]
          );
          twiml.say(`Added to ${group.name}.`, SAY_OPTS);
          await updateSession(callSid, 'main_menu');
          mainMenu(twiml);
        } else {
          broadcastGroupList(twiml, groupRows, true);
        }
      }
      break;
    }

    default: {
      say(twiml, 'Something went wrong. Returning to the main menu.');
      await updateSession(callSid, 'main_menu');
      mainMenu(twiml);
    }
  }

    const xml = twiml.toString();
  res.type('text/xml').send(xml);
  // Fire-and-forget: the caller doesn't wait on this, it only feeds the 0 key.
  pool.query(
    `UPDATE call_sessions SET data = data || $1::jsonb WHERE call_sid = $2`,
    [JSON.stringify({ last_prompt: extractSpoken(xml) }), callSid]
  ).catch(() => {});
});

router.post('/repeat', async (req, res) => {
  const callSid = req.body.CallSid;
  const twiml = livelyVoice(new VoiceResponse());
  const session = await getSession(callSid);

  const silences = (session?.attempts || 0) + 1;
  if (silences >= 2) {
    say(twiml, "Looks like you've stepped away. Talk to you soon!");
    twiml.hangup();
    await clearSession(callSid);
    return res.type('text/xml').send(twiml.toString());
  }

  await pool.query('UPDATE call_sessions SET attempts = $1 WHERE call_sid = $2', [silences, callSid]);
  twiml.redirect(`${BASE_URL}/voice/handle`);
  res.type('text/xml').send(twiml.toString());
});

function mainMenu(twiml, retry = false) {
  const prefix = retry ? "Hmm, that's not one of the options. " : '';
  gatherDigits(twiml, `${BASE_URL}/voice/handle`,
    `${prefix}What can I do for you? ` +
    `To send a broadcast, press 1. ` +
    `For your recordings and messages, press 2. ` +
    `For contacts and groups, press 3. ` +
    `To hear what's been going out, press 4. ` +
    `For settings, press 5.`,
    { numDigits: 1 });
}

function settingsMenu(twiml, retry = false) {
  const prefix = retry ? "Hmm, that's not one of the options. " : '';
  gatherDigits(twiml, `${BASE_URL}/voice/handle`,
    `${prefix}To change your PIN, press 1. ` +
    `For trusted numbers, press 2. ` +
    `For your group label setting, press 3. ` +
    `To hear your account summary, press 4.`,
    { numDigits: 1 });
}

function trustedMenu(twiml, retry = false) {
  const prefix = retry ? "Hmm, that's not one of the options. " : '';
  gatherDigits(twiml, `${BASE_URL}/voice/handle`,
    `${prefix}To hear them, press 1. To add one, press 2. To remove one, press 3.`,
    { numDigits: 1 });
}

function spokenDigits(value) {
  return String(value || '').replace(/\D/g, '').split('').join(' ');
}

function recordPrompt(twiml) {
  twiml.say('Record your message after the beep. Press pound when finished.', SAY_OPTS);
  twiml.record({ action: `${BASE_URL}/voice/handle`, method: 'POST', finishOnKey: '#', maxLength: 120, playBeep: true });
}

// After a recording is saved: its number, and what to do with it next.
function recordSavedPrompt(twiml, messageId, retry = false) {
  const lead = retry ? 'Sorry, I did not get that. ' : '';
  gatherDigits(twiml, `${BASE_URL}/voice/handle`,
    `${lead}This is message ${spokenDigits(messageId)}. To send it out now, press 1. To hear the first few seconds, press 2. To go back to the main menu, press 3.`,
    { numDigits: 1 });
}


function recordReviewPrompt(twiml, retry = false) {
  const prefix = retry ? "Sorry, I didn't get that. " : '';
  gatherDigits(twiml, `${BASE_URL}/voice/handle`,
    `${prefix}Press 1 to save this message. Press 2 to hear it back. Press 3 to re-record. Press 4 to cancel.`, { numDigits: 1 });
}

async function startReview(callSid, twiml, userId) {
    const { rows } = await pool.query('SELECT id FROM messages WHERE user_id = $1 AND is_variant = FALSE ORDER BY created_at DESC', [userId]);
  if (!rows.length) {
    twiml.say('You have no saved messages.', SAY_OPTS);
    await updateSession(callSid, 'main_menu');
    mainMenu(twiml);
    return;
  }
  const ids = rows.map(r => r.id);
  await updateSession(callSid, 'review_list', { message_ids: ids, review_index: 0 });
  twiml.say(`You have ${ids.length} saved messages.`, SAY_OPTS);
  await playReviewMessage(twiml, ids[0], 0, ids.length);
}

async function playReviewMessage(twiml, messageId, index, total) {
  const { rows } = await pool.query('SELECT * FROM messages WHERE id = $1', [messageId]);
  const msg = rows[0];
  const gather = livelyVoice(twiml.gather({ numDigits: 1, action: `${BASE_URL}/voice/handle`, method: 'POST', timeout: 8 }));
  gather.say(`Message ${index + 1} of ${total}.`, SAY_OPTS);
  if (msg.audio_url) gather.play(msg.audio_url);
  gather.say('Press 1 to keep, press 2 to delete, press pound for the next message, press 0 to return to the main menu.', SAY_OPTS);
  twiml.redirect(`${BASE_URL}/voice/repeat`);
}

function pinChangeEntry(twiml, retry = false) {
  const prefix = retry ? "That PIN needs to be 4 to 8 digits. " : '';
  gatherDigits(twiml, `${BASE_URL}/voice/handle`, `${prefix}Enter your new PIN, 4 to 8 digits, followed by the pound sign.`, { finishOnKey: '#' });
}

function confirmNewPin(twiml, digits) {
  const spaced = digits.split('').join(' ');
  gatherDigits(twiml, `${BASE_URL}/voice/handle`, `You entered ${spaced}. Press 1 to confirm, press 2 to re-enter.`, { numDigits: 1 });
}

async function announceStatus(twiml, userId) {
  const [contactsRes, groupsRes, messagesRes, sentTodayRes] = await Promise.all([
    pool.query('SELECT COUNT(*) FROM contacts WHERE user_id = $1', [userId]),
    pool.query('SELECT COUNT(*) FROM groups WHERE user_id = $1', [userId]),
    pool.query('SELECT COUNT(*) FROM messages WHERE user_id = $1', [userId]),
    pool.query(`SELECT COUNT(*) FROM sends WHERE user_id = $1 AND sent_at::date = CURRENT_DATE`, [userId]),
  ]);
  const contactCount = contactsRes.rows[0].count;
  const groupCount = groupsRes.rows[0].count;
  const messageCount = messagesRes.rows[0].count;
  const sentToday = sentTodayRes.rows[0].count;

  twiml.say(
    `You have ${contactCount} contact${contactCount === '1' ? '' : 's'}, ` +
    `${groupCount} group${groupCount === '1' ? '' : 's'}, and ` +
    `${messageCount} saved message${messageCount === '1' ? '' : 's'}. ` +
    `${sentToday} message${sentToday === '1' ? '' : 's'} sent today.`, SAY_OPTS);
  mainMenu(twiml);
}

function gatherSingleKey(twiml, action, prompt) {
  const gather = livelyVoice(twiml.gather({ numDigits: 1, finishOnKey: '', action, method: 'POST', timeout: 5 }));
  if (prompt) gather.say(prompt, SAY_OPTS);
  twiml.redirect(action.replace('/handle', '/repeat'));
  return twiml;
}

function nameOffer(twiml) {
  gatherDigits(twiml, `${BASE_URL}/voice/handle`, 'Press 1 to enter a name using the keypad, or press 2 to skip.', { numDigits: 1 });
}

function nameEntryPrompt(twiml) {
  twiml.say(
    'Spell the name using your keypad, like an old phone. Press a number key one or more times to choose a letter. ' +
    'Press a different key to move to the next letter. Press star to erase, 0 for space, and pound when you are finished.', SAY_OPTS);
  gatherSingleKey(twiml, `${BASE_URL}/voice/handle`, 'Go ahead.');
}

function processNameDigit(data, digit) {
  let name_buffer = data.name_buffer || '';
  let name_current_key = data.name_current_key || null;
  let name_cycle_count = data.name_cycle_count || 0;
  let feedback = '';
  let finished = false;

  function commitPending() {
    if (name_current_key && KEY_LETTERS[name_current_key]) {
      const letters = KEY_LETTERS[name_current_key];
      name_buffer += letters[(name_cycle_count - 1) % letters.length];
    }
    name_current_key = null;
    name_cycle_count = 0;
  }

  if (digit === '#') { commitPending(); finished = true; }
  else if (digit === '*') {
    if (name_current_key) { name_current_key = null; name_cycle_count = 0; feedback = 'Cleared.'; }
    else if (name_buffer.length) { name_buffer = name_buffer.slice(0, -1); feedback = 'Erased.'; }
  } else if (digit === '0') { commitPending(); name_buffer += ' '; feedback = 'Space.'; }
  else if (digit === '1') { /* no letters on 1 */ }
  else if (KEY_LETTERS[digit]) {
    if (digit === name_current_key) name_cycle_count += 1;
    else { commitPending(); name_current_key = digit; name_cycle_count = 1; }
    const letters = KEY_LETTERS[digit];
    feedback = letters[(name_cycle_count - 1) % letters.length];
  }

  return { data: { name_buffer, name_current_key, name_cycle_count }, feedback, finished };
}

function contactPhoneEntry(twiml, retry = false) {
  const prefix = retry ? "That didn't look like a valid number. " : '';
  gatherDigits(twiml, `${BASE_URL}/voice/handle`, `${prefix}Enter the phone number followed by the pound sign.`, { finishOnKey: '#' });
}

function confirmPhone(twiml, digits) {
  const spaced = digits.split('').join(' ');
  gatherDigits(twiml, `${BASE_URL}/voice/handle`, `You entered ${spaced}. Press 1 to confirm, press 2 to re-enter.`, { numDigits: 1 });
}

function methodSelect(twiml, retry = false) {
  const prefix = retry ? "Sorry, I didn't get that. " : '';
  gatherDigits(twiml, `${BASE_URL}/voice/handle`, `${prefix}Press 1 for text message. Press 2 for phone call. Press 3 for voice note.`, { numDigits: 1 });
}

function groupOffer(twiml) {
  gatherDigits(twiml, `${BASE_URL}/voice/handle`, 'Press 1 to assign this contact to a group, or press 2 to skip.', { numDigits: 1 });
}

function groupList(twiml, groups, retry = false) {
  const prefix = retry ? "Sorry, I didn't get that. " : '';
  const names = groups.map((g, i) => `Group ${i + 1} is ${g.name}.`).join(' ');
  const namesPart = groups.length ? names + ' ' : 'You have no groups yet. ';
  gatherDigits(twiml, `${BASE_URL}/voice/handle`, `${prefix}${namesPart}Press the group number, or press 9 to create a new group.`);
}

function newGroupRecordPrompt(twiml) {
  twiml.say("Record the new group's name after the beep, then press pound.", SAY_OPTS);
  twiml.record({ action: `${BASE_URL}/voice/handle`, method: 'POST', finishOnKey: '#', maxLength: 15, playBeep: true });
}

async function saveContact(callSid, twiml, groupId, userId) {
  const session = await getSession(callSid);
  const phone = session.data.pending_phone;
  const method = session.data.pending_method;
  const name = session.data.pending_name || null;

  const { rows } = await pool.query(
    `INSERT INTO contacts (phone_number, preferred_method, name, user_id) VALUES ($1, $2, $3, $4)
     ON CONFLICT (user_id, phone_number) DO UPDATE SET preferred_method = $2, name = COALESCE($3, contacts.name)
     RETURNING id`,
    [phone, method, name, userId]
  );
  const contactId = rows[0].id;

  if (groupId) {
    await pool.query(
      `INSERT INTO contact_groups (contact_id, group_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [contactId, groupId]
    );
  }

  await pool.query('UPDATE contacts SET name_requested_at = NOW() WHERE id = $1', [contactId]);
  notifyOwner(userId, `Contact ${phone} saved.\nReply with a name if you'd like to add one.`);

  await updateSession(callSid, 'contact_saved_next');
  say(twiml, "All set. I'll text you so you can add their name.");
  gatherDigits(twiml, `${BASE_URL}/voice/handle`,
    'To add another, press 1. Otherwise press star.', { numDigits: 1 });
}

async function startBroadcastCategorySelect(callSid, twiml) {
  await updateSession(callSid, 'broadcast_source');
  broadcastSourcePrompt(twiml);
}

function broadcastSourcePrompt(twiml, retry = false) {
  const prefix = retry ? "Hmm, that's not one of the options. " : '';
  gatherDigits(twiml, `${BASE_URL}/voice/handle`,
    `${prefix}To record something new, press 1. To pick from what you've saved, press 2.`,
    { numDigits: 1 });
}

function broadcastMethodPrompt(twiml, retry = false) {
  const prefix = retry ? "Hmm, that's not one of the options. " : '';
  gatherDigits(twiml, `${BASE_URL}/voice/handle`,
    `${prefix}To use each contact's usual method, press 1. ` +
    `For a phone call, press 2. For a text, press 3. For a voice note, press 4.`,
    { numDigits: 1 });
}

function broadcastWhenPrompt(twiml, retry = false) {
  const prefix = retry ? "Hmm, that's not one of the options. " : '';
  gatherDigits(twiml, `${BASE_URL}/voice/handle`,
    `${prefix}To send it right now, press 1. To schedule it, press 2.`,
    { numDigits: 1 });
}

function scheduleDayPrompt(twiml, retry = false) {
  const prefix = retry ? "Hmm, that's not one of the options. " : '';
  gatherDigits(twiml, `${BASE_URL}/voice/handle`,
    `${prefix}For today, press 1. For tomorrow, press 2. For another day, press 3.`,
    { numDigits: 1 });
}

function scheduleDatePrompt(twiml, retry = false) {
  const prefix = retry ? "That didn't look like a date. " : '';
  gatherDigits(twiml, `${BASE_URL}/voice/handle`,
    `${prefix}What date? Enter four digits, month then day. For August 20th, press zero, eight, two, zero.`,
    { numDigits: 4 });
}

function scheduleTimePrompt(twiml, retry = false) {
  const prefix = retry ? "That didn't look like a time. " : '';
  gatherDigits(twiml, `${BASE_URL}/voice/handle`,
    `${prefix}What time? Enter four digits. For 10:15, press one, zero, one, five. ` +
    `For 1:30, press zero, one, three, zero.`,
    { numDigits: 4 });
}

function scheduleAmPmPrompt(twiml, retry = false) {
  const prefix = retry ? "Hmm, that's not one of the options. " : '';
  gatherDigits(twiml, `${BASE_URL}/voice/handle`,
    `${prefix}For A M, press 1. For P M, press 2.`, { numDigits: 1 });
}

// Builds the scheduled time from the pieces the caller dialed. The year rolls
// forward based on the DATE alone — comparing date+time would push a same-day
// past time a full year out.
function buildScheduledDate(dayChoice, mmdd, hhmm, ampm, zone) {
  const now = DateTime.now().setZone(zone);
  let month;
  let day;
  let year = now.year;

  if (dayChoice === '1') {
    month = now.month; day = now.day;
  } else if (dayChoice === '2') {
    const t = now.plus({ days: 1 });
    month = t.month; day = t.day; year = t.year;
  } else {
    month = parseInt(mmdd.slice(0, 2), 10);
    day = parseInt(mmdd.slice(2, 4), 10);
    const probe = DateTime.fromObject({ year: now.year, month, day }, { zone });
    if (!probe.isValid) return null;
    year = probe.startOf('day') < now.startOf('day') ? now.year + 1 : now.year;
  }

  let hour = parseInt(hhmm.slice(0, 2), 10) % 12;
  const minute = parseInt(hhmm.slice(2, 4), 10);
  if (ampm === '2') hour += 12;

  const dt = DateTime.fromObject({ year, month, day, hour, minute }, { zone });
  return dt.isValid ? dt : null;
}

function broadcastCategoryPrompt(twiml, retry = false) {
  const prefix = retry ? "Sorry, I didn't get that. " : '';
  gatherDigits(twiml, `${BASE_URL}/voice/handle`, `${prefix}Press 1 for texts. Press 2 for recordings. Press 3 for photos.`, { numDigits: 1 });
}

const BROADCAST_CATEGORY_TYPES = { '1': ['sms'], '2': ['voice_note', 'call'], '3': ['image'] };

async function startBroadcastMessageSelect(callSid, twiml, types, userId) {
  const { rows } = await pool.query(
    'SELECT id, title, type FROM messages WHERE type = ANY($1::text[]) AND user_id = $2 ORDER BY created_at DESC LIMIT 9',
    [types, userId]
  );
  if (!rows.length) {
    twiml.say('You have no saved messages of that kind yet.', SAY_OPTS);
    await updateSession(callSid, 'main_menu');
    mainMenu(twiml);
    return;
  }
  await updateSession(callSid, 'broadcast_message_select', { broadcast_messages: rows });
  broadcastMessageList(twiml, rows);
}

function savedEntryPrompt(twiml, total, retry = false) {
  const prefix = retry ? "Sorry, that's not one of the options. " : '';
  gatherDigits(twiml, `${BASE_URL}/voice/handle`,
    `${prefix}You have ${total} saved message${total === 1 ? '' : 's'}. ` +
    `To enter a message I D, press 1. To listen through them, press 2.`,
    { numDigits: 1 });
}

/* Plays a saved message with the keys live, so the caller can act the
 * moment they recognise it instead of sitting through the whole thing.
 * In this one menu 9 means the previous message rather than going back,
 * which is why the step is in NO_NAV_STEPS; star still leaves. */
function browsePlay(twiml, m, retry = false) {
  const gather = livelyVoice(twiml.gather({
    numDigits: 1, finishOnKey: '', action: `${BASE_URL}/voice/handle`,
    method: 'POST', timeout: 6,
  }));
  if (retry) gather.say("Sorry, that's not one of the options.", SAY_OPTS);
  gather.say(`Message ${spokenDigits(m.id).split(' ').join(', ')}. ${m.title || 'Untitled'}.`, SAY_OPTS);
  if (m.audio_url || m.has_audio) gather.play(`${BASE_URL}/api/messages/${m.id}/audio`);
  else if (m.text_content) gather.say(m.text_content, SAY_OPTS);
  twiml.redirect(`${BASE_URL}/voice/repeat`);
}

function deleteConfirmPrompt(twiml, m) {
  gatherDigits(twiml, `${BASE_URL}/voice/handle`,
    `Delete message ${spokenDigits(m.id).split(' ').join(', ')}? ` +
    `To confirm, press 7 again. To keep it, press any other key.`,
    { numDigits: 1, finishOnKey: '', noNav: true });
}

function messageIdPrompt(twiml, retry = false) {
  const prefix = retry ? "I couldn't find a message with that I D. " : '';
  gatherDigits(twiml, `${BASE_URL}/voice/handle`,
    `${prefix}Enter the message I D, then press pound.`, { finishOnKey: '#' });
}

// Resolves recipients, deduped. For multiple groups the first-selected group
// that contains a contact wins, so nobody gets two copies.
async function resolveTargetContacts(data, userId) {
  if (data.broadcast_target === 'contact') {
    const { rows } = await pool.query('SELECT id, preferred_method FROM contacts WHERE id = $1', [data.broadcast_contact_id]);
    return rows.map((r) => ({ ...r, groupName: null }));
  }
  if (data.broadcast_target === 'group') {
    const groups = data.broadcast_groups || [];
    const seen = new Set();
    const out = [];
    for (const g of groups) {
      const { rows } = await pool.query(
        `SELECT c.id, c.preferred_method FROM contact_groups cg
           JOIN contacts c ON c.id = cg.contact_id WHERE cg.group_id = $1`,
        [g.id]
      );
      rows.forEach((r) => {
        if (seen.has(r.id)) return;
        seen.add(r.id);
        out.push({ ...r, groupName: g.name });
      });
    }
    return out;
  }
  const { rows } = await pool.query('SELECT id, preferred_method FROM contacts WHERE user_id = $1', [userId]);
  return rows.map((r) => ({ ...r, groupName: null }));
}

function broadcastTargetPrompt(twiml, retry = false) {
  const prefix = retry ? "Sorry, I didn't get that. " : '';
  gatherDigits(twiml, `${BASE_URL}/voice/handle`, `${prefix}Press 1 to send to one contact. Press 2 to send to a group. Press 3 to send to everyone.`, { numDigits: 1 });
}

function broadcastContactPhoneEntry(twiml, retry = false) {
  const prefix = retry ? "No contact found with that number, or that wasn't valid. " : '';
  gatherDigits(twiml, `${BASE_URL}/voice/handle`, `${prefix}Enter the contact's phone number followed by the pound sign.`, { finishOnKey: '#' });
}

function broadcastGroupList(twiml, groups, retry = false) {
  const prefix = retry ? "Hmm, I didn't catch that. " : '';
  const names = groups.map((g, i) => `Group ${i + 1} is ${g.name}.`).join(' ');
  gatherDigits(twiml, `${BASE_URL}/voice/handle`,
        `${prefix}${names} Press the group numbers with a star between each one, then press pound. ` +
    `For groups one and three, press one, star, three, pound.`,
    { finishOnKey: '#' });
}

// Decides whether to ask about group titles, then moves to confirm.
async function runPrefixGate(callSid, twiml, userId) {
  const session = await getSession(callSid);
  const groups = session.data.broadcast_groups || [];
  const isGroup = session.data.broadcast_target === 'group' && groups.length > 0;
  const mode = await getGroupPrefixMode(userId);

  if (!isGroup || mode === 'never') {
    await updateSession(callSid, 'broadcast_confirm', { prefix_style: 'none' });
    await broadcastConfirmPrompt(callSid, twiml, userId);
    return;
  }
  if (mode === 'always') {
    await updateSession(callSid, 'broadcast_confirm', { prefix_style: 'each' });
    await broadcastConfirmPrompt(callSid, twiml, userId);
    return;
  }

  if (groups.length === 1) {
    await updateSession(callSid, 'broadcast_prefix_ask');
    gatherDigits(twiml, `${BASE_URL}/voice/handle`,
      'Should this start with the group title? Press 1 for yes, 2 for no.', { numDigits: 1 });
    return;
  }

  await updateSession(callSid, 'broadcast_prefix_multi');
  gatherDigits(twiml, `${BASE_URL}/voice/handle`,
    `You picked ${groups.length} groups. To start each one with its own title, press 1. ` +
    `To use one title for all of them, press 2. To send with no title, press 3.`,
    { numDigits: 1 });
}

const SPOKEN_METHOD = {
  assigned: 'each contact\u2019s usual method',
  call: 'phone call',
  sms: 'text',
  voice_note: 'voice note',
};

async function broadcastConfirmPrompt(callSid, twiml, userId) {
  const session = await getSession(callSid);
  const d = session.data;
  let targetDesc = '';
  let count = 0;

    const people = await resolveTargetContacts(d, userId);
  count = people.length;

  if (d.broadcast_target === 'contact') {
    targetDesc = d.broadcast_contact_name || 'that contact';
  } else if (d.broadcast_target === 'group') {
    const groups = d.broadcast_groups || [];
    const names = groups.map((g) => g.name).join(', ');
    targetDesc = `${names} — that's ${count} contact${count === 1 ? '' : 's'}`;
  } else {
    targetDesc = `everyone — that's ${count} contact${count === 1 ? '' : 's'}`;
  }

  let titleDesc = '';
  if (d.prefix_style === 'each') titleDesc = ", each starting with its group's title";
  else if (d.prefix_style === 'single') titleDesc = `, all starting with "${d.prefix_group_name}"`;

  let whenDesc = 'right now';
  if (d.broadcast_scheduled_at) {
    const zone = await getUserTimezone(userId);
    whenDesc = `on ${DateTime.fromISO(d.broadcast_scheduled_at).setZone(zone).toFormat("cccc 'at' h:mm a")}`;
  }

  let methodDesc;
  if (d.broadcast_method && d.broadcast_method !== 'assigned') {
    methodDesc = `by ${SPOKEN_METHOD[d.broadcast_method]}`;
  } else {
    
    const tally = {};
    people.forEach((p) => { tally[p.preferred_method] = (tally[p.preferred_method] || 0) + 1; });
    const parts = Object.entries(tally).map(([m, n]) => `${n} by ${SPOKEN_METHOD[m] || m}`);
    methodDesc = parts.length ? parts.join(', and ') : 'by their usual method';
  }

  gatherDigits(twiml, `${BASE_URL}/voice/handle`,
    `Alright, here's what I've got. Sending "${d.broadcast_message_title || 'your message'}" to ${targetDesc}, ` +
        `${methodDesc}${titleDesc}, ${whenDesc}. Press 1 to send it, or 2 to cancel.`,
    { numDigits: 1 });
}

async function executeBroadcast(callSid, twiml, userId) {
  const session = await getSession(callSid);
  const { broadcast_message_id, broadcast_target, broadcast_contact_id, broadcast_group_id, broadcast_group_name, broadcast_include_prefix } = session.data;

    const people = await resolveTargetContacts(session.data, userId);
  if (!people.length) {
    say(twiml, 'No recipients found.');
  } else {
    const method = session.data.broadcast_method;
    const useSpecific = method && method !== 'assigned';
    const scheduledAt = session.data.broadcast_scheduled_at || null;
    const style = session.data.prefix_style || 'none';

    // Per-group titles mean one batch per group; everything else is a single batch.
    const buckets = style === 'each'
      ? [...new Set(people.map((p) => p.groupName))].map((name) => ({
          name, list: people.filter((p) => p.groupName === name),
        }))
      : [{ name: style === 'single' ? session.data.prefix_group_name : null, list: people }];

        let total = 0;
    let sharedBatchId = null;
    try {
      for (const bucket of buckets) {
        let msgId = broadcast_message_id;
        if (bucket.name) msgId = await cloneMessageWithGroupPrefix(broadcast_message_id, bucket.name, userId);
        const recipients = bucket.list.map((p) => (useSpecific ? { contact_id: p.id, methods: [method] } : { contact_id: p.id }));
        const result = await createSendBatch({
          message_id: msgId, recipients, userId, scheduled_at: scheduledAt, batch_id: sharedBatchId,
        });
        sharedBatchId = sharedBatchId || result.batch_id;
        total += result.count;
      }
      if (scheduledAt) {
        const zone = await getUserTimezone(userId);
        say(twiml, `Done — that's scheduled for ${total} contact${total === 1 ? '' : 's'} on ${DateTime.fromISO(scheduledAt).setZone(zone).toFormat("cccc 'at' h:mm a")}.`);
      } else {
        say(twiml, `Done — it's going out to ${total} contact${total === 1 ? '' : 's'} now.`);
      }
    } catch (err) {
      console.error('IVR broadcast error:', err);
      say(twiml, 'Something went wrong sending that.');
    }
  }
  await updateSession(callSid, 'main_menu');
  gatherDigits(twiml, `${BASE_URL}/voice/handle`,
    'You can hang up now, or press star for the main menu.',
    { numDigits: 1, noNav: true });
}

async function startPrefixSetting(callSid, twiml, userId) {
  const mode = await getGroupPrefixMode(userId);
  const current = mode === 'always'
    ? 'Right now, group messages start with the group name.'
    : mode === 'never'
      ? "Right now, group messages don't start with the group name."
      : "Right now, I ask you each time.";
  await updateSession(callSid, 'prefix_setting');
  gatherDigits(twiml, `${BASE_URL}/voice/handle`,
    `${current} To have them always start with the group name, press 1. To turn that off, press 2. To be asked each time, press 3.`,
    { numDigits: 1 });
}

function contactsMenu(twiml, retry = false) {
  const prefix = retry ? "Hmm, that's not one of the options. " : '';
  gatherDigits(twiml, `${BASE_URL}/voice/handle`,
    `${prefix}To add a contact, press 1. To look someone up, press 2. ` +
    `To hear your groups, press 3. To make a new group, press 4.`,
    { numDigits: 1 });
}

function lookupPrompt(twiml, retry = false) {
  const prefix = retry ? "I couldn't find anyone with that number. " : '';
  gatherDigits(twiml, `${BASE_URL}/voice/handle`,
    `${prefix}What's the number? Enter it, then press pound.`, { finishOnKey: '#' });
}

async function describeContact(twiml, contact, userId) {
  const who = [contact.first_name, contact.last_name].filter(Boolean).join(' ') || contact.name || 'That contact';
  const { rows } = await pool.query(
    `SELECT g.name FROM contact_groups cg JOIN groups g ON g.id = cg.group_id WHERE cg.contact_id = $1`,
    [contact.id]
  );
  const groupPart = rows.length
    ? ` and ${rows.length === 1 ? "they're in " : "they're in "}${rows.map((r) => r.name).join(', ')}`
    : ", and they're not in any group";
  const methodLabel = { sms: 'texts', call: 'phone calls', voice_note: 'voice notes' }[contact.preferred_method] || contact.preferred_method;
  say(twiml, `That's ${who}. They're set to ${methodLabel}${groupPart}.`);
}

async function announceGroups(twiml, userId) {
  const { rows } = await pool.query(
    `SELECT g.id, g.name, COUNT(cg.contact_id) AS members
       FROM groups g LEFT JOIN contact_groups cg ON cg.group_id = g.id
      WHERE g.user_id = $1 GROUP BY g.id, g.name ORDER BY g.id`,
    [userId]
  );
  if (!rows.length) { say(twiml, "You haven't got any groups yet."); return []; }
  const list = rows.map((g, i) => `Group ${i + 1} — ${g.name}, ${g.members} contact${g.members === '1' ? '' : 's'}.`).join(' ');
  say(twiml, `You've got ${rows.length} group${rows.length === 1 ? '' : 's'}. ${list}`);
  return rows;
}

function historyMenu(twiml, retry = false) {
  const prefix = retry ? "Hmm, that's not one of the options. " : '';
  gatherDigits(twiml, `${BASE_URL}/voice/handle`,
    `${prefix}For your last broadcast, press 1. For anything scheduled, press 2. For today's numbers, press 3.`,
    { numDigits: 1 });
}

// Groups recent sends by batch so we can talk about "broadcasts" not rows.
async function recentBatches(userId, limit = 10) {
  const { rows } = await pool.query(
    `SELECT s.batch_id,
            MIN(s.sent_at) AS sent_at,
            MIN(s.scheduled_at) AS scheduled_at,
            COUNT(*) AS total,
            COUNT(*) FILTER (WHERE s.status = 'failed') AS failed,
            MIN(m.title) AS title,
            MIN(m.id) AS message_id
       FROM sends s
       LEFT JOIN messages m ON m.id = s.message_id
      WHERE s.user_id = $1 AND s.batch_id IS NOT NULL
      GROUP BY s.batch_id
      ORDER BY MIN(COALESCE(s.sent_at, s.scheduled_at)) DESC
      LIMIT $2`,
    [userId, limit]
  );
  return rows;
}

async function announceBatch(twiml, userId, index) {
  const batches = await recentBatches(userId);
  const b = batches[index];
  if (!b) { say(twiml, "That's as far back as I've got."); return null; }
  const zone = await getUserTimezone(userId);
  const when = b.sent_at
    ? DateTime.fromJSDate(b.sent_at, { zone: 'utc' }).setZone(zone).toFormat("cccc 'at' h:mm a")
    : 'recently';
  const total = parseInt(b.total, 10);
  const failed = parseInt(b.failed, 10);
  say(twiml, `${when} you sent "${b.title || 'a message'}" to ${total} contact${total === 1 ? '' : 's'}. ` +
    `${total - failed} went through, ${failed} didn't.`);
  return b;
}

async function announceScheduled(twiml, userId, index) {
  const { rows } = await pool.query(
    `SELECT s.batch_id, MIN(s.scheduled_at) AS scheduled_at, COUNT(*) AS total, MIN(m.title) AS title
       FROM sends s LEFT JOIN messages m ON m.id = s.message_id
      WHERE s.user_id = $1 AND s.status = 'scheduled' AND s.scheduled_at > NOW()
      GROUP BY s.batch_id ORDER BY MIN(s.scheduled_at) ASC`,
    [userId]
  );
  if (!rows.length) { say(twiml, 'Nothing scheduled right now.'); return { list: [], current: null }; }
  const current = rows[index];
  if (!current) { say(twiml, "That's all of them."); return { list: rows, current: null }; }
  const zone = await getUserTimezone(userId);
  const when = DateTime.fromJSDate(current.scheduled_at, { zone: 'utc' }).setZone(zone).toFormat("cccc 'at' h:mm a");
  const total = parseInt(current.total, 10);
  if (index === 0) say(twiml, `You've got ${rows.length} scheduled.`);
  say(twiml, `"${current.title || 'A message'}" to ${total} contact${total === 1 ? '' : 's'}, ${when}.`);
  return { list: rows, current };
}

async function announceTrusted(twiml, userId) {
  const { rows } = await pool.query(
    'SELECT phone_number FROM trusted_phones WHERE user_id = $1 ORDER BY id', [userId]
  );
  if (!rows.length) { say(twiml, "You haven't got any trusted numbers yet."); return; }
  const list = rows.map((r) => spokenDigits(r.phone_number)).join('. And ');
  say(twiml, `You've got ${rows.length} trusted number${rows.length === 1 ? '' : 's'}. ${list}.`);
}

function trustedAddPrompt(twiml, retry = false) {
  const prefix = retry ? "That didn't look like a valid number. " : '';
  gatherDigits(twiml, `${BASE_URL}/voice/handle`,
    `${prefix}What's the number? Enter it, then press pound.`, { finishOnKey: '#' });
}

// Never offers the number the caller is on — removing it would lock them out.
async function startTrustedRemove(callSid, twiml, userId, callerNumber) {
  const { rows } = await pool.query(
    'SELECT id, phone_number FROM trusted_phones WHERE user_id = $1 AND phone_number <> $2 ORDER BY id',
    [userId, callerNumber]
  );
  if (!rows.length) {
    say(twiml, "That's the only trusted number, and it's the one you're on. You'd lock yourself out. You can remove it from the website.");
    await updateSession(callSid, 'main_menu');
    mainMenu(twiml);
    return;
  }
  await updateSession(callSid, 'trusted_remove_pick', { removable: rows });
  const list = rows.map((r, i) => `Press ${i + 1} for ${spokenDigits(r.phone_number)}.`).join(' ');
  gatherDigits(twiml, `${BASE_URL}/voice/handle`, `Which one? ${list}`, { numDigits: 1 });
}

function assignGroupPhoneEntry(twiml, retry = false) {
  const prefix = retry ? "That didn't look like a valid number. " : '';
  gatherDigits(twiml, `${BASE_URL}/voice/handle`, `${prefix}Enter the contact's phone number followed by the pound sign.`, { finishOnKey: '#' });
}

function conferenceRoomName(conferenceId) {
  return `wonder-conf-${conferenceId}`;
}

function joinConference(twiml, conferenceId, opts = {}) {
  const { isHost = false, startMode = 'admin', record = true, muted = false } = opts;
  say(twiml, 'Joining the conference now.');

  const dial = twiml.dial(isHost ? { hangupOnStar: true } : {});
  dial.conference(
    {
      // In admin mode only the host opens the room, so everyone else hears
      // hold music until he arrives. In two-person mode anyone opens it.
      muted,
      startConferenceOnEnter: isHost || startMode === 'two',
      // The host stays in the room when he presses star for the control menu,
      // so the room is closed from the call-status webhook instead.
      endConferenceOnExit: false,
      waitUrl: `${BASE_URL}/voice/hold-music/${conferenceId}`,
      waitMethod: 'GET',
      beep: 'onEnter',
      record: record ? 'record-from-start' : 'do-not-record',
      recordingStatusCallback: `${BASE_URL}/voice/conference-recording`,
      statusCallback: `${BASE_URL}/voice/conference-status`,
      statusCallbackEvent: 'start end join leave',
    },
    conferenceRoomName(conferenceId)
  );
  if (isHost) twiml.redirect(`${BASE_URL}/voice/conference-menu?cid=${conferenceId}`);
}

function joinConferenceOld(twiml, conferenceId) {
  say(twiml, 'Joining the conference now.');
  const dial = twiml.dial();
  dial.conference(
    {
      startConferenceOnEnter: true,
      endConferenceOnExit: false,
      record: 'record-from-start',
      recordingStatusCallback: `${BASE_URL}/voice/conference-recording`,
      statusCallback: `${BASE_URL}/voice/conference-status`,
      statusCallbackEvent: 'start end join leave',
    },
    conferenceRoomName(conferenceId)
  );
}

// Generates a random 6-digit code, retrying on the rare collision with an
// existing non-ended conference.
async function generateConferenceCode() {
  for (let i = 0; i < 5; i++) {
    const code = String(Math.floor(100000 + Math.random() * 900000));
    const { rows } = await pool.query(`SELECT 1 FROM conferences WHERE access_code = $1 AND status != 'ended'`, [code]);
    if (!rows.length) return code;
  }
  throw new Error('Could not generate a unique conference code');
}

// Looks up one of this account's conference codes by the digits dialed.
async function findConferenceCode(userId, code) {
  const { rows } = await pool.query(
    'SELECT * FROM conference_codes WHERE user_id = $1 AND code = $2',
    [userId, String(code || '').trim()]
  );
  return rows[0] || null;
}

// Puts a code row plus its live room into the shape the call flow expects.
function shapeConference(codeRow, conferenceId, openRow, recordingOn) {
  const mode = codeRow.record_mode || 'always';
  return {
    conferenceId,
    codeId: codeRow.id,
    code: codeRow.code,
    name: codeRow.name || '',
    startMode: codeRow.start_mode || 'admin',
    record: recordingOn === null || recordingOn === undefined ? mode === 'always' : recordingOn,
    recordMode: mode,
    announceNames: codeRow.announce_names === true,
    whitelistGroupId: openRow?.whitelist_group_id ?? codeRow.whitelist_group_id ?? null,
    muteAll: openRow?.mute_all === true,
    defaultMuted: codeRow.default_muted === true,
    unmutedGroupId: codeRow.unmuted_group_id || null,
    unmutedNumbers: codeRow.unmuted_numbers || '',
    mutedGroupId: codeRow.muted_group_id || null,
    mutedNumbers: codeRow.muted_numbers || '',
  };
}

// Finds the open room for one code, or opens one. Each code is its own room.
async function getOrCreateConference(userId, codeRow) {
  if (!codeRow) throw new Error('No conference code given');
  const { rows: open } = await pool.query(
    `SELECT id, recording_on, whitelist_group_id, mute_all FROM conferences
      WHERE user_id = $1 AND code_id = $2 AND status <> 'ended' ORDER BY id DESC LIMIT 1`,
    [userId, codeRow.id]
  );
  let conferenceId = open[0]?.id;
  if (!conferenceId) {
    const { rows: made } = await pool.query(
      `INSERT INTO conferences (user_id, access_code, code_id, status, whitelist_group_id)
         VALUES ($1, $2, $3, 'scheduled', $4) RETURNING id`,
      [userId, codeRow.code, codeRow.id, codeRow.whitelist_group_id || null]
    );
    conferenceId = made[0].id;
  }
  return shapeConference(codeRow, conferenceId, open[0], open[0]?.recording_on);
}

// Re-reads a room and its code settings from the room id.
async function getConferenceById(conferenceId) {
  const { rows } = await pool.query(
    `SELECT cc.*, c.recording_on AS live_recording_on, c.whitelist_group_id AS live_whitelist_group_id,
            c.mute_all AS live_mute_all
       FROM conferences c JOIN conference_codes cc ON cc.id = c.code_id WHERE c.id = $1`,
    [conferenceId]
  );
  if (!rows.length) return null;
  const r = rows[0];
  return shapeConference(r, conferenceId,
    { whitelist_group_id: r.live_whitelist_group_id, mute_all: r.live_mute_all }, r.live_recording_on);
}

// Decides whether this caller arrives muted, from the code's preset lists.
async function shouldArriveMuted(userId, conf, fromNumber) {
  if (!conf) return false;
  if (conf.muteAll) return true;
  const last10 = (s) => String(s || '').replace(/\D/g, '').slice(-10);
  const mine = last10(fromNumber);
  if (!mine) return conf.defaultMuted;
  const listed = (text) => String(text || '').split(/[^0-9+]+/).map(last10).filter(Boolean);
  if (listed(conf.unmutedNumbers).includes(mine)) return false;
  if (listed(conf.mutedNumbers).includes(mine)) return true;
  for (const [groupId, muted] of [[conf.unmutedGroupId, false], [conf.mutedGroupId, true]]) {
    if (!groupId) continue;
    const { rows } = await pool.query(
      `SELECT 1 FROM contacts c JOIN contact_groups cg ON cg.contact_id = c.id
        WHERE c.user_id = $1 AND cg.group_id = $2
          AND right(regexp_replace(c.phone_number, '\\D', '', 'g'), 10) = $3 LIMIT 1`,
      [userId, groupId, mine]
    );
    if (rows.length) return muted;
  }
  return conf.defaultMuted;
}

// The host dialing in: straight into his only conference, or asks which one.
async function startConferenceCreate(callSid, twiml, userId) {
  const { rows } = await pool.query('SELECT * FROM conference_codes WHERE user_id = $1 ORDER BY id', [userId]);
  if (!rows.length) {
    say(twiml, 'No conference code is set up on this account. Goodbye.');
    twiml.hangup();
    return;
  }
  if (rows.length > 1) {
    await updateSession(callSid, 'conference_host_pick');
    gatherDigits(twiml, `${BASE_URL}/voice/handle`,
      'Enter the code of the conference you want to start, then press pound.', {});
    return;
  }
  await hostStartForCode(callSid, twiml, userId, rows[0]);
}

async function hostStartForCode(callSid, twiml, userId, codeRow) {
  const conf = await getOrCreateConference(userId, codeRow);
  await updateSession(callSid, 'conference_created_join', {
    pending_conference_id: conf.conferenceId,
    pending_conference_start_mode: conf.startMode,
    pending_conference_record: conf.record,
  });
  if (conf.recordMode === 'ask') {
    gatherDigits(twiml, `${BASE_URL}/voice/handle`,
      'Press 1 to record this conference, or press 2 to start without recording.',
      { numDigits: 1 });
    return;
  }
  await startHostLeg(callSid, twiml, conf, conf.recordMode === 'always');
}

// Marks this call as the host leg and puts him into the room.
async function startHostLeg(callSid, twiml, conf, record) {
  await pool.query('UPDATE conferences SET host_call_sid = $1, recording_on = $2 WHERE id = $3',
    [callSid, record, conf.conferenceId]);
  await pool.query('UPDATE call_ins SET conference_id = $1 WHERE call_sid = $2',
    [conf.conferenceId, callSid]);
  joinConference(twiml, conf.conferenceId, {
    isHost: true,
    startMode: conf.startMode,
    record,
  });
}

async function startConferenceCreateOld(callSid, twiml, userId) {
  const code = await generateConferenceCode();
  const { rows } = await pool.query(
    `INSERT INTO conferences (user_id, access_code, status) VALUES ($1, $2, 'scheduled') RETURNING id`,
    [userId, code]
  );
  const conferenceId = rows[0].id;
  await updateSession(callSid, 'conference_created_join', { pending_conference_id: conferenceId });

  const spaced = code.split('').join(' ');
  gatherDigits(twiml, `${BASE_URL}/voice/handle`,
    `Your conference code is ${spaced}. Share this with participants — they can call this number and enter the code. ` +
    `Press 1 to join the conference now, or press 2 to return to the main menu.`,
    { numDigits: 1 });
}

// ---------- hold music (Twilio fetches these, so no auth) ----------

// What callers hear while they wait for the conference to open.
router.get('/hold-music/:conferenceId', async (req, res) => {
  const twiml = new VoiceResponse();
  try {
    const { rows } = await pool.query(
      `SELECT u.id, (u.hold_music_data IS NOT NULL) AS has_music
         FROM conferences c JOIN users u ON u.id = c.user_id WHERE c.id = $1`,
      [req.params.conferenceId]
    );
    // Twilio fetches this document again every time it finishes, so one pass
    // of the music puts the reassurance on a loop with no timer of its own.
    say(twiml, 'Please hold. The conference has not started yet.');
    if (rows[0]?.has_music) {
      twiml.play(`${BASE_URL}/voice/hold-music-file/${rows[0].id}`);
    } else {
      // The default hold music loops on its own, so the line above is heard
      // once on the way in rather than between passes.
      twiml.redirect('http://twimlets.com/holdmusic?Bucket=com.twilio.music.ambient');
    }
  } catch (err) {
    console.error('hold-music error:', err);
    twiml.redirect('http://twimlets.com/holdmusic?Bucket=com.twilio.music.ambient');
  }
  res.type('text/xml').send(twiml.toString());
});

router.get('/hold-music-file/:userId', async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT hold_music_data, hold_music_mime FROM users WHERE id = $1',
      [req.params.userId]
    );
    if (!rows[0]?.hold_music_data) return res.status(404).end();
    res.set('Content-Type', rows[0].hold_music_mime || 'audio/mpeg');
    res.send(rows[0].hold_music_data);
  } catch (err) {
    console.error('hold-music-file error:', err);
    res.status(500).end();
  }
});

// ---------- host keypad controls (reached by pressing star) ----------

function confTwilioClient() {
  return twilio((process.env.TWILIO_ACCOUNT_SID || '').trim(), (process.env.TWILIO_AUTH_TOKEN || '').trim());
}

async function rejoinAsHost(twiml, conferenceId) {
  const { rows } = await pool.query(
    `SELECT u.conference_start_mode, u.conference_record
       FROM conferences c JOIN users u ON u.id = c.user_id WHERE c.id = $1`,
    [conferenceId]
  );
  joinConference(twiml, conferenceId, {
    isHost: true,
    startMode: rows[0]?.conference_start_mode || 'admin',
    record: rows[0]?.conference_record !== false,
  });
}

router.post('/conference-menu', async (req, res) => {
  const cid = req.query.cid;
  const twiml = livelyVoice(new VoiceResponse());
  const gather = livelyVoice(twiml.gather({
    numDigits: 1,
    action: `${BASE_URL}/voice/conference-menu-handle?cid=${cid}`,
    method: 'POST',
    timeout: 8,
  }));
  gather.say('Press 1 to mute everyone. Press 2 to let everyone speak. '
    + 'Press 3 to mute one person. Press 4 to let one person speak. '
    + 'Press 5 to go back to the conference. Press 9 to end the conference for everyone.', SAY_OPTS);
  twiml.redirect(`${BASE_URL}/voice/conference-menu?cid=${cid}`);
  res.type('text/xml').send(twiml.toString());
});

// Mutes or unmutes everyone but the host. Returns how many it changed.
async function setMuteAll(conf, muted) {
  if (conf && conf.id) {
    try {
      await pool.query('UPDATE conferences SET mute_all = $1 WHERE id = $2', [muted === true, conf.id]);
    } catch (e) {
      console.log('mute_all persist failed:', e.message);
    }
  }
  if (!conf || !conf.twilio_conference_sid) {
    console.log('keypad mute: no live conference sid for conference', conf && conf.id);
    return 0;
  }
  const client = confTwilioClient();
  const list = await client.conferences(conf.twilio_conference_sid).participants.list({ limit: 50 });
  console.log('keypad mute: conference', conf.twilio_conference_sid, 'has', list.length, 'participants; host is', conf.host_call_sid);
  let changed = 0;
  for (const p of list) {
    if (p.callSid === conf.host_call_sid) continue;
    try {
      await client.conferences(conf.twilio_conference_sid).participants(p.callSid).update({ muted });
      changed += 1;
    } catch (e) {
      console.error('keypad mute failed for', p.callSid, e.message);
    }
  }
  console.log('keypad mute: changed', changed, 'to muted =', muted);
  return changed;
}

router.post('/conference-menu-handle', async (req, res) => {
  const cid = req.query.cid;
  const digits = req.body.Digits;
  const twiml = livelyVoice(new VoiceResponse());
  console.log('conference-menu-handle: cid', cid, 'digits', digits);

  try {
    const { rows } = await pool.query('SELECT * FROM conferences WHERE id = $1', [cid]);
    const conf = rows[0];

    if (digits === '1' || digits === '2') {
      const muted = digits === '1';
      const changed = await setMuteAll(conf, muted);
      say(twiml, changed === 0
        ? 'There was nobody to change.'
        : (muted ? 'Everyone is now muted.' : 'Everyone can speak again.'));
      await rejoinAsHost(twiml, cid);
    } else if (digits === '3' || digits === '4') {
      const muted = digits === '3' ? '1' : '0';
      const gather = livelyVoice(twiml.gather({
        finishOnKey: '#',
        action: `${BASE_URL}/voice/conference-menu-one?cid=${cid}&muted=${muted}`,
        method: 'POST',
        timeout: 10,
      }));
      gather.say(`Enter the last ten digits of their phone number, then press pound.`, SAY_OPTS);
      twiml.redirect(`${BASE_URL}/voice/conference-menu?cid=${cid}`);
    } else if (digits === '9') {
      say(twiml, 'The conference has ended. Goodbye.');
      if (conf && conf.twilio_conference_sid) {
        try {
          await confTwilioClient().conferences(conf.twilio_conference_sid).update({ status: 'completed' });
        } catch (e) {
          console.error('could not end conference:', e.message);
        }
      }
      await pool.query(`UPDATE conferences SET status = 'ended' WHERE id = $1`, [cid]);
      twiml.hangup();
    } else {
      await rejoinAsHost(twiml, cid);
    }
  } catch (err) {
    console.error('conference-menu-handle error:', err);
    say(twiml, 'Something went wrong. Taking you back to the conference.');
    try { await rejoinAsHost(twiml, cid); } catch (e) { twiml.hangup(); }
  }

  res.type('text/xml').send(twiml.toString());
});

router.post('/conference-menu-one', async (req, res) => {
  const cid = req.query.cid;
  const muted = req.query.muted === '1';
  const digits = (req.body.Digits || '').replace(/\D/g, '');
  const twiml = livelyVoice(new VoiceResponse());

  try {
    const { rows } = await pool.query('SELECT * FROM conferences WHERE id = $1', [cid]);
    const conf = rows[0];
    if (!conf || !conf.twilio_conference_sid || digits.length < 10) {
      say(twiml, 'I could not find that number on the call.');
      await rejoinAsHost(twiml, cid);
      return res.type('text/xml').send(twiml.toString());
    }

    const last10 = digits.slice(-10);
    const client = confTwilioClient();
    const list = await client.conferences(conf.twilio_conference_sid).participants.list({ limit: 50 });
    const callSids = list.map((p) => p.callSid);

    const { rows: matches } = await pool.query(
      `SELECT call_sid FROM call_ins
        WHERE call_sid = ANY($1::text[])
          AND right(regexp_replace(from_phone_number, '\\D', '', 'g'), 10) = $2`,
      [callSids.length ? callSids : [''], last10]
    );

    if (!matches.length) {
      say(twiml, 'I could not find that number on the call.');
    } else {
      for (const m of matches) {
        try {
          await client.conferences(conf.twilio_conference_sid).participants(m.call_sid).update({ muted });
        } catch (e) {
          console.error('single mute failed:', e.message);
        }
      }
      say(twiml, muted ? 'That caller is muted.' : 'That caller can speak.');
    }
    await rejoinAsHost(twiml, cid);
  } catch (err) {
    console.error('conference-menu-one error:', err);
    say(twiml, 'Something went wrong.');
    try { await rejoinAsHost(twiml, cid); } catch (e) { twiml.hangup(); }
  }

  res.type('text/xml').send(twiml.toString());
});// ---------- conference webhooks (Twilio -> us) ----------

router.post('/conference-status', async (req, res) => {
  const { StatusCallbackEvent, ConferenceSid, FriendlyName } = req.body;
  try {
    const match = /^wonder-conf-(\d+)$/.exec(FriendlyName || '');
    if (match) {
      const conferenceId = match[1];
      if (StatusCallbackEvent === 'conference-start') {
        await pool.query(`UPDATE conferences SET twilio_conference_sid = $1, status = 'active' WHERE id = $2`, [ConferenceSid, conferenceId]);
      } else if (StatusCallbackEvent === 'conference-end') {
        await pool.query(`UPDATE conferences SET status = 'ended' WHERE id = $1`, [conferenceId]);
      }
    }
  } catch (err) {
    console.error('conference-status webhook error:', err);
  }
  res.status(200).end();
});

router.post('/conference-recording', async (req, res) => {
  const { RecordingUrl, ConferenceSid } = req.body;
  try {
    if (RecordingUrl && ConferenceSid) {
      await pool.query(`UPDATE conferences SET recording_url = $1 WHERE twilio_conference_sid = $2`, [`${RecordingUrl}.mp3`, ConferenceSid]);
    }
  } catch (err) {
    console.error('conference-recording webhook error:', err);
  }
  res.status(200).end();
});

async function getUserTimezone(userId) {
  const { rows } = await pool.query('SELECT timezone FROM users WHERE id = $1', [userId]);
  return rows[0]?.timezone || 'America/New_York';
}

async function getGroupPrefixMode(userId) {
  const { rows } = await pool.query('SELECT group_prefix_mode FROM users WHERE id = $1', [userId]);
  return rows[0]?.group_prefix_mode || 'never';
}

// Parses "M/d h:mm AM/PM" (e.g. "8/10 3:00 PM") in the given IANA timezone,
// assuming the current year, rolling to next year if that date already passed.
function parseScheduleDateTime(input, zone) {
  const match = /^(\d{1,2})\/(\d{1,2})\s+(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec(input.trim());
  if (!match) return null;
  const [, month, day, hour12raw, minute, ampm] = match;
  let hour = parseInt(hour12raw, 10) % 12;
  if (/pm/i.test(ampm)) hour += 12;

  const now = DateTime.now().setZone(zone);
  let dt = DateTime.fromObject(
    { year: now.year, month: parseInt(month, 10), day: parseInt(day, 10), hour, minute: parseInt(minute, 10) },
    { zone }
  );
  if (!dt.isValid) return null;
  if (dt < now) dt = dt.plus({ years: 1 });
  return dt;
}

// Creates a new message that reuses another message's audio/image, but with
// a group-name prefix added to its text — without altering the original.
async function cloneMessageWithGroupPrefix(messageId, groupName, userId) {
  const { rows } = await pool.query('SELECT title, text_content FROM messages WHERE id = $1', [messageId]);
  if (!rows.length) return messageId;
  const prefixed = `${groupName}: ${rows[0].text_content || ''}`.trim();
  const { rows: created } = await pool.query(
        `INSERT INTO messages (title, type, text_content, audio_data, audio_mime_type, image_data, image_mime_type, audio_url, user_id, is_variant)
     SELECT title, type, $1, audio_data, audio_mime_type, image_data, image_mime_type, audio_url, $2, TRUE
     FROM messages WHERE id = $3
     RETURNING id`,
    [prefixed, userId, messageId]
  );
  return created[0]?.id || messageId;
}

// ---------- #send SMS command flow ----------

async function clearSmsSendSession(userId, fromPhone) {
  await pool.query('DELETE FROM sms_send_sessions WHERE user_id = $1 AND from_phone_number = $2', [userId, fromPhone]);
}

async function updateSmsSendSession(userId, fromPhone, step, dataPatch) {
  const { rows } = await pool.query('SELECT data FROM sms_send_sessions WHERE user_id = $1 AND from_phone_number = $2', [userId, fromPhone]);
  const merged = { ...(rows[0]?.data || {}), ...dataPatch };
  await pool.query(
    `UPDATE sms_send_sessions SET step = $1, data = $2, updated_at = NOW() WHERE user_id = $3 AND from_phone_number = $4`,
    [step, JSON.stringify(merged), userId, fromPhone]
  );
  return merged;
}

function navFooter(isFirstStep) {
  return isFirstStep ? '\nReply EXIT to stop.' : '\nReply BACK to go to the previous step, or EXIT to stop.';
}

function targetTypePrompt(retry = false) {
  const prefix = retry ? "Sorry, reply with 1, 2, or 3.\n" : '';
  return `${prefix}Who do you want to send this to?\n1. All contacts\n2. Individual\n3. Groups${navFooter(true)}`;
}

function individualNumberPrompt(retry = false) {
  const prefix = retry ? "No contact found with that number. Try again, or reply with the full number including area code.\n" : '';
  return `${prefix}Enter the phone number to send to.${navFooter(false)}`;
}

function groupPickPrompt(groups, retry = false) {
  const prefix = retry ? "Sorry, reply with the number of the group.\n" : '';
  const list = groups.map((g, i) => `${i + 1}. ${g.name}`).join('\n');
  return `${prefix}Here are your groups, please select which to send this message to:\n${list}\n` +
    `Reply with one number, or several separated by commas (like 1,3).${navFooter(false)}`;
}

function groupPrefixMultiPrompt(groups, retry = false) {
  const prefix = retry ? "Sorry, reply with 1, 2, or 3.\n" : '';
  return `${prefix}You picked ${groups.length} groups. How should the group title work?\n` +
    `1. Each group gets its own title\n2. Use one title for all\n3. No title${navFooter(false)}`;
}

function groupPrefixWhichPrompt(groups, retry = false) {
  const prefix = retry ? "Sorry, reply with the number of the group.\n" : '';
  const list = groups.map((g, i) => `${i + 1}. ${g.name}`).join('\n');
  return `${prefix}Which title should all of them start with?\n${list}${navFooter(false)}`;
}

function methodPrompt(retry = false) {
  const prefix = retry ? "Sorry, reply with 1, 2, 3, or 4.\n" : '';
  return `${prefix}How would you like to send?\n1. Each contact's assigned method\n2. Call\n3. Text\n4. Voice note${navFooter(false)}`;
}

function schedulePrompt(retry = false) {
  const prefix = retry ? "Sorry, reply with 1 or 2.\n" : '';
  return `${prefix}Send now, or schedule for later?\n1. Send now\n2. Schedule${navFooter(false)}`;
}

function scheduleDatetimePrompt(retry = false) {
  const prefix = retry ? "Sorry, that date and time wasn't understood, or is in the past.\n" : '';
  return `${prefix}Reply with the date and time to send, in this format: month/day time, like 8/10 3:00 PM or 8/10 3:00 AM.${navFooter(false)}`;
}

// "target_detail" isn't a real step name on its own — it's either
// individual_number or group_pick depending on what was chosen. This maps
// the actual prior step so "back" from method_select lands in the right place.
function stepBefore(currentStep, data) {
  if (currentStep === 'individual_number' || currentStep === 'group_pick') return 'target_type';
  if (currentStep === 'group_prefix_confirm') return 'group_pick';
  if (currentStep === 'group_prefix_multi') return 'group_pick';
  if (currentStep === 'group_prefix_which') return 'group_prefix_multi';
  if (currentStep === 'method_select') return data.prev_before_method || 'target_type';
  if (currentStep === 'schedule') return 'method_select';
  if (currentStep === 'schedule_datetime') return 'schedule';
  return null;
}

async function promptForStep(step, data, userId) {
  switch (step) {
    case 'target_type': return targetTypePrompt();
    case 'individual_number': return individualNumberPrompt();
    case 'group_pick': {
      const { rows: groups } = await pool.query('SELECT id, name FROM groups WHERE user_id = $1 ORDER BY id', [userId]);
      return groupPickPrompt(groups);
    }
    case 'group_prefix_confirm': return `Include "${data.group_name}:" at the start of the message?\n1. Yes\n2. No${navFooter(false)}`;
    case 'group_prefix_multi': return groupPrefixMultiPrompt(data.groups || []);
    case 'group_prefix_which': return groupPrefixWhichPrompt(data.groups || []);
    case 'method_select': return methodPrompt();
    case 'schedule': return schedulePrompt();
    case 'schedule_datetime': return scheduleDatetimePrompt();
    default: return targetTypePrompt();
  }
}

// Parses the one-shot form: #send*who*detail*title*method*when message text
function parseSendShortcut(body) {
  const m = /^#send\*(\S+?)\s+([\s\S]+)$/i.exec(body.trim());
  if (!m) return null;
  const parts = m[1].split('*');
  if (parts.length !== 5) return null;
  const [who, detail, title, method, when] = parts;
  if (!['1', '2', '3'].includes(who)) return null;
  if (!['1', '2', '3', '4'].includes(method)) return null;
  return { who, detail, title, method, when, text: m[2].trim() };
}

async function buildShortcutSession(sc, userId) {
  const methodMap = { '1': 'assigned', '2': 'call', '3': 'sms', '4': 'voice_note' };
  const data = { method: methodMap[sc.method], prefix_style: 'none' };

  if (sc.who === '1') {
    data.target = 'all';
  } else if (sc.who === '2') {
    const { rows } = await pool.query(
      `SELECT id FROM contacts WHERE user_id = $2
         AND regexp_replace(phone_number, '\\D', '', 'g') LIKE '%' || right(regexp_replace($1, '\\D', '', 'g'), 10)`,
      [sc.detail, userId]
    );
    if (!rows.length) return { error: `No contact found with the number ${sc.detail}.` };
    data.target = 'contact';
    data.contact_id = rows[0].id;
  } else {
    const { rows: allGroups } = await pool.query(
      'SELECT id, name FROM groups WHERE user_id = $1 ORDER BY id', [userId]
    );
    const picked = [];
    sc.detail.split(/[,\s]+/).forEach((n) => {
      const g = allGroups[parseInt(n, 10) - 1];
      if (g && !picked.some((p) => p.id === g.id)) picked.push(g);
    });
    if (!picked.length) return { error: `I couldn't match "${sc.detail}" to any of your groups.` };
    data.target = 'group';
    data.groups = picked;
    data.group_id = picked[0].id;
    data.group_name = picked[0].name;
    data.prefix_style = sc.title === '1' ? 'each' : 'none';
  }

  if (sc.when !== '1') {
    const zone = await getUserTimezone(userId);
    const dt = parseScheduleDateTime(sc.when.replace('-', ' '), zone);
    if (!dt) return { error: `I couldn't read "${sc.when}" as a date and time. Try 8/20-3:00pm.` };
    data.scheduled_at = dt.toJSDate().toISOString();
  }

  return { data };
}

async function shortcutSummary(data, userId) {
  const people = await resolveTargetContacts(
    { broadcast_target: data.target, broadcast_contact_id: data.contact_id, broadcast_groups: data.groups || [] },
    userId
  );
  const methodLabel = { assigned: 'their usual method', call: 'phone call', sms: 'text', voice_note: 'voice note' }[data.method];
  let whenLabel = 'now';
  if (data.scheduled_at) {
    const zone = await getUserTimezone(userId);
    whenLabel = DateTime.fromISO(data.scheduled_at).setZone(zone).toFormat('M/d h:mm a');
  }
  const titleNote = data.prefix_style === 'each' ? ', with group titles' : '';
  return `Sending to ${people.length} contact${people.length === 1 ? '' : 's'} by ${methodLabel}${titleNote}, ${whenLabel}.\n` +
    `Reply GO to send, or EXIT to cancel.`;
}

async function handleSmsSendStep(session, body, userId, fromPhone) {
  const raw = body.trim();
  const lower = raw.toLowerCase();

    if (lower === 'exit') {
    await clearSmsSendSession(userId, fromPhone);
    return 'Cancelled.';
  }

  if (lower === 'back') {
    const target = stepBefore(session.step, session.data);
    if (!target) return targetTypePrompt(); // already at the first step
    // Clear anything selected at or after the step we're returning to,
    // so re-choosing doesn't leave stale data behind.
    const clearedFields = {};
    if (target === 'target_type') Object.assign(clearedFields, { target: null, contact_id: null, group_id: null, method: null });
    if (target === 'method_select') Object.assign(clearedFields, { method: null });
    await updateSmsSendSession(userId, fromPhone, target, clearedFields);
    return await promptForStep(target, session.data, userId);
  }

    const digits = raw;

  if (session.step === 'shortcut_confirm') {
    if (lower === 'go') {
      return await executeSmsSend(session, userId, fromPhone,
        session.data.scheduled_at ? new Date(session.data.scheduled_at) : null);
    }
    await clearSmsSendSession(userId, fromPhone);
    return 'Cancelled.';
  }

  switch (session.step) {
    case 'target_type': {
      if (digits === '1') {
        await updateSmsSendSession(userId, fromPhone, 'method_select', { target: 'all', prev_before_method: 'target_type' });
        return methodPrompt();
      }
      if (digits === '2') {
        await updateSmsSendSession(userId, fromPhone, 'individual_number', {});
        return individualNumberPrompt();
      }
      if (digits === '3') {
        const { rows: groups } = await pool.query('SELECT id, name FROM groups WHERE user_id = $1 ORDER BY id', [userId]);
        if (!groups.length) {
          await clearSmsSendSession(userId, fromPhone);
          return "You don't have any groups yet.";
        }
        await updateSmsSendSession(userId, fromPhone, 'group_pick', { group_page: groups });
        return groupPickPrompt(groups);
      }
      return targetTypePrompt(true);
    }

    case 'individual_number': {
      const { rows: contactRows } = await pool.query(
        'SELECT id, first_name, last_name, name FROM contacts WHERE user_id = $1 AND phone_number = $2', [userId, digits]
      );
      if (!contactRows.length) {
        return individualNumberPrompt(true);
      }
      await updateSmsSendSession(userId, fromPhone, 'method_select', { target: 'contact', contact_id: contactRows[0].id, prev_before_method: 'individual_number' });
      return methodPrompt();
    }

        case 'group_pick': {
      const pool_ = session.data.group_page || [];
      const picked = [];
      digits.split(/[,\s]+/).forEach((chunk) => {
        const g = pool_[parseInt(chunk, 10) - 1];
        if (g && !picked.some((p) => p.id === g.id)) picked.push(g);
      });
      if (!picked.length) return groupPickPrompt(pool_, true);

      const base = {
        target: 'group', groups: picked,
        group_id: picked[0].id, group_name: picked[0].name,
        prev_before_method: 'group_pick',
      };

      const prefixMode = await getGroupPrefixMode(userId);
      if (prefixMode === 'always') {
        await updateSmsSendSession(userId, fromPhone, 'method_select', { ...base, prefix_style: 'each' });
        return methodPrompt();
      }
      if (prefixMode === 'never') {
        await updateSmsSendSession(userId, fromPhone, 'method_select', { ...base, prefix_style: 'none' });
        return methodPrompt();
      }
      if (picked.length > 1) {
        await updateSmsSendSession(userId, fromPhone, 'group_prefix_multi', base);
        return groupPrefixMultiPrompt(picked);
      }
      await updateSmsSendSession(userId, fromPhone, 'group_prefix_confirm', base);
      return `Include "${picked[0].name}:" at the start of the message?\n1. Yes\n2. No${navFooter(false)}`;
    }

    case 'group_prefix_multi': {
      const groups = session.data.groups || [];
      if (digits === '1' || digits === '3') {
        await updateSmsSendSession(userId, fromPhone, 'method_select', {
          prefix_style: digits === '1' ? 'each' : 'none', prev_before_method: 'group_pick',
        });
        return methodPrompt();
      }
      if (digits === '2') {
        await updateSmsSendSession(userId, fromPhone, 'group_prefix_which', {});
        return groupPrefixWhichPrompt(groups);
      }
      return groupPrefixMultiPrompt(groups, true);
    }

    case 'group_prefix_which': {
      const groups = session.data.groups || [];
      const g = groups[parseInt(digits, 10) - 1];
      if (!g) return groupPrefixWhichPrompt(groups, true);
      await updateSmsSendSession(userId, fromPhone, 'method_select', {
        prefix_style: 'single', prefix_group_name: g.name, prev_before_method: 'group_pick',
      });
      return methodPrompt();
    }

    case 'group_prefix_confirm': {
      if (digits === '1' || digits === '2') {
                await updateSmsSendSession(userId, fromPhone, 'method_select', {
          prefix_style: digits === '1' ? 'each' : 'none', prev_before_method: 'group_pick',
        });
        return methodPrompt();
      }
      return `Sorry, reply with 1 or 2.\nInclude "${session.data.group_name}:" at the start of the message?\n1. Yes\n2. No${navFooter(false)}`;
    }

    case 'method_select': {
      const methodMap = { '1': 'assigned', '2': 'call', '3': 'sms', '4': 'voice_note' };
      const method = methodMap[digits];
      if (!method) return methodPrompt(true);
      await updateSmsSendSession(userId, fromPhone, 'schedule', { method });
      return schedulePrompt();
    }

    case 'schedule': {
      if (digits === '1') {
        return await executeSmsSend(session, userId, fromPhone, null);
      }
      if (digits === '2') {
        await updateSmsSendSession(userId, fromPhone, 'schedule_datetime', {});
        return scheduleDatetimePrompt();
      }
      return schedulePrompt(true);
    }

    case 'schedule_datetime': {
      const zone = await getUserTimezone(userId);
      const dt = parseScheduleDateTime(digits, zone);
      if (!dt) {
        return scheduleDatetimePrompt(true);
      }
      return await executeSmsSend(session, userId, fromPhone, dt.toJSDate());
    }

    default: {
      await clearSmsSendSession(userId, fromPhone);
      return "Something went wrong. Text #send to start again.";
    }
  }
}

async function executeSmsSend(session, userId, fromPhone, scheduledAt) {
    const { message_id, target, contact_id, method } = session.data;
  await clearSmsSendSession(userId, fromPhone);
  const zone = await getUserTimezone(userId);

  const people = await resolveTargetContacts(
    { broadcast_target: target, broadcast_contact_id: contact_id, broadcast_groups: session.data.groups || [] },
    userId
  );
  if (!people.length) return 'No recipients found for that selection.';

  const style = session.data.prefix_style || 'none';
  const useSpecificMethod = method && method !== 'assigned';

  const buckets = style === 'each'
    ? [...new Set(people.map((p) => p.groupName))].map((name) => ({
        name, list: people.filter((p) => p.groupName === name),
      }))
    : [{ name: style === 'single' ? session.data.prefix_group_name : null, list: people }];

    let total = 0;
  let sharedBatchId = null;
  try {
    for (const bucket of buckets) {
      let msgId = message_id;
      if (bucket.name) msgId = await cloneMessageWithGroupPrefix(message_id, bucket.name, userId);
      const recipients = bucket.list.map((p) => (useSpecificMethod ? { contact_id: p.id, methods: [method] } : { contact_id: p.id }));
      const result = await createSendBatch({
        message_id: msgId, recipients, userId,
        scheduled_at: scheduledAt ? scheduledAt.toISOString() : null,
        batch_id: sharedBatchId,
      });
      sharedBatchId = sharedBatchId || result.batch_id;
      total += result.count;
    }
    if (scheduledAt) {
      const formatted = DateTime.fromJSDate(scheduledAt, { zone: 'utc' }).setZone(zone).toFormat('M/d/yyyy h:mm a');
      return `Scheduled for ${total} contact${total === 1 ? '' : 's'} at ${formatted}.`;
    }
    return `Message sent to ${total} contact${total === 1 ? '' : 's'}.`;
  } catch (err) {
    console.error('executeSmsSend error:', err);
    return 'Something went wrong sending the message.';
  }
}

/* ------------------------------------------------------------------
 * Inbound attachments
 * ------------------------------------------------------------------
 * A voice note or photo arrives with an empty Body, and every text path
 * in /sms-incoming is gated on there being text, so until now an
 * attachment was dropped without trace - no row, no audio, nothing.
 *
 * Whatever arrives is now stored the way an upload is, so it shows up in
 * the app with a play button and can be sent straight back out. From a
 * trusted number it becomes a reusable message and we reply with its ID;
 * from anyone else it is filed as a reply on their conversation.
 * ------------------------------------------------------------------ */

function inboundMedia(body) {
  const count = parseInt(body.NumMedia || '0', 10);
  const items = [];
  for (let i = 0; i < count; i += 1) {
    const url = body[`MediaUrl${i}`];
    if (url) items.push({ url, type: body[`MediaContentType${i}`] || '' });
  }
  return items;
}

async function downloadInboundMedia(url) {
  const headers = {};
  // Twilio keeps media behind account auth; Telnyx serves its own openly.
  if (/\.twilio\.com\//i.test(url)) {
    const sid = (process.env.TWILIO_ACCOUNT_SID || '').trim();
    const token = (process.env.TWILIO_AUTH_TOKEN || '').trim();
    if (sid && token) {
      headers.Authorization = 'Basic ' + Buffer.from(`${sid}:${token}`).toString('base64');
    }
  }
  const res = await fetch(url, { headers, redirect: 'follow' });
  if (!res.ok) {
    console.error('inbound media fetch failed:', res.status, url);
    return null;
  }
  return Buffer.from(await res.arrayBuffer());
}

async function saveInboundMedia({ user, from, body, media }) {
  // Audio first: a voice note with a photo attached is still a voice note.
  const pick = media.find((m) => (m.type || '').startsWith('audio/'))
            || media.find((m) => (m.type || '').startsWith('image/'))
            || media[0];
  if (!pick || !pick.url) return null;

  const buffer = await downloadInboundMedia(pick.url);
  if (!buffer || !buffer.length) return null;

  const isAudio = (pick.type || '').startsWith('audio/');

  // Phones send voice notes as AMR or 3GPP. Browsers cannot play either,
  // and Twilio's call playback does not accept them, so the recording
  // would only ever have worked over MMS. Convert it on the way in.
  let stored = buffer;
  let storedMime = pick.type || (isAudio ? 'audio/mpeg' : 'image/jpeg');
  if (isAudio && !/(mpeg|mp3|wav)/i.test(storedMime)) {
    try {
      stored = await toMp3(buffer);
      storedMime = 'audio/mpeg';
      console.log(`inbound audio converted from ${pick.type} to mp3: ${buffer.length} -> ${stored.length} bytes`);
    } catch (err) {
      console.error('inbound audio conversion failed, storing as received:', err.message);
    }
  }

  const { rows: trustedRows } = await pool.query(
    'SELECT 1 FROM trusted_phones WHERE user_id = $1 AND phone_number = $2', [user.id, from]
  );
  const isTrusted = trustedRows.length > 0;

  const { rows: contactRows } = await pool.query(
    `SELECT id FROM contacts WHERE user_id = $2
       AND regexp_replace(phone_number, '\\D', '', 'g') LIKE '%' || right(regexp_replace($1, '\\D', '', 'g'), 10)`,
    [from, user.id]
  );
  const contactId = contactRows[0]?.id || null;

  const caption = (body || '').trim() || null;
  const title = isTrusted
    ? (isAudio ? 'Recorded by text' : 'Sent in by text')
    : 'Reply';

  const columns = isAudio ? 'audio_data, audio_mime_type' : 'image_data, image_mime_type';
  const { rows } = await pool.query(
    `INSERT INTO messages
       (title, type, text_content, ${columns}, user_id, is_reply, from_phone_number, reply_contact_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING id`,
    [
      title,
      isAudio ? 'voice_note' : 'image',
      caption,
      stored,
      storedMime,
      user.id,
      !isTrusted,
      from,
      contactId,
    ]
  );

  const messageId = rows[0].id;
  // Build the compressed copy now, so it is ready if this gets broadcast.
  if (isAudio) generateForMessage(messageId).catch(() => {});

  console.log(`inbound media saved as message ${messageId} (${buffer.length} bytes, ${pick.type || 'unknown type'})`);
  return { id: messageId, trusted: isTrusted, isAudio };
}

router.post('/sms-incoming', async (req, res) => {
  const to = req.body.To;
  const from = req.body.From;
  const body = (req.body.Body || '').trim();
  const MessagingResponse = twilio.twiml.MessagingResponse;
  const twiml = new MessagingResponse();

  try {
        let user = await getUserByCalledNumber(to);
    let directGroupId = null;
    if (!user) {
      const gn = await lookupGroupNumber(to);
      if (gn) { user = gn.user; directGroupId = gn.group.id; }
    }
    // STOP and its variants are intercepted by the carrier, which blocks the
    // number before our next send even goes out. Flag the contact so
    // broadcasts skip their texts; phone calls still reach them. We send no
    // reply - the carrier sends its own, and answering a STOP is not allowed.
    const OPT_OUT_WORDS = ['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT'];
    if (user && OPT_OUT_WORDS.includes(body.toUpperCase())) {
      await pool.query(
        `UPDATE contacts SET undeliverable_code = '21610', undeliverable_at = NOW()
           WHERE user_id = $1
             AND right(regexp_replace(phone_number, '\\D', '', 'g'), 10)
               = right(regexp_replace($2, '\\D', '', 'g'), 10)`,
        [user.id, from]
      ).catch((e) => console.error('could not flag opt-out:', e.message));
      console.log('opt-out flagged for', from);
      return res.type('text/xml').send(twiml.toString());
    }

    // Attachments are handled before the text paths below, all of which
    // require a body an attachment does not have.
    const media = inboundMedia(req.body);
    if (user && media.length) {
      try {
        const saved = await saveInboundMedia({ user, from, body, media });
        if (saved && saved.trusted) {
          twiml.message(`Saved to Wonder Solutions as message ${saved.id}.`);
        }
      } catch (err) {
        console.error('inbound media save failed:', err);
      }
      return res.type('text/xml').send(twiml.toString());
    }

    if (user && directGroupId && body) {
       const reply = await handleGroupPost({ user, from, body, directGroupId });
      if (reply !== null) {
        if (reply) twiml.message(reply);
        return res.type('text/xml').send(twiml.toString());
      }
    }
    if (user && body) {
      const { rows: trustedRows } = await pool.query(
        'SELECT 1 FROM trusted_phones WHERE phone_number = $1 AND user_id = $2', [from, user.id]
      );
      const isTrusted = trustedRows.length > 0;

      const { rows: sessionRows } = await pool.query(
        'SELECT * FROM sms_send_sessions WHERE user_id = $1 AND from_phone_number = $2', [user.id, from]
      );
      if (isTrusted && sessionRows.length) {
        const reply = await handleSmsSendStep(sessionRows[0], body, user.id, from);
        twiml.message(reply);
        return res.type('text/xml').send(twiml.toString());
      }

      const shortcut = isTrusted ? parseSendShortcut(body) : null;
      if (shortcut) {
        const built = await buildShortcutSession(shortcut, user.id);
        if (built.error) {
          twiml.message(built.error);
          return res.type('text/xml').send(twiml.toString());
        }
        const { rows: msgRows } = await pool.query(
          `INSERT INTO messages (title, type, text_content, user_id) VALUES ('Texted in', 'sms', $1, $2) RETURNING id`,
          [shortcut.text, user.id]
        );
        const data = { ...built.data, message_id: msgRows[0].id };
        await pool.query(
          `INSERT INTO sms_send_sessions (user_id, from_phone_number, step, data)
           VALUES ($1, $2, 'shortcut_confirm', $3)
           ON CONFLICT (user_id, from_phone_number) DO UPDATE SET step = 'shortcut_confirm', data = $3, updated_at = NOW()`,
          [user.id, from, JSON.stringify(data)]
        );
        twiml.message(await shortcutSummary(data, user.id));
        return res.type('text/xml').send(twiml.toString());
      }

      if (isTrusted && /^#send\b/i.test(body)) {
        const cleanBody = body.replace(/^#send\b/i, '').trim();
        const { rows: msgRows } = await pool.query(
          `INSERT INTO messages (title, type, text_content, user_id) VALUES ($1, 'sms', $2, $3) RETURNING id`,
          [`Texted in`, cleanBody || '(no text)', user.id]
        );
        await pool.query(
          `INSERT INTO sms_send_sessions (user_id, from_phone_number, step, data)
           VALUES ($1, $2, 'target_type', $3)
           ON CONFLICT (user_id, from_phone_number) DO UPDATE SET step = $4, data = $5, updated_at = NOW()`,
          [user.id, from, JSON.stringify({ message_id: msgRows[0].id }), 'target_type', JSON.stringify({ message_id: msgRows[0].id })]
        );
        twiml.message(targetTypePrompt());
        return res.type('text/xml').send(twiml.toString());
      }

      if (isTrusted) {
        // A contact saved by phone in the last half hour is waiting on a name,
        // so a plain reply is treated as that name rather than a new message.
        const { rows: pending } = await pool.query(
          `SELECT id, phone_number FROM contacts
            WHERE user_id = $1 AND name_requested_at IS NOT NULL
              AND name_requested_at > NOW() - INTERVAL '30 minutes'
            ORDER BY name_requested_at DESC LIMIT 1`,
          [user.id]
        );

        if (pending.length && body.length <= 60) {
          const parts = body.trim().split(/\s+/);
          const firstName = parts.shift();
          const lastName = parts.length ? parts.join(' ') : null;
          await pool.query(
            `UPDATE contacts SET first_name = $1, last_name = $2, name = $3, name_requested_at = NULL WHERE id = $4`,
            [firstName, lastName, body.trim(), pending[0].id]
          );
          twiml.message(`Saved — ${pending[0].phone_number} is now ${body.trim()}.`);
          return res.type('text/xml').send(twiml.toString());
        }

        await pool.query(
          `INSERT INTO messages (title, type, text_content, user_id) VALUES ($1, 'sms', $2, $3)`,
          [`Texted in`, body, user.id]
        );
        twiml.message('Saved to Wonder Solutions as a new text message.');
            } else {
        const groupReply = await handleGroupPost({ user, from, body });
        if (groupReply !== null) {
          if (groupReply) twiml.message(groupReply);
          return res.type('text/xml').send(twiml.toString());
        }
        const { rows: contactRows } = await pool.query(
          `SELECT id FROM contacts WHERE user_id = $2 AND regexp_replace(phone_number, '\\D', '', 'g') LIKE '%' || right(regexp_replace($1, '\\D', '', 'g'), 10)`,
          [from, user.id]
        );
        const contactId = contactRows[0]?.id || null;
        await pool.query(
          `INSERT INTO messages (title, type, text_content, user_id, is_reply, from_phone_number, reply_contact_id)
           VALUES ($1, 'sms', $2, $3, TRUE, $4, $5)`,
          [`Reply`, body, user.id, from, contactId]
        );
      }
    }
  } catch (err) {
    console.error('sms-incoming error:', err);
  }

  res.type('text/xml').send(twiml.toString());
});

router.post('/incoming-status', async (req, res) => {
  const { CallSid, CallStatus, CallDuration } = req.body;

  // The host's leg leaves the room every time he opens the keypad menu, so
  // the conference is closed here, when his call actually ends.
  if (CallStatus === 'completed') {
    try {
      const { rows: hosted } = await pool.query(
        `SELECT id, twilio_conference_sid FROM conferences
          WHERE host_call_sid = $1 AND status <> 'ended'`,
        [CallSid]
      );
      for (const conf of hosted) {
        if (conf.twilio_conference_sid) {
          try {
            await twilio((process.env.TWILIO_ACCOUNT_SID || '').trim(), (process.env.TWILIO_AUTH_TOKEN || '').trim())
              .conferences(conf.twilio_conference_sid).update({ status: 'completed' });
          } catch (e) {
            console.error('could not close conference on host hangup:', e.message);
          }
        }
        await pool.query(`UPDATE conferences SET status = 'ended' WHERE id = $1`, [conf.id]);
      }
    } catch (e) {
      console.error('host hangup check failed:', e.message);
    }
  }
  try {
    let cost = null;
    if (CallStatus === 'completed') {
      const { rows: callInRows } = await pool.query('SELECT user_id FROM call_ins WHERE call_sid = $1', [CallSid]);
      if (callInRows.length) {
        try {
          const client = twilio((process.env.TWILIO_ACCOUNT_SID || '').trim(), (process.env.TWILIO_AUTH_TOKEN || '').trim());
          const callResource = await client.calls(CallSid).fetch();
          cost = callResource.price ? Math.abs(parseFloat(callResource.price)) : null;
        } catch (fetchErr) {
          console.error('Could not fetch call-in price:', fetchErr.message);
        }
      }
    }
    await pool.query(
      `UPDATE call_ins SET status = $1, duration_seconds = $2, cost = COALESCE($3, cost), ended_at = NOW() WHERE call_sid = $4`,
      [CallStatus, CallDuration ? parseInt(CallDuration, 10) : null, cost, CallSid]
    );
  } catch (err) {
    console.error('incoming-status webhook error:', err);
  }
  res.status(200).end();
});

// Twilio doesn't have a price ready when a call completes — it lands minutes
// to hours later. The incoming-status webhook only asks once, so this sweeps
// up call-ins that finished a while ago and still have no cost.
async function backfillCallInPrices() {
  try {
    const { rows } = await pool.query(
      `SELECT call_sid FROM call_ins
        WHERE cost IS NULL
          AND ended_at IS NOT NULL
          AND ended_at < NOW() - INTERVAL '30 minutes'
          AND ended_at > NOW() - INTERVAL '7 days'
        ORDER BY ended_at DESC
        LIMIT 25`
    );
    if (!rows.length) return;

    const client = twilio((process.env.TWILIO_ACCOUNT_SID || '').trim(), (process.env.TWILIO_AUTH_TOKEN || '').trim());
    for (const row of rows) {
      try {
        const call = await client.calls(row.call_sid).fetch();
        if (call.price != null) {
          await pool.query(
            'UPDATE call_ins SET cost = $1 WHERE call_sid = $2',
            [Math.abs(parseFloat(call.price)), row.call_sid]
          );
        }
      } catch (err) {
        console.error(`Could not fetch price for ${row.call_sid}:`, err.message);
      }
    }
  } catch (err) {
    console.error('backfillCallInPrices error:', err);
  }
}

setInterval(backfillCallInPrices, 15 * 60 * 1000);
setTimeout(backfillCallInPrices, 60 * 1000);


// Callers waiting on hold for a conference that never started are hung up
// after this long, so a forgotten phone doesn't stay connected all night.
const HOLD_LIMIT_MINUTES = 5;

async function dropStaleHolds() {
  try {
    const { rows } = await pool.query(
      `SELECT ci.id, ci.call_sid
         FROM call_ins ci JOIN conferences c ON c.id = ci.conference_id
        WHERE ci.hold_started_at IS NOT NULL
          AND ci.hold_started_at < NOW() - make_interval(mins => $1)
          AND c.status NOT IN ('active', 'ended')`,
      [HOLD_LIMIT_MINUTES]
    );
    if (!rows.length) return;
    const client = confTwilioClient();
    for (const row of rows) {
      try {
        await client.calls(row.call_sid).update({
          twiml: '<Response><Say>The conference has not started yet. Please call back later. Goodbye.</Say><Hangup/></Response>',
        });
        console.log('hold timeout: hung up', row.call_sid);
      } catch (e) {
        // The caller may have hung up already, which Twilio reports as a 404.
        if (e.status !== 404) console.error('hold timeout failed for', row.call_sid, e.message);
      }
      await pool.query('UPDATE call_ins SET hold_started_at = NULL WHERE id = $1', [row.id]);
    }
  } catch (err) {
    console.error('dropStaleHolds error:', err);
  }
}

router.dropStaleHolds = dropStaleHolds;
module.exports = router;
