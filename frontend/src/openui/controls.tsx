// Library v2 interactive components: Button, Form and its fields (CTR-0302 v2, PRP-0292, UDR-0272 D1 - D4).
//
// A Form keeps its values keyed by field LABEL, which is what the sent message shows (D1). A button in a Form checks
// required fields and number ranges first (D4), hands the filled values to the block (BlockActionContext), then runs
// its action through OpenUI's triggerAction, whose continue_conversation event OpenUIBlock turns into one user turn
// (D2). Every control is disabled unless this is the chat's latest, idle answer (D3).
//
// Library v3 (CTR-0302 v4, PRP-0294, UDR-0274 D6): a field whose last argument binds a $variable reads and writes it
// through useStateField, so a Query that uses the $variable re-runs when the field changes; it still reports its
// value to its Form.
import './devtools-guard'

import { type ComponentRenderer, useStateField, useTriggerAction } from '@openuidev/react-lang'
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { z } from 'zod'
import { cn } from '@/lib/utils'
import { BlockActionContext, type FormEntry, useOpenUIInteractive } from './interaction'
import type {
  ButtonProps,
  CheckboxGroupProps,
  CheckboxProps,
  DateFieldProps,
  FormProps,
  NumberFieldProps,
  RadioGroupProps,
  SelectProps,
  TextFieldProps,
} from './spec'

type R<T extends z.ZodType> = ComponentRenderer<z.infer<T>>

const LATEST_ONLY = 'Only the latest answer can be used'
const CJK = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uff00-\uffef]/

type Kind = 'text' | 'number' | 'choice' | 'choices' | 'check' | 'date'

interface FieldMeta {
  label: string
  kind: Kind
  required?: boolean
  min?: number
  max?: number
  unit?: string
  initial: unknown
}

interface FormState {
  name: string
  value: (label: string) => unknown
  setValue: (label: string, value: unknown) => void
  error: (label: string) => string | undefined
  register: (meta: FieldMeta) => void
  /** The filled values in field order, or null after marking what is missing or out of range. */
  collect: () => FormEntry[] | null
}

const FormContext = createContext<FormState | null>(null)

function isEmpty(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (typeof value === 'string' && value.trim() === '') ||
    (Array.isArray(value) && value.length === 0)
  )
}

function formatValue(meta: FieldMeta, value: unknown): string {
  if (isEmpty(value)) return ''
  switch (meta.kind) {
    case 'number': {
      const unit = meta.unit?.trim()
      if (!unit) return String(value)
      return CJK.test(unit) ? `${value}${unit}` : `${value} ${unit}`
    }
    case 'choices': {
      const items = (value as string[]).map(String)
      return items.join(items.some((i) => CJK.test(i)) ? '、' : ', ')
    }
    case 'check':
      return value === true ? meta.label : ''
    default:
      return String(value).trim()
  }
}

/**
 * A field's value and its setter: the bound $variable when `binding` is one (library v3), otherwise the enclosing
 * Form or (outside a Form) local state.
 */
function useField(meta: FieldMeta, binding?: unknown): [unknown, (v: unknown) => void, string | undefined] {
  const form = useContext(FormContext)
  const [local, setLocal] = useState<unknown>(meta.initial)
  const bound = useStateField(meta.label, binding)
  const boundValue = bound.isReactive ? bound.value : undefined
  const formSetValue = form?.setValue
  // A bound field in a Form: the Form sends the $variable's current value.
  useEffect(() => {
    if (bound.isReactive && formSetValue && boundValue !== undefined && boundValue !== null) {
      formSetValue(meta.label, boundValue)
    }
  }, [bound.isReactive, boundValue, formSetValue, meta.label])
  // Register once per label; the latest meta (required / range) wins.
  const metaRef = useRef(meta)
  metaRef.current = meta
  const register = form?.register
  useEffect(() => {
    register?.(metaRef.current)
  }, [register])
  if (bound.isReactive) {
    const setBound = (v: unknown) => {
      bound.setValue(v)
      formSetValue?.(meta.label, v)
    }
    const shown = boundValue === undefined || boundValue === null ? meta.initial : boundValue
    return [shown, setBound, form?.error(meta.label)]
  }
  if (!form) return [local, setLocal, undefined]
  const current = form.value(meta.label)
  return [current === undefined ? meta.initial : current, (v) => form.setValue(meta.label, v), form.error(meta.label)]
}

function FieldFrame({
  label,
  required,
  error,
  children,
}: {
  label: string
  required?: boolean
  error?: string
  children: React.ReactNode
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1 text-sm">
      <span className="font-medium">
        {label}
        {required ? <span className="ml-0.5 text-red-600">*</span> : null}
      </span>
      {children}
      {error ? (
        <span className="text-red-600 text-xs" role="alert">
          {error}
        </span>
      ) : null}
    </div>
  )
}

const INPUT =
  'w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-ring disabled:cursor-not-allowed disabled:opacity-60'

export const FormView: R<typeof FormProps> = ({ props, renderNode }) => {
  const enabled = useOpenUIInteractive()
  const [values, setValues] = useState<Record<string, unknown>>({})
  const [errors, setErrors] = useState<Record<string, string>>({})
  const metas = useRef(new Map<string, FieldMeta>())
  const valuesRef = useRef(values)
  valuesRef.current = values

  const register = useCallback((meta: FieldMeta) => {
    metas.current.set(meta.label, meta)
  }, [])
  const setValue = useCallback((label: string, value: unknown) => {
    setValues((prev) => ({ ...prev, [label]: value }))
    setErrors((prev) => {
      if (!(label in prev)) return prev
      const { [label]: _, ...rest } = prev
      return rest
    })
  }, [])
  const collect = useCallback((): FormEntry[] | null => {
    const found: Record<string, string> = {}
    const entries: FormEntry[] = []
    for (const meta of metas.current.values()) {
      const raw = meta.label in valuesRef.current ? valuesRef.current[meta.label] : meta.initial
      if (meta.required && isEmpty(raw)) {
        found[meta.label] = 'Required'
        continue
      }
      if (meta.kind === 'number' && !isEmpty(raw)) {
        const n = Number(raw)
        if (!Number.isFinite(n)) found[meta.label] = 'Enter a number'
        else if (meta.min !== undefined && n < meta.min) found[meta.label] = `At least ${meta.min}`
        else if (meta.max !== undefined && n > meta.max) found[meta.label] = `At most ${meta.max}`
        if (found[meta.label]) continue
      }
      const text = formatValue(meta, raw)
      if (text) entries.push([meta.label, text])
    }
    setErrors(found)
    return Object.keys(found).length ? null : entries
  }, [])

  const state = useMemo<FormState>(
    () => ({
      name: String(props.name ?? ''),
      value: (label) => values[label],
      setValue,
      error: (label) => errors[label],
      register,
      collect,
    }),
    [props.name, values, errors, setValue, register, collect],
  )

  return (
    <FormContext.Provider value={state}>
      <form
        className="flex flex-col gap-3 rounded-lg border border-border bg-card p-3"
        data-testid="openui-form"
        onSubmit={(e) => e.preventDefault()}>
        <div className="flex flex-col gap-3">{renderNode(props.fields)}</div>
        <div className="flex flex-wrap items-center gap-2">
          {renderNode(props.buttons)}
          {enabled ? null : <span className="text-muted-foreground text-xs">{LATEST_ONLY}</span>}
        </div>
      </form>
    </FormContext.Provider>
  )
}

export const ButtonView: R<typeof ButtonProps> = ({ props }) => {
  const enabled = useOpenUIInteractive()
  const trigger = useTriggerAction()
  const form = useContext(FormContext)
  const block = useContext(BlockActionContext)
  const label = String(props.label ?? '')
  const onClick = () => {
    if (!enabled) return
    let entries: FormEntry[] = []
    if (form) {
      const collected = form.collect()
      if (!collected) return
      entries = collected
    }
    block?.stage(form?.name, entries)
    // The evaluated action plan (or none: the label is sent); OpenUIBlock.onAction receives the events.
    void trigger(label, form?.name, props.action as Parameters<typeof trigger>[2])
  }
  return (
    <button
      type="button"
      disabled={!enabled}
      title={enabled ? undefined : LATEST_ONLY}
      onClick={onClick}
      className={cn(
        'inline-flex items-center justify-center rounded-md px-3 py-1.5 font-medium text-sm transition-colors disabled:cursor-not-allowed disabled:opacity-50',
        props.variant === 'secondary'
          ? 'border border-border bg-background hover:bg-muted'
          : 'bg-primary text-primary-foreground hover:bg-primary/90',
      )}>
      {label}
    </button>
  )
}

export const TextFieldView: R<typeof TextFieldProps> = ({ props }) => {
  const enabled = useOpenUIInteractive()
  const label = String(props.label ?? '')
  const [value, setValue, error] = useField(
    {
      label,
      kind: 'text',
      required: props.required,
      initial: props.defaultValue ?? '',
    },
    props.value,
  )
  const common = {
    'aria-label': label,
    disabled: !enabled,
    placeholder: props.placeholder,
    value: String(value ?? ''),
    className: INPUT,
  }
  return (
    <FieldFrame label={label} required={props.required} error={error}>
      {props.multiline ? (
        <textarea rows={3} {...common} onChange={(e) => setValue(e.target.value)} />
      ) : (
        <input type="text" {...common} onChange={(e) => setValue(e.target.value)} />
      )}
    </FieldFrame>
  )
}

export const NumberFieldView: R<typeof NumberFieldProps> = ({ props }) => {
  const enabled = useOpenUIInteractive()
  const label = String(props.label ?? '')
  const [value, setValue, error] = useField(
    {
      label,
      kind: 'number',
      required: props.required,
      min: props.min,
      max: props.max,
      unit: props.unit,
      initial: props.defaultValue ?? '',
    },
    props.value,
  )
  return (
    <FieldFrame label={label} required={props.required} error={error}>
      <div className="flex items-center gap-2">
        <input
          type="number"
          aria-label={label}
          disabled={!enabled}
          min={props.min}
          max={props.max}
          value={value === undefined || value === null ? '' : String(value)}
          onChange={(e) => setValue(e.target.value === '' ? '' : Number(e.target.value))}
          className={INPUT}
        />
        {props.unit ? <span className="shrink-0 text-muted-foreground">{props.unit}</span> : null}
      </div>
    </FieldFrame>
  )
}

export const SelectView: R<typeof SelectProps> = ({ props }) => {
  const enabled = useOpenUIInteractive()
  const label = String(props.label ?? '')
  const options = Array.isArray(props.options) ? props.options.map(String) : []
  const [value, setValue, error] = useField(
    {
      label,
      kind: 'choice',
      required: props.required,
      initial: props.defaultValue ?? '',
    },
    props.value,
  )
  return (
    <FieldFrame label={label} required={props.required} error={error}>
      <select
        aria-label={label}
        disabled={!enabled}
        value={String(value ?? '')}
        onChange={(e) => setValue(e.target.value)}
        className={INPUT}>
        <option value="">--</option>
        {options.map((o) => (
          <option key={o} value={o}>
            {o}
          </option>
        ))}
      </select>
    </FieldFrame>
  )
}

export const RadioGroupView: R<typeof RadioGroupProps> = ({ props }) => {
  const enabled = useOpenUIInteractive()
  const label = String(props.label ?? '')
  const options = Array.isArray(props.options) ? props.options.map(String) : []
  const [value, setValue, error] = useField(
    {
      label,
      kind: 'choice',
      required: props.required,
      initial: props.defaultValue ?? '',
    },
    props.value,
  )
  return (
    <FieldFrame label={label} required={props.required} error={error}>
      <div role="radiogroup" aria-label={label} className="flex flex-wrap gap-x-4 gap-y-1">
        {options.map((o) => (
          <label key={o} className="inline-flex items-center gap-1.5">
            <input type="radio" disabled={!enabled} checked={value === o} onChange={() => setValue(o)} />
            {o}
          </label>
        ))}
      </div>
    </FieldFrame>
  )
}

export const CheckboxGroupView: R<typeof CheckboxGroupProps> = ({ props }) => {
  const enabled = useOpenUIInteractive()
  const label = String(props.label ?? '')
  const options = Array.isArray(props.options) ? props.options.map(String) : []
  const [value, setValue, error] = useField({
    label,
    kind: 'choices',
    initial: Array.isArray(props.defaultValues) ? props.defaultValues.map(String) : [],
  })
  const selected = Array.isArray(value) ? (value as string[]) : []
  const toggle = (o: string) =>
    setValue(
      selected.includes(o) ? selected.filter((s) => s !== o) : options.filter((x) => x === o || selected.includes(x)),
    )
  return (
    <FieldFrame label={label} error={error}>
      <fieldset aria-label={label} className="m-0 flex flex-wrap gap-x-4 gap-y-1 border-0 p-0">
        {options.map((o) => (
          <label key={o} className="inline-flex items-center gap-1.5">
            <input type="checkbox" disabled={!enabled} checked={selected.includes(o)} onChange={() => toggle(o)} />
            {o}
          </label>
        ))}
      </fieldset>
    </FieldFrame>
  )
}

export const CheckboxView: R<typeof CheckboxProps> = ({ props }) => {
  const enabled = useOpenUIInteractive()
  const label = String(props.label ?? '')
  const [value, setValue] = useField({ label, kind: 'check', initial: props.defaultChecked === true }, props.value)
  return (
    <label className="inline-flex items-center gap-1.5 text-sm">
      <input
        type="checkbox"
        disabled={!enabled}
        checked={value === true}
        onChange={(e) => setValue(e.target.checked)}
      />
      {label}
    </label>
  )
}

export const DateFieldView: R<typeof DateFieldProps> = ({ props }) => {
  const enabled = useOpenUIInteractive()
  const label = String(props.label ?? '')
  const [value, setValue, error] = useField(
    {
      label,
      kind: 'date',
      required: props.required,
      initial: props.defaultValue ?? '',
    },
    props.value,
  )
  return (
    <FieldFrame label={label} required={props.required} error={error}>
      <input
        type="date"
        aria-label={label}
        disabled={!enabled}
        value={String(value ?? '')}
        onChange={(e) => setValue(e.target.value)}
        className={INPUT}
      />
    </FieldFrame>
  )
}
