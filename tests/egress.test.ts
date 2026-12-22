import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import { createServer, type RequestListener } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { expect, it, vi } from 'vitest'
import { compileLabPolicy, type LabPolicy, type LabResolver } from '../src/app/egress-policy.ts'
import { hasLinuxBwrap } from '../src/app/linux-bwrap.ts'
import { startEgressExperiment } from '../src/app/linux-egress.ts'

const policy: LabPolicy = {
  host: 'ok.lab.test', port: 18080, address: '127.0.0.1', allowLocal: true, allow: ['*.lab.test'], deny: [],
}
const resolve: LabResolver = (_, family) => family === 'A' ? [policy.address] : []
const lab = it.runIf(hasLinuxBwrap())

async function fixture(listener: RequestListener, address: LabPolicy['address'] = policy.address) {
  const server = createServer(listener)
  const sockets = new Set<Socket>()
  server.on('connection', socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  server.listen(0, address)
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  return {
    port, sockets,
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
