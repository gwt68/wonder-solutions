/* ==================================================================
 * mmsMedia.js - the small companion file used for picture messages
 * ==================================================================
 * Carriers cap MMS attachments far below what a recording weighs. A
 * minute of uploaded audio is routinely over a megabyte, and the
 * carriers refuse anything much past 300 KB: one 1.07 MB recording sent
 * from here failed for all 179 recipients, with no error recorded.
 *
 * So picture messages carry a compressed copy instead. A minute of
 * speech at 32 kbps mono is about 235 KB, which clears every carrier
 * tier on both providers; a 300 KB file is known to have delivered from
 * this account, and the 1.07 MB one is known not to have.
 *
 * Plain audio rather than an MP4 wrapper on purpose: Telnyx confirmed
 * that wrapping audio in MP4 is an undocumented edge case their
 * transcoder may strip, while compressed audio is the documented route.
 *
 * The recording itself is never touched. Phone calls still play the
 * original at full quality; this is only what goes out over MMS.
 * ================================================================== */

const { spawn } = require('child_process');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const ffmpegPath = require('ffmpeg-static');
const pool = require('../db/pool');

// Telnyx's strictest carrier tier is 300 KB and Twilio advises 600 KB,
// so staying under 300 KB clears every carrier on either provider.
const TARGET_BYTES = 300 * 1024;

// Tried in order until one fits. Speech falls apart below 24k, so a
// recording that still will not fit is reported rather than mangled
// into something unlistenable.
const BITRATES = ['32k', '24k'];

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', (d) => { stderr += d.toString(); });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code === 0) return resolve();
      reject(new Error(`ffmpeg exited ${code}: ${stderr.slice(-400)}`));
    });
  });
}

/**
 * Encodes audio into the smallest MP4 that still sounds like speech.
 * Returns { ok: true, buffer, bytes, bitrate } or { ok: false, bytes }
 * when even the lowest bitrate is over the carrier limit.
 */
async function encode(audioBuffer) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mms-'));
  const inPath = path.join(dir, 'input');
  let smallest = null;

  try {
    await fs.writeFile(inPath, audioBuffer);

    for (const bitrate of BITRATES) {
      const outPath = path.join(dir, `out-${bitrate}.mp3`);
      await runFfmpeg([
        '-y', '-i', inPath,
        '-c:a', 'libmp3lame', '-b:a', bitrate, '-ac', '1', '-ar', '22050',
        outPath,
      ]);

      const buffer = await fs.readFile(outPath);
      if (buffer.length <= TARGET_BYTES) {
        return { ok: true, buffer, bytes: buffer.length, bitrate };
      }
      smallest = buffer.length;
    }

    return { ok: false, bytes: smallest };
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Converts anything ffmpeg can read into speech-grade mono MP3.
 * Phones send voice notes as AMR or 3GPP, which browsers cannot play and
 * Twilio's call playback does not accept, so inbound audio is converted
 * on arrival rather than stored in a format only MMS can use.
 */
async function toMp3(buffer, bitrate = '32k') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'conv-'));
  const inPath = path.join(dir, 'input');
  const outPath = path.join(dir, 'output.mp3');
  try {
    await fs.writeFile(inPath, buffer);
    await runFfmpeg([
      '-y', '-i', inPath,
      '-c:a', 'libmp3lame', '-b:a', bitrate, '-ac', '1', '-ar', '22050',
      outPath,
    ]);
    return await fs.readFile(outPath);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Pulls a message's audio, wherever it lives, into memory. */
async function loadAudio(message) {
  if (message.audio_data) return message.audio_data;
  if (!message.audio_url) return null;

  const sid = (process.env.TWILIO_ACCOUNT_SID || '').trim();
  const token = (process.env.TWILIO_AUTH_TOKEN || '').trim();
  if (!sid || !token) throw new Error('Missing Twilio credentials');

  const auth = Buffer.from(`${sid}:${token}`).toString('base64');
  const res = await fetch(message.audio_url, { headers: { Authorization: `Basic ${auth}` } });
  if (!res.ok) throw new Error(`Twilio returned ${res.status} for the recording`);
  return Buffer.from(await res.arrayBuffer());
}

/**
 * Builds and stores the companion file for one message. Safe to call
 * and forget: every outcome is recorded in mms_media_state so the send
 * path and the UI can tell ready from too-long from broken, and a
 * failure here never blocks saving the recording itself.
 */
async function generateForMessage(messageId) {
  try {
    const { rows } = await pool.query(
      'SELECT id, audio_data, audio_mime_type, audio_url FROM messages WHERE id = $1', [messageId]
    );
    if (!rows.length) return;

    const audio = await loadAudio(rows[0]);
    if (!audio || !audio.length) return;

    // A voice note recorded on a phone arrives already compressed, often
    // well under the limit. Re-encoding one only makes it bigger and
    // worse, so anything that already fits is kept exactly as it is.
    if (audio.length <= TARGET_BYTES) {
      await pool.query(
        `UPDATE messages SET mms_media = $1, mms_media_mime = $2,
                mms_media_bytes = $3, mms_media_state = 'ready'
          WHERE id = $4`,
        [audio, rows[0].audio_mime_type || 'audio/mpeg', audio.length, messageId]
      );
      console.log(`mms media: message ${messageId} already fits at ${audio.length} bytes, kept as is`);
      return;
    }

    const result = await encode(audio);

    if (!result.ok) {
      await pool.query(
        `UPDATE messages SET mms_media = NULL, mms_media_mime = NULL,
                mms_media_bytes = $1, mms_media_state = 'too_long'
          WHERE id = $2`,
        [result.bytes, messageId]
      );
      console.warn(`mms media: message ${messageId} is too long for MMS (${result.bytes} bytes at the lowest bitrate)`);
      return;
    }

    await pool.query(
      `UPDATE messages SET mms_media = $1, mms_media_mime = 'audio/mpeg',
              mms_media_bytes = $2, mms_media_state = 'ready'
        WHERE id = $3`,
      [result.buffer, result.bytes, messageId]
    );
    console.log(`mms media: message ${messageId} ready, ${result.bytes} bytes at ${result.bitrate}`);
  } catch (err) {
    console.error(`mms media: message ${messageId} failed:`, err.message);
    await pool.query(
      `UPDATE messages SET mms_media_state = 'failed' WHERE id = $1`, [messageId]
    ).catch(() => {});
  }
}

module.exports = { generateForMessage, encode, toMp3, TARGET_BYTES };
