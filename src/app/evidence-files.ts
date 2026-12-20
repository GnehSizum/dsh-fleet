export interface EvidencePatchFile { path: string; content: string }
export interface EvidenceFileSummary { path: string; lines: number; bytes: number; additions: number; deletions: number; binary: boolean }

export function splitEvidencePatch(patch: string, files: readonly string[]): EvidencePatchFile[] {
  if (!patch) return []
  const chunks = patch.split(/(?=^diff --git )/m).filter(chunk => chunk.length > 0)
  return chunks.map((raw, index) => {
    const content = raw.replace(/\n$/, '')
    const header = content.split('\n', 1)[0]!
    let path = files.find(file => header === `diff --git a/${file} b/${file}`)
    if (path === undefined) {
      const match = /^diff --git a\/(.+) b\/(.+)$/.exec(header)
      if (match && match[1] === match[2]) path = match[1]
    }
    return { path: path ?? `<unmatched-${index + 1}>`, content }
  })
}

export function evidenceFileSummary(file: EvidencePatchFile): EvidenceFileSummary {
  const lines = file.content.split('\n')
  return {
    path: file.path, lines: lines.length, bytes: Buffer.byteLength(file.content),
    additions: lines.filter(line => line.startsWith('+') && !line.startsWith('+++')).length,
    deletions: lines.filter(line => line.startsWith('-') && !line.startsWith('---')).length,
    binary: /^Binary files .*differ$/m.test(file.content),
  }
}

export function evidenceFilePage(content: string, offset: number, limit: number) {
  const lines = content ? content.split('\n') : []
  const totalLines = lines.length
  const page = lines.slice(offset, offset + limit).join('\n')
  const nextOffset = offset + limit < totalLines ? offset + limit : null
  return { content: page ? page + '\n' : '', totalLines, offset, limit, nextOffset, complete: nextOffset === null && offset <= totalLines }
}
