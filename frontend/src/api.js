const BASE = import.meta.env.VITE_API_URL || 'http://localhost:3001';

function getToken() {
  return localStorage.getItem('wonder_token');
}

export function setToken(token) {
  if (token) localStorage.setItem('wonder_token', token);
  else localStorage.removeItem('wonder_token');
}

async function request(path, options = {}) {
  const token = getToken();
  const res = await fetch(`${BASE}/api${path}`, {
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...options,
  });
  if (res.status === 401) {
    setToken(null);
    window.dispatchEvent(new Event('wonder-logout'));
    throw new Error('Session expired — please log in again');
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `Request failed (${res.status})`);
  }
  if (res.status === 204) return null;
  return res.json();
}

async function upload(path, formData) {
  const token = getToken();
  const res = await fetch(`${BASE}/api${path}`, {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: formData,
  });
  if (res.status === 401) {
    setToken(null);
    window.dispatchEvent(new Event('wonder-logout'));
    throw new Error('Session expired — please log in again');
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `Upload failed (${res.status})`);
  }
  return res.json();
}

export function audioUrl(messageId) {
  return `${BASE}/api/messages/${messageId}/audio`;
}

export function imageUrl(messageId) {
  return `${BASE}/api/messages/${messageId}/image`;
}

export function groupAudioLabelUrl(groupId) {
  return `${BASE}/api/groups/${groupId}/audio-label`;
}

// Prefers first/last name, falling back to the legacy single "name" field
// on older contacts that haven't been re-entered yet
export function contactDisplayName(contact) {
  if (!contact) return '';
  const full = [contact.first_name, contact.last_name].filter(Boolean).join(' ').trim();
  return full || contact.name || '';
}

export const api = {
  auth: {
    login: async (username, password) => {
      const res = await fetch(`${BASE}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || 'Login failed');
      }
      return res.json();
    },
    recover: async (data) => {
      const res = await fetch(`${BASE}/api/auth/recover`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || 'Recovery failed');
      }
      return res.json();
    },
  },
  contacts: {
    list: () => request('/contacts'),
    create: (data) => request('/contacts', { method: 'POST', body: JSON.stringify(data) }),
    update: (id, data) => request(`/contacts/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
    remove: (id) => request(`/contacts/${id}`, { method: 'DELETE' }),
    clearUndeliverable: (id) => request(`/contacts/${id}/clear-undeliverable`, { method: 'POST' }),
    bulkDelete: (ids) => request('/contacts/bulk-delete', { method: 'POST', body: JSON.stringify({ ids }) }),
    bulkImport: (contacts, group_id) => request('/contacts/bulk', { method: 'POST', body: JSON.stringify({ contacts, group_id: group_id || null }) }),
    bulkUpdate: (ids, methods, preferred_method) => request('/contacts/bulk-update', { method: 'POST', body: JSON.stringify({ ids, methods, preferred_method }) }),
  },
  groups: {
    list: () => request('/groups'),
    create: (data) => request('/groups', { method: 'POST', body: JSON.stringify(data) }),
    update: (id, data) => request(`/groups/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
    remove: (id) => request(`/groups/${id}`, { method: 'DELETE' }),
    bulkDelete: (ids) => request('/groups/bulk-delete', { method: 'POST', body: JSON.stringify({ ids }) }),
    contacts: (id) => request(`/groups/${id}/contacts`),
    addContacts: (id, contact_ids) => request(`/groups/${id}/contacts`, { method: 'POST', body: JSON.stringify({ contact_ids }) }),
    removeContact: (id, contactId) => request(`/groups/${id}/contacts/${contactId}`, { method: 'DELETE' }),
    updateMember: (id, contactId, data) => request(`/groups/${id}/contacts/${contactId}`, { method: 'PUT', body: JSON.stringify(data) }),
    chatEnabled: () => request('/groups/chat/enabled'),
    buyNumber: (id, area_code) => request(`/groups/${id}/number`, { method: 'POST', body: JSON.stringify({ area_code }) }),
    releaseNumber: (id) => request(`/groups/${id}/number`, { method: 'DELETE' }),
    posts: (id) => request(`/groups/${id}/posts`),
    usage: (period) => request(`/groups/chat/usage?period=${period}`),
    invite: (id, contact_ids) => request(`/groups/${id}/invite`, { method: 'POST', body: JSON.stringify({ contact_ids }) }),
    bulkMembers: (id, contact_ids, fields) => request(`/groups/${id}/members/bulk`, { method: 'POST', body: JSON.stringify({ contact_ids, ...fields }) }),
    bulkAssign: (contact_ids, group_ids) => request('/groups/bulk-assign', { method: 'POST', body: JSON.stringify({ contact_ids, group_ids }) }),
  },
  account: {
    get: () => request('/account'),
    setUsername: (username) => request('/account/username', { method: 'PUT', body: JSON.stringify({ username }) }),
    setPassword: (current_password, new_password) => request('/account/password', { method: 'PUT', body: JSON.stringify({ current_password, new_password }) }),
  },
  messages: {
    list: () => request('/messages'),
    replies: () => request('/messages/replies'),
    unreadReplyCount: () => request('/messages/replies/unread-count'),
    markReplyRead: (id) => request(`/messages/${id}/mark-read`, { method: 'PUT' }),
    sendReply: (id, body) => request(`/messages/${id}/reply`, { method: 'POST', body: JSON.stringify({ body }) }),
    conversation: (contactId) => request(`/messages/conversation/${contactId}`),
    create: (data) => request('/messages', { method: 'POST', body: JSON.stringify(data) }),
    remove: (id) => request(`/messages/${id}`, { method: 'DELETE' }),
    bulkDelete: (ids) => request('/messages/bulk-delete', { method: 'POST', body: JSON.stringify({ ids }) }),
    rename: (id, title) => request(`/messages/${id}`, { method: 'PUT', body: JSON.stringify({ title }) }),
    editText: (id, title, text_content) => request(`/messages/${id}`, { method: 'PUT', body: JSON.stringify({ title, text_content }) }),
    cloneWithCaption: (id, text_content, title) => request(`/messages/${id}/clone-with-caption`, { method: 'POST', body: JSON.stringify({ text_content, title }) }),
    uploadAudio: (file, title) => {
      const formData = new FormData();
      formData.append('audio', file);
      if (title) formData.append('title', title);
      return upload('/messages/upload', formData);
    },
    uploadImage: (file, title) => {
      const formData = new FormData();
      formData.append('image', file);
      if (title) formData.append('title', title);
      return upload('/messages/upload-image', formData);
    },
    replaceAudio: async (id, blob) => {
      const formData = new FormData();
      formData.append('audio', blob, 'trimmed.wav');
      const token = getToken();
      const res = await fetch(`${BASE}/api/messages/${id}/audio`, {
        method: 'PUT',
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        body: formData,
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || 'Failed to save trimmed audio');
      }
      return res.json();
    },
  },
  sends: {
    create: (data) => request('/sends', { method: 'POST', body: JSON.stringify(data) }),
    list: (userId) => request(userId ? `/sends?user_id=${userId}` : '/sends'),
    listForContact: (contactId) => request(`/sends?contact_id=${contactId}`),
    remove: (id) => request(`/sends/${id}`, { method: 'DELETE' }),
    cancelBatch: (batchId) => request(`/sends/batch/${batchId}/cancel`, { method: 'PUT' }),
    batches: (userId, search) => {
      const p = new URLSearchParams();
      if (userId) p.set('user_id', userId);
      if (search) p.set('search', search);
      const qs = p.toString();
      return request('/sends/batches' + (qs ? '?' + qs : ''));
    },
    batchRecipients: (batchId) => request('/sends/batch/' + encodeURIComponent(batchId) + '/recipients'),
    getBatch: (batchId) => request('/sends/batch/' + batchId),
    updateBatch: (batchId, data) => request('/sends/batch/' + batchId, { method: 'PUT', body: JSON.stringify(data) }),
    retryBatch: (batchId) => request(`/sends/batch/${batchId}/retry`, { method: 'POST' }),
    retryOne: (id) => request(`/sends/${id}/retry`, { method: 'POST' }),
  },
  users: {
    clearPin: (id) => request(`/users/${id}/clear-pin`, { method: 'POST' }),
    setPermissions: (id, perms) => request(`/users/${id}/permissions`, { method: 'PATCH', body: JSON.stringify(perms) }),
    list: () => request('/users'),
    invite: (data) => request('/users/invite', { method: 'POST', body: JSON.stringify(data) }),
    costs: ({ from, to, userId } = {}) => {
      const p = new URLSearchParams();
      if (from) p.set('from', from);
      if (to) p.set('to', to);
      if (userId && userId !== 'all') p.set('user_id', userId);
      const qs = p.toString();
      return request('/users/costs' + (qs ? '?' + qs : ''));
    },
    costDetail: ({ from, to, userId, kind } = {}) => {
      const p = new URLSearchParams();
      if (from) p.set('from', from);
      if (to) p.set('to', to);
      if (userId && userId !== 'all') p.set('user_id', userId);
      if (kind) p.set('kind', kind);
      const qs = p.toString();
      return request('/users/costs/detail' + (qs ? '?' + qs : ''));
    },
    create: (username, password, extra = {}) => request('/users', { method: 'POST', body: JSON.stringify({ username, password, ...extra }) }),
    update: (id, username, extra = {}) => request(`/users/${id}`, { method: 'PUT', body: JSON.stringify({ username, ...extra }) }),
    remove: (id) => request(`/users/${id}`, { method: 'DELETE' }),
  },
  invites: {
    // Public � used by the signup page, no login needed.
    check: (token) => request('/signup/invite/' + encodeURIComponent(token)),
    redeem: (token, username, password) =>
      request('/signup/invite/' + encodeURIComponent(token), {
        method: 'POST',
        body: JSON.stringify({ username, password }),
      }),
  },
  conferenceCodes: {
    list: () => request('/conference-codes'),
    create: (data) => request('/conference-codes', { method: 'POST', body: JSON.stringify(data) }),
    update: (id, data) => request('/conference-codes/' + id, { method: 'PUT', body: JSON.stringify(data) }),
    remove: (id) => request('/conference-codes/' + id, { method: 'DELETE' }),
  },
  conferences: {
    live: () => request('/conferences/live'),
    setRecording: (on, conference_id) => request('/conferences/recording', { method: 'POST', body: JSON.stringify({ on, conference_id }) }),
    setWhitelist: (group_id, conference_id) => request('/conferences/whitelist', { method: 'POST', body: JSON.stringify({ group_id, conference_id }) }),
    history: () => request('/conferences/history'),
    deleteRecording: (id) => request(`/conferences/${id}/recording`, { method: 'DELETE' }),
    remove: (id) => request(`/conferences/${id}`, { method: 'DELETE' }),
    attendees: (id) => request(`/conferences/${id}/attendees`),
    recordingUrl: async (id) => {
      const res = await fetch(`${BASE}/api/conferences/${id}/recording`, {
        headers: { Authorization: `Bearer ${getToken()}` },
      });
      if (!res.ok) return null;
      return URL.createObjectURL(await res.blob());
    },
    downloadRecording: async (id) => {
      const res = await fetch(`${BASE}/api/conferences/${id}/recording?download=1`, {
        headers: { Authorization: `Bearer ${getToken()}` },
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || 'Could not download the recording');
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `conference-${id}.mp3`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    },
    muteAll: (muted, conference_id) => request('/conferences/mute-all', { method: 'POST', body: JSON.stringify({ muted, conference_id }) }),
    muteOne: (callSid, muted, conference_id) => request(`/conferences/participants/${callSid}/mute`, { method: 'POST', body: JSON.stringify({ muted, conference_id }) }),
    end: (conference_id) => request('/conferences/end', { method: 'POST', body: JSON.stringify({ conference_id }) }),
  },
  settings: {
    getConference: () => request('/settings/conference'),
    setConference: (data) => request('/settings/conference', { method: 'PUT', body: JSON.stringify(data) }),
    getPin: () => request('/settings/pin'),
    setPin: (pin) => request('/settings/pin', { method: 'PUT', body: JSON.stringify({ pin }) }),
    getGroupPrefixMode: () => request('/settings/group-prefix-mode'),
    setGroupPrefixMode: (mode) => request('/settings/group-prefix-mode', { method: 'PUT', body: JSON.stringify({ mode }) }),
    getTimezone: () => request('/settings/timezone'),
    setTimezone: (timezone) => request('/settings/timezone', { method: 'PUT', body: JSON.stringify({ timezone }) }),
    setPortalPassword: (password) => request('/settings/portal-password', { method: 'PUT', body: JSON.stringify({ password }) }),
    getPortalUsername: () => request('/settings/portal-username'),
    setPortalUsername: (username) => request('/settings/portal-username', { method: 'PUT', body: JSON.stringify({ username }) }),
    setRecoveryKey: (recovery_key) => request('/settings/recovery-key', { method: 'PUT', body: JSON.stringify({ recovery_key }) }),
    getTwilioNumber: () => request('/settings/twilio-number'),
    getHoldMusic: () => request('/settings/hold-music'),
    uploadHoldMusic: (file) => { const fd = new FormData(); fd.append('audio', file); return upload('/settings/hold-music', fd); },
    deleteHoldMusic: () => request('/settings/hold-music', { method: 'DELETE' }),
    getOwnerPhone: () => request('/settings/owner-phone'),
    setOwnerPhone: (phone) => request('/settings/owner-phone', { method: 'PUT', body: JSON.stringify({ phone }) }),
  },
callIns: {
    list: (userId) => request(userId ? `/call-ins?userId=${userId}` : '/call-ins'),
  },

  trustedPhones: {
    list: () => request('/trusted-phones'),
    add: (phone_number, label) => request('/trusted-phones', { method: 'POST', body: JSON.stringify({ phone_number, label }) }),
    remove: (id) => request(`/trusted-phones/${id}`, { method: 'DELETE' }),
  },
};
