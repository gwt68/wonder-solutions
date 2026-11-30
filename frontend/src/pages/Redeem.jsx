import React, { useEffect, useState } from 'react';
import { api } from '../api.js';

// Shown when someone opens an invite link (/?invite=TOKEN). No login needed:
// they pick their own username and password and the account is created.
export default function Redeem({ token, onDone }) {
  const [checking, setChecking] = useState(true);
  const [valid, setValid] = useState(false);
  const [name, setName] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [done, setDone] = useState(null);

  useEffect(() => {
    api.invites
      .check(token)
      .then((res) => {
        setValid(true);
        setName(res.name || '');
      })
      .catch((err) => setError(err.message || 'That invite link is no longer valid.'))
      .finally(() => setChecking(false));
  }, [token]);

  async function handleSubmit(e) {
    e.preventDefault();
    setError('');
    if (username.trim().length < 3) return setError('Pick a username of at least 3 characters.');
    if (password.length < 6) return setError('Pick a password of at least 6 characters.');
    if (password !== confirm) return setError('The two passwords do not match.');
    setSaving(true);
    try {
      const res = await api.invites.redeem(token, username.trim(), password);
      setDone(res);
    } catch (err) {
      setError(err.message || 'Could not finish setting up your account.');
    } finally {
      setSaving(false);
    }
  }

  const wrap = {
    minHeight: '100vh',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
  };
  const card = { width: '100%', maxWidth: 400, padding: 24 };
  const field = { width: '100%', marginBottom: 12 };

  if (checking) {
    return (
      <div style={wrap}>
        <div className="card" style={card}>Checking your invite...</div>
      </div>
    );
  }

  if (done) {
    return (
      <div style={wrap}>
        <div className="card" style={card}>
          <h2 style={{ marginTop: 0 }}>You're all set</h2>
          <p>Your account <strong>{done.username}</strong> is ready.</p>
          {done.phone && <p>Your phone number is <strong>{done.phone}</strong>.</p>}
          <button className="btn" onClick={onDone} style={{ width: '100%' }}>
            Go to login
          </button>
        </div>
      </div>
    );
  }

  if (!valid) {
    return (
      <div style={wrap}>
        <div className="card" style={card}>
          <h2 style={{ marginTop: 0 }}>Link not valid</h2>
          <p>{error}</p>
          <p style={{ fontSize: 13, color: 'var(--muted)' }}>
            Invite links work once and expire after 7 days. Ask whoever sent it for a new one.
          </p>
          <button className="btn secondary" onClick={onDone} style={{ width: '100%' }}>
            Go to login
          </button>
        </div>
      </div>
    );
  }

  return (
    <div style={wrap}>
      <form className="card" style={card} onSubmit={handleSubmit}>
        <h2 style={{ marginTop: 0 }}>{name ? `Welcome, ${name}` : 'Set up your account'}</h2>
        <p style={{ marginTop: 0, color: 'var(--muted)', fontSize: 13 }}>
          Choose a username and password. Nobody else will see your password.
        </p>
        {error && <div className="banner error">{error}</div>}
        <div style={{ fontSize: 13, marginBottom: 4 }}>Username</div>
        <input style={field} value={username} onChange={(e) => setUsername(e.target.value)} autoFocus />
        <div style={{ fontSize: 13, marginBottom: 4 }}>Password</div>
        <input style={field} type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
        <div style={{ fontSize: 13, marginBottom: 4 }}>Password again</div>
        <input style={field} type="password" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
        <button type="submit" className="btn" disabled={saving} style={{ width: '100%' }}>
          {saving ? 'Setting up...' : 'Create my account'}
        </button>
      </form>
    </div>
  );
}
