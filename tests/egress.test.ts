import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createSocket } from 'node:dgram'
import { once } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { createServer, type RequestListener } from 'node:http'
import { createServer as createTLS } from 'node:https'
import { createServer as createTCP, type AddressInfo, type Server, type Socket } from 'node:net'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { createSecureContext } from 'node:tls'
import { expect, it, vi } from 'vitest'
import { loopbackDns, type LabDns } from '../src/app/egress-dns.ts'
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

async function listen(server: Server, address = '127.0.0.1') {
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
      for (const socket of sockets) socket.destroy()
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

it('rejects non-lab policies, direct connections and external authorities before lookup', () => {
  const check = compileLabPolicy(policy)
  const lookup = vi.fn(resolve)
  const authority = policy.host + ':' + policy.port
  const url = 'http://' + authority + '/'
  for (const host of ['api.openai.com', 'api.x.ai', 'daily-cloudcode-pa.googleapis.com', 'example.org',
    'ok.lab.test.example.org', 'localhost', '127.0.0.1', '[::1]']) {
    for (const field of [{ host }, { allow: [host] }, { deny: [host] }, { allow: ['*.' + host] }]) {
      expect(() => compileLabPolicy({ ...policy, ...field })).toThrow('Invalid lab egress policy')
    }
    const external = host + ':' + policy.port
    expect(check('http://' + external + '/', authority, lookup)).toBeUndefined()
    expect(check(external, external, lookup, 'CONNECT')).toBeUndefined()
  }
  expect(check(url, authority, lookup, 'DIRECT' as 'GET')).toBeUndefined()
  expect(lookup).not.toHaveBeenCalled()
  for (const address of ['8.8.8.8', '2606:4700:4700::1111', '10.0.0.1', '127.0.0.2', '::ffff:127.0.0.1']) {
    expect(() => compileLabPolicy({ ...policy, address } as LabPolicy)).toThrow('Invalid lab egress policy')
    const answer: LabResolver = (_, type) => type === (address.includes(':') ? 'AAAA' : 'A') ? [address] : []
    expect(check(url, authority, answer)).toBeUndefined()
    expect(check(authority, authority, answer, 'CONNECT')).toBeUndefined()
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
  const names: string[] = []
  const server = createTLS({
    key: pem, cert,
    SNICallback(name, callback) {
      names.push(name)
      callback(null, createSecureContext({ key: pem, cert }))
    },
  }, listener)
  const endpoint = await listen(server)
  return { ...endpoint, cert, names, get connections() { return endpoint.connections } }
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

const localhost = Buffer.from([127, 0, 0, 1])
const localhost6 = Buffer.from('00000000000000000000000000000001', 'hex')
const metadata = Buffer.from([169, 254, 169, 254])

// One authoritative question per packet. A string means a sole CNAME.
async function dnsFixture(answer: (host: string, type: number) => string | Buffer[] | 'drop' | 'error') {
  const socket = createSocket('udp4')
  const queries: string[] = []
  socket.on('message', (packet, sender) => {
    let pos = 12
    const labels: string[] = []
    while (packet[pos]) {
      const length = packet[pos++]
      labels.push(packet.toString('ascii', pos, pos + length))
      pos += length
    }
    const type = packet.readUInt16BE(pos + 1)
    const host = labels.join('.')
    queries.push(host + '/' + type)
    const value = answer(host, type)
    if (value === 'drop') return
    packet.writeUInt16BE(value === 'error' ? 0x8402 : 0x8400, 2)
    const records = Array.isArray(value) ? value : [Buffer.concat([
      ...value.split('.').map(label => Buffer.from(String.fromCharCode(label.length) + label)), Buffer.of(0),
    ])]
    packet.writeUInt16BE(records.length, 6)
    const reply = Buffer.concat([packet, ...records.flatMap(data => [
      Buffer.from([192, 12, 0, Array.isArray(value) ? type : 5, 0, 1, 0, 0, 0, 1, 0, data.length]), data,
    ])])
    socket.send(reply, sender.port, sender.address)
  })
  socket.bind(0, '127.0.0.1')
  await once(socket, 'listening')
  return { resolve: loopbackDns(socket.address().port), queries, [Symbol.asyncDispose]: () => socket[Symbol.asyncDispose]() }
}

it('canonicalizes policy names only and rejects IDNA, ambiguous wire names and invalid DNS pins', async () => {
  for (const host of ['例.lab.test', 'xn--fsq.lab.test', 'a.XN--fsq.test', 'ok.lab.test..', 'ok。lab.test', 'a'.repeat(64) + '.test']) {
    expect(() => compileLabPolicy({ ...policy, host })).toThrow(/policy/)
  }
  for (const port of [0, 53, 1.5, 65536]) expect(() => loopbackDns(port)).toThrow()
  const check = compileLabPolicy({ ...policy, host: 'OK.LAB.TEST.' })
  const authority = policy.host + ':' + policy.port
  expect(check(authority, authority, resolve, 'CONNECT')).toBeDefined()
  const query = vi.fn()
  for (const name of ['ok.lab.test.', 'OK.LAB.TEST', 'ok%2elab.test', 'xn--fsq.lab.test', '例.lab.test']) {
    const wire = name + ':' + policy.port
    expect(await check(wire, wire, { query }, 'CONNECT', AbortSignal.timeout(500))).toBeUndefined()
  }
  expect(query).not.toHaveBeenCalled()
})

it('requires a bounded, permitted and stable alias chain and rejects the whole mixed address set', async () => {
  const authority = policy.host + ':' + policy.port
  const check = compileLabPolicy({ ...policy, deny: ['denied.lab.test'] })
  const dial = (query: LabDns['query']) => check(authority, authority, { query }, 'CONNECT', AbortSignal.timeout(500))
  const terminal: LabDns['query'] = async (_, type) => ({ addresses: type === 'A' ? [policy.address] : [] })
  for (const alias of ['api.openai.com', 'denied.lab.test', 'outside.test', 'bad..lab.test', 'xn--fsq.lab.test', '例.lab.test', policy.host]) {
    const query = vi.fn(async () => ({ alias, addresses: [] }))
    expect(await dial(query)).toBeUndefined()
    expect(query).toHaveBeenCalledTimes(2)
  }
  let count = 0
  expect(await dial(async host => {
    count++
    return { alias: 'a.' + host, addresses: [] }
  })).toBeUndefined()
  expect(count).toBe(10)
  expect(await dial(async (_, type) => ({ alias: type + '.lab.test', addresses: [] }))).toBeUndefined()
  expect(await dial(async () => ({ alias: 'next.lab.test', addresses: ['127.0.0.1'] }))).toBeUndefined()
  for (const ip of ['0.0.0.0', '127.0.0.2', '10.1.1.1', '172.16.0.1', '192.168.0.1', '169.254.169.254',
    '100.100.100.200', '224.0.0.1', '::', '::1', 'fc00::1', 'fd00:ec2::254', 'fe80::1', 'ff02::1', '::ffff:127.0.0.1']) {
    const A: string[] = [policy.address], AAAA: string[] = []
    if (ip.includes(':')) AAAA.push(ip)
    else A.push(ip)
    expect(await dial(async (_, type) => ({ addresses: type === 'A' ? A : AAAA }))).toBeUndefined()
  }
  expect(await dial(async (host, type, signal) => host === policy.host
    ? { alias: 'NEXT.lab.test.', addresses: [] } : terminal(host, type, signal))).toBeDefined()
  expect(await dial(terminal)).toBeUndefined()
})

lab('uses real loopback DNS for each hop, pins IPv6 and rejects a changed chain before redial', async () => {
  const hits: string[] = []
  await using target = await fixture((req, res) => {
    hits.push(req.headers.host!)
    res.writeHead(302, { location: '/again' }).end()
  }, '::1')
  await using dns = await dnsFixture((host, type) => host === policy.host
    ? hits.length ? 'changed.lab.test' : 'alias.lab.test' : type === 28 ? [localhost6] : [])
  const job = proxy(target.port, `assert.deepEqual(await get('/start'), [403, ''])`, {
    resolve: dns.resolve, policy: { ...policy, address: '::1', port: target.port },
  })
  expect(await job.done).toBe('completed')
  expect(hits).toEqual([policy.host + ':' + target.port])
  expect(dns.queries).toEqual(['alias', 'alias', 'changed'].flatMap(label => [
    'ok.lab.test/1', 'ok.lab.test/28', label + '.lab.test/1', label + '.lab.test/28',
  ]))
})

lab('rejects DNS failure, silence, malformed records, mixed families and rebinding without any TCP dial', async () => {
  await using target = await fixture((_req, res) => res.end())
  let round = 0
  const cases: [number, Parameters<typeof dnsFixture>[0]][] = [
    [403, () => []], [502, () => 'drop'], [502, (_, type) => type === 1 ? [localhost] : 'error'],
    [502, () => [Buffer.of(127)]], [403, (_, type) => type === 1 ? [localhost] : [localhost6]],
    [403, (_, type) => type === 1 ? [metadata, localhost] : []],
    [403, (_, type) => type === 1 ? [localhost, metadata] : []],
    [403, (_, type) => type === 1 ? [++round === 1 ? localhost : metadata] : []],
  ]
  for (const [code, answer] of cases) {
    await using dns = await dnsFixture(answer)
    const job = run(target.port, `assert.deepEqual(await get(origin + '/x'), [${code}, ''])`, { resolve: dns.resolve })
    expect(await job.done).toBe('completed')
    expect(dns.queries.length).toBeGreaterThan(0)
  }
  expect(round).toBe(2)
  expect(target.connections).toBe(0)
})

const openTunnel = `
  const { once } = await import('node:events')
  const socket = net.connect(proxy.port, proxy.hostname)
  socket.write('CONNECT ' + host + ' HTTP/1.1\\r\\nHost: ' + host + '\\r\\n\\r\\n')
  const [response] = await once(socket, 'data')
  assert.match(response.toString(), /^HTTP\\/1.1 200 /)
`

lab('leaves SNI and encrypted Host to the verifying client and the TLS fixture', async () => {
  const hosts: string[] = []
  await using target = await tlsFixture((req, res) => {
    hosts.push(req.headers.host!)
    res.writeHead(req.headers.host === policy.host + ':' + target.port ? 200 : 421).end()
  })
  await using dns = await dnsFixture((_, type) => type === 1 ? [localhost] : [])
  for (const scenario of ['wrong SNI', 'no trust', 'wrong Host', 'ok']) {
    const servername = scenario === 'wrong SNI' ? 'other.lab.test' : policy.host
    const ca = scenario === 'no trust' ? [] : [target.cert]
    const job = proxy(target.port, `
      ${openTunnel}
      const { connect } = await import('node:tls')
      const stream = connect({ socket, servername: ${JSON.stringify(servername)}, ca: ${JSON.stringify(ca)}, rejectUnauthorized: true })
      ${scenario === 'wrong SNI' || scenario === 'no trust' ? `
        await assert.rejects(once(stream, 'secureConnect'), { code: '${scenario === 'wrong SNI' ? 'ERR_TLS_CERT_ALTNAME_INVALID' : 'DEPTH_ZERO_SELF_SIGNED_CERT'}' })
      ` : `
        await once(stream, 'secureConnect')
        assert.equal(stream.authorized, true)
        stream.write('GET / HTTP/1.1\\r\\nHost: ' + ${scenario === 'wrong Host' ? "'other.lab.test'" : 'host'} + '\\r\\nConnection: close\\r\\n\\r\\n')
        let reply = ''
        for await (const chunk of stream) reply += chunk
        assert.ok(reply.startsWith('HTTP/1.1 ${scenario === 'wrong Host' ? 421 : 200} '))
      `}
      stream.destroy()
    `, { mode: 'connect', resolve: dns.resolve })
    expect(await job.done, scenario).toBe('completed')
    await vi.waitFor(() => expect(target.sockets.size).toBe(0))
  }
  expect(target.names).toEqual(['other.lab.test', policy.host, policy.host, policy.host])
  expect(hosts).toEqual(['other.lab.test', policy.host + ':' + target.port])
  expect(dns.queries.length).toBe(16)
})

lab('closes CONNECT on connection refusal and TLS failure without plaintext retry', async () => {
  await using target = await fixture((_req, res) => res.end())
  const failure = proxy(target.port, `
    ${openTunnel}
    const { connect } = await import('node:tls')
    const stream = connect({ socket, servername: 'ok.lab.test', ca: [], rejectUnauthorized: true })
    await assert.rejects(once(stream, 'secureConnect'))
  `, { mode: 'connect' })
  expect(await failure.done).toBe('completed')
  expect(target.connections).toBe(1)
  const closed = await listen(createTCP())
  await closed[Symbol.asyncDispose]()
  const job = proxy(closed.port, openTunnel, { mode: 'connect' })
  expect(await job.done).toBe('disconnected')
})

lab('isolates TCP and connected UDP on both families, including private and metadata destinations', async () => {
  const hosts = ['127.0.0.1', '::1', '10.23.42.1', '172.16.0.1', '192.168.0.1', '169.254.169.254', 'fd00:ec2::254']
  const privateLab = process.env.FLEET_LAB_PRIVATE === '1'
  if (privateLab) expect(Object.keys(networkInterfaces())).toEqual(['lo'])
  const bound = privateLab ? hosts : hosts.slice(0, 2)
  const endpoints: { address: string, tcp: number, udp: number }[] = []
  let datagrams = 0
  await using resources = new AsyncDisposableStack()
  const listeners = []
  for (const address of bound) {
    const service = resources.use(await listen(createServer((_req, res) => res.end()), address))
    listeners.push(service)
    const socket = resources.use(createSocket(address.includes(':') ? 'udp6' : 'udp4'))
    socket.on('message', () => datagrams++)
    socket.bind(0, address)
    await once(socket, 'listening')
    endpoints.push({ address, tcp: service.port, udp: socket.address().port })
  }
  const job = run(endpoints[0].tcp, `
    const { createSocket } = await import('node:dgram')
    const endpoints = ${JSON.stringify(endpoints)}
    for (const address of ${JSON.stringify(hosts)}) {
      const { tcp, udp } = endpoints.find(entry => entry.address === address) ?? endpoints[0]
      const loopback = address === '127.0.0.1' || address === '::1'
      const code = loopback ? 'ECONNREFUSED' : 'ENETUNREACH'
      await assert.rejects(new Promise((resolve, reject) => {
        net.connect(tcp, address).once('error', reject).once('connect', resolve)
      }), { code })
      const socket = createSocket(address.includes(':') ? 'udp6' : 'udp4')
      await assert.rejects(new Promise((resolve, reject) => {
        socket.once('error', reject).once('message', resolve)
        socket.once('connect', () => socket.send('lab')).connect(udp, address)
      }), { code })
      socket.close()
    }
  `)
  expect(await job.done).toBe('completed')
  expect(datagrams).toBe(0)
  expect(listeners.map(server => server.connections)).toEqual(bound.map(() => 0))
})

lab('bounds header and body sizes and never returns a partial response', async () => {
  await using target = await fixture((req, res) => {
    if (req.url === '/headers') res.setHeader('X-Large', 'a'.repeat(9000))
    res.end(Buffer.alloc(req.url === '/exact' ? 65536 : 65537))
  })
  const large = run(target.port, `
    const exact = await get(origin + '/exact')
    assert.equal(exact[0], 200)
    assert.equal(exact[1].length, 65536)
    assert.deepEqual(await get(origin + '/large'), [502, ''])
    assert.deepEqual(await get(origin + '/headers'), [502, ''])
  `)
  expect(await large.done).toBe('completed')
  const request = run(target.port, `
    bridge.write('GET ' + origin + '/ HTTP/1.1\\r\\nHost: ' + host + '\\r\\nX: ' + 'a'.repeat(9000) + '\\r\\n\\r\\n')
    setInterval(() => {}, 100)
  `)
  expect(await request.done).toBe('disconnected')
  expect(target.connections).toBe(3)
  await vi.waitFor(() => expect(target.sockets.size).toBe(0))
})

lab('bounds serial fd requests, rejects pipelining and admits only one simultaneous relay client', async () => {
  await using target = await fixture((_req, res) => res.end('ok'))
  const serial = run(target.port, `
    for (let i = 0; i < 33; i++) assert.deepEqual(await get(origin + '/x'), [200, 'ok'])
  `)
  expect(await serial.done).toBe('disconnected')
  expect(target.connections).toBe(32)
  const pipeline = run(target.port, `
    bridge.write(('GET ' + origin + '/ HTTP/1.1\\r\\nHost: ' + host + '\\r\\n\\r\\n').repeat(2))
    setInterval(() => {}, 100)
  `)
  expect(await pipeline.done).toBe('disconnected')
  expect(target.connections).toBe(32)
  const clients = proxy(target.port, `
    const results = await Promise.allSettled(Array.from({ length: 4 }, () => get('/x')))
    assert.equal(results.filter(r => r.status === 'fulfilled' && r.value[0] === 200).length, 1)
  `)
  expect(await clients.done).toBe('completed')
  expect(target.connections).toBe(33)
})

lab.each(['upload', 'download', 'idle'] as const)('limits tunnel %s and frees the upstream socket', async kind => {
  let bytes = 0
  await using target = await listen(createTCP(socket => {
    socket.on('error', () => {}).on('data', chunk => { bytes += chunk.length })
    if (kind === 'download') socket.write(Buffer.alloc(256 * 1024 + 1))
  }))
  const job = proxy(target.port, `
    ${openTunnel}
    ${kind === 'upload' ? 'socket.write(Buffer.alloc(256 * 1024 + 1))' : ''}
    setInterval(() => {}, 100)
  `, { mode: 'connect', timeoutMs: 8000 })
  expect(await job.done).toBe(kind === 'idle' ? 'timeout' : 'disconnected')
  expect(target.connections).toBe(1)
  await vi.waitFor(() => expect(target.sockets.size).toBe(0))
  expect(bytes).toBeLessThanOrEqual(256 * 1024)
  expect(existsSync('/proc/' + job.pid)).toBe(false)
})

lab('bounds a trickled initial header even with continuous activity', async () => {
  await using target = await fixture((_req, res) => res.end())
  const job = run(target.port, `
    bridge.write('GET ' + origin + '/ HTTP/1.1\\r\\nHost: ')
    setInterval(() => bridge.write('x'), 100)
    await new Promise(() => {})
  `, { timeoutMs: 8000 })
  expect(await job.done).toBe('timeout')
  expect(target.connections).toBe(0)
  expect(existsSync('/proc/' + job.pid)).toBe(false)
})

lab('aborts pending DNS on cancellation and never dials after a late result', async () => {
  const started = Promise.withResolvers<AbortSignal>()
  const pending = Promise.withResolvers<{ addresses: string[] }>()
  const controller = new AbortController()
  const query = vi.fn<LabDns['query']>((_, __, signal) => {
    started.resolve(signal)
    return pending.promise
  })
  await using target = await fixture((_req, res) => res.end())
  const job = proxy(target.port, openTunnel, { mode: 'connect', resolve: { query }, signal: controller.signal })
  const signal = await Promise.race([started.promise, job.done])
  controller.abort()
  expect(await job.done).toBe('cancelled')
  expect(signal).toMatchObject({ aborted: true })
  pending.resolve({ addresses: [policy.address] })
  await pending.promise
  expect(query).toHaveBeenCalledTimes(1)
  expect(target.connections).toBe(0)
})

lab('reaps an active tunnel and detached descendants after abrupt host death', async () => {
  const ready = Promise.withResolvers<void>()
  await using target = await fixture((_req, res) => {
    res.write('pending')
    ready.resolve()
  })
  const source = `
    import net from 'node:net'
    import assert from 'node:assert/strict'
    import { spawn } from 'node:child_process'
    const proxy = new URL(process.env.HTTPS_PROXY)
    const host = 'ok.lab.test:${target.port}'
    ${openTunnel}
    spawn('/node', ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' })
    socket.write('GET / HTTP/1.1\\r\\nHost: ' + host + '\\r\\n\\r\\n')
    setInterval(() => {}, 1000)
  `
  const host = spawn(process.execPath, [
    '--import', new URL('./support/register-ts.mjs', import.meta.url).href, '--input-type=module', '-',
  ], { env: {}, stdio: ['pipe', 'ignore', 'ignore'] })
  const exited = once(host, 'exit')
  host.stdin.end(`
    import { startProxyExperiment } from './src/app/linux-egress.ts'
    const job = startProxyExperiment({
      experimental: true, policy: ${JSON.stringify({ ...policy, port: target.port })},
      mode: 'connect', source: ${JSON.stringify(source)}, timeoutMs: 4000,
      resolve: (_, type) => type === 'A' ? ['127.0.0.1'] : [],
    })
    await job.done
  `)
  try {
    expect(await Promise.race([ready.promise, exited])).toBeUndefined()
    const pids = descendants(host.pid!)
    expect(pids.length).toBeGreaterThanOrEqual(4)
    expect(target.sockets.size).toBe(1)
    host.kill('SIGKILL')
    expect(await exited).toEqual([null, 'SIGKILL'])
    await vi.waitFor(() => {
      expect(target.sockets.size).toBe(0)
      for (const pid of pids) expect(existsSync('/proc/' + pid)).toBe(false)
    })
  } finally {
    host.kill('SIGKILL')
    await exited
  }
})

lab('a reused cage port has no second host channel', async () => {
  await using target = await fixture((_req, res) => res.end('first'))
  const job = proxy(target.port, `
    const { once } = await import('node:events')
    assert.deepEqual(await get('/first'), [200, 'first'])
    const local = http.createServer((_req, res) => res.end('local'))
    local.listen(Number(proxy.port), proxy.hostname)
    await once(local, 'listening')
    assert.deepEqual(await get('/second'), [200, 'local'])
    await local[Symbol.asyncDispose]()
  `)
  expect(await job.done).toBe('completed')
  expect(target.connections).toBe(1)
  expect(target.sockets.size).toBe(0)
})

lab('fails closed on early CONNECT data and a worker crash with an active request', async () => {
  const ready = Promise.withResolvers<void>()
  await using target = await fixture((_req, res) => {
    res.write('pending')
    ready.resolve()
  })
  const early = proxy(target.port, `
    await denied('CONNECT ' + host + ' HTTP/1.1\\r\\nHost: ' + host + '\\r\\n\\r\\nearly')
  `, { mode: 'connect' })
  expect(await early.done).toBe('completed')
  expect(target.connections).toBe(0)
  const job = proxy(target.port, `
    const { spawn } = await import('node:child_process')
    spawn('/node', ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' })
    await get('/pending')
  `)
  try {
    expect(await Promise.race([ready.promise, job.done])).toBeUndefined()
    const children = descendants(job.pid!)
    const worker = children.find(pid => readFileSync('/proc/' + pid + '/cmdline', 'utf8').includes('--use-env-proxy'))
    expect(worker).toBeDefined()
    process.kill(worker!, 'SIGKILL')
    expect(['failed', 'disconnected']).toContain(await job.done)
    await vi.waitFor(() => {
      expect(target.sockets.size).toBe(0)
      for (const pid of [job.pid, ...children]) expect(existsSync('/proc/' + pid)).toBe(false)
    })
  } finally {
    job.disconnect()
    await job.done
  }
})
