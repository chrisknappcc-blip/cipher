import { useState, useEffect, useCallback, useRef } from 'react'
import { apiFetch } from './api'

// CleanupView.jsx: the Cleanup tab. Admins only. First queue: EMPTY CONTACTS.
// A scan reads HubSpot in steps, sets aside any contact with a deal or a company, and shows where the rest came from. Nothing is deleted until the
// admin has downloaded a copy, run a TEST of 20, checked it in HubSpot, and typed the exact number for the rest. Every batch is re-checked against
// HubSpot right before it is archived (HubSpot keeps archived contacts for 90 days). The server refuses all deletes unless CRM_CLEANUP_ALLOW_DELETE is on.

const BASE = '/.netlify/functions/crm-cleanup'
const panel = { background: 'var(--bg-panel)', border: '1px solid var(--border)', borderRadius: 'var(--radius-lg)', padding: 16, marginBottom: 14 }
const muted = { color: 'var(--text-tertiary)', fontSize: 12.5 }
const btn = (primary, danger) => ({ fontSize: 13, fontWeight: 600, padding: '8px 14px', borderRadius: 9, cursor: 'pointer', border: `1px solid ${danger ? '#B3261E' : primary ? 'var(--accent)' : 'var(--border)'}`, background: danger ? '#B3261E' : primary ? 'var(--accent)' : 'transparent', color: danger || primary ? '#fff' : 'var(--text-primary)' })
const n = (v) => (Number(v) || 0).toLocaleString('en-US')
const when = (iso) => (iso ? new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '')
const cell = (v) => { const s = v === null || v === undefined ? '' : String(v); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s }
const toCsv = (rows) => ['id,name,created,source,detail,status', ...rows.map((r) => [r.id, r.name, r.created, r.source, r.detail, r.status].map(cell).join(','))].join('\n')
function download(filename, text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }))
  const a = document.createElement('a'); a.href = url; a.download = filename; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function Tile({ label, value, tone }) {
  return <div style={{ border: '1px solid var(--border)', borderRadius: 10, padding: '8px 12px', minWidth: 110, background: 'var(--bg-secondary)' }}><div style={{ fontSize: 20, fontWeight: 700, color: tone || 'var(--text-primary)' }}>{value}</div><div style={muted}>{label}</div></div>
}

export default function CleanupView({ getToken }) {
  const api = useCallback((path, options) => apiFetch(BASE + path, getToken, options), [getToken])
  const [status, setStatus] = useState(null)
  const [review, setReview] = useState(null)
  const [log, setLog] = useState(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')
  const [progress, setProgress] = useState('')
  const [typed, setTyped] = useState('')
  const [skip, setSkip] = useState(null) // sources the admin wants to keep, edited locally until saved
  const stopRef = useRef(false)

  const refresh = useCallback(async () => {
    try {
      const s = await api('/status'); setStatus(s)
      if (s.admin) {
        setLog(await api('/log'))
        if (s.scan && ['ready', 'deleting', 'complete', 'verifying'].includes(s.scan.status)) { const r = await api(`/contacts-empty/review?scanId=${encodeURIComponent(s.scan.id)}`); setReview(r); setSkip(null) } else setReview(null)
      }
      return s
    } catch (e) { setError(e.message); return null }
  }, [api])
  useEffect(() => { refresh() }, [refresh])

  const guard = async (name, fn) => {
    stopRef.current = false; setBusy(name); setError('')
    try { await fn() } catch (e) { setError(e.message) } finally { setBusy(''); setProgress(''); await refresh() }
  }
  const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body || {}) })

  const walk = async (scanId, phase) => {
    for (;;) {
      if (stopRef.current) return false
      const r = await post(`/contacts-empty/${phase}`, { scanId })
      setProgress(phase === 'scan' ? `Reading HubSpot: ${n(r.found)} empty contacts found so far, ${n(r.seen)} checked.` : `Checking for deals and companies: ${n(r.verified)} of ${n(r.total)}.`)
      if (r.done) return true
    }
  }
  const scan = (fresh) => guard('scan', async () => {
    let id = status.scan && !fresh ? status.scan.id : null, phase = status.scan && !fresh ? status.scan.status : null
    if (!id) { const s = await post('/contacts-empty/start'); id = s.id; phase = 'scanning' }
    if (phase === 'scanning' && !(await walk(id, 'scan'))) return
    await walk(id, 'verify')
  })
  const remove = (mode, cont) => guard('delete', async () => {
    const scanId = status.scan.id
    let r = await post('/contacts-empty/delete', { scanId, mode, ...(cont ? { continue: true } : { confirm: Number(typed) }) })
    for (;;) {
      setProgress(`Deleted ${n(r.totalDeleted)} so far. ${n(r.remaining)} left.`)
      if (r.done || stopRef.current) break
      r = await post('/contacts-empty/delete', { scanId, mode, continue: true })
    }
    setTyped('')
  })
  const saveSkip = () => guard('skip', async () => { await post('/contacts-empty/exclusions', { scanId: status.scan.id, sources: [...skip] }) })
  const getFile = (which) => guard('export', async () => {
    const d = await api(`/contacts-empty/export?scanId=${encodeURIComponent(status.scan.id)}&which=${which}`)
    download(`empty-contacts-${which}-${status.scan.id}.csv`, toCsv(d.rows))
  })

  if (error && !status) return <div style={{ ...panel, color: 'var(--red)' }}>{error}</div>
  if (!status) return <div style={{ ...panel, ...muted }}>Loading...</div>
  if (!status.admin) return <div style={{ padding: 24 }}><div style={panel}><strong>Cleanup is for admins.</strong><div style={muted}>Ask an admin if something in the CRM needs cleaning up.</div></div></div>

  const sc = status.scan, c = sc ? sc.counts : null
  const inFlight = sc && ['scanning', 'verifying'].includes(sc.status)
  const reviewable = review && sc && ['ready', 'deleting', 'complete'].includes(sc.status)
  const skipSet = skip || new Set((review && review.scan.exclusions) || [])
  const eligible = review ? review.scan.eligible : 0
  const testTarget = Math.min(20, eligible), testDone = !!(sc && sc.test && sc.test.done)
  const run = sc && sc.run
  const canType = (target) => String(typed).trim() !== '' && Number(typed) === target && target > 0
  const off = !!busy
  const deleteOn = status.deleteEnabled

  return (
    <div style={{ padding: '16px 20px 40px', maxWidth: 1100, margin: '0 auto' }}>
      <h2 style={{ margin: '0 0 4px', fontSize: 20 }}>CRM Cleanup</h2>
      <div style={{ ...muted, marginBottom: 14 }}>Admins only. Records owned by Brad Prugh or Kyle Callahan are never touched. Everything here uses your own HubSpot connection.</div>
      {error && <div role="alert" style={{ ...panel, color: '#B3261E', borderColor: '#B3261E' }}>{error}</div>}
      {!status.hubspotConnected && <div style={{ ...panel, borderColor: '#B7791F' }}>HubSpot is not connected for your account. Connect it in Cipher first, then come back.</div>}
      {!deleteOn && <div style={{ ...panel, borderColor: '#B7791F' }}>Deleting is switched off. Scanning, review and export all work. To turn deleting on, set <code>CRM_CLEANUP_ALLOW_DELETE</code> to <code>on</code> in Netlify.</div>}

      <section style={panel}>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, justifyContent: 'space-between', alignItems: 'flex-start' }}>
          <div style={{ flex: '1 1 460px' }}>
            <div style={{ fontWeight: 700, fontSize: 16 }}>Empty contacts</div>
            <div style={muted}>A contact qualifies only if it has no email, no phone, no mobile, no owner, no company, no deal and no logged activity. Each one is checked again against HubSpot at the moment it is deleted.</div>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {!sc && <button type="button" style={btn(true)} disabled={off || !status.hubspotConnected} onClick={() => scan(true)}>Start a scan</button>}
            {inFlight && <button type="button" style={btn(true)} disabled={off} onClick={() => scan(false)}>Continue the scan</button>}
            {sc && !inFlight && <button type="button" style={btn(false)} disabled={off || !!run} onClick={() => { if (window.confirm('Start a new scan? This replaces the current review. The delete log is kept.')) scan(true) }}>Start a new scan</button>}
            {busy === 'scan' && <button type="button" style={btn(false)} onClick={() => { stopRef.current = true }}>Stop</button>}
          </div>
        </div>
        {busy === 'scan' && <div style={{ marginTop: 10 }}>{progress || 'Starting...'}</div>}
        {inFlight && busy !== 'scan' && <div style={{ marginTop: 10 }}>A scan is in progress ({sc.status}). Press Continue the scan.</div>}
      </section>

      {reviewable && (
        <>
          <section style={panel}>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
              <Tile label="found" value={n(review.scan.found)} />
              <Tile label="set aside (has a deal or company)" value={n(c.linked)} />
              <Tile label="eligible to delete" value={n(eligible)} tone="#B3261E" />
              <Tile label="deleted" value={n(c.deleted)} />
              <Tile label="skipped (changed since the scan)" value={n(c.skipped + c.gone)} />
            </div>
            <div style={{ ...muted, marginTop: 8 }}>Scanned {when(sc.scannedAt)} by {sc.startedBy}. {n(c.seen)} contacts checked, {n(c.notEmpty)} turned out not to be empty.{sc.truncated ? ' The scan hit its limit of 10,000, so run it again after deleting.' : ''}</div>
          </section>

          <section style={panel}>
            <div style={{ fontWeight: 700 }}>Where they came from</div>
            <div style={muted}>Tick an import to keep all of its contacts out of the delete. Then press Save.</div>
            <div style={{ overflowX: 'auto', marginTop: 8 }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                <thead><tr style={{ textAlign: 'left', color: 'var(--text-tertiary)' }}><th style={{ padding: '4px 8px' }}>Keep</th><th style={{ padding: '4px 8px' }}>Type</th><th style={{ padding: '4px 8px' }}>Source file or detail</th><th style={{ padding: '4px 8px', textAlign: 'right' }}>Contacts</th></tr></thead>
                <tbody>
                  {review.bySource.slice(0, 40).map((s) => (
                    <tr key={s.key} style={{ borderTop: '1px solid var(--border)' }}>
                      <td style={{ padding: '4px 8px' }}><input type="checkbox" aria-label={`Keep ${s.label} ${s.detail}`} checked={skipSet.has(s.key)} disabled={off || !!run} onChange={(e) => { const next = new Set(skipSet); e.target.checked ? next.add(s.key) : next.delete(s.key); setSkip(next) }} /></td>
                      <td style={{ padding: '4px 8px' }}>{s.label}</td><td style={{ padding: '4px 8px', wordBreak: 'break-word' }}>{s.detail || '(none)'}</td><td style={{ padding: '4px 8px', textAlign: 'right' }}>{n(s.count)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {review.sourceCount > 40 && <div style={muted}>Showing the 40 largest of {n(review.sourceCount)} sources.</div>}
            {skip && <button type="button" style={{ ...btn(true), marginTop: 8 }} disabled={off} onClick={saveSkip}>Save what to keep</button>}
          </section>

          <section style={panel}>
            <div style={{ fontWeight: 700 }}>A few of them</div>
            <div style={{ overflowX: 'auto', marginTop: 6 }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                <thead><tr style={{ textAlign: 'left', color: 'var(--text-tertiary)' }}><th style={{ padding: '4px 8px' }}>HubSpot id</th><th style={{ padding: '4px 8px' }}>Name</th><th style={{ padding: '4px 8px' }}>Created</th><th style={{ padding: '4px 8px' }}>Source</th></tr></thead>
                <tbody>{review.sample.map((r) => <tr key={r.id} style={{ borderTop: '1px solid var(--border)' }}><td style={{ padding: '4px 8px' }}>{r.id}</td><td style={{ padding: '4px 8px' }}>{r.name}</td><td style={{ padding: '4px 8px' }}>{r.created ? r.created.slice(0, 10) : ''}</td><td style={{ padding: '4px 8px' }}>{r.label || ''} {r.detail || ''}</td></tr>)}</tbody>
              </table>
            </div>
          </section>

          <section style={panel}>
            <div style={{ fontWeight: 700 }}>1. Download your copy first</div>
            <div style={muted}>This is the list of every contact that would be deleted. Keep it.</div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
              <button type="button" style={btn(true)} disabled={off} onClick={() => getFile('eligible')}>Download eligible contacts (CSV)</button>
              <button type="button" style={btn(false)} disabled={off} onClick={() => getFile('all')}>Download everything the scan found</button>
              {c.deleted > 0 && <button type="button" style={btn(false)} disabled={off} onClick={() => getFile('deleted')}>Download what was deleted</button>}
            </div>
          </section>

          <section style={panel}>
            <div style={{ fontWeight: 700 }}>2. Test with {n(testTarget)}</div>
            {testDone ? <div>The test batch is done: {n(sc.test.deleted)} deleted. Open them in HubSpot (Contacts, then Actions, then Restore records) to see exactly what was removed and that restoring works. If you are happy, go on to step 3.</div> : (
              <>
                <div style={muted}>Deletes the first {n(testTarget)} only. Each is re-checked in HubSpot first.</div>
                {run && run.mode === 'test' ? <button type="button" style={{ ...btn(true), marginTop: 8 }} disabled={off || !deleteOn} onClick={() => remove('test', true)}>Continue the test batch</button> : (
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginTop: 8 }}>
                    <label>Type <strong>{n(testTarget)}</strong> to confirm: <input aria-label="Type the test number" value={typed} onChange={(e) => setTyped(e.target.value)} disabled={off || !deleteOn || testTarget === 0} style={{ width: 80, padding: 6, marginLeft: 6 }} /></label>
                    <button type="button" style={btn(false, true)} disabled={off || !deleteOn || !canType(testTarget)} onClick={() => remove('test')}>Delete {n(testTarget)}</button>
                  </div>
                )}
              </>
            )}
          </section>

          <section style={{ ...panel, opacity: testDone ? 1 : 0.55 }}>
            <div style={{ fontWeight: 700 }}>3. Delete the rest</div>
            {!testDone && <div style={muted}>Unlocks after the test batch.</div>}
            {testDone && sc.status !== 'complete' && (
              <>
                <div style={muted}>Deletes all {n(eligible)} eligible contacts, 100 at a time, re-checking each batch. You can stop and continue.</div>
                {run && run.mode === 'rest' ? <button type="button" style={{ ...btn(true), marginTop: 8 }} disabled={off || !deleteOn} onClick={() => remove('rest', true)}>Continue deleting</button> : (
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginTop: 8 }}>
                    <label>Type <strong>{n(eligible)}</strong> to confirm: <input aria-label="Type the number to delete" value={typed} onChange={(e) => setTyped(e.target.value)} disabled={off || !deleteOn || eligible === 0} style={{ width: 100, padding: 6, marginLeft: 6 }} /></label>
                    <button type="button" style={btn(false, true)} disabled={off || !deleteOn || !canType(eligible)} onClick={() => remove('rest')}>Delete {n(eligible)}</button>
                  </div>
                )}
              </>
            )}
            {sc && sc.status === 'complete' && <div>Done. {n(c.deleted)} contacts deleted. HubSpot keeps them for 90 days under Restore records. The log below lists every record id.</div>}
            {busy === 'delete' && <div style={{ marginTop: 8 }}>{progress || 'Working...'} <button type="button" style={{ ...btn(false), marginLeft: 8 }} onClick={() => { stopRef.current = true }}>Stop after this batch</button></div>}
          </section>
        </>
      )}

      <section style={panel}>
        <div style={{ fontWeight: 700 }}>Delete log</div>
        {log && log.totals.batches === 0 && <div style={muted}>Nothing has been deleted yet.</div>}
        {log && log.totals.batches > 0 && (
          <>
            <div style={muted}>{n(log.totals.contacts)} contacts in {n(log.totals.batches)} batches. Every record id is kept for restoring.</div>
            <ul style={{ margin: '6px 0 0', paddingLeft: 18, fontSize: 13 }}>{log.recent.map((e, i) => <li key={i}>{when(e.at)}: {n(e.count)} deleted ({e.mode}) by {e.by}. First ids: {e.sampleIds.join(', ')}</li>)}</ul>
          </>
        )}
      </section>
    </div>
  )
}
