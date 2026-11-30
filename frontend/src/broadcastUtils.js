// Groups raw /api/sends rows (one row per recipient) into broadcasts —
// one entry per actual "Send" action, with all its recipients nested inside.
const TERMINAL_DELIVERY = ['delivered', 'undelivered', 'failed', 'completed', 'busy', 'no-answer', 'canceled'];

/* Twilio does not always send a final receipt. An account suspension
   mid-broadcast leaves rows sitting at "queued" indefinitely, and one
   missing callback was enough to keep a finished broadcast Active for
   ever. After a day, treat a send as resolved whatever Twilio says. */
const STALE_AFTER_MS = 24 * 60 * 60 * 1000;

function isStale(r) {
  const t = r.sent_at || r.created_at;
  return t ? Date.now() - new Date(t).getTime() > STALE_AFTER_MS : false;
}

function computeOverallStatus(b) {
  const total = b.total;
  const scheduledCount = b.counts.scheduled || 0;
  const canceledCount = b.counts.canceled || 0;

  if (scheduledCount === total && total > 0) return 'scheduled';
  if (canceledCount === total && total > 0) return 'canceled';

  const allResolved = b.recipients.every((r) => {
    if (r.status === 'scheduled') return false;
    if (r.status === 'canceled') return true;
    if (r.status === 'failed') return true;
    if (TERMINAL_DELIVERY.includes(r.status)) return true;
    if (TERMINAL_DELIVERY.includes(r.delivery_status)) return true;
    return isStale(r);
  });

  return allResolved ? 'completed' : 'active';
}


export function groupSendsIntoBroadcasts(sends) {
  const map = new Map();

  for (const s of sends) {
    const key = s.batch_id || `legacy-${s.id}`;
    if (!map.has(key)) {
      map.set(key, {
        batchId: key,
        messageId: s.message_id,
        messageTitle: s.message_title,
        messageType: s.message_type,
        messageText: s.message_text,
        messageAudioUrl: s.message_audio_url,
        messageHasUploadedAudio: s.message_has_uploaded_audio,
        messageHasImage: s.message_has_image,
        createdAt: s.created_at,
        scheduledAt: s.scheduled_at,
        latestSentAt: s.sent_at,
        recipients: [],
      });
    }
    const broadcast = map.get(key);
    broadcast.recipients.push(s);
    if (s.sent_at && (!broadcast.latestSentAt || new Date(s.sent_at) > new Date(broadcast.latestSentAt))) {
      broadcast.latestSentAt = s.sent_at;
    }
  }

  const broadcasts = [...map.values()];
  for (const b of broadcasts) {
    b.counts = b.recipients.reduce((acc, r) => {
      acc[r.status] = (acc[r.status] || 0) + 1;
      return acc;
    }, {});
    b.total = b.recipients.length;
    // A carrier can accept a message and then fail to deliver it, so a failure
    // is either a rejected send or a bad delivery receipt.
    b.failedCount = b.recipients.filter((r) => r.status === 'failed' || ['failed', 'undelivered'].includes(r.delivery_status)).length;
    b.sortTime = b.scheduledAt || b.latestSentAt || b.createdAt;
    b.totalCost = b.recipients.reduce((sum, r) => sum + (r.cost ? parseFloat(r.cost) : 0), 0);
    b.costUnit = b.recipients.find((r) => r.cost_unit)?.cost_unit || 'USD';

    b.methodCounts = b.recipients.reduce((acc, r) => {
      acc[r.effective_method] = (acc[r.effective_method] || 0) + 1;
      return acc;
    }, {});
    const distinctMethods = Object.keys(b.methodCounts);
    b.singleMethod = distinctMethods.length === 1 ? distinctMethods[0] : null;
    b.overallStatus = computeOverallStatus(b);
  }

  broadcasts.sort((a, b) => new Date(b.sortTime) - new Date(a.sortTime));
  return broadcasts;
}


// Builds the same broadcast shape from a single /sends/batches summary row.
// The counts, cost and reply total are worked out in SQL across the whole
// batch, so they stay correct even though `recipients` is empty until the
// row is opened and its people are fetched.
export function batchRowToBroadcast(row) {
  const total = row.recipients || 0;
  const counts = {
    sent: row.sent || 0,
    failed: row.failed || 0,
    scheduled: row.scheduled || 0,
    canceled: row.canceled || 0,
  };

  let overallStatus = 'completed';
  if (total > 0 && counts.scheduled === total) overallStatus = 'scheduled';
  else if (total > 0 && counts.canceled === total) overallStatus = 'canceled';
  else if (counts.sent + counts.failed + counts.canceled < total) overallStatus = 'active';

  return {
    batchId: row.batch_id,
    userId: row.user_id,
    messageId: row.message_id,
    messageTitle: row.message_title,
    messageType: row.message_type,
    messageText: row.message_text,
    messageAudioUrl: row.message_audio_url,
    messageHasUploadedAudio: row.message_has_uploaded_audio,
    messageHasImage: row.message_has_image,
    createdAt: row.sort_time,
    scheduledAt: row.scheduled_at,
    latestSentAt: row.latest_sent_at,
    sortTime: row.sort_time,
    counts,
    total,
    failedCount: counts.failed,
    totalCost: Math.abs(parseFloat(row.total_cost) || 0),
    pendingCost: row.pending_cost || 0,
    costUnit: row.cost_unit || 'USD',
    replyCountTotal: row.reply_count || 0,
    singleMethod: row.method_count === 1 ? row.single_method : null,
    overallStatus,
    recipients: [],
    recipientsLoaded: false,
  };
}
