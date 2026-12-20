export interface IdleMonitorOptions {
  idleTimeoutMs: number
  now?: () => number
  onIdle: () => void
  onWarning?: () => void
  fingerprint?: () => Promise<string | null>
  onFingerprintProgress?: () => void
}

// Tracks effective progress for one executor attempt. Ordinary output chunks are
// deliberately absent from this API; only structured events and real file diff
// changes may call progress() or change the returned fingerprint.
export class IdleMonitor {
  private active = false
  private timer?: NodeJS.Timeout
  private warnTimer?: NodeJS.Timeout
  private pollTimer?: NodeJS.Timeout
  private checking = false
  private lastProgressAt = 0
  private warned = false
  private lastFingerprint: string | null | undefined
  private readonly activeTools = new Set<string>()
  private readonly pollMs: number
  private readonly now: () => number

  constructor(private readonly options: IdleMonitorOptions) {
    this.now = options.now ?? Date.now
    this.pollMs = Math.max(10, Math.min(30_000, Math.floor(options.idleTimeoutMs / 4)))
  }

  get lastProgress(): number {
    return this.lastProgressAt
  }

  get idleElapsedMs(): number {
    return this.active ? Math.max(0, this.now() - this.lastProgressAt) : 0
  }

  start(): void {
    if (this.active) return
    this.active = true
    this.lastProgressAt = this.now()
    this.warned = false
    this.lastFingerprint = undefined
    this.activeTools.clear()
    this.schedule()
    if (this.options.fingerprint) {
      void this.checkFingerprint()
      this.pollTimer = setInterval(() => { void this.checkFingerprint() }, this.pollMs)
    }
  }

  progress(): void {
    if (!this.active) return
    this.lastProgressAt = this.now()
    this.warned = false
    this.schedule()
  }

  /** A command-class tool is still in progress; defer idle timeout without counting ordinary output as progress. */
  holdIdle(key: string): void { this.activeTools.add(key) }

  releaseIdle(key: string): void { this.activeTools.delete(key) }

  stop(): void {
    this.active = false
    this.clearTimers()
  }

  private clearTimers(): void {
    if (this.timer) clearTimeout(this.timer)
    if (this.warnTimer) clearTimeout(this.warnTimer)
    if (this.pollTimer) clearInterval(this.pollTimer)
    this.timer = undefined
    this.warnTimer = undefined
    this.pollTimer = undefined
  }

  private schedule(): void {
    if (!this.active) return
    if (this.timer) clearTimeout(this.timer)
    if (this.warnTimer) clearTimeout(this.warnTimer)
    const elapsed = Math.max(0, this.now() - this.lastProgressAt)
    const remaining = Math.max(1, this.options.idleTimeoutMs - elapsed)
    this.timer = setTimeout(() => {
      if (!this.active) return
      if (this.activeTools.size > 0) {
        this.lastProgressAt = this.now()
        this.schedule()
        return
      }
      this.stop()
      this.options.onIdle()
    }, remaining)
    const warnAt = Math.floor(this.options.idleTimeoutMs / 2)
    if (this.options.onWarning && !this.warned && warnAt > 0) {
      const delay = Math.max(0, warnAt - elapsed)
      this.warnTimer = setTimeout(() => {
        if (!this.active || this.warned) return
        this.warned = true
        this.options.onWarning?.()
      }, delay)
    }
  }

  private async checkFingerprint(): Promise<void> {
    if (!this.active || !this.options.fingerprint || this.checking) return
    this.checking = true
    try {
      const next = await this.options.fingerprint()
      if (!this.active || next === null || next === undefined) return
      if (this.lastFingerprint === undefined) {
        this.lastFingerprint = next
        return
      }
      if (next !== this.lastFingerprint) {
        this.lastFingerprint = next
        this.options.onFingerprintProgress?.()
        this.progress()
      }
    } catch {
      // Fingerprinting is best effort; normal idle/progress events still apply.
    } finally {
      this.checking = false
    }
  }
}
