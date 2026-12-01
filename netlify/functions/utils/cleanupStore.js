// netlify/functions/utils/cleanupStore.js
//
// Azure Blob storage for the CRM cleanup tool, in Cipher's own container, all under cleanup/.
//
//   cleanup/<queue>/scan.json         the current scan: where it is up to, counts, exclusions, whether the test batch is done
//   cleanup/<queue>/candidates.json   the contacts the scan found, one small row each, with what happened to each
//   cleanup/log.json                  one entry per delete batch (who, when, which record ids), kept for restoring and auditing
//
// Files that can change while a request is running are updated with Azure's ETag conditional writes: read, change, write only if
// nobody wrote in between, and retry if they did. Nothing here needs delete permission on the SAS token.

const clone = (x) => (x === undefined ? x : JSON.parse(JSON.stringify(x)))

export function createCleanupStore({ account, container, sas, fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  if (!account || !sas) throw new Error('Azure storage is not configured (AZURE_STORAGE_ACCOUNT_NAME and AZURE_STORAGE_SAS_TOKEN).')
  const q = String(sas).startsWith('?') ? sas : `?${sas}`
  const url = (name) => `https://${account}.blob.core.windows.net/${container}/${name}${q}`

  async function read(name) {
    const res = await fetchImpl(url(name))
    if (res.status === 404) return { data: null, etag: null }
    if (!res.ok) throw new Error(`Storage read failed for ${name} (${res.status})`)
    return { data: await res.json(), etag: res.headers.get('etag') }
  }
  async function write(name, data, { etag, isNew } = {}) {
    const headers = { 'Content-Type': 'application/json', 'x-ms-blob-type': 'BlockBlob' }
    if (isNew) headers['If-None-Match'] = '*'
    else if (etag) headers['If-Match'] = etag
    return fetchImpl(url(name), { method: 'PUT', headers, body: JSON.stringify(data) })
  }
  async function put(name, data) {
    const res = await write(name, data)
    if (!res.ok) throw new Error(`Could not save ${name} (${res.status})`)
    return data
  }
  async function update(name, fn, { fallback = null, tries = 6 } = {}) {
    for (let attempt = 1; attempt <= tries; attempt++) {
      const { data, etag } = await read(name)
      const next = fn(clone(data === null ? fallback : data))
      const res = await write(name, next, etag ? { etag } : { isNew: true })
      if (res.ok) return next
      if ((res.status === 412 || res.status === 409) && attempt < tries) { await sleep(60 * attempt); continue }
      throw new Error(`Could not save ${name} (${res.status})`)
    }
    throw new Error(`Could not save ${name}: it kept changing under us.`)
  }
  const get = async (name, fallback = null) => { const { data } = await read(name); return data === null ? fallback : data }

  const scanName = (queue) => `cleanup/${queue}/scan.json`
  const rowsName = (queue) => `cleanup/${queue}/candidates.json`
  return {
    getScan: (queue) => get(scanName(queue), null),
    putScan: (queue, scan) => put(scanName(queue), scan),
    updateScan: (queue, fn) => update(scanName(queue), fn),
    getRows: async (queue) => (await get(rowsName(queue), { rows: [] })).rows || [],
    putRows: (queue, rows) => put(rowsName(queue), { rows }),
    getLog: () => get('cleanup/log.json', { entries: [] }),
    appendLog: (entry) => update('cleanup/log.json', (d) => ({ entries: [...((d && d.entries) || []), entry] }), { fallback: { entries: [] } }),
  }
}
