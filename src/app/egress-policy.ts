import { z } from 'zod'
import type { LabDns } from './egress-dns.ts'

// A deliberately narrow HTTP lab. No IP literals, IDNA conversion, search
// suffixes or generic permission to dial the host's other services.
const name = z.string().regex(/^[a-zA-Z0-9.-]+$/).toLowerCase().transform(s => s.replace(/\.$/, ''))
  .pipe(z.string().max(253).regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+test$/))
  .refine(host => !host.split('.').some(label => label.startsWith('xn--')))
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
  function permitted(value: string) {
    const matches = (pattern: string) => pattern.startsWith('*.') ? value.endsWith(pattern.slice(1)) : value === pattern
    return !deny.some(matches) && allow.some(matches)
  }
  function pinned(v4: readonly string[], v6: readonly string[]) {
    if (!Array.isArray(v4) || !Array.isArray(v6)) return false
    const [answers, other] = address === '::1' ? [v6, v4] : [v4, v6]
    if (!answers.length || answers.length > 32 || other.length) return false
    for (const ip of answers) if (ip !== address) return false
    return true
  }

  // Both families must agree about each alias. Never discard addresses
  // alongside a CNAME or query a denied name. Pin the chain for this job.
  let firstChain: string | undefined
  async function trace(dns: LabDns, signal: AbortSignal) {
    const chain = new Set<string>()
    let current = host
    while (!chain.has(current) && chain.size < 5) {
      chain.add(current)
      signal.throwIfAborted()
      const a = await dns.query(current, 'A', signal)
      signal.throwIfAborted()
      const aaaa = await dns.query(current, 'AAAA', signal)
      signal.throwIfAborted()
      if (a.alias === undefined && aaaa.alias === undefined) {
        if (pinned(a.addresses, aaaa.addresses)) return [...chain].join('/')
        return
      }
      const alias = name.safeParse(a.alias)
      const other = name.safeParse(aaaa.alias)
      if (!alias.success || !other.success || alias.data !== other.data || !permitted(alias.data) ||
          !Array.isArray(a.addresses) || !Array.isArray(aaaa.addresses) || a.addresses.length || aaaa.addresses.length) return
      current = alias.data
    }
  }

  async function consistent(dns: LabDns, signal: AbortSignal) {
    const chain = await trace(dns, signal)
    if (!chain || (firstChain && firstChain !== chain) || await trace(dns, signal) !== chain) return false
    firstChain = chain
    return true
  }
  const authority = host + ':' + port
  const origin = 'http://' + authority

  // Check the wire form before any URL normalization. An explicit exception
  // pins one origin and one loopback address, even for wildcard allow rules.
  return (url: string, requestHost: string | undefined, resolve: LabResolver | LabDns,
    method: 'GET' | 'CONNECT' = 'GET', signal?: AbortSignal) => {
    if (!allowLocal || !permitted(host) || requestHost !== authority) return
    let path = ''
    if (method === 'CONNECT') {
      if (url !== authority) return
    } else {
      if (method !== 'GET' || !url.startsWith(origin + '/')) return
      path = url.slice(origin.length)
      if (!/^\/[a-zA-Z0-9_/-]*$/.test(path) || path.includes('//')) return
    }
    const target = { address, authority, origin, port, path }
    if (typeof resolve === 'function') {
      if (pinned(resolve(host, 'A'), resolve(host, 'AAAA'))) return target
      return
    }
    if (!signal) return
    return consistent(resolve, signal).then(ok => ok ? target : undefined)
  }
}
