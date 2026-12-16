import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const currentDir = path.dirname(fileURLToPath(import.meta.url))
const distScript = path.join(currentDir, 'windowsRawPrinter.ps1')
const fallbackScript = path.join(currentDir, '..', '..', 'electron', 'windowsRawPrinter.ps1')
const scriptPath = existsSync(distScript) ? distScript : fallbackScript

export type LogoBitmap = {
  data: Buffer
  width: number
  height: number
}

const encodeAsciiLine = (line: string): Buffer => {
  const bytes: number[] = []
  for (const ch of line) {
    const code = ch.charCodeAt(0)
    bytes.push(code >= 0x20 && code <= 0x7e ? code : 0x3f)
  }
  return Buffer.from(bytes)
}

const wrapLine = (line: string, columns: number): Buffer[] => {
  if (line.length === 0) return [Buffer.alloc(0)]
  const wrapped: Buffer[] = []
  let start = 0
  while (start < line.length) {
    wrapped.push(encodeAsciiLine(line.slice(start, start + columns)))
    start += columns
  }
  return wrapped
}

export const fitLogoBitmap = (bitmap: LogoBitmap, paperSize: '58mm' | '80mm' = '58mm'): LogoBitmap => {
  const { data, width, height } = bitmap || {}
  if (!Buffer.isBuffer(data) || !Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || data.length < width * height * 4) {
    throw new Error('Receipt logo bitmap must contain BGRA pixel data and valid dimensions')
  }

  const maxWidth = (paperSize === '80mm' ? 42 : 32) * 12
  const maxHeight = 260
  const scale = Math.min(maxWidth / width, maxHeight / height)
  const fittedWidth = Math.max(1, Math.floor(width * scale))
  const fittedHeight = Math.max(1, Math.floor(height * scale))
  if (fittedWidth === width && fittedHeight === height) return bitmap

  const fittedData = Buffer.alloc(fittedWidth * fittedHeight * 4)
  for (let y = 0; y < fittedHeight; y += 1) {
    const sourceY = Math.min(height - 1, Math.floor((y * height) / fittedHeight))
    for (let x = 0; x < fittedWidth; x += 1) {
      const sourceX = Math.min(width - 1, Math.floor((x * width) / fittedWidth))
      const sourceOffset = (sourceY * width + sourceX) * 4
      const targetOffset = (y * fittedWidth + x) * 4
      data.copy(fittedData, targetOffset, sourceOffset, sourceOffset + 4)
    }
  }

  return { data: fittedData, width: fittedWidth, height: fittedHeight }
}

const buildRasterImageCommand = (bitmap: LogoBitmap, paperSize: '58mm' | '80mm') => {
  const fitted = fitLogoBitmap(bitmap, paperSize)
  const widthBytes = Math.ceil(fitted.width / 8)
  const raster = Buffer.alloc(widthBytes * fitted.height)

  for (let y = 0; y < fitted.height; y += 1) {
    for (let x = 0; x < fitted.width; x += 1) {
      const pixelOffset = (y * fitted.width + x) * 4
      const blue = fitted.data[pixelOffset]
      const green = fitted.data[pixelOffset + 1]
      const red = fitted.data[pixelOffset + 2]
      const alpha = fitted.data[pixelOffset + 3]
      const white = 255 - alpha
      const luminance = (
        Math.min(255, red + white) * 299 +
        Math.min(255, green + white) * 587 +
        Math.min(255, blue + white) * 114
      ) / 1000

      if (luminance < 180) {
        raster[y * widthBytes + Math.floor(x / 8)] |= 1 << (7 - (x % 8))
      }
    }
  }

  const header = Buffer.from([
    0x1d, 0x76, 0x30, 0x00,
    widthBytes & 0xff, (widthBytes >> 8) & 0xff,
    fitted.height & 0xff, (fitted.height >> 8) & 0xff,
  ])
  return Buffer.concat([header, raster])
}

export const buildEscPosReceipt = (
  content: string,
  paperSize: '58mm' | '80mm' = '58mm',
  logoBitmap: LogoBitmap | null = null,
) => {
  const text = String(content ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => line.replace(/\t/g, '    ').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ''))
  const columns = paperSize === '80mm' ? 42 : 32
  const separators = text.reduce<number[]>((indexes, line, index) => {
    if (line.trim() === '-'.repeat(columns)) indexes.push(index)
    return indexes
  }, [])
  const itemEnd = separators[1] ?? text.length
  const summaryStart = separators[2] ?? text.length
  const chunks: Buffer[] = [
    Buffer.from([0x1b, 0x40]),
    Buffer.from([0x1c, 0x2e, 0x1b, 0x74, 0x00]),
    Buffer.from([0x1b, 0x61, 0x00]),
  ]

  if (logoBitmap) {
    chunks.push(
      Buffer.from([0x1b, 0x61, 0x01]),
      buildRasterImageCommand(logoBitmap, paperSize),
      Buffer.from([0x1b, 0x61, 0x00, 0x0d, 0x0a]),
    )
  }

  let activeAlignment = 0
  for (let index = 0; index < text.length; index += 1) {
    const inItemSection = index > itemEnd && index < summaryStart
    const isItemDetails = /^\s*-?\d+(?:\.\d+)?\s+x\s+Rs\s+/i.test(text[index])
    const alignment = index <= itemEnd || index >= summaryStart || (inItemSection && !isItemDetails) ? 1 : 0
    if (alignment !== activeAlignment) {
      chunks.push(Buffer.from([0x1b, 0x61, alignment]))
      activeAlignment = alignment
    }

    const line = alignment === 1 ? text[index].trim() : text[index]
    for (const segment of wrapLine(line, columns)) {
      chunks.push(segment, Buffer.from([0x0d, 0x0a]))
    }
  }

  chunks.push(Buffer.from([0x1b, 0x64, 0x08]), Buffer.from([0x1d, 0x56, 0x01]))
  return Buffer.concat(chunks)
}

export const printRaw = (printerName: string, data: Buffer): Promise<string> => {
  if (process.platform !== 'win32') {
    return Promise.reject(new Error('RAW printer testing is supported on Windows only'))
  }
  if (typeof printerName !== 'string' || !printerName.trim()) {
    return Promise.reject(new Error('Printer name is required'))
  }
  if (!Buffer.isBuffer(data) || data.length === 0) {
    return Promise.reject(new Error('RAW printer data must be a non-empty Buffer'))
  }

  return new Promise((resolve, reject) => {
    const child = spawn(
      'powershell.exe',
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        scriptPath,
        '-PrinterName',
        printerName,
      ],
      {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    )

    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('close', exitCode => {
      if (exitCode === 0) {
        resolve(stdout.trim())
        return
      }
      reject(new Error((stderr || stdout || `PowerShell exited with code ${exitCode}`).trim()))
    })
    child.stdin.on('error', reject)
    child.stdin.end(data.toString('base64'), 'ascii')
  })
}

export const printRawReceipt = (
  printerName: string,
  content: string,
  paperSize: '58mm' | '80mm' = '58mm',
  logoBitmap: LogoBitmap | null = null,
) => printRaw(printerName, buildEscPosReceipt(content, paperSize, logoBitmap))

export const printRawTestReceipt = (printerName: string) =>
  printRawReceipt(
    printerName,
    'TEST RECEIPT\n\nLine 1\nLine 2\nLine 3\n1234567890',
    '80mm',
  )
