import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { maxModelLength, type CatalogModel } from '../model-settings.ts'
import { isComposing } from './control.ts'

export function filterModelOptions(catalog: readonly CatalogModel[] | undefined, suggestions: readonly string[], query: string) {
  const options = catalog?.length ? catalog : suggestions.map(id => ({ id, name: id }))
  const search = query.trim().toLowerCase()
  return options.filter(({ id, name }) => id.toLowerCase().includes(search) || name.toLowerCase().includes(search))
}

export interface ModelComboboxProps {
  id: string
  label: string
  value: string
  placeholder: string
  emptyLabel: string
  invalid: boolean
  options: readonly CatalogModel[]
  open: boolean
  active: number
  listId: string
  onOpen: () => void
  onToggle: () => void
  onChange: (value: string) => void
  onSelect: (value: string) => void
  onKeyDown: (event: { key: string; preventDefault: () => void; stopPropagation: () => void }) => void
}

/** Pure view of the model combobox; state lives in ModelInput. */
export function ModelCombobox({ id, label, value, placeholder, emptyLabel, invalid, options,
  open, active, listId, onOpen, onToggle, onChange, onSelect, onKeyDown }: ModelComboboxProps) {
  return <div className="fleet-field">
    <label htmlFor={id}>{label}</label>
    <div className="fleet-combo">
      <input id={id} type="text" role="combobox" aria-expanded={open} aria-controls={open ? listId : undefined}
        aria-autocomplete="list" aria-activedescendant={open && options[active] ? `${listId}-${active}` : undefined}
        maxLength={maxModelLength} value={value} placeholder={placeholder}
        aria-invalid={invalid} onClick={onOpen} onFocus={onOpen}
        onChange={(event) => onChange(event.currentTarget.value)}
        onKeyDown={(event) => { if (!isComposing(event.nativeEvent)) onKeyDown(event) }} />
      <button type="button" className="fleet-combo-toggle" tabIndex={-1}
        aria-label={label} aria-expanded={open} onMouseDown={event => event.preventDefault()} onClick={onToggle}>
        <span aria-hidden="true">▾</span>
      </button>
      {open && <div className="fleet-combo-list" id={listId} role="listbox" aria-label={label}>
        {options.length === 0 && <p className="fleet-combo-empty">{emptyLabel}</p>}
        {options.map((model, index) => {
          const title = model.name === model.id ? model.id : `${model.name} · ${model.id}`
          return <button type="button" role="option" key={model.id} id={`${listId}-${index}`} tabIndex={-1}
            aria-selected={model.id === value} className={index === active ? 'fleet-combo-option is-active' : 'fleet-combo-option'}
            title={title} onMouseDown={(event) => event.preventDefault()} onClick={() => onSelect(model.id)}>
            {title}
          </button>
        })}
      </div>}
    </div>
  </div>
}

export function ModelInput({ id, label, value, placeholder, emptyLabel, invalid, onChange, catalog, suggestions = [] }: {
  id: string
  label: string
  value: string
  placeholder: string
  emptyLabel: string
  invalid: boolean
  onChange: (value: string) => void
  catalog?: readonly CatalogModel[]
  suggestions?: readonly string[]
}) {
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(-1)
  const [query, setQuery] = useState('')
  const root = useRef<HTMLDivElement>(null)
  const listId = `${useId()}-models`
  const options = filterModelOptions(catalog, suggestions, query)

  useEffect(() => {
    const field = root.current
    if (!open || !field) return

    const isOutside = (target: EventTarget | null) => !field.contains(target as Node | null)
    let pressingOutside = false
    const startPress = (event: MouseEvent) => {
      pressingOutside = event.button === 0 && isOutside(event.target)
    }
    const endPress = () => { pressingOutside = false }
    const closeOnClick = (event: MouseEvent) => {
      if (isOutside(event.target)) closeList()
    }
    const closeOnBlur = (event: FocusEvent) => {
      // An outside press may blur the input before click. Keep the inline list
      // in place until the click has a target, so nearby controls stay put.
      if (!pressingOutside && isOutside(event.relatedTarget)) closeList()
    }

    document.addEventListener('mousedown', startPress, true)
    document.addEventListener('mouseup', endPress, true)
    document.addEventListener('click', closeOnClick, true)
    field.addEventListener('focusout', closeOnBlur)
    return () => {
      document.removeEventListener('mousedown', startPress, true)
      document.removeEventListener('mouseup', endPress, true)
      document.removeEventListener('click', closeOnClick, true)
      field.removeEventListener('focusout', closeOnBlur)
    }
  }, [open])

  useLayoutEffect(() => {
    if (!open) return
    const field = root.current
    const list = document.getElementById(listId)
    const viewport = window.visualViewport
    function fitMenu() {
      if (viewport) list?.style.setProperty('--fleet-menu-viewport-height', `${viewport.height}px`)
      field?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' })
    }
    fitMenu()
    window.addEventListener('resize', fitMenu)
    viewport?.addEventListener('resize', fitMenu)
    return () => {
      window.removeEventListener('resize', fitMenu)
      viewport?.removeEventListener('resize', fitMenu)
    }
  }, [open, listId])

  useLayoutEffect(() => {
    if (!open || active < 0) return
    const list = document.getElementById(listId)
    const option = document.getElementById(`${listId}-${active}`)
    if (!list || !option) return
    const menu = list.getBoundingClientRect()
    const item = option.getBoundingClientRect()
    const scale = list.offsetHeight ? menu.height / list.offsetHeight : 1
    if (item.top < menu.top + 4) list.scrollTop -= (menu.top + 4 - item.top) / scale
    if (item.bottom > menu.bottom - 4) list.scrollTop += (item.bottom - menu.bottom + 4) / scale
  }, [open, active, listId])

  function closeList() {
    setOpen(false)
    setActive(-1)
    setQuery('')
  }

  function choose(model: string) {
    onChange(model)
    closeList()
  }

  function move(delta: number) {
    setOpen(true)
    setActive((index) => options.length === 0 ? -1
      : delta > 0 ? (index + 1) % options.length : index <= 0 ? options.length - 1 : index - 1)
  }

  return <div ref={root}>
    <ModelCombobox id={id} label={label} value={value} placeholder={placeholder} emptyLabel={emptyLabel}
      invalid={invalid} options={options} open={open} active={active} listId={listId}
      onOpen={() => setOpen(true)} onToggle={() => {
        root.current?.querySelector('input')?.focus()
        if (open) closeList()
        else setOpen(true)
      }}
      onChange={(next) => { onChange(next); setQuery(next); setActive(-1); setOpen(true) }} onSelect={choose}
      onKeyDown={(event) => {
        if (event.key === 'ArrowDown') { event.preventDefault(); move(1) }
        else if (event.key === 'ArrowUp') { event.preventDefault(); move(-1) }
        else if (event.key === 'Enter' && open && options[active]) {
          event.preventDefault(); choose(options[active].id)
        } else if (event.key === 'Escape' && open) {
          event.preventDefault()
          event.stopPropagation()
          closeList()
        } else if (event.key === 'Tab') closeList()
      }} />
  </div>
}
