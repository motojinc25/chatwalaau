/**
 * Entries a User does not see (PRP-0277, CTR-0096 v6, UDR-0257 D6).
 *
 * Hiding is courtesy only: the server refuses every one of these to a User (CTR-0298). The list follows the
 * operations that are Admin-only there -- management screens, Live voice (its delegations run tools outside the
 * chat) and the slash commands that open them.
 */

import type { EntryId } from '@/lib/narrowSurface'

export const ADMIN_ENTRIES: ReadonlySet<EntryId> = new Set<EntryId>([
  'sidebar.agents',
  'sidebar.skills',
  'sidebar.mcpTools',
  'sidebar.files',
  'sidebar.pipeline',
  'sidebar.webhook',
  'sidebar.cron',
  'sidebar.memory',
  'sidebar.usage',
  'sidebar.apiKeys',
  'sidebar.shares',
  'sidebar.appSettings',
  'composer.live',
  'slash.cron',
  'slash.files',
])

/** Whether an entry is shown to someone with `role` (null: not an Entra session, everything shown). */
export function entryAllowedForRole(id: EntryId, role: string | null): boolean {
  return role !== 'user' || !ADMIN_ENTRIES.has(id)
}
