import type { Context } from '@deepseek-ai/cordis'

export function service<T>(ctx: Context, name: string): T | undefined {
  return ctx.get?.(name) as T | undefined
}
