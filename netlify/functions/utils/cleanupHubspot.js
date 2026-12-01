// netlify/functions/utils/cleanupHubspot.js
//
// HubSpot calls for the CRM cleanup tool, made with the signed in admin's OWN HubSpot connection (the same per person tokens as the rest of
// Cipher). It reads contacts, checks associations, and archives (deletes, restorable from HubSpot's recycle bin for 90 days) contacts.
// It is kept apart from intelHubspot.js on purpose: Market Intel only ever reads HubSpot, and that stays true.
// Only these endpoints are used: contact search, contact batch read, contact to deal and contact to company association batch read,
// and contact batch archive. Contacts can already be written by Cipher's HubSpot app, so no new permission is needed for this queue.

import { SEARCH_FILTERS, CONTACT_PROPS } from './cleanupSchema.js'

export class CleanupHubspotError extends Error {
  constructor(message, status = 500) { super(message); this.status = status }
}

export function createCleanupHubspot({ getTokens, setTokens, isTokenValid, clientId, clientSecret, fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = () => Date.now(), api = 'https://api.hubapi.com' }) {
  async function refresh(userId, tokens) {
    if (!clientId || !clientSecret) throw new CleanupHubspotError('HubSpot is not configured on the server (HUBSPOT_CLIENT_ID and HUBSPOT_CLIENT_SECRET).', 500)
    const res = await fetchImpl(`${api}/oauth/v1/token`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', client_id: clientId, client_secret: clientSecret, refresh_token: tokens.hubspot.refresh_token }),
    })
    if (!res.ok) throw new CleanupHubspotError('HubSpot refused to renew this connection. Reconnect HubSpot in Cipher, then try again.', 403)
    const d = await res.json()
    const hubspot = { access_token: d.access_token, refresh_token: d.refresh_token || tokens.hubspot.refresh_token, expires_at: now() + d.expires_in * 1000 }
    await setTokens(userId, { hubspot })
    return hubspot
  }

  async function getToken(userId, { forceRefresh = false } = {}) {
    const tokens = await getTokens(userId)
    if (!tokens || !tokens.hubspot || !tokens.hubspot.access_token) throw new CleanupHubspotError('HubSpot is not connected for your account. Connect it in Cipher first.', 403)
    if (forceRefresh || !isTokenValid(tokens.hubspot)) return refresh(userId, tokens)
    return tokens.hubspot
  }

  async function connected(userId) {
    try { const t = await getTokens(userId); return !!(t && t.hubspot && t.hubspot.access_token) } catch (_) { return false }
  }

  // One request, with a pause and retry for rate limits and server errors, and one token renewal if HubSpot says 401.
  async function call(userId, path, { method = 'GET', body, maxAttempts = 4 } = {}) {
    let renewed = false
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const token = await getToken(userId, { forceRefresh: renewed && attempt > 1 })
      const res = await fetchImpl(`${api}${path}`, { method, headers: { Authorization: `Bearer ${token.access_token}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
      if (res.ok) return res.status === 204 ? {} : res.json()
      if (res.status === 401 && !renewed) { renewed = true; continue }
      const retryable = res.status === 429 || res.status >= 500
      if (retryable && attempt < maxAttempts) {
        const hinted = Number(res.headers && res.headers.get && res.headers.get('retry-after'))
        await sleep((Number.isFinite(hinted) && hinted > 0 ? hinted : attempt) * 1000)
        continue
      }
      const detail = await res.text().catch(() => '')
      throw new CleanupHubspotError(`HubSpot returned ${res.status}. ${detail.slice(0, 200)}`, res.status === 403 ? 403 : 502)
    }
    throw new CleanupHubspotError('HubSpot stayed unavailable after several tries.', 502)
  }

  // One page of contacts that match the six filters HubSpot can apply. The caller checks the rest.
  const searchEmptyContacts = (userId, { after = null, limit = 100 } = {}) => call(userId, '/crm/v3/objects/contacts/search', {
    method: 'POST', body: { filterGroups: [{ filters: SEARCH_FILTERS }], properties: CONTACT_PROPS, sorts: [{ propertyName: 'createdate', direction: 'ASCENDING' }], limit, ...(after ? { after } : {}) },
  })

  // Fresh copies of up to 100 contacts. A contact that no longer exists is simply absent from the answer.
  async function readContacts(userId, ids) {
    const data = await call(userId, '/crm/v3/objects/contacts/batch/read', { method: 'POST', body: { properties: CONTACT_PROPS, inputs: ids.map((id) => ({ id: String(id) })) } })
    return new Map((data.results || []).map((r) => [String(r.id), r.properties || {}]))
  }

  // Which of these contacts have at least one associated deal or company.
  async function associatedIds(userId, ids, toObject) {
    const data = await call(userId, `/crm/v4/associations/contacts/${toObject}/batch/read`, { method: 'POST', body: { inputs: ids.map((id) => ({ id: String(id) })) } })
    const linked = new Set()
    for (const r of data.results || []) if (r && r.from && Array.isArray(r.to) && r.to.length) linked.add(String(r.from.id))
    return linked
  }

  // Archive (delete, restorable for 90 days) up to 100 contacts.
  const archiveContacts = (userId, ids) => call(userId, '/crm/v3/objects/contacts/batch/archive', { method: 'POST', body: { inputs: ids.map((id) => ({ id: String(id) })) } })

  return { connected, searchEmptyContacts, readContacts, associatedIds, archiveContacts }
}
