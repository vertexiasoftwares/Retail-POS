import { generateKeyPairSync, randomUUID, sign, verify, createPublicKey } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

function parseArgs(argv) {
  const opts = {}
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i]
    if (!k.startsWith('--')) continue
    const val = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true'
    opts[k.slice(2)] = val
  }
  return opts
}

function main() {
  const [command, ...rest] = process.argv.slice(2)
  const opts = parseArgs(rest)

  if (command === 'keygen') {
    const outPriv = opts.out || 'bootstrap-signing.private.pem'
    const kid = opts.kid || `k-${new Date().toISOString().slice(0, 7)}`
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    mkdirSync(dirname(outPriv), { recursive: true })
    writeFileSync(outPriv, privPem, { mode: 0o600, flag: 'wx', flush: true })
    console.log(`Private key written securely to: ${outPriv}`)
    console.log('\nSet this JSON in Vercel env var VERTEXIA_BOOTSTRAP_PUBLIC_KEYS:')
    console.log(JSON.stringify({ [kid]: pubPem }))
    return
  }

  if (command === 'issue') {
    const required = ['key', 'kid', 'shop-uuid', 'installation-id', 'license-id', 'fingerprint', 'owner']
    for (const reqKey of required) {
      if (!opts[reqKey]) {
        throw new Error(`Missing required flag --${reqKey}`)
      }
    }
    const privPem = readFileSync(opts.key, 'utf8')
    const ttlMinutes = Math.max(1, Math.min(1440, Number(opts['ttl-minutes'] || 15)))
    const now = Date.now()
    const payload = {
      version: 1,
      kind: 'bootstrap_auth',
      iss: 'vertexia-licensing',
      aud: 'vertexia-cloud-bootstrap',
      kid: String(opts.kid).trim(),
      jti: randomUUID(),
      licenseId: String(opts['license-id']).trim(),
      shopUuid: String(opts['shop-uuid']).trim().toLowerCase(),
      installationId: String(opts['installation-id']).trim(),
      devicePubKeyFingerprint: String(opts.fingerprint).trim().toLowerCase(),
      ownerUsername: String(opts.owner).trim().toLowerCase(),
      issuedAt: now,
      expiresAt: now + ttlMinutes * 60_000,
    }
    const payloadB64u = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
    const sigB64u = sign(null, Buffer.from(payloadB64u, 'utf8'), privPem).toString('base64url')
    console.log(`${payloadB64u}.${sigB64u}`)
    return
  }

  if (command === 'verify') {
    if (!opts.token || !opts.pub) {
      throw new Error('Usage: node scripts/issue-bootstrap-token.mjs verify --token <tok> --pub <publicKeyPem>')
    }
    const [payloadB64u, sigB64u] = String(opts.token).trim().split('.')
    if (!payloadB64u || !sigB64u) throw new Error('Malformed token')
    const pubPem = readFileSync(opts.pub, 'utf8')
    const ok = verify(null, Buffer.from(payloadB64u, 'utf8'), createPublicKey(pubPem), Buffer.from(sigB64u, 'base64url'))
    console.log(JSON.stringify({ valid: ok, payload: JSON.parse(Buffer.from(payloadB64u, 'base64url').toString('utf8')) }, null, 2))
    if (!ok) process.exit(1)
    return
  }

  console.log('Usage:')
  console.log('  node scripts/issue-bootstrap-token.mjs keygen --out <private.pem> --kid <k-2026-12>')
  console.log('  node scripts/issue-bootstrap-token.mjs issue --key <private.pem> --kid <kid> --shop-uuid <uuid> --installation-id <id> --license-id <id> --fingerprint <sha256> --owner <username> [--ttl-minutes 15]')
  console.log('  node scripts/issue-bootstrap-token.mjs verify --token <token> --pub <public.pem>')
  process.exit(1)
}

main()
