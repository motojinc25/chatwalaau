/**
 * A term shown as a chip (CTR-0173 v22, PRP-0280 Amendment B, UDR-0188 amended).
 *
 * A term of this file or of an imported ontology is a link that selects it. An external term -- only referenced,
 * with nothing in the ontology to open -- is NOT a button: plain grey text with the full IRI in its tooltip and a
 * Copy IRI button. Nothing opens the IRI on the web (many are urn: or not dereferenceable).
 */

import { Check, Copy } from 'lucide-react'
import { useState } from 'react'
import type { TermReach } from '@/lib/ontologyModel'
import { cn } from '@/lib/utils'

export const EXTERNAL_TITLE = 'Not in this ontology (referenced only)'

export function TermChip(props: {
  /** The full IRI (or the term key of a non-IRI term). */
  value: string
  label: string
  reach: TermReach
  onSelect: () => void
  /** Classes of the link form. */
  className: string
}) {
  const [copied, setCopied] = useState(false)
  if (props.reach !== 'external') {
    return (
      <button
        type="button"
        className={props.className}
        title={props.reach === 'imported' ? `${props.value} (imported, read-only)` : props.value}
        onClick={props.onSelect}>
        {props.label}
      </button>
    )
  }
  const copy = () => {
    void navigator.clipboard?.writeText(props.value).then(
      () => {
        setCopied(true)
        window.setTimeout(() => setCopied(false), 1500)
      },
      () => undefined,
    )
  }
  return (
    <span
      data-external="true"
      className="inline-flex max-w-full items-center gap-0.5 rounded border border-dashed border-zinc-300 px-1 text-[10px] text-zinc-500"
      title={`${EXTERNAL_TITLE}: ${props.value}`}>
      <span className="min-w-0 truncate">{props.label}</span>
      <button
        type="button"
        className={cn('shrink-0 rounded p-0.5 hover:bg-zinc-100', copied && 'text-emerald-600')}
        aria-label={`Copy IRI ${props.value}`}
        title={copied ? 'Copied' : 'Copy IRI'}
        onClick={copy}>
        {copied ? <Check className="h-2.5 w-2.5" /> : <Copy className="h-2.5 w-2.5" />}
      </button>
    </span>
  )
}
