#!/usr/bin/env -S node --experimental-transform-types
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { runHost } from './host.mjs'
import { runErrorCode, runNullable } from './cross-version.mjs'

const root = join(import.meta.dirname, '../../../.local-check')
const scenarios = {
  '06': () => runHost(root, '06'),
  '08': () => runHost(root, '08'),
  '11': () => runNullable(root),
  '12': () => runErrorCode(root),
}
try {
  const ids = process.argv.slice(2)
  if (ids.some(id => !Object.hasOwn(scenarios, id))) throw new Error('Usage: run.mjs [06 08 11 12]')
  mkdirSync(root, { recursive: true })
  for (const id of ids.length ? ids : ['06', '08', '11', '12']) {
    const result = await scenarios[id]()
    console.log(JSON.stringify({ id, mode: 'local', assertions: 'passed', result }))
  }
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
