import { AlertTriangle, ChevronLeft, ChevronRight, Loader2, Pin, RefreshCw, Square, Trash2, X } from 'lucide-react'
import { useState } from 'react'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import type { AnswerTranslationState } from '@/hooks/useAnswerTranslation'
import {
  LANGUAGES,
  type Language,
  languageKey,
  pageLabel,
  pinnedLanguages,
  searchLanguages,
  sourceHash,
  suggestedLanguages,
  togglePinned,
  typedLanguage,
} from '@/lib/translation'
import { cn } from '@/lib/utils'
import type { AnswerTranslation } from '@/types/chat'

export const TRANSLATE_FROM_ORIGINAL = 'Translations are made from the original. Go to the original to translate.'

/** Shown when Translate is pressed on a translated page (UDR-0254 D8). */
export function TranslateHint({ onShowOriginal }: { onShowOriginal: () => void }) {
  return (
    <div
      role="status"
      className="mt-1 flex flex-wrap items-center gap-2 rounded-md border px-3 py-1.5 text-xs text-muted-foreground">
      <span>{TRANSLATE_FROM_ORIGINAL}</span>
      <Button variant="outline" size="sm" className="h-6 px-2 text-xs" onClick={onShowOriginal}>
        Show the original
      </Button>
    </div>
  )
}

/** Language picker (CTR-0296, PRP-0274): suggestions on top, then the list, with a search box. */
export function TranslateDialog({
  open,
  onOpenChange,
  existing,
  onPick,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Keys of the languages this answer already has: picking one shows its page. */
  existing: string[]
  onPick: (language: Language) => void
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[80vh] max-w-md flex-col gap-3">
        <DialogHeader>
          <DialogTitle>Translate this answer</DialogTitle>
          <DialogDescription>
            The original stays as it is. A translation is for reading only and is never part of the conversation.
          </DialogDescription>
        </DialogHeader>
        {/* Mounted per opening, so the suggestions are read again each time. */}
        {open && <LanguageList existing={existing} onPick={onPick} />}
      </DialogContent>
    </Dialog>
  )
}

function LanguageList({ existing, onPick }: { existing: string[]; onPick: (language: Language) => void }) {
  const [query, setQuery] = useState('')
  const [pinned, setPinned] = useState(() => pinnedLanguages().map(languageKey))
  const [suggested] = useState(suggestedLanguages)
  const suggestedKeys = new Set(suggested.map(languageKey))
  const found = searchLanguages(query)
  const typed = found.length === 0 ? typedLanguage(query) : null

  const row = (language: Language) => {
    const key = languageKey(language)
    const isPinned = pinned.includes(key)
    return (
      <li key={key} className="flex items-center">
        <button
          type="button"
          className="flex min-w-0 flex-1 items-baseline gap-2 rounded px-2 py-1.5 text-left text-sm hover:bg-accent focus-visible:bg-accent focus-visible:outline-hidden"
          onClick={() => onPick(language)}>
          <span className="truncate">{language.native}</span>
          {language.native !== language.name && (
            <span className="truncate text-xs text-muted-foreground">{language.name}</span>
          )}
          {existing.includes(key) && <span className="ml-auto text-xs text-muted-foreground">Translated</span>}
        </button>
        <Button
          variant="ghost"
          size="icon"
          className="h-7 w-7 text-muted-foreground"
          title={isPinned ? 'Unpin' : 'Pin to the top'}
          aria-label={`${isPinned ? 'Unpin' : 'Pin'} ${language.name}`}
          aria-pressed={isPinned}
          onClick={() => {
            togglePinned(language)
            setPinned(pinnedLanguages().map(languageKey))
          }}>
          <Pin className={cn('h-3 w-3', isPinned && 'fill-current text-primary')} />
        </Button>
      </li>
    )
  }

  return (
    <>
      <Input
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' || e.nativeEvent.isComposing || !query.trim()) return
          const pick = found[0] ?? typed
          if (pick) onPick(pick)
        }}
        placeholder="Search or type a language"
        aria-label="Search languages"
        autoFocus
      />
      <div className="min-h-0 flex-1 overflow-y-auto">
        {query.trim() ? (
          <ul aria-label="Languages">
            {found.map(row)}
            {typed && row(typed)}
            {!typed && found.length === 0 && (
              <li className="px-2 py-1.5 text-sm text-muted-foreground">No such language</li>
            )}
          </ul>
        ) : (
          <>
            <h3 className="px-2 py-1 text-xs font-medium text-muted-foreground">Suggested</h3>
            <ul aria-label="Suggested languages">{suggested.map(row)}</ul>
            <h3 className="px-2 pt-2 pb-1 text-xs font-medium text-muted-foreground">All languages</h3>
            <ul aria-label="All languages">{LANGUAGES.filter((l) => !suggestedKeys.has(languageKey(l))).map(row)}</ul>
          </>
        )}
      </div>
    </>
  )
}

/**
 * The page bar under an answer (CTR-0296, PRP-0274). Always visible once an answer has a
 * translation, because it says which text is the conversation's own.
 */
export function AnswerPager({ state, original }: { state: AnswerTranslationState; original: string }) {
  const [deleting, setDeleting] = useState<AnswerTranslation | null>(null)
  const { pages, index, page } = state
  const stored = page.stored
  const stale = stored !== undefined && stored.source_hash !== '' && stored.source_hash !== sourceHash(original)
  const go = (next: number) => state.show(pages[next].key)
  const iconClass = 'h-6 w-6 text-muted-foreground hover:text-foreground'

  if (pages.length === 1 && !state.error) return null
  return (
    <div className="mt-1" data-testid="answer-pager">
      {pages.length > 1 && (
        <nav aria-label="Answer pages" className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
          <Button
            variant="ghost"
            size="icon"
            className={iconClass}
            disabled={index === 0}
            onClick={() => go(index - 1)}
            title="Previous page"
            aria-label="Previous page">
            <ChevronLeft className="h-3.5 w-3.5" />
          </Button>
          <span className="tabular-nums" aria-live="polite">
            {index + 1} / {pages.length}
          </span>
          <Button
            variant="ghost"
            size="icon"
            className={iconClass}
            disabled={index === pages.length - 1}
            onClick={() => go(index + 1)}
            title="Next page"
            aria-label="Next page">
            <ChevronRight className="h-3.5 w-3.5" />
          </Button>
          {index === 0 ? (
            <span
              className="rounded-full border border-primary/50 px-1.5 py-px text-[11px] text-primary"
              title="The AI's own answer. This is the text the conversation uses.">
              Original
            </span>
          ) : (
            <span
              title={`For reading only; the conversation uses the original.${stored?.model ? ` Model: ${stored.model}` : ''}`}>
              {pageLabel(page)} · translated
            </span>
          )}
          {page.running && (
            <>
              <Loader2 className="h-3 w-3 animate-spin" />
              <Button
                variant="ghost"
                size="icon"
                className={iconClass}
                onClick={state.stop}
                title="Stop translating"
                aria-label="Stop translating">
                <Square className="h-3 w-3" />
              </Button>
            </>
          )}
          {stored && (
            <>
              <Button
                variant="ghost"
                size="icon"
                className={iconClass}
                disabled={state.isRunning}
                onClick={() =>
                  void state.start({
                    code: stored.lang.startsWith('x:') ? '' : stored.lang,
                    name: stored.name,
                    native: pageLabel(stored),
                  })
                }
                title="Translate again from the original"
                aria-label="Translate again">
                <RefreshCw className="h-3 w-3" />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                className="h-6 w-6 text-muted-foreground hover:text-destructive"
                onClick={() => setDeleting(stored)}
                title="Delete this translation"
                aria-label="Delete this translation">
                <Trash2 className="h-3 w-3" />
              </Button>
            </>
          )}
          {stale && (
            <span className="text-amber-700 dark:text-amber-400" data-testid="translation-stale">
              The original was edited after this translation.
            </span>
          )}
        </nav>
      )}
      {state.error && (
        <div
          role="alert"
          className="mt-1 flex items-center gap-2 rounded-md border border-red-500/20 bg-red-500/10 px-3 py-1.5 text-xs text-red-600">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span className="flex-1">{state.error}</span>
          <button type="button" onClick={state.dismissError} aria-label="Dismiss">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
      <AlertDialog open={deleting !== null} onOpenChange={(open) => !open && setDeleting(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this translation?</AlertDialogTitle>
            <AlertDialogDescription>
              {deleting ? `The ${pageLabel(deleting)} translation is removed. ` : ''}The original answer and other
              translations stay.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={() => deleting && void state.remove(deleting)}>
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
