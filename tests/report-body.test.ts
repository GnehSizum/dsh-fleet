import { expect, it } from 'vitest'
import { reportSchema, codexReportSchema } from '../src/reports/schema.ts'
import { parseReport } from '../src/reports/parse.ts'

it('accepts a long optional body without relaxing summary limits', () => {
  const body = '评审正文\n'.repeat(1000)
  const report = parseReport(JSON.stringify({ state: 'ready', summary: 'Done', body, tests: [], question: null, next: null }))
  expect(report?.body).toBe(body)
  expect(report?.summary).toBe('Done')
  expect(reportSchema.safeParse({ state: 'ready', summary: 'x'.repeat(401) }).success).toBe(false)
  expect(parseReport(JSON.stringify({ state: 'ready', summary: 'Done', body: null }))).not.toHaveProperty('body')
  expect(codexReportSchema.properties?.body).toBeTruthy()
})
