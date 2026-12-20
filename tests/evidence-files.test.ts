import { expect, it, vi } from 'vitest'
import { RuntimeReview } from '../src/app/runtime-review.ts'
import { evidenceFilePage, evidenceFileSummary, splitEvidencePatch } from '../src/app/evidence-files.ts'

const patch = [
  'diff --git a/a.txt b/a.txt', '--- a/a.txt', '+++ b/a.txt', '@@ -1 +1 @@', '-old', '+new',
  'diff --git a/b.txt b/b.txt', 'new file mode 100644', '--- /dev/null', '+++ b/b.txt', '@@ -0,0 +1,2 @@', '+b1', '+b2',
].join('\n')

it('splits a full patch by file and summarizes lines', () => {
  const files = splitEvidencePatch(patch, ['a.txt', 'b.txt'])
  expect(files.map(file => file.path)).toEqual(['a.txt', 'b.txt'])
  expect(evidenceFileSummary(files[0]!)).toMatchObject({ lines: 6, additions: 1, deletions: 1, binary: false })
  expect(evidenceFileSummary(files[1]!)).toMatchObject({ lines: 7, additions: 2, deletions: 0 })
})

it('pages a file patch by line and reports coverage', () => {
  const content = 'l1\nl2\nl3\nl4\nl5'
  expect(evidenceFilePage(content, 0, 2)).toMatchObject({ content: 'l1\nl2\n', totalLines: 5, nextOffset: 2, complete: false })
  expect(evidenceFilePage(content, 2, 3)).toMatchObject({ content: 'l3\nl4\nl5\n', nextOffset: null, complete: true })
})

function fakeReview() {
  const digest = 'a'.repeat(64)
  const seen: unknown[] = []
  const fake = Object.create(RuntimeReview.prototype) as RuntimeReview
  ;(fake as unknown as { scopedTicket: () => object }).scopedTicket = () => ({ id: 't' })
  ;(fake as unknown as { collector: object }).collector = {
    collectEvidence: vi.fn(async (_ticket: unknown, _signal: unknown, checks: unknown, _metrics: unknown, fullPatch: { value?: string }) => {
      seen.push(checks)
      fullPatch.value = patch
      return { status: 200, ticketId: 't', generation: 1, runId: 'r', reportId: '1', baseCommit: 'base', head: 'head',
        evidenceDigest: digest, files: ['a.txt', 'b.txt'] }
    }),
  }
  return { fake, digest, seen }
}

it('binds file pages to evidenceDigest and rejects stale digests', async () => {
  const { fake, digest, seen } = fakeReview()
  const listed = await fake.evidenceFile({ ticketId: 't', expectedEvidenceDigest: digest }, 'root')
  expect(listed).toMatchObject({ status: 200, evidenceDigest: digest, files: [{ path: 'a.txt' }, { path: 'b.txt' }] })
  const page = await fake.evidenceFile({ ticketId: 't', path: 'a.txt', offset: 0, limit: 2, expectedEvidenceDigest: digest }, 'root')
  expect(page).toMatchObject({ status: 200, path: 'a.txt', totalLines: 6, nextOffset: 2, complete: false })
  expect((page as { content: string }).content.startsWith('diff --git a/a.txt')).toBe(true)
  expect(await fake.evidenceFile({ ticketId: 't', expectedEvidenceDigest: 'b'.repeat(64) }, 'root'))
    .toMatchObject({ status: 409, code: 'evidence_stale' })
  expect(await fake.evidenceFile({ ticketId: 't', path: 'missing.txt', expectedEvidenceDigest: digest }, 'root'))
    .toMatchObject({ status: 404, code: 'evidence_file_not_found' })
  expect(await fake.evidenceFile({ ticketId: 't', path: 'a.txt', offset: 99, expectedEvidenceDigest: digest }, 'root'))
    .toMatchObject({ status: 416, code: 'evidence_offset_out_of_range' })
  expect(seen.every(checks => checks === undefined)).toBe(true)
})
