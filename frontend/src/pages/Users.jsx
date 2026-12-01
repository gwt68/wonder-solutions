import React, { useEffect, useState } from 'react';
import DateRangeFilter, { resolveDateRange } from '../DateRangeFilter.jsx';
import { api } from '../api.js';
import PasswordInput from '../components/PasswordInput.jsx';

export default function Users() {
  const [users, setUsers] = useState([]);
  const [userSearch, setUserSearch] = useState('');
  const [showCosts, setShowCosts] = useState(false);
  const [costsAllowed, setCostsAllowed] = useState(true);
  const [costData, setCostData] = useState(null);
  const [loadingCosts, setLoadingCosts] = useState(false);
  const [costPreset, setCostPreset] = useState('30');
  const [costFrom, setCostFrom] = useState('');
  const [costTo, setCostTo] = useState('');
  const [costUser, setCostUser] = useState('all');
  const [drillKind, setDrillKind] = useState(null);
  const [detailRows, setDetailRows] = useState(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [detailFailed, setDetailFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [showCreate, setShowCreate] = useState(false);
  const [showInvite, setShowInvite] = useState(false);
  const [inviting, setInviting] = useState(false);
  const [inviteLink, setInviteLink] = useState(null);
  const [inviteForm, setInviteForm] = useState({ name: '', area_code: '845' });

  async function handleInvite(e) {
    e.preventDefault();
    setError('');
    setSuccess('');
    setInviteLink(null);
    setInviting(true);
    try {
      const res = await api.users.invite({
        name: inviteForm.name.trim() || null,
        area_code: inviteForm.area_code.trim() || null,
      });
      const token = res.token || (res.invite && res.invite.token);
      setInviteLink(window.location.origin + '/?invite=' + token);
    } catch (err) {
      setError(err.message || 'Could not create an invite link');
    } finally {
      setInviting(false);
    }
  }
  const [creating, setCreating] = useState(false);
  const [editingUser, setEditingUser] = useState(null);
  const [expanded, setExpanded] = useState(null);
  const [batches, setBatches] = useState([]);
  const [loadingBatches, setLoadingBatches] = useState(false);

  // One line per broadcast for a user, totalled by the server rather than
  // by grouping recipient rows in the browser.
  async function toggleBroadcasts(userId) {
    if (expanded === userId) { setExpanded(null); return; }
    setExpanded(userId);
    setBatches([]);
    setLoadingBatches(true);
    try {
      setBatches(await api.sends.batches(userId));
    } catch (e) {
      setError(e.message);
    } finally {
      setLoadingBatches(false);
    }
  }

  const [form, setForm] = useState({
    username: '', password: '', name: '', phone: '', email: '', area_code: '',
  });

  async function loadUsers() {
    setLoading(true);
    setError('');
    try {
      setUsers(await api.users.list());
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { loadUsers(); }, []);

  async function handleCreate(e) {
    e.preventDefault();
    setCreating(true);
    setError('');
    setSuccess('');
    try {
      const { username, password, ...extra } = form;
      await api.users.create(username, password, extra);
      setForm({ username: '', password: '', name: '', phone: '', email: '', area_code: '' });
      setShowCreate(false);
      setSuccess('User created.');
      await loadUsers();
    } catch (err) {
      setError(err.message);
    } finally {
      setCreating(false);
    }
  }

  async function handleDelete(id, username) {
    if (!confirm(`Delete user "${username}"? This also releases their phone number.`)) return;
    setError('');
    try {
      await api.users.remove(id);
      await loadUsers();
    } catch (err) {
      setError(err.message);
    }
  }

  // Costs come from the server already totalled, so the date range and the
  // user picker are sent up rather than filtered here.
  useEffect(() => {
    if (!showCosts || !costsAllowed) return;
    let dropped = false;
    const range = resolveDateRange(costPreset, costFrom, costTo);
    setError('');
    setLoadingCosts(true);
    api.users
      .costs({
        from: range.from ? range.from.toISOString() : null,
        to: range.to ? range.to.toISOString() : null,
        userId: costUser,
      })
      .then((d) => { if (!dropped) setCostData(d); })
      .catch((err) => {
        if (dropped) return;
        // A manager without admin rights simply doesn't get this panel.
        if (/admins only/i.test(err.message || '')) setCostsAllowed(false);
        else setError(err.message);
      })
      .finally(() => { if (!dropped) setLoadingCosts(false); });
    return () => { dropped = true; };
  }, [showCosts, costsAllowed, costPreset, costFrom, costTo, costUser]);

  // Clicking a type or a user opens the individual broadcasts and calls
  // that add up to the figure they clicked.
  const drilling = showCosts && costsAllowed && (drillKind || costUser !== 'all');
  useEffect(() => {
    if (!drilling) { setDetailRows(null); return; }
    let dropped = false;
    const range = resolveDateRange(costPreset, costFrom, costTo);
    setError('');
    setDetailFailed(false);
    setLoadingDetail(true);
    api.users
      .costDetail({
        from: range.from ? range.from.toISOString() : null,
        to: range.to ? range.to.toISOString() : null,
        userId: costUser,
        kind: drillKind,
      })
      .then((d) => { if (!dropped) setDetailRows(d); })
      .catch((err) => {
        if (dropped) return;
        // Drop whatever was showing: leaving it up labels one slice's rows
        // with another slice's heading.
        setDetailRows([]);
        setDetailFailed(true);
        setError(err.message);
      })
      .finally(() => { if (!dropped) setLoadingDetail(false); });
    return () => { dropped = true; };
  }, [drilling, drillKind, costPreset, costFrom, costTo, costUser]);

  const COST_LABELS = {
    text: 'Text messages',
    mms: 'Pictures and voice notes (MMS)',
    call: 'Phone calls',
    called_in: 'People calling in',
    bridge: 'Conference calls',
    other: 'Other',
  };

  const q = userSearch.trim().toLowerCase();
  const filteredUsers = !q ? users : users.filter((u) => (
    (u.username || '').toLowerCase().includes(q) ||
    (u.name || '').toLowerCase().includes(q) ||
    (u.email || '').toLowerCase().includes(q) ||
    (u.phone || '').toLowerCase().includes(q) ||
    (u.twilio_phone_number || '').toLowerCase().includes(q)
  ));

  return (
    <div>
      <div className="page-header">
        <div>
          <h1>Users</h1>
          <p>Give people their own login, contacts, messages, and phone number</p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          {costsAllowed && (
            <button className="btn secondary" onClick={() => setShowCosts(!showCosts)}>
              {showCosts ? 'Hide costs' : 'Costs'}
            </button>
          )}
          <button className="btn secondary" onClick={() => setShowInvite(!showInvite)}>
            {showInvite ? 'Cancel' : 'Invite link'}
          </button>
          <button className="btn" onClick={() => setShowCreate(!showCreate)}>
            {showCreate ? 'Cancel' : '+ New User'}
          </button>
        </div>
      </div>

      {error && <div className="banner error">{error}</div>}
      {success && <div className="banner ok">{success}</div>}
      {showInvite && (
        <form className="card" onSubmit={handleInvite} style={{ marginBottom: 16, padding: 16 }}>
          <h3 style={{ marginTop: 0 }}>Create an invite link</h3>
          <p style={{ marginTop: 0, color: 'var(--muted)', fontSize: 13 }}>
            Send the link to the person however you like. They pick their own username and
            password, and their phone number is set up automatically. The link works once and
            expires in 7 days.
          </p>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 12 }}>
            <div>
              <div style={{ fontSize: 13, marginBottom: 4 }}>Their name (optional)</div>
              <input
                value={inviteForm.name}
                onChange={(e) => setInviteForm({ ...inviteForm, name: e.target.value })}
                placeholder="e.g. Shloime Katz"
              />
            </div>
            <div>
              <div style={{ fontSize: 13, marginBottom: 4 }}>Area code for their number</div>
              <input
                value={inviteForm.area_code}
                onChange={(e) => setInviteForm({ ...inviteForm, area_code: e.target.value })}
                placeholder="845"
                maxLength={3}
                style={{ width: 90 }}
              />
            </div>
          </div>
          <button type="submit" className="btn" disabled={inviting}>
            {inviting ? 'Creating...' : 'Create link'}
          </button>
          {inviteLink && (
            <div style={{ marginTop: 14 }}>
              <div style={{ fontSize: 13, marginBottom: 4 }}>Send them this link:</div>
              <div style={{ display: 'flex', gap: 8 }}>
                <input readOnly value={inviteLink} onFocus={(e) => e.target.select()} style={{ flex: 1 }} />
                <button
                  type="button"
                  className="btn secondary"
                  onClick={() => { navigator.clipboard.writeText(inviteLink); setSuccess('Link copied'); }}
                >
                  Copy
                </button>
              </div>
            </div>
          )}
        </form>
      )}


      {showCreate && (
        <div className="card" style={{ padding: 20, marginBottom: 24, maxWidth: 520 }}>
          <form onSubmit={handleCreate}>
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
              <div className="field" style={{ flex: 1, minWidth: 140 }}>
                <label>Full name (optional)</label>
                <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="e.g. Sarah Cohen" />
              </div>
              <div className="field" style={{ flex: 1, minWidth: 140 }}>
                <label>Username</label>
                <input required minLength={2} value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} placeholder="e.g. sarah" />
              </div>
            </div>
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
              <div className="field" style={{ flex: 1, minWidth: 140 }}>
                <label>Contact phone (optional)</label>
                <input value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} placeholder="+19145551234" />
              </div>
              <div className="field" style={{ flex: 1, minWidth: 140 }}>
                <label>Email (optional)</label>
                <input type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} placeholder="sarah@example.com" />
              </div>
            </div>
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
              <div className="field" style={{ flex: 1, minWidth: 140 }}>
                <label>Area code (for their new number)</label>
                <input required value={form.area_code} onChange={(e) => setForm({ ...form, area_code: e.target.value })} placeholder="e.g. 914" />
              </div>
              <div className="field" style={{ flex: 1, minWidth: 140 }}>
                <label>Password</label>
                <PasswordInput required minLength={4} value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} />
              </div>
            </div>
            <button type="submit" className="btn" disabled={creating}>
              {creating ? 'Creating…' : 'Create user'}
            </button>
          </form>
        </div>
      )}

      {showCosts && costsAllowed && (
        <div className="card" style={{ marginBottom: 16, padding: 16 }}>
          <h3 style={{ marginTop: 0 }}>Costs</h3>
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center', marginBottom: 14 }}>
            <DateRangeFilter
              preset={costPreset}
              setPreset={setCostPreset}
              customFrom={costFrom}
              setCustomFrom={setCostFrom}
              customTo={costTo}
              setCustomTo={setCostTo}
            />
            <select value={costUser} onChange={(e) => setCostUser(e.target.value)} style={{ maxWidth: 200 }}>
              <option value="all">Everyone</option>
              {users.map((u) => (
                <option key={u.id} value={u.id}>{u.username}</option>
              ))}
            </select>
          </div>

          {loadingCosts ? (
            <p style={{ color: 'var(--ink-soft)', margin: 0 }}>Adding it up…</p>
          ) : !costData ? null : (
            <>
              <div style={{ fontSize: 22, fontWeight: 600, marginBottom: 2 }}>
                ${Number(costData.total || 0).toFixed(4)}
              </div>
              <div style={{ fontSize: 12.5, color: 'var(--ink-soft)', marginBottom: 14 }}>
                {costUser === 'all' ? 'Everyone' : (users.find((u) => String(u.id) === String(costUser))?.username || '')}
                {costData.pending > 0 && ` · ${costData.pending} still being priced by the carrier`}
              </div>

              <div style={{ display: 'flex', gap: 24, flexWrap: 'wrap' }}>
                <div style={{ flex: '1 1 260px' }}>
                  <div style={{ fontSize: 12.5, color: 'var(--ink-soft)', marginBottom: 4 }}>By type</div>
                  <table className="data-table" style={{ fontSize: 13 }}>
                    <thead>
                      <tr><th>Type</th><th style={{ textAlign: 'right' }}>Count</th><th style={{ textAlign: 'right' }}>Cost</th></tr>
                    </thead>
                    <tbody>
                      {costData.byType.length === 0 ? (
                        <tr><td colSpan={3} style={{ color: 'var(--ink-soft)' }}>Nothing in this period</td></tr>
                      ) : costData.byType.map((r) => (
                        <tr
                          key={r.kind}
                          onClick={() => setDrillKind(drillKind === r.kind ? null : r.kind)}
                          style={{ cursor: 'pointer', background: drillKind === r.kind ? 'var(--accent-soft)' : undefined }}
                        >
                          <td>{COST_LABELS[r.kind] || r.kind}</td>
                          <td style={{ textAlign: 'right' }}>{r.count}</td>
                          <td style={{ textAlign: 'right', fontFamily: 'var(--font-mono)' }}>${Number(r.cost).toFixed(4)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {costUser === 'all' && (
                  <div style={{ flex: '1 1 260px' }}>
                    <div style={{ fontSize: 12.5, color: 'var(--ink-soft)', marginBottom: 4 }}>By user</div>
                    <table className="data-table" style={{ fontSize: 13 }}>
                      <thead>
                        <tr><th>User</th><th style={{ textAlign: 'right' }}>Count</th><th style={{ textAlign: 'right' }}>Cost</th></tr>
                      </thead>
                      <tbody>
                        {costData.byUser.length === 0 ? (
                          <tr><td colSpan={3} style={{ color: 'var(--ink-soft)' }}>Nothing in this period</td></tr>
                        ) : costData.byUser.map((r) => (
                          <tr
                            key={r.user_id || 'none'}
                            onClick={() => { if (r.user_id) { setCostUser(String(r.user_id)); setDrillKind(null); } }}
                            style={{ cursor: r.user_id ? 'pointer' : 'default' }}
                          >
                            <td>{r.username || 'Deleted user'}</td>
                            <td style={{ textAlign: 'right' }}>{r.count}</td>
                            <td style={{ textAlign: 'right', fontFamily: 'var(--font-mono)' }}>${Number(r.cost).toFixed(4)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              {drilling && (
                <div style={{ marginTop: 18, borderTop: '1px solid var(--line)', paddingTop: 14 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 6 }}>
                    <div style={{ fontSize: 12.5, color: 'var(--ink-soft)' }}>
                      {drillKind ? (COST_LABELS[drillKind] || drillKind) : 'Everything'}
                      {costUser !== 'all' && ` · ${users.find((u) => String(u.id) === String(costUser))?.username || ''}`}
                    </div>
                    <button
                      type="button"
                      className="btn secondary"
                      style={{ padding: '2px 10px', fontSize: 12 }}
                      onClick={() => { setDrillKind(null); setCostUser('all'); }}
                    >
                      Clear
                    </button>
                  </div>

                  {loadingDetail ? (
                    <p style={{ color: 'var(--ink-soft)', margin: 0 }}>Loading…</p>
                  ) : detailFailed ? (
                    <p style={{ color: 'var(--danger)', margin: 0 }}>
                      This breakdown didn't load. The others on this page may still work.
                    </p>
                  ) : !detailRows || detailRows.length === 0 ? (
                    <p style={{ color: 'var(--ink-soft)', margin: 0 }}>Nothing in this period</p>
                  ) : (
                    <div style={{ maxHeight: 320, overflowY: 'auto' }}>
                      <table className="data-table" style={{ fontSize: 13 }}>
                        <thead>
                          <tr>
                            <th>When</th>
                            <th>What</th>
                            <th>Type</th>
                            {costUser === 'all' && <th>User</th>}
                            <th style={{ textAlign: 'right' }}>Count</th>
                            <th style={{ textAlign: 'right' }}>Cost</th>
                          </tr>
                        </thead>
                        <tbody>
                          {detailRows.map((r) => (
                            <tr key={r.ref}>
                              <td style={{ whiteSpace: 'nowrap' }}>{r.at ? new Date(r.at).toLocaleString() : '—'}</td>
                              <td>{r.label || '(untitled)'}</td>
                              <td style={{ whiteSpace: 'nowrap' }}>{COST_LABELS[r.kind] || r.kind}</td>
                              {costUser === 'all' && <td>{r.username || '—'}</td>}
                              <td style={{ textAlign: 'right' }}>{r.count}</td>
                              <td style={{ textAlign: 'right', fontFamily: 'var(--font-mono)', whiteSpace: 'nowrap' }}>
                                ${Number(r.cost).toFixed(4)}
                                {r.pending > 0 && <span style={{ color: 'var(--ink-faint)' }} title={`${r.pending} still pricing`}> *</span>}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                      {detailRows.length === 300 && (
                        <p style={{ fontSize: 12, color: 'var(--ink-faint)', margin: '6px 0 0' }}>
                          Showing the 300 most recent. Narrow the dates to see further back.
                        </p>
                      )}
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {users.length > 0 && (
        <div style={{ marginBottom: 12, maxWidth: 320 }}>
          <input
            value={userSearch}
            onChange={(e) => setUserSearch(e.target.value)}
            placeholder="Search users by name, number or email"
            style={{ width: '100%' }}
          />
        </div>
      )}

      {loading ? (
        <p style={{ color: 'var(--ink-soft)' }}>Loading…</p>
      ) : users.length === 0 ? (
        <div className="empty-state">
          <h3>No users yet</h3>
          <p>Create your first user to get started.</p>
        </div>
      ) : filteredUsers.length === 0 ? (
        <div className="empty-state">
          <h3>No users match that search</h3>
        </div>
      ) : (
        <table className="data-table">
          <thead>
            <tr>
              <th>Username</th>
              <th>Name</th>
              <th>Twilio Number</th>
              <th>Total Cost</th>
              <th>Admin</th>
              <th>Created</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {filteredUsers.map((u) => (
              <React.Fragment key={u.id}>
                <tr>
                  <td>{u.username}</td>
                  <td>{u.name || '-'}</td>
                  <td style={{ fontFamily: 'var(--font-mono)' }}>{u.twilio_phone_number || '-'}</td>
                  <td style={{ fontFamily: 'var(--font-mono)' }}>${parseFloat(u.total_cost || 0).toFixed(2)}</td>
                  <td>{u.is_admin ? <span className="pill signal">Admin</span> : '-'}</td>
                  <td>{new Date(u.created_at).toLocaleDateString()}</td>
                  <td>
                    <div className="row-actions" style={{ justifyContent: 'flex-end' }}>
                      <button className="icon-btn" onClick={() => toggleBroadcasts(u.id)} aria-label="Show broadcasts">
                        <i className={expanded === u.id ? 'ti ti-chevron-up' : 'ti ti-chevron-down'} />
                      </button>
                      <button className="icon-btn" onClick={() => setEditingUser(u)} aria-label="Edit user">
                        <i className="ti ti-edit" />
                      </button>
                      {!u.is_admin && (
                        <button className="icon-btn danger" onClick={() => handleDelete(u.id, u.username)} aria-label="Delete user">
                          <i className="ti ti-trash" />
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
                {expanded === u.id && (
                  <tr>
                    <td colSpan={7} style={{ padding: 12 }}>
                      {loadingBatches ? (
                        <p style={{ fontSize: 13, margin: 0 }}>Loading...</p>
                      ) : !batches.length ? (
                        <p style={{ fontSize: 13, margin: 0, color: 'var(--ink-soft)' }}>No broadcasts yet.</p>
                      ) : (
                        <table className="data-table" style={{ fontSize: 13, border: '1px solid var(--line)' }}>
                          <thead>
                            <tr>
                              <th>Date</th>
                              <th>Message</th>
                              <th style={{ textAlign: 'right' }}>Recipients</th>
                              <th style={{ textAlign: 'right' }}>Sent</th>
                              <th style={{ textAlign: 'right' }}>Failed</th>
                              <th style={{ textAlign: 'right' }}>Cost</th>
                            </tr>
                          </thead>
                          <tbody>
                            {batches.map((b) => (
                              <tr key={b.batch_id}>
                                <td style={{ whiteSpace: 'nowrap' }}>{new Date(b.sort_time).toLocaleDateString()}</td>
                                <td>{b.message_title || 'Untitled message'}</td>
                                <td style={{ textAlign: 'right' }}>{b.recipients}</td>
                                <td style={{ textAlign: 'right' }}>{b.sent || ''}</td>
                                <td style={{ textAlign: 'right', color: b.failed ? 'var(--danger)' : undefined }}>{b.failed || ''}</td>
                                <td style={{ textAlign: 'right', fontFamily: 'var(--font-mono)' }}>
                                  ${parseFloat(b.total_cost || 0).toFixed(4)}
                                  {b.pending_cost > 0 && <span title="still being priced"> *</span>}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      )}
                    </td>
                  </tr>
                )}
              </React.Fragment>
            ))}
          </tbody>
        </table>
      )}

      {editingUser && (
        <EditUserModal
          user={editingUser}
          onClose={() => setEditingUser(null)}
          onSaved={() => { setEditingUser(null); loadUsers(); }}
        />
      )}
    </div>
  );
}

function EditUserModal({ user, onClose, onSaved }) {
  const [username, setUsername] = useState(user.username || '');
  const [name, setName] = useState(user.name || '');
  const [phone, setPhone] = useState(user.phone || '');
  const [email, setEmail] = useState(user.email || '');
  const [newPassword, setNewPassword] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [pin, setPin] = useState(user.call_in_pin || '');
  const [pinShown, setPinShown] = useState(false);
  const [clearingPin, setClearingPin] = useState(false);

  async function handleClearPin() {
    if (!window.confirm('Clear this PIN? They will be asked to set a new one next time they call in.')) return;
    setClearingPin(true);
    try {
      await api.users.clearPin(user.id);
      setPin('');
    } catch (err) {
      setError(err.message);
    } finally {
      setClearingPin(false);
    }
  }

  const [perms, setPerms] = useState({
    can_send: user.can_send !== false,
    can_send_mms: user.can_send_mms !== false,
    can_send_voice: user.can_send_voice !== false,
    can_use_group_chat: user.can_use_group_chat !== false,
    can_view_all_history: user.can_view_all_history === true,
    can_view_called_in: user.can_view_called_in !== false,
    can_retry_failed: user.can_retry_failed !== false,
    can_call_in: user.can_call_in !== false,
    can_use_conferences: user.can_use_conferences !== false,
    can_manage_users: user.can_manage_users === true,
    can_view_costs: user.can_view_costs !== false,
  });

  async function handleSave(e) {
    e.preventDefault();
    setSaving(true);
    setError('');
    try {
      const extra = { name: name || null, phone: phone || null, email: email || null };
      if (newPassword) extra.password = newPassword;
      await api.users.update(user.id, username, extra);
      await api.users.setPermissions(user.id, perms);
      onSaved();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h2>Edit user</h2>
        {error && <div className="banner error">{error}</div>}
        <form onSubmit={handleSave}>
          <div className="field">
            <label>Full name</label>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Optional" />
          </div>
          <div className="field">
            <label>Username</label>
            <input required minLength={2} value={username} onChange={(e) => setUsername(e.target.value)} />
          </div>
          <div className="field">
            <label>Phone</label>
            <input value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="Optional" />
          </div>
          <div className="field">
            <label>Email</label>
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="Optional" />
          </div>
          <div className="field">
            <label>New password (leave blank to keep current)</label>
            <PasswordInput minLength={4} value={newPassword} onChange={(e) => setNewPassword(e.target.value)} />
          </div>
          <div className="field">
            <label>Call-in PIN</label>
            {pin ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 14 }}>
                <span style={{ fontFamily: 'var(--font-mono)', fontSize: 15 }}>
                  {pinShown ? pin : '\u2022'.repeat(pin.length)}
                </span>
                <button type="button" className="btn secondary" style={{ padding: '4px 10px', fontSize: 12.5 }} onClick={() => setPinShown((s) => !s)}>
                  {pinShown ? 'Hide' : 'Show'}
                </button>
                <button type="button" className="btn secondary" style={{ padding: '4px 10px', fontSize: 12.5, color: 'var(--danger)' }} onClick={handleClearPin} disabled={clearingPin}>
                  {clearingPin ? 'Clearing...' : 'Clear'}
                </button>
              </div>
            ) : (
              <p style={{ fontSize: 13, color: 'var(--ink-faint)', marginTop: 0, marginBottom: 14 }}>
                Not set yet. They will choose one the first time they call in.
              </p>
            )}
            <label>Permissions</label>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2, border: '1px solid var(--line)', borderRadius: 7, padding: '10px 12px' }}>
              {[
                ['can_send', 'Send broadcasts'],
                ['can_send_mms', 'Send pictures'],
                ['can_send_voice', 'Send voice messages'],
                ['can_use_group_chat', 'Use group chat'],
                ['can_view_all_history', "See everyone's history"],
                ['can_view_called_in', 'See the call-in log'],
                ['can_retry_failed', 'Retry failed sends'],
                ['can_call_in', 'Use the phone menu'],
                ['can_use_conferences', 'Use conferences'],
                ['can_manage_users', 'Manage users'],
                ['can_view_costs', 'See costs'],
              ].map(([key, label]) => (
                <label key={key} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, fontWeight: 400, cursor: 'pointer', padding: '5px 0', whiteSpace: 'nowrap' }}>
                  <input
                    type="checkbox"
                    checked={perms[key]}
                    onChange={(e) => setPerms((p) => ({ ...p, [key]: e.target.checked }))}
                    style={{ width: 15, height: 15, flexShrink: 0, margin: 0 }}
                  />
                  {label}
                </label>
              ))}
            </div>
            {user.is_admin && (
              <p style={{ fontSize: 12, color: 'var(--ink-faint)', marginTop: 6 }}>
                This user is an admin, so they can do everything regardless of what is ticked here.
              </p>
            )}
          </div>
          <div className="modal-actions">
            <button type="button" className="btn secondary" onClick={onClose}>Cancel</button>
            <button type="submit" className="btn" disabled={saving}>{saving ? 'Saving...' : 'Save changes'}</button>
          </div>
        </form>
      </div>
    </div>
  );
}
