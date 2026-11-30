import React, { useEffect, useMemo, useState } from 'react';
import * as XLSX from 'xlsx';
import { api, audioUrl, imageUrl } from '../api.js';
import { batchRowToBroadcast } from '../broadcastUtils.js';
import CalledIn from './CalledIn.jsx';
import DateRangeFilter, { resolveDateRange, inDateRange } from '../DateRangeFilter.jsx';
import { t, tf } from '../i18n.js';

function getDeliveryLabels() {
  return {
    queued: t('delivery_queued'), sending: t('delivery_sending'), sent: t('delivery_sent'),
    delivered: t('delivery_delivered'), undelivered: t('delivery_undelivered'), failed: t('delivery_failed'),
    initiated: t('delivery_initiated'), ringing: t('delivery_ringing'), 'in-progress': t('delivery_in_progress'),
    answered: t('delivery_answered'), completed: t('delivery_completed'), busy: t('delivery_busy'),
    'no-answer': t('delivery_no_answer'), canceled: t('delivery_canceled'),
  };
}

function getAnsweredByLabels() {
  return {
    human: t('answered_human'),
    machine_start: t('answered_machine'),
    machine_end_beep: t('answered_machine'),
    machine_end_silence: t('answered_machine'),
    machine_end_other: t('answered_machine'),
    fax: t('answered_fax'),
    unknown: t('answered_unknown'),
  };
}

function getMethodLabels() {
  return { sms: t('type_sms'), call: t('type_call'), voice_note: t('type_voice_note') };
}
const METHOD_ICONS = { sms: 'ti-message', call: 'ti-phone', voice_note: 'ti-microphone' };

function formatDuration(seconds) {
  if (!seconds && seconds !== 0) return null;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

// Column keys used by the picker, the table and the export.
// `cost` is admin-only and is filtered out for everyone else.
function getAllColumns() {
  return [
    { key: 'date', label: 'Date', default: true, sortable: true, adminOnly: false },
    { key: 'message', label: 'Message', default: true, sortable: true, adminOnly: false },
    { key: 'type', label: 'Type', default: true, sortable: true, adminOnly: false },
    { key: 'recipients', label: 'Recipients', default: true, sortable: true, adminOnly: false },
    { key: 'sent', label: 'Sent', default: true, sortable: true, adminOnly: false },
    { key: 'failed', label: 'Failed', default: true, sortable: true, adminOnly: false },
    { key: 'scheduled', label: 'Scheduled', default: false, sortable: true, adminOnly: false },
    { key: 'replies', label: 'Replies', default: false, sortable: true, adminOnly: false },
    { key: 'cost', label: 'Cost', default: true, sortable: true, adminOnly: true },
  ];
}

const STORAGE_KEY = 'wonder_history_columns';

function broadcastDate(b) {
  const raw = b.latestSentAt || b.scheduledAt;
  return raw ? new Date(raw) : null;
}

// Sorts the recipients inside an expanded broadcast.
function sortRecipients(list, field, dir) {
  const mult = dir === 'asc' ? 1 : -1;
  return [...list].sort((a, b) => {
    let av;
    let bv;
    switch (field) {
      case 'phone': av = a.phone_number || ''; bv = b.phone_number || ''; break;
      case 'type': av = a.effective_method || ''; bv = b.effective_method || ''; break;
      case 'status': av = a.status || ''; bv = b.status || ''; break;
      case 'delivery': av = a.delivery_status || ''; bv = b.delivery_status || ''; break;
      case 'duration': av = a.call_duration || 0; bv = b.call_duration || 0; break;
      case 'answered': av = a.answered_by || ''; bv = b.answered_by || ''; break;
      case 'cost': av = Math.abs(parseFloat(a.cost) || 0); bv = Math.abs(parseFloat(b.cost) || 0); break;
      case 'contact':
      default:
        av = (a.contact_name || a.phone_number || '').toLowerCase();
        bv = (b.contact_name || b.phone_number || '').toLowerCase();
    }
    if (av < bv) return -1 * mult;
    if (av > bv) return 1 * mult;
    return 0;
  });
}

function replyCount(b) {
  return b.replyCountTotal || 0;
}

// Twilio returns price on a later status callback, so a just-sent broadcast
// can have rows with no cost yet. Track that so the total isn't read as final.
function costSummary(b) {
  const pending = b.pendingCost || 0;
  return {
    total: b.totalCost || 0,
    charged: Math.max((b.counts.sent || 0) - pending, 0),
    pending,
  };
}

export default function History({ onNavigateToConversation, isAdmin = false }) {
  const canViewCosts = isAdmin || (() => {
    try { return JSON.parse(localStorage.getItem('wonder_permissions') || '{}').can_view_costs === true; }
    catch { return false; }
  })();
  const [view, setView] = useState('outgoing');
  const DELIVERY_LABELS = getDeliveryLabels();
  const ANSWERED_BY_LABELS = getAnsweredByLabels();
  const METHOD_LABELS = getMethodLabels();

  // voice_note is the MMS method for both audio and photos, so a photo
  // broadcast should not be labelled "Voice note".
  const methodLabel = (method, hasImage) => (
    method === 'voice_note' && hasImage ? t('type_image') : (METHOD_LABELS[method] || method || '')
  );
  const methodIcon = (method, hasImage) => (
    method === 'voice_note' && hasImage ? 'ti-photo' : (METHOD_ICONS[method] || 'ti-send')
  );
  const ALL_COLUMNS = getAllColumns().filter((c) => !c.adminOnly || canViewCosts);
  const DEFAULT_VISIBLE = ALL_COLUMNS.filter((c) => c.default).map((c) => c.key);

  const [batches, setBatches] = useState([]);
  const [recipientsByBatch, setRecipientsByBatch] = useState({});
  const [loadingRecipients, setLoadingRecipients] = useState(new Set());
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [expanded, setExpanded] = useState(new Set());
  const [expandedReplyId, setExpandedReplyId] = useState(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [sortField, setSortField] = useState('date');
  const [sortDir, setSortDir] = useState('desc');
  const [columnsOpen, setColumnsOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [statusFilter, setStatusFilter] = useState('all');
  const [recipSortField, setRecipSortField] = useState('contact');
  const [recipSortDir, setRecipSortDir] = useState('asc');  
  const [datePreset, setDatePreset] = useState('all');
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');
  const [userFilter, setUserFilter] = useState('me');
  const [users, setUsers] = useState([]);
  const [cancelingBatch, setCancelingBatch] = useState(null);
  const [editingBatch, setEditingBatch] = useState(null);
  const [visibleCols, setVisibleCols] = useState(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      const parsed = saved ? JSON.parse(saved) : null;
      return parsed || getAllColumns().filter((c) => c.default).map((c) => c.key);
    } catch {
      return getAllColumns().filter((c) => c.default).map((c) => c.key);
    }
  });

  // Never show a stored `cost` column to a non-admin.
  const shownCols = visibleCols.filter((k) => ALL_COLUMNS.some((c) => c.key === k));

  function toggleColumn(key) {
    setVisibleCols((prev) => {
      const next = prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key];
      try { localStorage.setItem(STORAGE_KEY, JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  }

  function handleSort(field) {
    if (sortField === field) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortField(field);
      setSortDir(field === 'date' ? 'desc' : 'asc');
    }
  }

  function sortArrow(field) {
    if (sortField !== field) return null;
    return <span className="sort-arrow">{sortDir === 'asc' ? '▲' : '▼'}</span>;
  }

  function onOpenConversation(contactId) {
    if (onNavigateToConversation) onNavigateToConversation(contactId);
  }

  // The list pulls one row per broadcast, never the individual sends. A few
  // large broadcasts used to be enough to push older ones out of the query
  // entirely; now the recipients are fetched per broadcast, when you open one.
  async function load() {
    setLoading(true);
    try {
      const userIdParam = userFilter === 'me' ? null : userFilter;
      setBatches(await api.sends.batches(userIdParam, debouncedQuery));
      setRecipientsByBatch({});
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { load(); }, [userFilter, debouncedQuery]);

  // Searching runs on the server, so wait for a pause in the typing.
  useEffect(() => {
    const id = setTimeout(() => setDebouncedQuery(searchQuery.trim()), 300);
    return () => clearTimeout(id);
  }, [searchQuery]);

  async function loadRecipients(batchId) {
    if (recipientsByBatch[batchId]) return recipientsByBatch[batchId];
    setLoadingRecipients((prev) => new Set(prev).add(batchId));
    try {
      const rows = await api.sends.batchRecipients(batchId);
      setRecipientsByBatch((prev) => ({ ...prev, [batchId]: rows }));
      return rows;
    } catch (err) {
      setError(err.message);
      return [];
    } finally {
      setLoadingRecipients((prev) => {
        const next = new Set(prev);
        next.delete(batchId);
        return next;
      });
    }
  }

  // After changing one recipient, reload the summary and re-open whatever
  // the person had expanded, so the row they are looking at stays filled in.
  async function reloadKeepingOpen() {
    const open = [...expanded];
    await load();
    await Promise.all(open.map((id) => loadRecipients(id)));
  }

  useEffect(() => {
    if (isAdmin) {
      api.users.list().then(setUsers).catch(() => {});
    }
  }, [isAdmin]);

  async function handleDeleteRecipient(id) {
    if (!confirm(t('history_confirm_remove_recipient'))) return;
    try {
      await api.sends.remove(id);
      await reloadKeepingOpen();
    } catch (err) {
      setError(err.message);
    }
  }

  async function handleCancelBatch(batchId) {
    if (!confirm('Cancel this scheduled broadcast? Recipients who have not been sent to yet will not receive it.')) return;
    setCancelingBatch(batchId);
    setError('');
    try {
      await api.sends.cancelBatch(batchId);
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setCancelingBatch(null);
    }
  }

  function toggleExpand(batchId) {
    const opening = !expanded.has(batchId);
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(batchId)) next.delete(batchId); else next.add(batchId);
      return next;
    });
    if (opening) loadRecipients(batchId);
  }

  const allBroadcasts = useMemo(
    () => batches.map((row) => {
      const b = batchRowToBroadcast(row);
      const loaded = recipientsByBatch[b.batchId];
      if (loaded) {
        b.recipients = loaded;
        b.recipientsLoaded = true;
      }
      return b;
    }),
    [batches, recipientsByBatch]
  );

  const visibleBroadcasts = useMemo(() => {
    // The search runs on the server, so everything here already matched.
    let filtered = [...allBroadcasts];
    if (statusFilter !== 'all') {
      filtered = filtered.filter((b) => b.overallStatus === statusFilter);
    }

    const range = resolveDateRange(datePreset, customFrom, customTo);
    if (range.from || range.to) {
      filtered = filtered.filter((b) => inDateRange(broadcastDate(b), range));
    }

    const dir = sortDir === 'asc' ? 1 : -1;
    filtered.sort((a, b) => {
      let av;
      let bv;
      switch (sortField) {
        case 'message':
          av = (a.messageTitle || '').toLowerCase();
          bv = (b.messageTitle || '').toLowerCase();
          break;
        case 'type':
          av = a.singleMethod || 'zz';
          bv = b.singleMethod || 'zz';
          break;
        case 'recipients': av = a.total; bv = b.total; break;
        case 'sent': av = a.counts.sent; bv = b.counts.sent; break;
        case 'failed': av = a.failedCount; bv = b.failedCount; break;
        case 'scheduled': av = a.counts.scheduled; bv = b.counts.scheduled; break;
        case 'replies': av = replyCount(a); bv = replyCount(b); break;
        case 'cost': av = costSummary(a).total; bv = costSummary(b).total; break;
        case 'date':
        default: {
          const ad = broadcastDate(a);
          const bd = broadcastDate(b);
          av = ad ? ad.getTime() : 0;
          bv = bd ? bd.getTime() : 0;
          break;
        }
      }
      if (av < bv) return -1 * dir;
      if (av > bv) return 1 * dir;
      return 0;
    });
    return filtered;
  }, [allBroadcasts, searchQuery, sortField, sortDir, statusFilter, datePreset, customFrom, customTo]);

  const grandTotal = useMemo(
    () => visibleBroadcasts.reduce((sum, b) => sum + costSummary(b).total, 0),
    [visibleBroadcasts]
  );

  function cellValue(b, key) {
    const cs = costSummary(b);
    switch (key) {
      case 'date': {
        const d = broadcastDate(b);
        return d ? d.toLocaleString() : '';
      }
      case 'message': return b.messageTitle || t('label_untitled_message');
      case 'type': return b.singleMethod ? (methodLabel(b.singleMethod, b.messageHasImage)) : t('history_mixed_methods');
      case 'recipients': return b.total;
      case 'sent': return b.counts.sent;
      case 'failed': return b.failedCount;
      case 'scheduled': return b.counts.scheduled;
      case 'replies': return replyCount(b);
      case 'cost': return cs.total ? Number(cs.total.toFixed(4)) : 0;
      default: return '';
    }
  }

  function exportVisible() {
    const cols = ALL_COLUMNS.filter((c) => shownCols.includes(c.key));
    const rows = visibleBroadcasts.map((b) => {
      const row = {};
      cols.forEach((c) => { row[c.label] = cellValue(b, c.key); });
      return row;
    });
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), 'Broadcasts');
    XLSX.writeFile(wb, `history-${new Date().toISOString().slice(0, 10)}.xlsx`);
    setExportOpen(false);
  }

async function exportSingleBroadcast(b) {
    const recips = await loadRecipients(b.batchId);
    const d = broadcastDate(b);
    const rows = recips.map((r) => {
      const row = {
        Date: d ? d.toLocaleString() : '',
        Message: b.messageTitle || t('label_untitled_message'),
        Contact: r.contact_name || '',
        Phone: r.phone_number,
        Type: methodLabel(r.effective_method, b.messageHasImage),
        Status: r.status || '',
        Delivery: r.delivery_status ? (DELIVERY_LABELS[r.delivery_status] || r.delivery_status) : '',
        Duration: formatDuration(r.call_duration) || '',
        'Answered by': r.answered_by ? (ANSWERED_BY_LABELS[r.answered_by] || r.answered_by) : '',
        Reply: r.reply_text || '',
        Error: r.error_message || '',
      };
      if (canViewCosts) {
        const n = r.cost === null || r.cost === undefined || r.cost === '' ? '' : Math.abs(parseFloat(r.cost));
        row.Cost = Number.isNaN(n) ? '' : n;
      }
      return row;
    });
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), 'Recipients');
    const safeTitle = (b.messageTitle || 'broadcast').replace(/[\\/*?[\]:]/g, '').slice(0, 40);
    XLSX.writeFile(wb, `${safeTitle}-${new Date().toISOString().slice(0, 10)}.xlsx`);
  }

  async function exportEverything() {
    if (allBroadcasts.length > 25 && !window.confirm(
      `This collects the recipients of all ${allBroadcasts.length} broadcasts and may take a moment. Carry on?`
    )) return;
    const cols = ALL_COLUMNS; // every column, admin-filtered
    const summary = allBroadcasts.map((b) => {
      const row = {};
      cols.forEach((c) => { row[c.label] = cellValue(b, c.key); });
      return row;
    });

    const detail = [];
    for (const b of allBroadcasts) {
      const d = broadcastDate(b);
      // eslint-disable-next-line no-await-in-loop
      const recips = await loadRecipients(b.batchId);
      recips.forEach((r) => {
        const row = {
          Date: d ? d.toLocaleString() : '',
          Message: b.messageTitle || t('label_untitled_message'),
          Contact: r.contact_name || '',
          Phone: r.phone_number,
          Type: methodLabel(r.effective_method, b.messageHasImage),
          Status: r.status || '',
          Delivery: r.delivery_status ? (DELIVERY_LABELS[r.delivery_status] || r.delivery_status) : '',
          Duration: formatDuration(r.call_duration) || '',
          'Answered by': r.answered_by ? (ANSWERED_BY_LABELS[r.answered_by] || r.answered_by) : '',
          Reply: r.reply_text || '',
          Error: r.error_message || '',
        };
        if (canViewCosts) {
          const n = r.cost === null || r.cost === undefined || r.cost === '' ? '' : Math.abs(parseFloat(r.cost));
          row.Cost = Number.isNaN(n) ? '' : n;
        }
        detail.push(row);
      });
    }

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(summary), 'Broadcasts');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(detail), 'Recipients');
    XLSX.writeFile(wb, `history-full-${new Date().toISOString().slice(0, 10)}.xlsx`);
    setExportOpen(false);
  }

  async function handleRetryBatch(batchId) {
    if (!window.confirm('Resend to everyone who failed in this broadcast?')) return;
    try {
      const r = await api.sends.retryBatch(batchId);
      alert(`Resending to ${r.retried} contact${r.retried === 1 ? '' : 's'}.`);
      reloadKeepingOpen();
    } catch (err) {
      alert(err.message);
    }
  }

  async function handleRetryOne(id) {
    try {
      const r = await api.sends.retryOne(id);
      if (r.status !== 'sent') alert(r.error_message || 'Still failing.');
      reloadKeepingOpen();
    } catch (err) {
      alert(err.message);
    }
  }

  const colCount = shownCols.length + 1; // + chevron column

  // When the search matched people rather than the message, the expanded list
  // shows only those people — otherwise everyone.
  function matchingRecipients(b) {
    const q = debouncedQuery.toLowerCase();
    if (!q) return b.recipients;
    const hits = b.recipients.filter((s) =>
      (s.contact_name || '').toLowerCase().includes(q) ||
      (s.phone_number || '').toLowerCase().includes(q)
    );
    return hits.length ? hits : b.recipients;
  }


const canViewCalledIn = isAdmin || (() => {
    try { return JSON.parse(localStorage.getItem('wonder_permissions') || '{}').can_view_called_in !== false; }
    catch { return true; }
  })();

  const viewToggle = !canViewCalledIn ? null : (
    <div className="chip-select" style={{ marginBottom: 12 }}>
      {[
        { value: 'outgoing', label: 'Outgoing' },
        { value: 'callins', label: 'Called in' },
      ].map((opt) => (
        <button
          key={opt.value}
          type="button"
          className={`chip-toggle ${view === opt.value ? 'active' : ''}`}
          onClick={() => setView(opt.value)}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );

  if (view === 'callins') {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
        <div className="page-header" style={{ flexShrink: 0 }}>
          <div>
            <h1>{t('history_title')}</h1>
            <p>Calls people made in to your number</p>
          </div>
        </div>
        <div style={{ flexShrink: 0, display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          {viewToggle}
          {isAdmin && (
            <div className="field" style={{ maxWidth: 180, marginBottom: 12 }}>
              <select value={userFilter} onChange={(e) => setUserFilter(e.target.value)} style={{ background: 'var(--surface, #fff)' }}>
                <option value="me">My own</option>
                <option value="all">All users</option>
                {users.map((u) => (
                  <option key={u.id} value={u.id}>{u.username}</option>
                ))}
              </select>
            </div>
          )}
        </div>
        <CalledIn isAdmin={isAdmin} userFilter={userFilter} />
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      <div className="page-header" style={{ flexShrink: 0 }}>
        <div>
          <h1>{t('history_title')}</h1>
          <p>{t('history_subtitle')}</p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <div style={{ position: 'relative' }}>
            <button className="btn secondary" onClick={() => { setColumnsOpen((o) => !o); setExportOpen(false); }}>
              <i className="ti ti-columns" /> {t('contacts_columns')}
            </button>
            {columnsOpen && (
              <div className="card" style={{ position: 'absolute', top: '100%', right: 0, marginTop: 6, padding: 12, zIndex: 10, minWidth: 180 }}>
                {ALL_COLUMNS.map((col) => (
                  <label key={col.key} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13.5, padding: '5px 4px', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={shownCols.includes(col.key)}
                      onChange={() => toggleColumn(col.key)}
                    />
                    {col.label}
                  </label>
                ))}
              </div>
            )}
          </div>
          <div style={{ position: 'relative' }}>
            <button className="btn secondary" onClick={() => { setExportOpen((o) => !o); setColumnsOpen(false); }} disabled={allBroadcasts.length === 0}>
              <i className="ti ti-file-spreadsheet" /> Export
            </button>
            {exportOpen && (
              <div className="card" style={{ position: 'absolute', top: '100%', right: 0, marginTop: 6, padding: 8, zIndex: 10, minWidth: 230 }}>
                <button
                  type="button"
                  onClick={exportVisible}
                  style={{ display: 'block', width: '100%', textAlign: 'left', background: 'none', border: 'none', padding: '8px 10px', fontSize: 13.5, cursor: 'pointer', borderRadius: 6 }}
                >
                  This view
                  <span style={{ display: 'block', fontSize: 12, color: 'var(--ink-soft)' }}>
                    {visibleBroadcasts.length} broadcast{visibleBroadcasts.length !== 1 ? 's' : ''}, columns as shown
                  </span>
                </button>
                <button
                  type="button"
                  onClick={exportEverything}
                  style={{ display: 'block', width: '100%', textAlign: 'left', background: 'none', border: 'none', padding: '8px 10px', fontSize: 13.5, cursor: 'pointer', borderRadius: 6 }}
                >
                  Everything
                  <span style={{ display: 'block', fontSize: 12, color: 'var(--ink-soft)' }}>
                    All {allBroadcasts.length} broadcasts + a row per recipient
                  </span>
                </button>
              </div>
            )}
          </div>
          <button className="btn secondary" onClick={load}><i className="ti ti-refresh" /> {t('history_refresh')}</button>
        </div>
      </div>

      <div style={{ flexShrink: 0 }}>
        {viewToggle}
        {error && <div className="banner error">{error}</div>}

        {(allBroadcasts.length > 0 || isAdmin) && (
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginBottom: 12 }}>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', flex: '1 1 auto' }}>
            {allBroadcasts.length > 0 && (
              <div className="field" style={{ maxWidth: 280, marginBottom: 0 }}>
                <input
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search by message or recipient"
                  style={{ background: 'var(--surface, #fff)' }}
                />
              </div>
            )}

            {allBroadcasts.length > 0 && (
              <div className="chip-select" style={{ marginBottom: 0 }}>
                {[
                  { value: 'all', label: 'All' },
                  { value: 'active', label: 'Active' },
                  { value: 'scheduled', label: 'Scheduled' },
                  { value: 'completed', label: 'Completed' },
                  { value: 'canceled', label: 'Canceled' },
                ].map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    className={`chip-toggle ${statusFilter === opt.value ? 'active' : ''}`}
                    onClick={() => setStatusFilter(opt.value)}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            )}

            

		{isAdmin && (
              <div className="field" style={{ maxWidth: 180, marginBottom: 0 }}>
              <select value={userFilter} onChange={(e) => setUserFilter(e.target.value)} style={{ background: 'var(--surface, #fff)' }}>
                <option value="me">My own</option>
                <option value="all">All users</option>
                {users.map((u) => (
                  <option key={u.id} value={u.id}>{u.username}</option>
                ))}
              </select>
              </div>
            )}
          </div>

          {canViewCosts && grandTotal > 0 && (
            <span style={{ fontSize: 12.5, color: 'var(--ink-soft)', whiteSpace: 'nowrap' }}>
              {visibleBroadcasts.length} broadcast{visibleBroadcasts.length !== 1 ? 's' : ''} ·{' '}
              <strong style={{ color: 'var(--ink)' }}>${grandTotal.toFixed(4)}</strong> total
            </span>
          )}
        </div>
      )}

      {allBroadcasts.length > 0 && (
        <div style={{ marginBottom: 12 }}>
          <DateRangeFilter
            preset={datePreset}
            setPreset={setDatePreset}
            customFrom={customFrom}
            setCustomFrom={setCustomFrom}
            customTo={customTo}
            setCustomTo={setCustomTo}
          />
        </div>
      )}
      </div>

      <div style={{ flex: '1 1 auto', minHeight: 0, overflowY: 'auto' }}>
        {loading ? (
          <p style={{ color: 'var(--ink-soft)' }}>{t('send_loading')}</p>
        ) : allBroadcasts.length === 0 ? (
          <div className="card empty-state">
            <h3>{t('history_empty_title')}</h3>
            <p>{t('history_empty_body')}</p>
          </div>
        ) : visibleBroadcasts.length === 0 ? (
          <div className="card empty-state">
            <h3>No broadcasts match your search</h3>
          </div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table className="data-table">
              <thead>
                <tr>
                  {ALL_COLUMNS.filter((c) => shownCols.includes(c.key)).map((col) => (
                    <th
                      key={col.key}
                      onClick={col.sortable ? () => handleSort(col.key) : undefined}
                      style={{
                        cursor: col.sortable ? 'pointer' : 'default',
                        textAlign: ['recipients', 'sent', 'failed', 'scheduled', 'replies', 'cost'].includes(col.key) ? 'right' : 'left',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {col.label}{sortArrow(col.key)}
                    </th>
                  ))}
                  <th style={{ width: 32 }} />
                </tr>
              </thead>
              <tbody>
                {visibleBroadcasts.map((b) => {
                  const isOpen = expanded.has(b.batchId);
                  const cs = costSummary(b);
                  return (
                    <React.Fragment key={b.batchId}>
                      <tr onClick={() => toggleExpand(b.batchId)} style={{ cursor: 'pointer' }}>
                        {shownCols.includes('date') && (
                  <td style={{ fontSize: 13, whiteSpace: 'nowrap' }}>
                    {(() => { const d = broadcastDate(b); return d ? d.toLocaleString() : '—'; })()}
                    <span
                      className="pill"
                      style={{
                        marginLeft: 6,
                        background: b.overallStatus === 'scheduled' ? 'var(--signal-soft)'
                          : b.overallStatus === 'active' ? 'var(--accent-soft)'
                          : b.overallStatus === 'canceled' ? 'var(--danger-soft)'
                          : undefined,
                        color: b.overallStatus === 'scheduled' ? '#8a6015'
                          : b.overallStatus === 'active' ? 'var(--accent)'
                          : b.overallStatus === 'canceled' ? 'var(--danger)'
                          : undefined,
                      }}
                    >
                      {b.overallStatus === 'scheduled' ? 'Scheduled'
                        : b.overallStatus === 'active' ? 'Active'
                        : b.overallStatus === 'canceled' ? 'Canceled'
                        : 'Completed'}
                    </span>
                  </td>
                )}
                        {shownCols.includes('message') && (
                          <td style={{ fontWeight: 500 }}>
                            <i className={`ti ${methodIcon(b.singleMethod, b.messageHasImage)}`} style={{ marginRight: 6, color: 'var(--ink-faint)' }} />
                            {b.messageTitle || t('label_untitled_message')}
                          </td>
                        )}
                        {shownCols.includes('type') && (
                          <td style={{ fontSize: 13, color: 'var(--ink-soft)', whiteSpace: 'nowrap' }}>
                            {b.singleMethod ? (methodLabel(b.singleMethod, b.messageHasImage)) : t('history_mixed_methods')}
                          </td>
                        )}
                        {shownCols.includes('recipients') && <td style={{ textAlign: 'right', fontSize: 13 }}>{b.total}</td>}
                        {shownCols.includes('sent') && <td style={{ textAlign: 'right', fontSize: 13 }}>{b.counts.sent || ''}</td>}
                        {shownCols.includes('failed') && (
                          <td style={{ textAlign: 'right', fontSize: 13, color: b.failedCount ? 'var(--danger)' : undefined }}>
                            {b.failedCount || ''}
                          </td>
                        )}
                        {shownCols.includes('scheduled') && <td style={{ textAlign: 'right', fontSize: 13 }}>{b.counts.scheduled || ''}</td>}
                        {shownCols.includes('replies') && <td style={{ textAlign: 'right', fontSize: 13 }}>{replyCount(b) || ''}</td>}
                        {shownCols.includes('cost') && (
                          <td style={{ textAlign: 'right', fontSize: 13, fontFamily: 'var(--font-mono)', whiteSpace: 'nowrap' }}>
                            {cs.total > 0 ? `$${cs.total.toFixed(4)}` : '—'}
                            {cs.pending > 0 && <span style={{ color: 'var(--ink-faint)' }} title={`${cs.pending} still pricing`}> *</span>}
                          </td>
                        )}
                        <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                  <button
                    className="icon-btn"
                    onClick={(e) => { e.stopPropagation(); exportSingleBroadcast(b); }}
                    aria-label="Export this broadcast"
                    title="Export this broadcast"
                  >
                    <i className="ti ti-file-spreadsheet" />
                  </button>
                  <i className={`ti ${isOpen ? 'ti-chevron-up' : 'ti-chevron-down'}`} style={{ color: 'var(--ink-faint)', marginLeft: 6 }} />
                </td>
                      </tr>

                      {isOpen && (
                        <tr>
                          <td colSpan={colCount} style={{ background: 'var(--surface, #fff)', padding: 0, borderLeft: '3px solid var(--accent)' }}>
                            <div style={{ padding: '14px 18px', maxHeight: 420, overflowY: 'auto' }}>
                              {b.messageText && (
                                <p style={{ fontSize: 13.5, background: 'var(--surface, #fff)', border: '1px solid var(--line)', borderRadius: 7, padding: '10px 12px', marginBottom: 12, whiteSpace: 'pre-wrap' }}>
                                  {b.messageText}
                                </p>
                              )}
                              {(b.messageAudioUrl || b.messageHasUploadedAudio) && (
                                <audio controls src={audioUrl(b.messageId)} style={{ width: '100%', marginBottom: 12 }} />
                              )}
                              {b.messageHasImage && (
                                <img src={imageUrl(b.messageId)} alt={b.messageTitle || t('type_image')} style={{ maxWidth: '100%', maxHeight: 220, borderRadius: 8, marginBottom: 12, display: 'block' }} />
                              )}

                              {canViewCosts && (cs.total > 0 || cs.pending > 0) && (
                            <div style={{ fontSize: 12.5, color: 'var(--ink-soft)', marginBottom: 10 }}>
                              <strong style={{ color: 'var(--ink)' }}>${cs.total.toFixed(4)}</strong> across {cs.charged} recipient{cs.charged !== 1 ? 's' : ''}
                              {cs.charged > 0 && ` · avg $${(cs.total / cs.charged).toFixed(4)} each`}
                              {cs.pending > 0 && ` · ${cs.pending} still pricing`}
                            </div>
                          )}

                          {b.failedCount > 0 && (
                            <button
                              type="button"
                              className="btn secondary"
                              style={{ marginBottom: 12, padding: '6px 12px', fontSize: 13 }}
                              onClick={() => handleRetryBatch(b.batchId)}
                            >
                              <i className="ti ti-refresh" /> Resend the failed ones
                            </button>
                          )}
                          {b.overallStatus === 'scheduled' && (
                            <button
                              type="button"
                              className="btn secondary"
                              style={{ marginBottom: 12, marginRight: 8, padding: '6px 12px', fontSize: 13 }}
                              onClick={() => setEditingBatch(b.batchId)}
                            >
                              <i className="ti ti-pencil" /> Edit this broadcast
                            </button>
                          )}
                          {editingBatch === b.batchId && (
                            <EditScheduledModal
                              batchId={b.batchId}
                              onClose={() => setEditingBatch(null)}
                              onSaved={() => { setEditingBatch(null); load(); }}
                            />
                          )}
                          {b.overallStatus === 'scheduled' && (
                            <button
                              type="button"
                              className="btn secondary"
                              style={{ marginBottom: 12, padding: '6px 12px', fontSize: 13, color: 'var(--danger)' }}
                              onClick={() => handleCancelBatch(b.batchId)}
                              disabled={cancelingBatch === b.batchId}
                            >
                              <i className="ti ti-x" /> {cancelingBatch === b.batchId ? 'Canceling...' : 'Cancel this broadcast'}
                            </button>
                          )}

                              <div style={{ overflowX: 'auto' }}>
                                <table className="data-table" style={{ fontSize: 13 }}>
                                  <thead>
                                    <tr>
                                      {[
                                        { key: 'contact', label: 'Contact' },
                                        { key: 'phone', label: 'Phone' },
                                        { key: 'type', label: 'Type' },
                                        { key: 'delivery', label: 'Delivery' },
                                        { key: 'duration', label: 'Duration' },
                                        { key: 'answered', label: 'Answered by' },
                                        ...(canViewCosts ? [{ key: 'cost', label: 'Cost' }] : []),
                                        { key: 'status', label: 'Status' },
                                      ].map((col) => (
                                        <th
                                          key={col.key}
                                          onClick={() => {
                                            if (recipSortField === col.key) setRecipSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
                                            else { setRecipSortField(col.key); setRecipSortDir('asc'); }
                                          }}
                                          style={{ cursor: 'pointer', whiteSpace: 'nowrap' }}
                                        >
                                          {col.label}
                                          {recipSortField === col.key && (
                                            <span className="sort-arrow">{recipSortDir === 'asc' ? '▲' : '▼'}</span>
                                          )}
                                        </th>
                                      ))}
                                      <th></th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {!b.recipientsLoaded && (
                                      <tr>
                                        <td colSpan={canViewCosts ? 9 : 8} style={{ color: 'var(--ink-soft)', fontSize: 13 }}>
                                          Loading the recipients...
                                        </td>
                                      </tr>
                                    )}
                                    {sortRecipients(matchingRecipients(b), recipSortField, recipSortDir).map((s) => {
                                      const duration = formatDuration(s.call_duration);
                                      const isReplyOpen = expandedReplyId === s.id;
                                      const recipCols = canViewCosts ? 9 : 8;
                                      return (
                                        <React.Fragment key={s.id}>
                                          <tr>
                                            <td>
                                              <span
                                                style={s.reply_text ? { cursor: 'pointer', fontWeight: 500 } : { fontWeight: 500 }}
                                                onClick={() => s.reply_text && setExpandedReplyId(isReplyOpen ? null : s.id)}
                                              >
                                                <i className={`ti ${methodIcon(s.effective_method, b.messageHasImage)}`} style={{ marginRight: 6, color: 'var(--ink-faint)' }} />
                                                {s.contact_name || s.phone_number}
                                              </span>
                                              {s.reply_text && <span className="pill signal" style={{ marginLeft: 8 }}>{t('history_replied_pill')}</span>}
                                              {s.error_message && (
                                                <div className="row-sub" style={{ color: 'var(--danger)' }}>{s.error_message}</div>
                                              )}
                                            </td>
                                            <td style={{ fontFamily: 'var(--font-mono)', whiteSpace: 'nowrap' }}>{s.phone_number}</td>
                                            <td style={{ whiteSpace: 'nowrap' }}>{methodLabel(s.effective_method, b.messageHasImage)}</td>
                                            <td style={{ whiteSpace: 'nowrap' }}>{s.delivery_status ? (DELIVERY_LABELS[s.delivery_status] || s.delivery_status) : ''}</td>
                                            <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>{duration || ''}</td>
                                            <td style={{ whiteSpace: 'nowrap' }}>{s.answered_by ? (ANSWERED_BY_LABELS[s.answered_by] || s.answered_by) : ''}</td>
                                            {canViewCosts && (
                                              <td style={{ textAlign: 'right', fontFamily: 'var(--font-mono)', whiteSpace: 'nowrap' }}>
                                                {s.cost ? `$${Math.abs(parseFloat(s.cost)).toFixed(4)}` : '—'}
                                              </td>
                                            )}
                                            <td>
                                              <span className="pill" style={s.status === 'failed' ? { background: 'var(--danger-soft)', color: 'var(--danger)' } : undefined}>
                                                {s.status === 'sent' ? t('status_sent') : s.status}
                                              </span>
                                            </td>
                                            <td style={{ textAlign: 'right' }}>
                                              {(s.status === 'failed' || ['failed','undelivered'].includes(s.delivery_status)) && (
                                                <button className="icon-btn" onClick={() => handleRetryOne(s.id)} aria-label="Retry" title="Retry">
                                                  <i className="ti ti-refresh" />
                                                </button>
                                              )}

                                              <button className="icon-btn danger" onClick={() => handleDeleteRecipient(s.id)} aria-label={t('aria_delete_record')}>
                                                <i className="ti ti-trash" />
                                              </button>
                                            </td>
                                          </tr>
                                          {isReplyOpen && (
                                            <tr>
                                              <td colSpan={recipCols} style={{ padding: '0 8px 8px' }}>
                                                <div
                                                  style={{ fontSize: 12.5, background: 'var(--accent-soft)', color: 'var(--accent)', borderRadius: 6, padding: '8px 10px', cursor: 'pointer' }}
                                                  onClick={() => onOpenConversation(s.contact_id)}
                                                >
                                                  <strong>{s.contact_name || s.phone_number} {t('history_replied_pill').toLowerCase()}:</strong> {s.reply_text.split(' ').slice(0, 12).join(' ')}{s.reply_text.split(' ').length > 12 ? '…' : ''}
                                                  <span style={{ display: 'block', marginTop: 4, textDecoration: 'underline' }}>{t('history_continue_conversation')}</span>
                                                </div>
                                              </td>
                                            </tr>
                                          )}
                                        </React.Fragment>
                                      );
                                    })}
                                  </tbody>
                                </table>
                              </div>
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

// Change the time, the words, or the recipients of a scheduled broadcast.
function EditScheduledModal({ batchId, onClose, onSaved }) {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [editable, setEditable] = useState(true);
  const [message, setMessage] = useState(null);
  const [text, setText] = useState('');
  const [when, setWhen] = useState('');
  const [recips, setRecips] = useState([]);
  const [groups, setGroups] = useState([]);
  const [allContacts, setAllContacts] = useState([]);
  const [search, setSearch] = useState('');

  useEffect(() => {
    api.sends.getBatch(batchId)
      .then((r) => {
        setEditable(r.editable !== false);
        setMessage(r.message);
        setText(r.message?.text_content || '');
        setWhen(toLocalInput(r.scheduled_at));
        setRecips(r.recipients || []);
      })
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false));
    api.groups.list().then(setGroups).catch(() => {});
    api.contacts.list().then(setAllContacts).catch(() => {});
  }, [batchId]);

  function addContacts(list) {
    setRecips((prev) => {
      const have = new Set(prev.map((r) => r.contact_id));
      const add = (list || [])
        .filter((c) => !have.has(c.id))
        .map((c) => ({
          contact_id: c.id,
          name: c.name,
          phone_number: c.phone_number,
          methods: [c.preferred_method || 'sms'],
        }));
      return prev.concat(add);
    });
  }

  async function addGroup(groupId) {
    if (!groupId) return;
    try {
      addContacts(await api.groups.contacts(Number(groupId)));
    } catch (e) {
      setError(e.message);
    }
  }

  const hasMedia = !!(message && (message.has_uploaded_audio || message.has_image || message.audio_url));

  async function submit(e) {
    e.preventDefault();
    if (!recips.length) { setError('Pick at least one recipient'); return; }
    setSaving(true); setError('');
    try {
      const payload = {
        scheduled_at: new Date(when).toISOString(),
        recipients: recips.map((r) => ({ contact_id: r.contact_id, methods: r.methods })),
      };
      if (!hasMedia) payload.text_content = text;
      await api.sends.updateBatch(batchId, payload);
      onSaved();
    } catch (err) {
      setError(err.message);
      setSaving(false);
    }
  }

  const q = search.trim().toLowerCase();
  const hits = q.length < 2 ? [] : allContacts.filter((c) => (
    (c.name || '').toLowerCase().includes(q) || (c.phone_number || '').includes(q)
  )).slice(0, 8);

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 600 }}>
        <h3 style={{ margin: '0 0 8px' }}>Edit scheduled broadcast</h3>
        {loading ? <p style={{ fontSize: 13 }}>Loading...</p> : (
          <form onSubmit={submit}>
            {error && <p style={{ color: 'var(--danger)', fontSize: 13, margin: '0 0 10px' }}>{error}</p>}
            {!editable && (
              <p style={{ color: 'var(--danger)', fontSize: 13, margin: '0 0 10px' }}>
                Some of this broadcast already went out, so it can no longer be changed.
              </p>
            )}

            <div className="field">
              <label>Send at</label>
              <input type="datetime-local" value={when} disabled={!editable}
                onChange={(e) => setWhen(e.target.value)} />
            </div>

            {hasMedia ? (
              <div className="field">
                <label>Message</label>
                <p style={{ fontSize: 13, color: 'var(--ink-soft)', margin: 0 }}>
                  {message.title || 'Recording'} - this one carries a recording or a picture, so the file cannot be swapped here.
                </p>
              </div>
            ) : (
              <div className="field">
                <label>Message ({text.length} characters)</label>
                <textarea rows={4} value={text} disabled={!editable}
                  onChange={(e) => setText(e.target.value)} />
              </div>
            )}

            <div className="field">
              <label>Recipients ({recips.length})</label>
              <div style={{ maxHeight: 150, overflowY: 'auto', border: '1px solid var(--line)', borderRadius: 8, padding: 6 }}>
                {recips.map((r) => (
                  <div key={r.contact_id} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '3px 4px', fontSize: 13 }}>
                    <span style={{ flex: 1 }}>{r.name || r.phone_number}</span>
                    <span style={{ color: 'var(--ink-soft)', fontSize: 12 }}>{(r.methods || []).join(', ')}</span>
                    <button type="button" className="icon-btn danger" disabled={!editable}
                      aria-label="Remove"
                      onClick={() => setRecips((p) => p.filter((x) => x.contact_id !== r.contact_id))}>
                      <i className="ti ti-x" />
                    </button>
                  </div>
                ))}
                {!recips.length && (
                  <p style={{ fontSize: 13, color: 'var(--ink-soft)', margin: 4 }}>Nobody yet.</p>
                )}
              </div>
            </div>

            <div style={{ display: 'flex', gap: 10 }}>
              <div className="field" style={{ flex: 1 }}>
                <label>Add a whole group</label>
                <select defaultValue="" disabled={!editable}
                  onChange={(e) => { addGroup(e.target.value); e.target.value = ''; }}>
                  <option value="">Pick a group...</option>
                  {groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
                </select>
              </div>
              <div className="field" style={{ flex: 1 }}>
                <label>Add one contact</label>
                <input value={search} disabled={!editable} placeholder="Name or number"
                  onChange={(e) => setSearch(e.target.value)} />
                {hits.map((c) => (
                  <button key={c.id} type="button" className="btn secondary"
                    style={{ display: 'block', width: '100%', textAlign: 'left', padding: '4px 8px', fontSize: 12.5, marginTop: 4 }}
                    onClick={() => { addContacts([c]); setSearch(''); }}>
                    {c.name || c.phone_number}
                  </button>
                ))}
              </div>
            </div>

            <div className="modal-actions">
              <button type="button" className="btn secondary" onClick={onClose} disabled={saving}>Cancel</button>
              <button type="submit" className="btn" disabled={saving || !editable || !when}>
                {saving ? 'Saving...' : 'Save changes'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}

// Formats an ISO timestamp for a datetime-local input, in the browser's own zone.
function toLocalInput(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
