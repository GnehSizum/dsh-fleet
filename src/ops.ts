#!/usr/bin/env node
import { help, operate } from './app/ops.ts'
import { redactedJson } from './app/redact.ts'

const args = process.argv.slice(2)
try {
  if (args.includes('--help') || args.includes('-h')) console.log(help)
  else {
    const output = await operate(args)
    console.log(redactedJson(output))
    if ('results' in output && output.results?.some(row => 'status' in row && row.status !== 'removed')) process.exitCode = 1
  }
} catch (error) {
  console.error(redactedJson({ error: error instanceof Error ? error.message : 'Operation failed' }))
  process.exitCode = 1
}
