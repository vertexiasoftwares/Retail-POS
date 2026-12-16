import { useEffect, useState, type FormEvent } from 'react'
import { Icon } from '../../shared/ui/Icon'
import { RETAIL_POS_LOGO } from '../../shared/assets/logoDataUrl'
import { AuthSupportLinks } from './AuthSupportLinks'
import {
  activateRetailLicense,
  fetchCloudLicenseStatus,
  refreshRetailLicense,
  getRegistrationIdentity,
  getStoredRegistration,
  getRegistrationSyncError,
  registerRetailBusiness,
  type CloudLicenseStatusOutput,
} from '../../services/cloudLicensing'

type LicenseActivationProps = {
  onSuccess: () => void
  onNavigateToLogin?: () => void
  onNavigateToRegister: () => void
}

export function LicenseActivation({ onSuccess, onNavigateToLogin, onNavigateToRegister }: LicenseActivationProps) {
  const [license, setLicense] = useState<CloudLicenseStatusOutput | null>(null)
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(getRegistrationSyncError)
  const [successMsg, setSuccessMsg] = useState('')
  const [copied, setCopied] = useState(false)

  const identity = getRegistrationIdentity()
  const registration = license?.registration || getStoredRegistration()
  const displayBizId = license?.businessId || registration?.businessId || identity.businessId

  useEffect(() => {
    let active = true
    void fetchCloudLicenseStatus().then(res => {
      if (active) setLicense(res)
    })
    const handleLicenseChange = () => {
      void fetchCloudLicenseStatus().then(res => {
        if (active) setLicense(res)
      })
    }
    window.addEventListener('vertexia:license-changed', handleLicenseChange)
    return () => {
      active = false
      window.removeEventListener('vertexia:license-changed', handleLicenseChange)
    }
  }, [])

  const handleKeyChange = (val: string) => {
    const raw = val.trim().toUpperCase()
    if (raw.startsWith('MK-')) {
      setKey(raw)
      return
    }
    let body = raw
    if (body.startsWith('VR-')) {
      body = body.slice(3)
    } else if (body.startsWith('VR')) {
      body = body.slice(2)
    }
    const hex = body.replace(/[^A-F0-9]/g, '').slice(0, 32)
    const chunks = hex.match(/.{1,8}/g) || []
    const formatted = chunks.length ? `VR-${chunks.join('-')}` : hex ? `VR-${hex}` : ''
    setKey(formatted)
  }

  const copyRegistrationId = async () => {
    try {
      await navigator.clipboard.writeText(displayBizId)
      setCopied(true)
      setTimeout(() => setCopied(false), 2500)
    } catch {
      setError('Select and copy your Registration ID manually.')
    }
  }

  const handleActivate = async (event: FormEvent) => {
    event.preventDefault()
    if (busy || !key.trim()) return
    setBusy(true)
    setError('')
    setSuccessMsg('')

    try {
      const res = await activateRetailLicense(key.trim(), displayBizId)
      setLicense(res)
      if (res.accessAllowed) {
        setSuccessMsg('License activated successfully! Redirecting to Sign In...')
        setTimeout(() => {
          onSuccess()
        }, 900)
      } else {
        setError(res.message || 'Key accepted, but license is not yet active.')
      }
    } catch (err: any) {
      setError(err?.message || 'Activation failed. Please verify your VR-... key and internet connection.')
    } finally {
      setBusy(false)
    }
  }

  const handleVerifyOnline = async () => {
    if (busy) return
    setBusy(true)
    setError('')
    setSuccessMsg('')
    try {
      const res = await refreshRetailLicense()
      setLicense(res)
      if (res.accessAllowed) {
        setSuccessMsg('License verified online! Redirecting to Sign In...')
        setTimeout(() => {
          onSuccess()
        }, 900)
      } else {
        setError(res.message || 'A valid Retail POS license key is required.')
      }
    } catch (err: any) {
      setError(err?.message || 'Verification failed. Check your internet connection.')
    } finally {
      setBusy(false)
    }
  }

  const handleSendRegistration = async () => {
    if (busy || !registration) return
    setBusy(true)
    setError('')
    setSuccessMsg('')
    try {
      await registerRetailBusiness(registration)
      setLicense(await fetchCloudLicenseStatus())
      setSuccessMsg('Registration sent to the company. Refresh the Retail POS clients list in the company portal to generate your key.')
    } catch (err: any) {
      setError(getRegistrationSyncError() || err?.message || 'Registration could not be sent. Please retry.')
    } finally {
      setBusy(false)
    }
  }

  const isSuspended = license?.status === 'SUSPENDED'
  const isExpired = license?.status === 'EXPIRED'

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 min-h-[var(--app-viewport-height,100vh)] w-full bg-white font-sans text-slate-900 overflow-hidden">
      {/* Left Column - Full-Bleed Retail Hero with Purple Duotone Overlay */}
      <div
        className="relative hidden lg:flex flex-col justify-between overflow-hidden p-10 text-white select-none"
        style={{ background: '#14052b' }}
      >
        <img
          src="./auth-retail-hero.jpg"
          alt="Modern Retail POS Terminal"
          className="absolute inset-0 h-full w-full object-cover object-center scale-[1.02]"
        />
        <div
          className="absolute inset-0 pointer-events-none"
          style={{
            background:
              'linear-gradient(180deg, rgba(94, 12, 243, 0.56) 0%, rgba(68, 12, 168, 0.72) 48%, rgba(12, 10, 32, 0.94) 100%)',
            mixBlendMode: 'multiply',
          }}
        />
        <div
          className="absolute inset-0 pointer-events-none"
          style={{
            background:
              'linear-gradient(180deg, rgba(124, 58, 237, 0.25) 0%, rgba(15, 10, 36, 0.28) 55%, rgba(12, 10, 32, 0.92) 100%)',
          }}
        />

        {/* Top Brand Mark */}
        <div className="relative z-10 flex items-center gap-3">
          <div
            style={{ backgroundColor: '#ffffff' }}
            className="flex h-10 w-10 items-center justify-center rounded-lg overflow-hidden shadow-md border border-white/40"
          >
            <img src={RETAIL_POS_LOGO} alt="Vertexia Retail POS" className="h-8 w-8 object-contain" />
          </div>
          <div>
            <h1 className="text-sm font-bold tracking-wide text-white leading-tight">
              Vertexia Retail POS
            </h1>
            <p className="text-[11px] text-purple-200/80 font-medium">
              License Key &amp; System Activation
            </p>
          </div>
        </div>

        {/* Center-Bottom Hero Summary */}
        <div className="relative z-10 flex flex-col items-center text-center pb-4">
          <div className="mb-5 flex flex-wrap items-center justify-center gap-2 text-[11px] text-white/90 font-medium">
            <span className="px-3 py-1 rounded-full bg-white/10 backdrop-blur-sm border border-white/20">
              Official License
            </span>
            <span className="px-3 py-1 rounded-full bg-white/10 backdrop-blur-sm border border-white/20">
              Store Security
            </span>
            <span className="px-3 py-1 rounded-full bg-white/10 backdrop-blur-sm border border-white/20">
              Instant Activation
            </span>
            <span className="px-3 py-1 rounded-full bg-emerald-500/20 backdrop-blur-sm border border-emerald-300/35 text-emerald-200">
              Offline Valid
            </span>
          </div>

          <p className="text-xs sm:text-sm text-purple-100/90 max-w-sm leading-relaxed mb-1">
            Activate your official Vertexia Retail POS license key to unlock store billing, inventory &amp; multi-counter LAN access.
          </p>

          <AuthSupportLinks />

          {onNavigateToLogin ? (
            <div className="flex flex-col items-center gap-1 pt-1">
              <span className="text-xs italic text-purple-200/80">
                Already have your store credentials?
              </span>
              <button
                type="button"
                onClick={onNavigateToLogin}
                className="text-sm font-bold text-white underline underline-offset-4 hover:text-purple-200 transition cursor-pointer"
              >
                Sign In to Retail POS
              </button>
            </div>
          ) : (
            <div className="flex flex-col items-center gap-1 pt-1">
              <span className="text-xs italic text-purple-200/80">
                Need to register a different store?
              </span>
              <button
                type="button"
                onClick={onNavigateToRegister}
                className="text-sm font-bold text-white underline underline-offset-4 hover:text-purple-200 transition cursor-pointer"
              >
                Register Store
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Right Column - Crisp White Activation Panel */}
      <div className="w-full h-full min-h-0 flex flex-col justify-center items-center overflow-y-auto p-6 sm:p-10 lg:p-12 bg-white">
        <div className="w-full max-w-[440px] mx-auto my-auto py-4">
          <div className="flex flex-col items-center text-center mb-6">
            <div className="mb-2.5 flex h-12 w-12 items-center justify-center rounded-xl bg-purple-50 border border-purple-100 text-[#5E0CF3] shadow-xs">
              <Icon name="key" size={24} />
            </div>
            <p className="text-[11px] font-bold uppercase tracking-[0.18em] text-slate-400">
              Step 2 of 3 &middot; License Verification
            </p>
            <h2 className="text-2xl font-bold tracking-wide text-[#5E0CF3] uppercase mt-1">
              {isExpired ? 'Renew Store License' : isSuspended ? 'License Suspended' : 'Activate Retail POS'}
            </h2>
            <p className="mt-1 text-xs sm:text-sm text-slate-500">
              Generate your <code className="font-mono font-semibold text-slate-700">VR-...</code> key from the company portal using your Registration ID below, then paste it here.
            </p>
          </div>

          {/* Store & Registration ID Card */}
          <div className="mb-5 p-3.5 rounded-xl bg-slate-50 border border-slate-200 space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="text-slate-500 font-medium">Registered Store</span>
              <span className="font-bold text-slate-800">{registration?.businessName || 'Retail Store'}</span>
            </div>
            <div className="flex items-center justify-between gap-2 pt-1.5 border-t border-slate-200/70">
              <div className="min-w-0">
                <span className="block text-[10px] uppercase tracking-wider font-bold text-slate-400">
                  Registration ID
                </span>
                <code className="block text-xs font-mono font-bold text-[#5E0CF3] truncate">
                  {displayBizId}
                </code>
              </div>
              <button
                type="button"
                onClick={() => void copyRegistrationId()}
                className="shrink-0 inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-purple-200 bg-purple-50 text-[#5E0CF3] text-xs font-semibold hover:bg-purple-100 transition cursor-pointer"
              >
                <Icon name={copied ? 'check' : 'copy'} size={13} />
                <span>{copied ? 'Copied' : 'Copy ID'}</span>
              </button>
            </div>
          </div>

          {registration && !license?.accessAllowed && (
            <div className="mb-4 text-xs text-slate-500">
              <p className="mb-2">Store missing from the company portal? Send its registration again using the same Registration ID.</p>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleSendRegistration()}
                className="w-full rounded-lg border border-purple-200 bg-purple-50 px-3 py-2 font-semibold text-[#5E0CF3] disabled:opacity-50 cursor-pointer"
              >
                {busy ? 'Please wait…' : 'Send Registration to Company'}
              </button>
            </div>
          )}

          {error && (
            <div className="mb-4 p-3 rounded-lg bg-red-50 border border-red-200 text-red-700 text-xs font-medium flex items-center gap-2" role="alert">
              <Icon name="warning" size={16} className="shrink-0" />
              <span>{error}</span>
            </div>
          )}

          {successMsg && (
            <div className="mb-4 p-3 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-700 text-xs font-semibold flex items-center gap-2" role="status">
              <Icon name="check" size={16} className="shrink-0" />
              <span>{successMsg}</span>
            </div>
          )}

          <form onSubmit={handleActivate} className="space-y-4">
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                Retail POS License Key *
              </label>
              <input
                required
                value={key}
                onChange={e => handleKeyChange(e.target.value)}
                placeholder="VR-XXXXXXXX-XXXXXXXX-XXXXXXXX-XXXXXXXX"
                className="w-full h-11 px-3.5 rounded-xl border border-slate-200 font-mono text-sm font-semibold tracking-wider text-slate-900 uppercase focus:outline-none focus:border-[#5E0CF3] focus:ring-2 focus:ring-[#5E0CF3]/15"
              />
            </div>

            <button
              type="submit"
              disabled={busy || !key.trim()}
              style={{ backgroundColor: '#5E0CF3', color: '#ffffff' }}
              className="w-full h-11 rounded-xl hover:opacity-95 font-bold text-sm shadow-sm transition flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60"
            >
              <Icon name="key" size={17} />
              <span>{busy ? 'Activating License…' : 'Activate License'}</span>
            </button>

            <div className="grid grid-cols-3 gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleVerifyOnline()}
                className="h-10 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Icon name="refresh" size={14} />
                <span>Check Online</span>
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={onNavigateToRegister}
                className="h-10 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Icon name="store" size={14} />
                <span>Register</span>
              </button>
              {onNavigateToLogin && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={onNavigateToLogin}
                  className="h-10 rounded-xl border border-purple-200 bg-purple-50 hover:bg-purple-100 text-[#5E0CF3] text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <Icon name="unlock" size={14} />
                  <span>Sign In</span>
                </button>
              )}
            </div>
          </form>

          {onNavigateToLogin && license?.accessAllowed && (
            <button
              type="button"
              onClick={onNavigateToLogin}
              style={{ backgroundColor: '#059669', color: '#ffffff' }}
              className="mt-5 w-full h-10 rounded-xl hover:opacity-95 font-bold text-xs flex items-center justify-center gap-2 cursor-pointer"
            >
              <Icon name="check" size={15} />
              <span>License Active — Continue to Sign In &rarr;</span>
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
