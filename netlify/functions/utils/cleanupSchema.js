// netlify/functions/utils/cleanupSchema.js
//
// The rules for the CRM cleanup tool, in one place so the scan, the review and the delete all use the same ones.
//
// First queue: EMPTY CONTACTS. A contact is a deletion candidate only if EVERY one of these is true:
//   no email, no phone, no mobile phone, no owner, no logged activity, never contacted, no company.
// The scan and the delete both check this. The delete checks it again on fresh data right before archiving,
// and also checks that the contact has no deal and no company association, so a record that changed since the scan is skipped.
//
// Standing rule from Chris: anything owned by Brad Prugh or Kyle Callahan is never touched.

export const QUEUES = {
  'contacts-empty': {
    id: 'contacts-empty',
    label: 'Empty contacts',
    description: 'Contacts with no email, phone, mobile, owner, company, deal or logged activity.',
  },
}

// HubSpot owner ids that must never be changed or deleted by this tool.
export const PROTECTED_OWNER_IDS = ['514972269', '597457566'] // Brad Prugh, Kyle Callahan

export const CONTACT_PROPS = [
  'firstname', 'lastname', 'email', 'phone', 'mobilephone', 'hubspot_owner_id', 'associatedcompanyid',
  'notes_last_updated', 'notes_last_contacted', 'createdate', 'hs_object_source_label', 'hs_object_source_detail_1',
]

// HubSpot's search allows at most 6 filters per group, so these six go to HubSpot. The rest are checked here, on what comes back.
export const SEARCH_FILTERS = ['email', 'phone', 'mobilephone', 'hubspot_owner_id', 'notes_last_updated', 'associatedcompanyid']
  .map((propertyName) => ({ propertyName, operator: 'NOT_HAS_PROPERTY' }))

export const blank = (v) => v === undefined || v === null || String(v).trim() === ''

// Why a contact must NOT be deleted. Empty list means it qualifies.
export function emptyContactProblems(p = {}, protectedOwners = PROTECTED_OWNER_IDS) {
  const out = []
  if (!blank(p.hubspot_owner_id) && protectedOwners.includes(String(p.hubspot_owner_id))) out.push('owned by a protected user')
  else if (!blank(p.hubspot_owner_id)) out.push('has an owner')
  if (!blank(p.email)) out.push('has an email')
  if (!blank(p.phone)) out.push('has a phone')
  if (!blank(p.mobilephone)) out.push('has a mobile')
  if (!blank(p.associatedcompanyid)) out.push('has a company')
  if (!blank(p.notes_last_updated)) out.push('has logged activity')
  if (!blank(p.notes_last_contacted)) out.push('was contacted')
  return out
}

export const sourceKey = (label, detail) => `${label || 'UNKNOWN'}|${detail || ''}`

export function compact(rec) {
  const p = rec.properties || {}
  const name = [p.firstname, p.lastname].filter((x) => !blank(x)).join(' ').trim()
  return { id: String(rec.id), name: name || '(no name)', created: p.createdate || null, label: p.hs_object_source_label || null, detail: p.hs_object_source_detail_1 || null }
}

export const csvCell = (v) => { const s = v === null || v === undefined ? '' : String(v); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s }
