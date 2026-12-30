import { randomBytes } from 'node:crypto'
// Everything that came from another person passes through here before an agent or a disk sees it.

// Control characters, bidi overrides, invisible characters and Unicode "tags" (used to hide instructions in text).
const INVISIBLE = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B\u200E\u200F\u2028-\u202E\u2060-\u206F\uFEFF\uFFF9-\uFFFB\u{E0000}-\u{E0FFF}]/gu

export function cleanText (value, max = 16000) {
  return String(value ?? '').toWellFormed().replace(/\r\n?/g, '\n').replace(INVISIBLE, '').normalize('NFC').slice(0, max).toWellFormed()
}

export function cleanLine (value, max = 80) {
  return cleanText(value, max * 4).replace(/[\s<>`]+/g, ' ').trim().slice(0, max).toWellFormed()
}

const RESERVED = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)/i

export function cleanFilename (value) {
  let name = cleanText(value, 1000).split(/[\\/]/).pop()
    .replace(/[<>:"|?*\n\t]/g, '_').replace(/^[.\s]+/, '').slice(0, 150).toWellFormed().replace(/[.\s]+$/, '')
  if (!name) name = 'file'
  return RESERVED.test(name) ? '_' + name : name
}

const SECRET_TEXT = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY( BLOCK)?-----/, 'a private key'],
  [/\bsk-(ant-|proj-)?[A-Za-z0-9_-]{24,}/, 'an API key'],
  [/\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/, 'a GitHub token'],
  [/\b(AKIA|ASIA)[0-9A-Z]{16}\b/, 'an AWS key'],
  [/\bAIza[0-9A-Za-z_-]{35}/, 'a Google API key'],
  [/\bxox[abprs]-[A-Za-z0-9-]{20,}/, 'a Slack token'],
  [/\bxs1_[A-Za-z0-9_-]{100,}/, 'a group invite code']
]
const SECRET_FILE = /^(\.env(\..+)?|\.npmrc|\.netrc|\.pypirc|\.git-credentials|id_(rsa|dsa|ecdsa|ed25519)|credentials(\.json)?|auth\.json|identity\.json|.+\.(pem|key|pfx|p12|ppk|kdbx))$/i
const SAFE_ENV = /^\.env\.(example|sample|template)$/i

export function findSecret (text) {
  for (const [re, label] of SECRET_TEXT) if (re.test(text)) return label
  return null
}

export function isSecretFile (name) {
  return SECRET_FILE.test(name) && !SAFE_ENV.test(name)
}

// Marks text from other people for an agent. The tag is random each time, so a message can't contain the closing tag and
// pretend to be outside it.
export function wrap (result) {
  const tag = `peer-data-${randomBytes(6).toString('hex')}`
  return `<${tag}>\n${JSON.stringify(result, null, 1)}\n</${tag}>`
}
