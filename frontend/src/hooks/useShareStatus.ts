import { useEffect, useState } from 'react'
import { fetchShareStatus, type ShareStatus } from '@/lib/shareApi'

/**
 * Whether chat sharing is on and what this person may create (CTR-0301, PRP-0288).
 *
 * Read once per page load and shared by every caller; a failed probe counts as "off" (no Share button, no Shared
 * Links launcher). The Desktop app answers `enabled: false` (CTR-0209 v2), so nothing here knows about it.
 */
let cached: Promise<ShareStatus | null> | null = null

function load(): Promise<ShareStatus | null> {
  if (!cached) cached = fetchShareStatus().catch(() => null)
  return cached
}

export function useShareStatus(): ShareStatus | null {
  const [status, setStatus] = useState<ShareStatus | null>(null)
  useEffect(() => {
    let alive = true
    void load().then((value) => {
      if (alive) setStatus(value)
    })
    return () => {
      alive = false
    }
  }, [])
  return status
}
