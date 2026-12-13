import { expect, it, vi } from 'vitest'
import { filterModelOptions, ModelCombobox } from '../src/client/model-input.tsx'

const props = {
  id: 'model', label: 'Model', value: '', placeholder: 'Inherit', emptyLabel: 'No suggestions yet.',
  invalid: false, listId: 'model-list', active: -1, onOpen: vi.fn(), onToggle: vi.fn(),
  onChange: vi.fn(), onSelect: vi.fn(), onKeyDown: vi.fn(),
}

it('labels the input and exposes a clickable option list', () => {
  const view = ModelCombobox({ ...props, options: [{ id: 'configured', name: 'Configured model' },
    { id: 'previously-used', name: 'previously-used' }], open: true })
  const field = view.props
  const label = field.children[0]
  const combo = field.children[1]
  const input = combo.props.children[0]
  expect(label.props.htmlFor).toBe('model')
  expect(input.props).toMatchObject({ id: 'model', role: 'combobox', 'aria-expanded': true, 'aria-controls': 'model-list' })
  const list = combo.props.children[2]
  expect(list.props).toMatchObject({ role: 'listbox', id: 'model-list' })
  const options = [list.props.children].flat(Infinity).filter(Boolean)
  expect(options.map((option: { props: { children: string } }) => option.props.children)).toEqual(['Configured model · configured', 'previously-used'])
  options[0].props.onClick()
  expect(props.onSelect).toHaveBeenCalledWith('configured')
  input.props.onChange({ currentTarget: { value: 'custom-id' } })
  expect(props.onChange).toHaveBeenCalledWith('custom-id')
})

it.each(['ArrowUp', 'ArrowDown', 'Enter'])('leaves %s to the IME until composition ends', (key) => {
  const onKeyDown = vi.fn()
  const view = ModelCombobox({ ...props, options: [], open: true, onKeyDown })
  const input = view.props.children[1].props.children[0]
  input.props.onKeyDown({ key, nativeEvent: { isComposing: true } })
  input.props.onKeyDown({ key, nativeEvent: { keyCode: 229 } })
  expect(onKeyDown).not.toHaveBeenCalled()
  input.props.onKeyDown({ key, nativeEvent: { isComposing: false, keyCode: 13 } })
  expect(onKeyDown).toHaveBeenCalledOnce()
})

it('shows the empty hint when there are no suggestions', () => {
  const view = ModelCombobox({ ...props, options: [], open: true })
  const combo = view.props.children[1]
  const list = combo.props.children[2]
  expect(list.props.children[0].props.className).toBe('fleet-combo-empty')
  expect(list.props.children[0].props.children).toBe('No suggestions yet.')
})

it('keeps the list closed until opened', () => {
  const view = ModelCombobox({ ...props, options: [{ id: 'configured', name: 'configured' }], open: false })
  const combo = view.props.children[1]
  expect(combo.props.children[2]).toBeFalsy()
})

it('searches the whole catalog by display name or ID, using suggestions only for an empty catalog', () => {
  const catalog = [{ id: 'my-first-id', name: 'One Model' }, { id: 'the-next-id', name: 'Another' }]
  const suggestions = ['saved-model']
  expect(filterModelOptions(catalog, suggestions, '')).toEqual(catalog)
  expect(filterModelOptions(catalog, suggestions, '  ONE MODEL ')).toEqual([catalog[0]])
  expect(filterModelOptions(catalog, suggestions, 'next-id')).toEqual([catalog[1]])
  expect(filterModelOptions(catalog, suggestions, 'saved-model')).toEqual([])
  expect(filterModelOptions([], suggestions, 'saved')).toEqual([{ id: 'saved-model', name: 'saved-model' }])
})
