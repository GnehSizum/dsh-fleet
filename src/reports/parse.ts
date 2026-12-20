import type { TicketMode } from '../executors/adapter.ts'
import { codexPlanReport, reportSchema, type Report } from './schema.ts'

function decodeReport(text: string, streamed: boolean): unknown {
  if (streamed) {
    // A streamed response can contain prose before the final JSON object.
    for (const match of [...text.matchAll(/^[ \t]*\{/gm)].reverse()) {
      try {
        return JSON.parse(text.slice(match.index))
      } catch {
        continue
      }
    }
  }
  const trimmed = text.trim()
  const fenced = [...trimmed.matchAll(/^```(?:json)?[ \t]*\r?\n([\s\S]*?)^```[ \t]*$/gim)].at(-1)
  try {
    return JSON.parse(fenced?.[1] ?? trimmed)
  } catch {
    return undefined
  }
}

export function describeInvalidReport(text: string): string {
  const value = decodeReport(text, true)
  const object = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
  const keys = Object.keys(object).slice(0, 12).map(key => /^[a-zA-Z_][\w-]{0,31}$/.test(key) ? key : '?')
  const state = typeof object.state === 'string' && /^[a-z_-]{1,32}$/.test(object.state) ? object.state : null
  return JSON.stringify({ hasJson: value !== undefined, keys, state, length: text.length })
}

export function parseFinalReport(text: string): Report | undefined {
  return validateReport(decodeReport(text, true))
}

export function parseReport(text: string, mode: TicketMode = 'implement'): Report | undefined {
  const value = decodeReport(text, false)
  try {
    if (mode === 'plan') {
      const result = codexPlanReport.safeParse(value)
      if (!result.success || (result.data.state !== 'blocked' && result.data.question !== null)) return
    }
    return validateReport(value)
  } catch {
    return undefined
  }
}

function validateReport(value: unknown): Report | undefined {
  if (value && typeof value === 'object') {
    const report = value as Record<string, unknown>
    for (const key of ['tests', 'question', 'next', 'body']) {
      if (report[key] === null) delete report[key]
    }
    const { question } = report
    if (question && typeof question === 'object' && 'options' in question && question.options === null) delete question.options
  }
  const result = reportSchema.safeParse(value)
  if (!result.success || (result.data.state === 'blocked' && !result.data.question?.text.trim())) return
  if (result.data.state === 'waiting' && result.data.question) return
  return result.data
}
