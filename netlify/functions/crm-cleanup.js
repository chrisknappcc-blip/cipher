// netlify/functions/crm-cleanup.js
//
// The API behind the Cleanup tab, at /.netlify/functions/crm-cleanup/<route>. Admins only (everything except /status).
//
//   GET  /status                      who you are here, whether HubSpot is connected, whether deleting is switched on, the current scan
//   POST /contacts-empty/start        begin a fresh scan for empty contacts
//   POST /contacts-empty/scan         read pages from HubSpot, a step at a time (call again until done: true)
//   POST /contacts-empty/verify       check each candidate for deals or a company, a step at a time (call again until done: true)
//   GET  /contacts-empty/review       counts, where they came from, a sample, and what is eligible
//   POST /contacts-empty/exclusions   leave out whole import sources
//   GET  /contacts-empty/export       every row (which=eligible, deleted or all), for a CSV
//   POST /contacts-empty/delete       mode "test" (20) or "rest". The body must carry the exact number about to be deleted.
//   GET  /log                         the delete log
//
// It uses the signed in admin's own HubSpot connection. Deletes are archives (HubSpot keeps them 90 days) and need CRM_CLEANUP_ALLOW_DELETE=on in Netlify.
// To switch the whole tool off without a deploy, set CRM_CLEANUP to off.

import { withAuth } from './utils/auth.js'
import { isAdmin } from './utils/teamAccess.js'
import { buildCleanupDeps } from './utils/cleanupDeps.js'
import { QUEUES, PROTECTED_OWNER_IDS } from './utils/cleanupSchema.js'
import * as svc from './utils/cleanupService.js'

const json = (statusCode, body) => ({ statusCode, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify(body) })
const parseBody = (event) => { try { return JSON.parse(event.body || '{}') } catch (_) { return null } }
const failure = (err) => json(/^(Storage|Could not save|Azure)/.test(String(err && err.message)) ? 500 : (err && err.status) || 400, { error: (err && err.message) || 'Something went wrong.' })

export function createHandler(getDeps) {
  return async (event, context) => withAuth(async (event, ctx, user) => {
    const d = await getDeps(ctx)
    if (d.disabled) return json(503, { error: 'The cleanup tool is turned off. An admin can switch it back on in Netlify.' })
    const path = (event.path || '').replace(/^.*?\/(?:crm-cleanup|api\/cleanup)(?=\/|$)/, '') || '/'
    const qp = event.queryStringParameters || {}
    const admin = isAdmin(user, d.access)
    const at = d.now ? d.now : () => new Date()
    const common = { store: d.store, hubspot: d.hubspot, userId: user.userId, user, now: at, clock: d.clock || Date.now, budgetMs: d.budgetMs ?? 4000 }

    try {
      if (event.httpMethod === 'GET' && path === '/status') {
        if (!admin) return json(200, { admin: false })
        return json(200, { admin: true, queues: Object.values(QUEUES), protectedOwnerIds: PROTECTED_OWNER_IDS, deleteEnabled: !!d.allowDelete, hubspotConnected: await d.hubspot.connected(user.userId), ...(await svc.statusView({ store: d.store })) })
      }
      if (!admin) return json(403, { error: 'This is for admins only.' })

      if (event.httpMethod === 'GET' && path === '/log') return json(200, await svc.getLog({ store: d.store }))

      if (path.startsWith('/contacts-empty/')) {
        const route = path.slice('/contacts-empty'.length)
        const body = event.httpMethod === 'POST' ? parseBody(event) : {}
        if (body === null) return json(400, { error: 'The request was not valid JSON.' })
        if (event.httpMethod === 'POST' && route === '/start') return json(200, await svc.startScan({ store: d.store, user, now: at }))
        if (event.httpMethod === 'POST' && route === '/scan') return json(200, await svc.scanStep({ ...common, scanId: body.scanId }))
        if (event.httpMethod === 'POST' && route === '/verify') return json(200, await svc.verifyStep({ ...common, scanId: body.scanId }))
        if (event.httpMethod === 'GET' && route === '/review') return json(200, await svc.reviewView({ store: d.store, scanId: qp.scanId }))
        if (event.httpMethod === 'POST' && route === '/exclusions') return json(200, await svc.setExclusions({ store: d.store, scanId: body.scanId, sources: body.sources }))
        if (event.httpMethod === 'GET' && route === '/export') return json(200, await svc.exportRows({ store: d.store, scanId: qp.scanId, which: qp.which || 'eligible' }))
        if (event.httpMethod === 'POST' && route === '/delete') return json(200, await svc.deleteStep({ ...common, scanId: body.scanId, mode: body.mode, confirm: body.confirm, cont: body.continue === true, allowDelete: !!d.allowDelete }))
      }
      return json(404, { error: 'Not found' })
    } catch (err) {
      console.error('[crm-cleanup]', path, err && err.message)
      return failure(err)
    }
  })(event, context)
}

let deps
export const handler = createHandler(() => (deps = deps || buildCleanupDeps()))
