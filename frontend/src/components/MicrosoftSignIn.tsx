/**
 * Sign in with Microsoft (CTR-0096 v5, PRP-0276, UDR-0256).
 *
 * The button and the messages for the reasons the server gives (`/login?entra_error=` or the popup's
 * `sign-in-failed`). The login page leaves for Microsoft; the session-expired dialog opens a popup.
 */

import { Button } from '@/components/ui/button'

/** Microsoft's four squares, as Microsoft's sign-in button guidance shows them. */
function MicrosoftLogo() {
  return (
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 21 21">
      <rect x="1" y="1" width="9" height="9" fill="#f25022" />
      <rect x="11" y="1" width="9" height="9" fill="#7fba00" />
      <rect x="1" y="11" width="9" height="9" fill="#00a4ef" />
      <rect x="11" y="11" width="9" height="9" fill="#ffb900" />
    </svg>
  )
}

export function MicrosoftSignInButton({ onClick, busy = false }: { onClick: () => void; busy?: boolean }) {
  return (
    <Button type="button" variant="outline" className="w-full gap-2" onClick={onClick} disabled={busy}>
      <MicrosoftLogo />
      {busy ? 'Waiting for Microsoft...' : 'Sign in with Microsoft'}
    </Button>
  )
}

const MESSAGES: Record<string, string> = {
  not_assigned: 'Your account is not allowed to use ChatWalaʻau. Ask an administrator to assign you the Admin role.',
  wrong_tenant: 'This account belongs to another organization. Sign in with your work account.',
  expired: 'The sign-in took too long or was already used. Try again.',
  cancelled: 'Sign-in was cancelled.',
  blocked: 'The browser blocked the sign-in window. Allow pop-ups for this site and try again.',
  timeout: 'The sign-in window did not finish. Try again.',
}

/** A sentence for a reason the server or the popup gave; unknown reasons get a generic one. */
export function entraErrorMessage(reason: string): string {
  return MESSAGES[reason] ?? 'Microsoft sign-in did not complete. Try again.'
}
