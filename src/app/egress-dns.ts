import { randomBytes } from 'node:crypto'
import { createSocket } from 'node:dgram'
import { SocketAddress } from 'node:net'

type Family = 'A' | 'AAAA'
export interface LabDns {
  query(host: string, family: Family, signal: AbortSignal): Promise<{ alias?: string, addresses: string[] }>
}

// Minimal authoritative lab protocol. Inspect all answers, including aliases
// that high-level address-only lookup APIs can silently follow or discard.
function question(host: string, family: Family) {
  const labels = host.split('.').map(label => String.fromCharCode(label.length) + label).join('')
  return Buffer.concat([randomBytes(2), Buffer.from([0, 0, 0, 1, 0, 0, 0, 0, 0, 0]),
    Buffer.from(labels, 'ascii'), Buffer.from([0, 0, family === 'A' ? 1 : 28, 0, 1])])
}

function decodeName(bytes: Buffer) {
  const labels: string[] = []
  let pos = 0
  while (pos < bytes.length) {
    const length = bytes[pos++]
    if (!length && pos === bytes.length) return labels.join('.')
    const label = bytes.toString('latin1', pos, pos + length)
    if (length > 63 || !/^[A-Za-z0-9-]+$/.test(label)) break
    labels.push(label)
    pos += length
  }
  throw Error('Invalid lab CNAME')
}

function parse(packet: Buffer, request: Buffer) {
  const count = packet.readUInt16BE(6)
  // Require AA, NOERROR, no truncation, one identical question and no
  // authority/additional sections. Only accept a pointer to that exact owner.
  if (packet.length > 4096 || count > 32 || packet.readUInt16BE(0) !== request.readUInt16BE(0) ||
      packet.readUInt32BE(2) !== 0x84000001 || packet.readUInt32BE(8) !== 0 ||
      !packet.subarray(12, request.length).equals(request.subarray(12))) throw Error('Invalid lab response')
  const addresses: string[] = []
  let pos = request.length
  for (let i = 0; i < count; i++) {
    const type = packet.readUInt16BE(pos + 2)
    const size = packet.readUInt16BE(pos + 10)
    if (packet.readUInt16BE(pos) !== 0xc00c || packet.readUInt16BE(pos + 4) !== 1) throw Error('Invalid lab owner')
    pos += 12
    const data = packet.subarray(pos, pos + size)
    pos += size
    if (type === 5 && count === 1 && pos === packet.length) return { alias: decodeName(data), addresses }
    if (type !== request.readUInt16BE(request.length - 4) || size !== (type === 1 ? 4 : 16) ||
        data.length !== size) throw Error('Invalid lab address')
    if (type === 1) addresses.push(data.join('.'))
    else {
      const address = data.toString('hex').match(/.{4}/g)!.join(':')
      addresses.push(new SocketAddress({ family: 'ipv6', address }).address)
    }
  }
  if (pos !== packet.length) throw Error('Trailing lab records')
  return { addresses }
}

// No resolv.conf, search domains, recursion, retries or TCP fallback.
export function loopbackDns(port: number): LabDns {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('Invalid lab DNS port')
  return {
    async query(host, family, signal) {
      signal.throwIfAborted()
      const request = question(host, family)
      const socket = createSocket('udp4')
      const { promise, resolve, reject } = Promise.withResolvers<Buffer>()
      const fail = () => reject(Error('Lab DNS unavailable'))
      const timer = setTimeout(fail, 500)
      signal.addEventListener('abort', fail, { once: true })
      try {
        socket.on('error', fail).once('message', resolve)
        socket.once('connect', () => socket.send(request)).connect(port, '127.0.0.1')
        return parse(await promise, request)
      } finally {
        clearTimeout(timer)
        signal.removeEventListener('abort', fail)
        socket.close()
      }
    },
  }
}
