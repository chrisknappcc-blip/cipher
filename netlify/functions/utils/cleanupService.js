// netlify/functions/utils/cleanupService.js
//
// The CRM cleanup tool, queue 1: EMPTY CONTACTS. A scan runs in steps so each request stays short:
//
//   start    begin a fresh scan
//   scan     read pages of matching contacts from HubSpot until done (call again until done: true)
//   verify   check each candidate for any deal or company association and set those aside (call again until done: true)
//   review   counts, where the contacts came from, a sample, and what is eligible (import sources can be excluded)
//   export   every row, for a CSV, so there is a copy before anything is deleted
//   delete   first a TEST of 20, then the rest. Each batch is re-read from HubSpot and re-checked right before it is archived.
//
// Deleting means archiving, which HubSpot keeps in its recycle bin for 90 days. Each batch is written to the log with its record ids.
// The delete needs the admin to type the exact number about to be deleted, and refuses to run the full delete until the test batch has run.

import { emptyContactProblems, sourceKey, compact } from './cleanupSchema.js'

export const QUEUE = 'contacts-empty'
export const BATCH = 100
export const TEST_SIZE = 20
export const MAX_ROWS = 10000
const LOCK_MS = 15000 // a step normally takes a few seconds, and Netlify stops a function at about 10, so a stuck lock clears quickly

const fail = (status, message) => Object.assign(new Error(message), { status })
const stamp = (d) => d.toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)
const eligibleOf = (rows, excluded) => rows.filter((r) => !r.st && !excluded.has(sourceKey(r.label, r.detail)))

async function begin(store, scanId, allowed, clock) {
  let locked
  await store.updateScan(QUEUE, (s) => {
    if (!s || s.id !== scanId) throw fail(404, 'That scan no longer exists. Start a new one.')
    if (!allowed.includes(s.status)) throw fail(409, `This step cannot run while the scan is "${s.status}".`)
    if (s.busyUntil && s.busyUntil > clock()) throw fail(409, 'Another step is still running. Wait a moment and try again.')
    s.busyUntil = clock() + LOCK_MS
    locked = s
    return s
  })
  return locked
}
const release = async (store, scan) => { scan.busyUntil = 0; await store.putScan(QUEUE, scan) }

export function summaryOf(scan, rows = []) {
  if (!scan) return null
  const excluded = new Set(scan.exclusions || [])
  return { id: scan.id, status: scan.status, startedAt: scan.startedAt, startedBy: scan.startedBy, scannedAt: scan.scannedAt || null, verifiedAt: scan.verifiedAt || null, pages: scan.pages, truncated: !!scan.truncated,
    counts: scan.counts, found: rows.length, eligible: eligibleOf(rows, excluded).length, exclusions: scan.exclusions || [], test: scan.test || { done: false }, run: scan.run ? { mode: scan.run.mode, confirmed: scan.run.confirmed, deletedInRun: scan.run.deletedInRun } : null, lastError: scan.lastError || null }
}

export async function startScan({ store, user, now = () => new Date() }) {
  const at = now()
  const scan = { id: `scan-${stamp(at)}`, queue: QUEUE, status: 'scanning', startedAt: at.toISOString(), startedBy: user.email || user.userId, cursor: null, pages: 0, verifiedUpTo: 0,
    counts: { seen: 0, notEmpty: 0, reasons: {}, linked: 0, deleted: 0, skipped: 0, gone: 0, failed: 0 }, exclusions: [], test: { done: false }, run: null, truncated: false, busyUntil: 0 }
  await store.putRows(QUEUE, [])
  await store.putScan(QUEUE, scan)
  return summaryOf(scan, [])
}

export async function scanStep({ store, hubspot, userId, scanId, budgetMs = 4000, clock = Date.now, now = () => new Date() }) {
  const scan = await begin(store, scanId, ['scanning'], clock)
  try {
    const rows = await store.getRows(QUEUE)
    const have = new Set(rows.map((r) => r.id))
    const t0 = clock()
    let cursor = scan.cursor, done = false, pages = 0
    while (true) {
      const page = await hubspot.searchEmptyContacts(userId, { after: cursor })
      for (const rec of page.results || []) {
        scan.counts.seen++
        const problems = emptyContactProblems(rec.properties)
        if (problems.length) { scan.counts.notEmpty++; for (const p of problems) scan.counts.reasons[p] = (scan.counts.reasons[p] || 0) + 1; continue }
        if (!have.has(String(rec.id))) { have.add(String(rec.id)); rows.push(compact(rec)) }
      }
      pages++
      cursor = (page.paging && page.paging.next && page.paging.next.after) || null
      if (!cursor) { done = true; break }
      if (rows.length >= MAX_ROWS) { scan.truncated = true; done = true; break }
      if (clock() - t0 >= budgetMs) break
    }
    scan.cursor = cursor; scan.pages += pages
    if (done) { scan.status = 'verifying'; scan.scannedAt = now().toISOString() }
    await store.putRows(QUEUE, rows)
    return { status: scan.status, found: rows.length, seen: scan.counts.seen, pages: scan.pages, done }
  } finally { await release(store, scan) }
}

export async function verifyStep({ store, hubspot, userId, scanId, budgetMs = 4000, clock = Date.now, now = () => new Date() }) {
  const scan = await begin(store, scanId, ['verifying'], clock)
  try {
    const rows = await store.getRows(QUEUE)
    const t0 = clock()
    let i = scan.verifiedUpTo || 0
    while (i < rows.length) {
      const slice = rows.slice(i, i + BATCH)
      const ids = slice.map((r) => r.id)
      const [deals, companies] = await Promise.all([hubspot.associatedIds(userId, ids, 'deals'), hubspot.associatedIds(userId, ids, 'companies')])
      for (const r of slice) if (deals.has(r.id) || companies.has(r.id)) { r.st = 'skip:linked'; scan.counts.linked++ }
      i += slice.length
      scan.verifiedUpTo = i
      if (clock() - t0 >= budgetMs) break
    }
    const done = i >= rows.length
    if (done) { scan.status = 'ready'; scan.verifiedAt = now().toISOString() }
    await store.putRows(QUEUE, rows)
    return { status: scan.status, verified: i, total: rows.length, done }
  } finally { await release(store, scan) }
}

async function load(store, scanId) {
  const scan = await store.getScan(QUEUE)
  if (!scan || (scanId && scan.id !== scanId)) throw fail(404, 'That scan no longer exists. Start a new one.')
  return scan
}

export async function reviewView({ store, scanId }) {
  const scan = await load(store, scanId)
  const rows = await store.getRows(QUEUE)
  const excluded = new Set(scan.exclusions || [])
  const by = new Map()
  for (const r of rows) {
    if (r.st) continue
    const key = sourceKey(r.label, r.detail)
    const e = by.get(key) || { key, label: r.label || 'UNKNOWN', detail: r.detail || '', count: 0, excluded: excluded.has(key) }
    e.count++; by.set(key, e)
  }
  const eligible = eligibleOf(rows, excluded)
  const bySource = [...by.values()].sort((a, b) => b.count - a.count)
  const byLabel = {}
  for (const e of bySource) byLabel[e.label] = (byLabel[e.label] || 0) + e.count
  return { scan: summaryOf(scan, rows), bySource: bySource.slice(0, 150), sourceCount: bySource.length, byLabel, sample: eligible.slice(0, 25), canDeleteTest: ['ready', 'deleting'].includes(scan.status) && eligible.length > 0, canDeleteRest: ['ready', 'deleting'].includes(scan.status) && !!(scan.test && scan.test.done) && eligible.length > 0 }
}

export async function setExclusions({ store, scanId, sources }) {
  const scan = await load(store, scanId)
  if (scan.run) throw fail(409, 'A delete is in progress. Exclusions cannot change now.')
  if (!['verifying', 'ready', 'deleting'].includes(scan.status)) throw fail(409, 'Exclusions can be set after the scan has finished.')
  const list = Array.isArray(sources) ? [...new Set(sources.map(String))] : []
  await store.updateScan(QUEUE, (s) => { s.exclusions = list; return s })
  return { exclusions: list }
}

export async function exportRows({ store, scanId, which = 'eligible' }) {
  const scan = await load(store, scanId)
  const rows = await store.getRows(QUEUE)
  const excluded = new Set(scan.exclusions || [])
  const pick = which === 'all' ? rows : which === 'deleted' ? rows.filter((r) => r.st === 'del') : eligibleOf(rows, excluded)
  return { scanId: scan.id, which, rows: pick.map((r) => ({ id: r.id, name: r.name, created: r.created, source: r.label || '', detail: r.detail || '', status: r.st || (excluded.has(sourceKey(r.label, r.detail)) ? 'excluded' : 'eligible') })) }
}

export async function deleteStep({ store, hubspot, userId, user, scanId, mode, confirm, cont = false, budgetMs = 4000, clock = Date.now, now = () => new Date(), allowDelete = true }) {
  if (!allowDelete) throw fail(403, 'Deleting is switched off. An admin turns it on by setting CRM_CLEANUP_ALLOW_DELETE to on in Netlify.')
  if (mode !== 'test' && mode !== 'rest') throw fail(400, 'mode must be "test" or "rest".')
  const scan = await begin(store, scanId, ['ready', 'deleting'], clock)
  let rows = null
  try {
    rows = await store.getRows(QUEUE)
    const excluded = new Set(scan.exclusions || [])
    if (!cont) {
      if (mode === 'rest' && !(scan.test && scan.test.done)) throw fail(409, 'Run the test batch of 20 first.')
      const eligible = eligibleOf(rows, excluded)
      const target = mode === 'test' ? Math.min(TEST_SIZE, eligible.length) : eligible.length
      if (!target) throw fail(409, 'Nothing is eligible to delete.')
      if (Number(confirm) !== target) throw fail(409, `The number does not match. This would delete ${target}.`)
      scan.run = { mode, confirmed: target, startedAt: now().toISOString(), by: user.email || user.userId, deletedInRun: 0, ids: mode === 'test' ? eligible.slice(0, TEST_SIZE).map((r) => r.id) : null }
    } else if (!scan.run || scan.run.mode !== mode) throw fail(409, 'There is no confirmed delete in progress.')
    const pendingOf = () => (mode === 'test' ? rows.filter((r) => !r.st && scan.run.ids.includes(r.id)) : eligibleOf(rows, excluded))
    const t0 = clock()
    let deletedNow = 0
    while (true) {
      const chunk = pendingOf().slice(0, BATCH)
      if (!chunk.length) break
      const fresh = await hubspot.readContacts(userId, chunk.map((r) => r.id))
      const survivors = []
      for (const r of chunk) {
        const p = fresh.get(r.id)
        if (!p) { r.st = 'gone'; scan.counts.gone++; continue }
        const problems = emptyContactProblems(p)
        if (problems.length) { r.st = `skip:changed (${problems[0]})`; scan.counts.skipped++; continue }
        survivors.push(r)
      }
      let ok = []
      if (survivors.length) {
        const sids = survivors.map((r) => r.id)
        const [deals, companies] = await Promise.all([hubspot.associatedIds(userId, sids, 'deals'), hubspot.associatedIds(userId, sids, 'companies')])
        for (const r of survivors) { if (deals.has(r.id) || companies.has(r.id)) { r.st = 'skip:linked'; scan.counts.skipped++ } else ok.push(r) }
      }
      if (ok.length) {
        try { await hubspot.archiveContacts(userId, ok.map((r) => r.id)) } catch (err) { scan.counts.failed += ok.length; scan.lastError = err.message; await store.putRows(QUEUE, rows); throw err }
        await store.appendLog({ at: now().toISOString(), by: user.email || user.userId, scanId: scan.id, mode, count: ok.length, ids: ok.map((r) => r.id) })
        for (const r of ok) r.st = 'del'
        scan.counts.deleted += ok.length; scan.run.deletedInRun += ok.length; deletedNow += ok.length
      }
      await store.putRows(QUEUE, rows)
      if (clock() - t0 >= budgetMs) break
    }
    const remaining = pendingOf().length
    const done = remaining === 0
    if (done) {
      if (mode === 'test') scan.test = { done: scan.run.deletedInRun > 0, at: now().toISOString(), deleted: scan.run.deletedInRun }
      scan.status = mode === 'rest' ? 'complete' : (scan.counts.deleted > 0 ? 'deleting' : scan.status)
      scan.run = null
    }
    return { mode, deleted: deletedNow, totalDeleted: scan.counts.deleted, remaining, skipped: scan.counts.skipped, done, status: scan.status, test: scan.test || { done: false } }
  } finally { await release(store, scan) }
}

export async function getLog({ store }) {
  const log = await store.getLog()
  const entries = (log && log.entries) || []
  return { totals: { batches: entries.length, contacts: entries.reduce((a, e) => a + (e.count || 0), 0) }, recent: entries.slice(-25).reverse().map((e) => ({ at: e.at, by: e.by, scanId: e.scanId, mode: e.mode, count: e.count, sampleIds: (e.ids || []).slice(0, 5) })) }
}

export async function statusView({ store }) {
  const scan = await store.getScan(QUEUE)
  const rows = scan ? await store.getRows(QUEUE) : []
  return { scan: summaryOf(scan, rows), log: (await getLog({ store })).totals }
}
