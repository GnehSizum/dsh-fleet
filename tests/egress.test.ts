import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { createServer, type RequestListener } from 'node:http'
import { createServer as createTLS } from 'node:https'
import type { AddressInfo, Socket } from 'node:net'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { compileLabPolicy, type LabPolicy, type LabResolver } from '../src/app/egress-policy.ts'
import { hasLinuxBwrap } from '../src/app/linux-bwrap.ts'
import { startEgressExperiment, startProxyExperiment } from '../src/app/linux-egress.ts'
import { git } from '../src/worktree/manager.ts'
import { makeRepo, tempDir } from './support.ts'

const policy: LabPolicy = {
  host: 'ok.lab.test', port: 18080, address: '127.0.0.1', allowLocal: true, allow: ['*.lab.test'], deny: [],
}
const resolve: LabResolver = (_, family) => family === 'A' ? [policy.address] : []
const lab = it.runIf(hasLinuxBwrap())

async function fixture(listener: RequestListener, address: LabPolicy['address'] = policy.address) {
  return listen(createServer(listener), address)
}

async function listen(server: ReturnType<typeof createServer>, address = '127.0.0.1') {
  let connections = 0
  const sockets = new Set<Socket>()
  server.on('connection', socket => {
    connections++
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  server.listen(0, address)
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  return {
    port, sockets, get connections() { return connections },
    async [Symbol.asyncDispose]() {
      server.closeAllConnections()
      await server[Symbol.asyncDispose]()
    },
  }
}

function run(port: number, script: string, options: Partial<Parameters<typeof startEgressExperiment>[0]> = {}) {
  const source = `
    import assert from 'node:assert/strict'
    import http from 'node:http'
    import net from 'node:net'
    import fs from 'node:fs'
    const port = ${port}, host = 'ok.lab.test:' + port, origin = 'http://' + host
    const bridge = new net.Socket({ fd: 5, readable: true, writable: true })
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 })
    agent.createConnection = () => bridge
    function get(path, headers = {}) {
      return new Promise((resolve, reject) => {
        http.get({ path, headers: { host, ...headers }, agent }, async res => {
          let body = ''
          for await (const chunk of res) body += chunk
          resolve([res.statusCode, body])
        }).on('error', reject)
      })
    }
    ${script}
    bridge.destroy()
  `
  return startEgressExperiment({ experimental: true, policy: { ...policy, port }, resolve, timeoutMs: 4000, source, ...options })
}

lab('sends only a checked GET over the inherited channel and preserves Host', async () => {
  const hits: string[] = []
  await using target = await fixture((req, res) => {
    hits.push(req.headers.host + req.url!)
    res.end('ok')
  })
  const job = run(target.port, `
    assert.deepEqual(await get(origin + '/model'), [200, 'ok'])
  `)
  expect(await job.done).toBe('completed')
  expect(hits).toEqual(['ok.lab.test:' + target.port + '/model'])
  expect(existsSync('/proc/' + job.pid)).toBe(false)
})

it('requires opt-in and rejects invalid or incomplete configuration before spawning', () => {
  const options = { experimental: true, source: '', timeoutMs: 500, policy, resolve } as const
  expect(() => startProxyExperiment({ ...options, mode: 'http', experimental: false as true })).toThrow(/experiment/)
  expect(() => startProxyExperiment({ ...options, mode: 'auto' as 'connect' })).toThrow(/experiment/)
  expect(() => startProxyExperiment({ ...options, mode: 'http', worktree: '' })).toThrow(/experiment/)
  expect(() => startEgressExperiment({ ...options, experimental: false as true })).toThrow(/experiment/)
  expect(() => startEgressExperiment({ ...options, signal: AbortSignal.abort() })).toThrow(/cancelled/)
  for (const invalid of [
    { allow: undefined }, { deny: undefined }, { host: undefined }, { address: undefined }, { port: undefined },
    { port: 80 }, { port: 65536 }, { port: 4321.5 }, { allowLocal: 'yes' }, { deny: null }, { extra: true },
    { host: '127.0.0.1' }, { host: '*.lab.test' }, { address: '169.254.169.254' }, { address: '::ffff:127.0.0.1' },
    ...['*', '*.test', 'foo..test', 'a.test:90', '-a.test', 'https://ok.test', 'a.test/', 'a.test\n', '::1'].map(s => ({ deny: [s] })),
  ]) {
    expect(() => startEgressExperiment({ ...options, policy: { ...policy, ...invalid } as LabPolicy })).toThrow(/policy/)
  }
})

it('defaults to deny, requires both tables, denies conflicts and pins every address even with local access', () => {
  const authority = policy.host + ':' + policy.port
  const url = 'http://' + authority + '/model'
  const check = compileLabPolicy(policy)
  expect(check(url, authority, resolve)).toMatchObject({ address: policy.address, path: '/model' })
  for (const change of [
    { allow: [] }, { allowLocal: undefined }, { allowLocal: false }, { allow: ['other.test'] },
    { deny: ['OK.LAB.TEST.'] }, { allow: [policy.host], deny: ['*.lab.test'] }, { allow: ['*.ok.lab.test'] },
  ]) {
    expect(compileLabPolicy({ ...policy, ...change })(url, authority, resolve)).toBeUndefined()
  }
  for (const ip of ['127.0.0.2', '0.0.0.0', '10.0.0.1', '172.16.0.1', '192.168.0.1', '169.254.169.254',
    '100.100.100.200', '::1', '::', '::ffff:127.0.0.1', 'fd00:ec2::254', 'fc00::1', 'fe80::1', 'ff02::1', 'invalid']) {
    expect(check(url, authority, (_, family) => family === 'A' ? [policy.address, ip] : [])).toBeUndefined()
    expect(check(url, authority, (_, family) => family === 'A' ? [ip, policy.address] : [])).toBeUndefined()
  }
  expect(check(url, authority, () => [])).toBeUndefined()
})

lab('cannot dial the host directly even after dropping the bridge, or create a Unix socket', async () => {
  const marker = randomUUID()
  const hits: string[] = []
  await using target = await fixture((req, res) => {
    hits.push(req.url!)
    res.end('ok')
  })
  vi.stubEnv('FLEET_SYNTHETIC_SECRET', marker)
  try {
    const job = run(target.port, `
      assert.equal(process.env.FLEET_SYNTHETIC_SECRET, undefined)
      assert.equal(process.env.HOME, undefined)
      assert.equal(process.env.HTTP_PROXY, undefined)
      assert.equal(fs.existsSync('/tmp/home'), false)
      fs.writeFileSync('/tmp/lab-marker', 'private')
      const dial = options => new Promise((resolve, reject) => {
        net.connect(options).once('connect', reject).once('error', err => resolve(err.code))
      })
      assert.equal(await dial({path: '/tmp/no-socket'}), 'EPERM')
      assert.equal(await dial({host: '127.0.0.1', port}), 'ECONNREFUSED')
      assert.deepEqual(await get(origin + '/ok'), [200, 'ok'])
      bridge.destroy()
      assert.equal(await dial({host: '127.0.0.1', port}), 'ECONNREFUSED')
    `)
    const outcome = await job.done
    expect(outcome).toBe('completed')
    expect(hits).toEqual(['/ok'])
    expect(JSON.stringify([outcome, hits]).includes(marker)).toBe(false)
  } finally {
    vi.unstubAllEnvs()
  }
})

lab('rejects credentials, substitutions and unapproved targets without forwarding them', async () => {
  const hits: string[] = []
  await using target = await fixture((req, res) => {
    hits.push(req.url!)
    res.end('ok')
  })
  const job = run(target.port, `
    const synthetic = crypto.randomUUID()
    for (const key of ['authorization', 'proxy-authorization', 'cookie', 'x-api-key']) {
      assert.equal((await get(origin + '/model', { [key]: synthetic }))[0], 403)
    }
    for (const url of ['http://no.lab.test:', 'http://unlisted.test:', 'http://127.0.0.1:',
                       'http://[::1]:', 'http://10.1.2.3:', 'http://user@ok.lab.test:', 'https://ok.lab.test:']) {
      assert.equal((await get(url + port + '/model'))[0], 403)
    }
    assert.equal((await get(origin + '/model', {host: 'other.test'}))[0], 403)
    assert.equal((await get(origin + '/model?token=' + synthetic))[0], 403)
    assert.equal((await get(origin + '/%2e%2e/test'))[0], 403)
  `)
  expect(await job.done).toBe('completed')
  expect(hits).toEqual([])
})

lab('rechecks every hop, pins the dial, refuses cross-origin redirects and mixed rebinding answers', async () => {
  const hits: string[] = []
  await using target = await fixture((req, res) => {
    hits.push(req.url!)
    if (req.url === '/go') res.writeHead(302, { location: '/final' })
    if (req.url === '/cross') res.writeHead(307, { location: 'http://other.lab.test:' + target.port + '/final' })
    if (req.url === '/rebind') res.writeHead(301, { location: '/bad' })
    res.end('ok')
  })
  const lookup = vi.fn<LabResolver>((host, family) =>
    hits.at(-1) === '/rebind' && family === 'AAAA' ? ['fd00::1'] : resolve(host, family))
  const job = run(target.port, `
    assert.deepEqual(await get(origin + '/go'), [200, 'ok'])
    assert.equal((await get(origin + '/cross'))[0], 403)
    assert.equal((await get(origin + '/rebind'))[0], 403)
  `, { resolve: lookup })
  expect(await job.done).toBe('completed')
  expect(lookup.mock.calls).toEqual(Array(5).fill([[policy.host, 'A'], [policy.host, 'AAAA']]).flat())
  expect(hits).toEqual(['/go', '/final', '/cross', '/rebind'])
})

lab('isolates parallel grants and denies even the same reachable endpoint without an exact exception', async () => {
  const hits: string[] = []
  await using target = await fixture((req, res) => {
    hits.push(req.url!)
    res.end('ok')
  })
  const jobs = [policy, { ...policy, deny: [policy.host] }, { ...policy, allowLocal: false }, { ...policy, allow: [] }]
    .map((p, i) => run(target.port, `
      assert.equal(fs.existsSync('/tmp/lab-marker'), false)
      assert.equal((await get(origin + '/ticket${i}'))[0], ${i ? 403 : 200})
    `, { policy: { ...p, port: target.port } }))
  expect(await Promise.all(jobs.map(job => job.done))).toEqual(jobs.map(() => 'completed'))
  expect(hits).toEqual(['/ticket0'])
})

lab('requires a separate exact IPv6 pin and cannot directly reach the host IPv6 listener', async () => {
  let hits = 0
  await using target = await fixture((_req, res) => {
    hits++
    res.end('v6')
  }, '::1')
  const job = run(target.port, `
    await assert.rejects(new Promise((resolve, reject) => {
      net.connect(port, '::1').once('connect', resolve).once('error', reject)
    }), { code: 'ECONNREFUSED' })
    assert.deepEqual(await get(origin + '/v6'), [200, 'v6'])
  `, { policy: { ...policy, port: target.port, address: '::1' }, resolve: (_, family) => family === 'AAAA' ? ['::1'] : [] })
  expect(await job.done).toBe('completed')
  expect(hits).toBe(1)
})

function descendants(pid: number): number[] {
  const list = readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim()
  return list ? list.split(' ').map(Number).flatMap(child => [child, ...descendants(child)]) : []
}

lab.each(['timeout', 'cancelled', 'disconnected'] as const)('reaps the cage and active requests on %s', async outcome => {
  const ready = Promise.withResolvers<void>()
  await using target = await fixture((_req, res) => {
    res.write('pending')
    ready.resolve()
  })
  const controller = new AbortController()
  const job = run(target.port, `
    const { spawn } = await import('node:child_process')
    const peer = spawn('/node', ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' })
    assert.ok(peer.pid)
    await get(origin + '/hang')
  `, {
    signal: controller.signal, timeoutMs: outcome === 'timeout' ? 1500 : 4000,
  })
  try {
    expect(await Promise.race([ready.promise, job.done])).toBeUndefined()
    expect(target.sockets.size).toBe(1)
    const children = descendants(job.pid!)
    expect(children.length).toBeGreaterThanOrEqual(2)
    if (outcome === 'cancelled') controller.abort()
    if (outcome === 'disconnected') job.disconnect()
    expect(await job.done).toBe(outcome)
    expect(existsSync('/proc/' + job.pid)).toBe(false)
    await vi.waitFor(() => {
      expect(target.sockets.size).toBe(0)
      for (const pid of children) expect(existsSync('/proc/' + pid)).toBe(false)
    })
  } finally {
    job.disconnect()
    await job.done
  }
})

lab('handles resolver failure without a fallback and reaps an unsuccessful worker', async () => {
  const job = run(policy.port, `
    assert.equal((await get(origin + '/model'))[0], 502)
  `, { resolve: (_, family) => {
    if (family === 'AAAA') throw Error('fixture failed')
    return [policy.address]
  } })
  expect(await job.done).toBe('completed')
  const failed = run(policy.port, 'process.exit(9)')
  expect(await failed.done).toBe('failed')
  expect(existsSync('/proc/' + failed.pid)).toBe(false)
})

type ProxyOptions = Parameters<typeof startProxyExperiment>[0]

function proxy(port: number, script: string, options: Partial<ProxyOptions> = {}) {
  const source = `
    import assert from 'node:assert/strict'
    import http from 'node:http'
    import https from 'node:https'
    import net from 'node:net'
    import fs from 'node:fs'
    const port = ${port}, host = 'ok.lab.test:' + port
    const proxy = new URL(process.env.HTTP_PROXY)
    assert.equal(process.env.HTTPS_PROXY, proxy.origin)
    assert.equal(process.env.HOME, undefined)
    assert.equal(proxy.hostname, '127.0.0.2')
    if (fs.existsSync('/proc/self/fd/5')) assert.equal(fs.fstatSync(5).isSocket(), false)
    function get(path, headers = {}, ca) {
      return new Promise((resolve, reject) => {
        const client = ca ? https : http
        client.get((ca ? 'https://' : 'http://') + host + path, { headers, ca }, async res => {
          let body = ''
          for await (const chunk of res) body += chunk
          resolve([res.statusCode, body])
        }).on('error', reject)
      })
    }
    const dial = options => new Promise((resolve, reject) => {
      net.connect(options).once('connect', reject).once('error', err => resolve(err.code))
    })
    async function denied(request) {
      const socket = net.connect(proxy.port, proxy.hostname)
      socket.write(request)
      let response = ''
      for await (const chunk of socket) response += chunk
      assert.ok(response.startsWith('HTTP/1.1 403 '))
    }
    ${script}
  `
  return startProxyExperiment({
    experimental: true, mode: 'http', source, timeoutMs: 4000, policy: { ...policy, port }, resolve, ...options,
  })
}

async function layout(kind: string) {
  const dir = await tempDir('proxy')
  const worktree = kind === 'worktree' ? join(dir, 'ticket') : undefined
  if (worktree) await git(await makeRepo(dir), ['worktree', 'add', '--detach', worktree, 'HEAD'])
  return { worktree, async [Symbol.asyncDispose]() { await rm(dir, { recursive: true, force: true }) } }
}

lab.each(['empty', 'worktree'])('uses native HTTP_PROXY in the %s cage with protected files and no fallback', async kind => {
  await using tree = await layout(kind)
  const { worktree } = tree
  const pointer = worktree && readFileSync(join(worktree, '.git'), 'utf8')
  const hits: string[] = []
  await using target = await fixture((req, res) => {
    hits.push(req.headers.host + req.url!)
    if (req.url === '/go') res.writeHead(302, { location: '/final' })
    res.end('ok')
  })
  const job = proxy(target.port, `
    assert.equal(await dial({ path: '/tmp/socket' }), 'EPERM')
    assert.equal(await dial({ host: '127.0.0.1', port }), 'ECONNREFUSED')
    assert.throws(() => fs.writeFileSync('/outside', 'bad'))
    assert.equal(fs.existsSync('/tmp/home'), false)
    fs.writeFileSync('/tmp/private', 'ok')
    assert.equal(process.cwd(), ${JSON.stringify(worktree ?? '/tmp')})
    ${worktree ? `
      assert.equal(fs.readFileSync('README.md', 'utf8'), 'Original\\n')
      assert.equal(fs.existsSync(fs.readFileSync('.git', 'utf8').slice(8).trim()), false)
      assert.throws(() => fs.writeFileSync('.git', 'bad'))
      assert.throws(() => fs.unlinkSync('.git'))
      fs.writeFileSync('result', 'ok')
    ` : "assert.equal(fs.existsSync('.git'), false)"}
    assert.deepEqual(await get('/go'), [200, 'ok'])
    assert.equal(await dial({ host: proxy.hostname, port: proxy.port }), 'ECONNREFUSED')
    assert.equal(await dial({ host: '127.0.0.1', port }), 'ECONNREFUSED')
  `, { worktree })
  expect(await job.done).toBe('completed')
  expect(hits).toEqual(['/go', '/final'].map(path => policy.host + ':' + target.port + path))
  if (worktree) {
    expect(readFileSync(join(worktree, '.git'), 'utf8')).toBe(pointer)
    expect(readFileSync(join(worktree, 'result'), 'utf8')).toBe('ok')
  }
  expect(existsSync('/proc/' + job.pid)).toBe(false)
})

// Generate an ephemeral self-signed fixture in memory. Only the public
// certificate enters the cage. Never disable TLS verification.
async function tlsFixture(listener: RequestListener) {
  const pem = execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-days', '1', '-subj', '/CN=ok.lab.test', '-addext', 'subjectAltName=DNS:ok.lab.test',
    '-keyout', '-', '-out', '-'], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' }, stdio: ['ignore', 'pipe', 'ignore'] })
  const cert = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/)![0]
  const server = createTLS({ key: pem, cert }, listener)
  return { ...await listen(server), cert }
}

lab.each(['empty', 'worktree'])('uses native HTTPS_PROXY and verifies TLS through CONNECT in the %s cage', async kind => {
  await using tree = await layout(kind)
  const hits: string[] = []
  await using target = await tlsFixture((req, res) => {
    hits.push(req.headers.host + req.url!)
    res.end('secure')
  })
  const job = proxy(target.port, `
    assert.deepEqual(await get('/model', {}, ${JSON.stringify(target.cert)}), [200, 'secure'])
    assert.equal(await dial({ host: '127.0.0.1', port }), 'ECONNREFUSED')
  `, { worktree: tree.worktree, mode: 'connect' })
  expect(await job.done).toBe('completed')
  expect(hits).toEqual([policy.host + ':' + target.port + '/model'])
  await vi.waitFor(() => expect(target.sockets.size).toBe(0))
})

lab('rejects unauthorized CONNECT before opening any upstream socket', async () => {
  await using target = await fixture((_req, res) => res.end())
  const pinned = { ...policy, port: target.port }
  const host = policy.host + ':' + target.port
  const cases: [string, string, Partial<ProxyOptions>][] = [
    ['else.lab.test:' + target.port, '', {}],
    ['127.0.0.1:' + target.port, '', {}],
    ['[::1]:' + target.port, '', {}],
    [policy.host + ':443', '', {}],
    [host, 'Host: different.test', {}],
    [host, 'Proxy-Authorization: synthetic', {}],
    [host, 'Authorization: synthetic', {}],
    [host, '', { mode: 'http' }],
    [host, '', { policy: { ...pinned, deny: ['*.lab.test'] } }],
    [host, '', { policy: { ...pinned, allow: [] } }],
    [host, '', { policy: { ...pinned, allowLocal: undefined } }],
    [host, '', { resolve: (_, family) => family === 'A' ? [policy.address] : ['fd00::1'] }],
    [host, '', { resolve: (_, family) => family === 'A' ? [policy.address, '169.254.169.254'] : [] }],
  ]
  for (const [authority, extra, options] of cases) {
    const headers = extra.startsWith('Host:') ? extra : 'Host: ' + authority + (extra ? '\r\n' + extra : '')
    const request = 'CONNECT ' + authority + ' HTTP/1.1\r\n' + headers + '\r\n\r\n'
    const job = proxy(target.port, `await denied(${JSON.stringify(request)})`, { mode: 'connect', ...options })
    expect(await job.done, authority + ' ' + extra).toBe('completed')
  }
  expect(target.connections).toBe(0)
})

lab('rejects wrong Host, auth, mixed answers and cross-target redirects from the standard HTTP client', async () => {
  const hits: string[] = []
  await using target = await fixture((req, res) => {
    hits.push(req.url!)
    res.writeHead(302, { location: 'http://else.lab.test:' + target.port + '/bad' }).end()
  })
  // Node can reject a mismatched Host before sending it to the proxy.
  const mismatch = proxy(target.port, `
    await denied('GET http://' + host + '/bad HTTP/1.1\\r\\nHost: wrong.test\\r\\n\\r\\n')
  `)
  expect(await mismatch.done).toBe('completed')
  for (const headers of [{ authorization: 'synthetic' }, { 'proxy-authorization': 'synthetic' }, {}]) {
    const job = proxy(target.port, `assert.equal((await get('/cross', ${JSON.stringify(headers)}))[0], 403)`)
    expect(await job.done).toBe('completed')
  }
  const job = proxy(target.port, `assert.equal((await get('/mixed'))[0], 403)`, {
    resolve: (_, family) => family === 'A' ? ['10.0.0.1', policy.address] : [],
  })
  expect(await job.done).toBe('completed')
  expect(hits).toEqual(['/cross'])
})

for (const kind of ['empty', 'worktree']) {
  lab.each(['timeout', 'cancelled', 'disconnected', 'relay crash'] as const)(
    'reaps ' + kind + ' relay, worker, detached grandchild and tunnel on %s', async outcome => {
      await using tree = await layout(kind)
      const ready = Promise.withResolvers<void>()
      await using target = await tlsFixture((_req, res) => {
        res.write('pending')
        ready.resolve()
      })
      const controller = new AbortController()
      const job = proxy(target.port, `
        const { spawn } = await import('node:child_process')
        const peer = spawn('/node', ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' })
        assert.ok(peer.pid)
        await get('/hang', {}, ${JSON.stringify(target.cert)})
      `, {
        worktree: tree.worktree, mode: 'connect', signal: controller.signal, timeoutMs: outcome === 'timeout' ? 1800 : 4000,
      })
      try {
        expect(await Promise.race([ready.promise, job.done])).toBeUndefined()
        expect(target.sockets.size).toBe(1)
        const children = descendants(job.pid!)
        const nodes = children.filter(pid => readFileSync('/proc/' + pid + '/cmdline', 'utf8').startsWith('/node\0'))
        expect(nodes.length).toBeGreaterThanOrEqual(3)
        if (outcome === 'cancelled') controller.abort()
        if (outcome === 'disconnected') job.disconnect()
        if (outcome === 'relay crash') {
          const relay = nodes.find(pid => readFileSync('/proc/' + pid + '/cmdline', 'utf8').includes('--disable-sigusr1'))
          expect(relay).toBeDefined()
          process.kill(relay!, 'SIGKILL')
          expect(['failed', 'disconnected']).toContain(await job.done)
        } else {
          expect(await job.done).toBe(outcome)
        }
        await vi.waitFor(() => {
          expect(target.sockets.size).toBe(0)
          for (const pid of [job.pid, ...children]) expect(existsSync('/proc/' + pid)).toBe(false)
        })
      } finally {
        job.disconnect()
        await job.done
      }
    })
}
