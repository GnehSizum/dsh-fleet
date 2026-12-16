// Instances opening the same store in one host share wakeups, never payloads.
// No channel is retained once its last waiter detaches.
const listeners = new Map<string, Set<() => void>>()

export class Changes {
  private readonly source: string

  constructor(source: string) {
    this.source = source
  }

  subscribe(id: string, wake: () => void) {
    const key = this.source + '\0' + id
    const group = listeners.get(key) ?? new Set()
    listeners.set(key, group)
    group.add(wake)
    return () => {
      group.delete(wake)
      if (!group.size && listeners.get(key) === group) listeners.delete(key)
    }
  }

  publish(id: string) {
    const group = listeners.get(this.source + '\0' + id)
    if (group) for (const wake of group) wake()
  }
}
