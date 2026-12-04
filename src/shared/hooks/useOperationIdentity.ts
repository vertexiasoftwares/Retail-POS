import { useAuth } from '../../app/auth/useAuth'
import { useRef } from 'react'

function generateUuid(): string {
  if (typeof crypto !== 'undefined') {
    if (typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID()
    }
    if (typeof crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(16)
      crypto.getRandomValues(bytes)
      bytes[6] = (bytes[6] & 0x0f) | 0x40
      bytes[8] = (bytes[8] & 0x3f) | 0x80
      const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
    }
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, ch => {
    const r = (Math.random() * 16) | 0
    const v = ch === 'x' ? r : (r & 0x3) | 0x8
    return v.toString(16)
  })
}

// Retries keep the ID; changed input or successful checkout starts a new one.
export function useOperationIdentity(scope: string) {
  const { session } = useAuth()
  const storageKey = `vertexia.pending-operation.${session!.userId}.${session!.branchId}.${scope}`
  const pending = useRef<{ fingerprint: string; id: string } | null>(null)
  return {
    idFor: (request: unknown) => {
      const fingerprint = JSON.stringify(request)
      if (!pending.current) {
        const saved = window.localStorage.getItem(storageKey)
        if (saved) {
          try {
            const previous = JSON.parse(saved) as { fingerprint?:unknown;id?:unknown }
            if (typeof previous.fingerprint === 'string' && typeof previous.id === 'string') pending.current = { fingerprint:previous.fingerprint,id:previous.id }
          } catch { /* Corrupt retry metadata is replaced before submitting. */ }
        }
      }
      if (pending.current?.fingerprint !== fingerprint) pending.current = { fingerprint, id: generateUuid() }
      // This stores retry metadata only; financial records remain in SQLite.
      window.localStorage.setItem(storageKey, JSON.stringify(pending.current))
      return pending.current.id
    },
    reset: () => { pending.current = null; window.localStorage.removeItem(storageKey) },
  }
}
