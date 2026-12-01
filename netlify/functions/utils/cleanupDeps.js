// netlify/functions/utils/cleanupDeps.js
// Builds the real dependencies for the CRM cleanup tool from Netlify environment variables. Kept apart from the handler so the handler can be
// tested with fakes. It reuses Cipher's existing settings: the Azure storage settings, HUBSPOT_CLIENT_ID and HUBSPOT_CLIENT_SECRET, and ADMIN_EMAILS or ADMIN_USER_IDS.
// Two optional switches:
//   CRM_CLEANUP=off              turns the whole tool off
//   CRM_CLEANUP_ALLOW_DELETE=on  is required before any contact can be deleted. Without it, scanning, review and export all work but every delete is refused.

import { createCleanupStore } from './cleanupStore.js'
import { createCleanupHubspot } from './cleanupHubspot.js'
import { getTokens, setTokens, isTokenValid } from './tokenStore.js'
import { parseAccess } from './teamAccess.js'

export const buildCleanupDeps = (env = process.env) => ({
  store: createCleanupStore({ account: env.AZURE_STORAGE_ACCOUNT_NAME, container: env.AZURE_STORAGE_CONTAINER || 'crm-tokens', sas: env.AZURE_STORAGE_SAS_TOKEN }),
  access: parseAccess(env),
  hubspot: createCleanupHubspot({ getTokens, setTokens, isTokenValid, clientId: env.HUBSPOT_CLIENT_ID, clientSecret: env.HUBSPOT_CLIENT_SECRET }),
  disabled: String(env.CRM_CLEANUP || '').toLowerCase() === 'off',
  allowDelete: String(env.CRM_CLEANUP_ALLOW_DELETE || '').toLowerCase() === 'on',
})
