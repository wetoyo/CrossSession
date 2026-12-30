import c from 'hypercore-crypto'

export const { keyPair, sign, verify, randomBytes } = c

// Domain-separated, length-prefixed BLAKE2b-256, so no two uses can produce the same input bytes.
export function hash (domain, ...parts) {
  const out = []
  for (const part of [`crosssession/1/${domain}`, ...parts]) {
    const buf = Buffer.isBuffer(part) ? part : Buffer.from(String(part))
    const len = Buffer.alloc(8)
    len.writeBigUInt64BE(BigInt(buf.length))
    out.push(len, buf)
  }
  return Buffer.from(c.hash(Buffer.concat(out)))
}

export const hex = (buf) => Buffer.from(buf).toString('hex')
export const unhex = (str) => Buffer.from(str, 'hex')

const PREFIX = 'xs1_'

export function encodeInvite ({ group, key, seed }) {
  const body = Buffer.concat([unhex(group), unhex(key), seed])
  return PREFIX + Buffer.concat([body, hash('invite-check', body).subarray(0, 4)]).toString('base64url')
}

export function decodeInvite (code) {
  const text = String(code).trim()
  const buf = text.startsWith(PREFIX) ? Buffer.from(text.slice(PREFIX.length), 'base64url') : Buffer.alloc(0)
  if (buf.length !== 100 || !hash('invite-check', buf.subarray(0, 96)).subarray(0, 4).equals(buf.subarray(96))) {
    throw new Error('That invite code is not valid. Check that it was copied whole.')
  }
  return { group: hex(buf.subarray(0, 32)), key: hex(buf.subarray(32, 64)), seed: Buffer.from(buf.subarray(64, 96)) }
}
