import { z } from 'zod'

// A deliberately narrow HTTP lab. No IP literals, IDNA conversion, search
// suffixes, real DNS or generic permission to dial the host's other services.
const name = z.string().regex(/^[a-zA-Z0-9.-]+$/).toLowerCase().transform(s => s.replace(/\.$/, ''))
  .pipe(z.string().max(253).regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+test$/))
const rule = z.union([name, z.string().startsWith('*.').transform(s => s.slice(2)).pipe(name).transform(s => '*.' + s)])
const config = z.strictObject({
  allow: z.array(rule),
  deny: z.array(rule),
  allowLocal: z.boolean().default(false),
  host: name,
  address: z.enum(['127.0.0.1', '::1']),
  port: z.int().min(1024).max(65535),
})

export type LabPolicy = z.input<typeof config>

// Trusted fixture supplies the complete, terminal A + AAAA set per hop.
// No fallback to system lookup, including on partial resolution failure.
export type LabResolver = (host: string, family: 'A' | 'AAAA') => readonly string[]

export function compileLabPolicy(input: LabPolicy) {
  const result = config.safeParse(input)
  if (!result.success) throw Error('Invalid lab egress policy')
  const { allow, deny, allowLocal, host, address, port } = result.data
  const matches = (pattern: string) => pattern.startsWith('*.') ? host.endsWith(pattern.slice(1)) : host === pattern
  const authority = host + ':' + port
  const origin = 'http://' + authority

  // Check the wire form before any URL normalization. An explicit exception
  // pins one origin and one loopback address, even for wildcard allow rules.
  return (url: string, requestHost: string | undefined, resolve: LabResolver, method: 'GET' | 'CONNECT' = 'GET') => {
    if (!allowLocal || deny.some(matches) || !allow.some(matches) || requestHost !== authority) return
    let path = ''
    if (method === 'CONNECT') {
      if (url !== authority) return
    } else {
      if (!url.startsWith(origin + '/')) return
      path = url.slice(origin.length)
      if (!/^\/[a-zA-Z0-9_/-]*$/.test(path) || path.includes('//')) return
    }
    const v4 = resolve(host, 'A')
    const v6 = resolve(host, 'AAAA')
    if (!Array.isArray(v4) || !Array.isArray(v6)) return
    const [answers, other] = address === '::1' ? [v6, v4] : [v4, v6]
    if (!answers.length || other.length) return
    for (const ip of answers) if (ip !== address) return
    return { address, authority, origin, port, path }
  }
}
