import { writeFile } from 'node:fs/promises'
import os from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { CloudLicenseClient } from './cloudClient.mjs'

async function main() {
  const action = process.argv[2] || ''
  const outputPath = process.argv[3] || ''

  const writeResult = async (payload: Record<string, unknown>) => {
    const json = JSON.stringify(payload, null, 2)
    if (outputPath) {
      await writeFile(outputPath, json, 'utf8')
    } else {
      console.log(json)
    }
  }

  try {
    const appData = process.env.APPDATA || join(os.homedir(), 'AppData', 'Roaming')
    const licensingDir = join(appData, 'vertexia-retail-pos', 'licensing')
    const client = new CloudLicenseClient(licensingDir)

    if (action === 'check') {
      const status = client.inspect()
      await writeResult({ ok: status.accessAllowed, status })
      process.exit(0)
    }

    if (action === 'activate') {
      const key = (process.argv[4] || '').trim()
      const existingReg = client.getRegistration()
      const businessId = existingReg?.businessId || `biz_${randomBytes(6).toString('hex')}`
      const businessName = (process.argv[5] || '').trim() || existingReg?.businessName || 'My Retail Store'
      const ownerName = (process.argv[6] || '').trim() || existingReg?.ownerName || 'Owner'
      const phone = (process.argv[7] || '').trim() || existingReg?.phone || ''
      const city = (process.argv[8] || '').trim() || existingReg?.city || 'Pakistan'

      client.saveRegistration({
        businessId,
        businessName,
        ownerName,
        phone,
        city,
        businessType: existingReg?.businessType || 'Retail Mart / POS',
      })

      const status = await client.activate(key, businessId)
      await writeResult({ ok: status.accessAllowed, status })
      process.exit(status.accessAllowed ? 0 : 1)
    }

    await writeResult({ ok: false, error: `Unknown licensing action: ${action}` })
    process.exit(1)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    await writeResult({ ok: false, error: message })
    process.exit(1)
  }
}

void main()
