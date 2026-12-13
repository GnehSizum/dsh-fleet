// The conversation slot owns the tab buttons and their navigation. Use the
// host's tablist marker and ARIA selection to position a single decorative line.
const tablistSelector = '[data-conversation-tabs][role="tablist"]'
const activeTabSelector = '[role="tab"][aria-selected="true"]'

function decorateTablist(list: HTMLElement) {
  function positionIndicator() {
    const tab = list.querySelector<HTMLElement>(activeTabSelector)
    list.toggleAttribute('data-fleet-tab-active', !!tab)
    if (!tab) return
    const { left, top } = list.getBoundingClientRect()
    const bounds = tab.getBoundingClientRect()
    list.style.setProperty('--fleet-tab-x', `${bounds.left - left + bounds.width / 2}px`)
    list.style.setProperty('--fleet-tab-y', `${bounds.bottom - top - 1}px`)
  }

  const resize = new ResizeObserver(positionIndicator)
  function observeSizes() {
    resize.disconnect()
    resize.observe(list)
    for (const tab of list.querySelectorAll('[role="tab"]')) resize.observe(tab)
  }
  const mutations = new MutationObserver((records) => {
    if (records.some((record) => record.type === 'childList')) observeSizes()
    positionIndicator()
  })
  mutations.observe(list, { subtree: true, childList: true, attributeFilter: ['aria-selected'] })

  list.setAttribute('data-fleet-tab-indicator', '')
  observeSizes()
  positionIndicator()
  return () => {
    mutations.disconnect()
    resize.disconnect()
    list.removeAttribute('data-fleet-tab-indicator')
    list.removeAttribute('data-fleet-tab-active')
    list.style.removeProperty('--fleet-tab-x')
    list.style.removeProperty('--fleet-tab-y')
  }
}

export function decorateConversationTabs() {
  const decorated = new Map<HTMLElement, () => void>()
  function add(list: HTMLElement) {
    if (!decorated.has(list) && list.isConnected) decorated.set(list, decorateTablist(list))
  }

  for (const list of document.querySelectorAll<HTMLElement>(tablistSelector)) add(list)
  const observer = new MutationObserver((records) => {
    for (const [list, dispose] of decorated) {
      if (!list.isConnected) {
        dispose()
        decorated.delete(list)
      }
    }
    for (const { addedNodes } of records) {
      for (const node of addedNodes) {
        if (!(node instanceof HTMLElement)) continue
        if (node.matches(tablistSelector)) add(node)
        for (const list of node.querySelectorAll<HTMLElement>(tablistSelector)) add(list)
      }
    }
  })
  observer.observe(document.body, { childList: true, subtree: true })
  return () => {
    observer.disconnect()
    for (const dispose of decorated.values()) dispose()
  }
}
