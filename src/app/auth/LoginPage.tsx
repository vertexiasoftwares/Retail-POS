import { useState, type FormEvent } from 'react'
import { Icon } from '../../shared/ui/Icon'
import { RETAIL_POS_LOGO } from '../../shared/assets/logoDataUrl'
import { AuthSupportLinks } from './AuthSupportLinks'
import type { AuthSession } from '../../types/auth'

type LoginPageProps = {
  businessName?: string
  onSuccess: (session: AuthSession) => void
  onNavigateToRegister: () => void
  onNavigateToActivate: () => void
}

export function LoginPage({
  businessName,
  onSuccess,
  onNavigateToRegister,
  onNavigateToActivate,
}: LoginPageProps) {
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const displayBusinessName = businessName?.trim() || 'Vertexia Retail POS'

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    if (busy) return
    setError('')
    setBusy(true)

    try {
      if (!window.vertexia?.auth) {
        throw new Error('Desktop core is starting up. Please try again.')
      }
      const session = await window.vertexia.auth.login(username.trim(), password)
      onSuccess(session)
    } catch (err: any) {
      setError(err?.message || 'Invalid username or password. Please try again.')
    } finally {
      setBusy(false)
    }
  }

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
            <img src={RETAIL_POS_LOGO} alt={displayBusinessName} className="h-8 w-8 object-contain" />
          </div>
          <div>
            <span className="text-sm font-bold tracking-wide text-white block leading-tight">
              {displayBusinessName}
            </span>
            <span className="text-[11px] text-purple-200/80 font-medium">
              Vertexia Retail Suite
            </span>
          </div>
        </div>

        {/* Bottom-Centered Overlay CTA */}
        <div className="relative z-10 flex flex-col items-center text-center pb-4">
          <div className="mb-5 flex flex-wrap items-center justify-center gap-2 text-[11px] text-white/90 font-medium">
            <span className="px-3 py-1 rounded-full bg-white/10 backdrop-blur-sm border border-white/20">
              Multi-Counter LAN
            </span>
            <span className="px-3 py-1 rounded-full bg-white/10 backdrop-blur-sm border border-white/20">
              POS Billing
            </span>
            <span className="px-3 py-1 rounded-full bg-white/10 backdrop-blur-sm border border-white/20">
              Inventory &amp; Khata
            </span>
            <span className="px-3 py-1 rounded-full bg-emerald-500/20 backdrop-blur-sm border border-emerald-300/35 text-emerald-200">
              Offline Ready
            </span>
          </div>

          <p className="text-xs sm:text-sm text-purple-100/90 max-w-sm leading-relaxed mb-1">
            Fast barcode checkout, thermal receipts, stock &amp; supplier khata, cash shifts, and multi-counter LAN sync.
          </p>

          <AuthSupportLinks />

          <div className="flex flex-col items-center gap-1 pt-1">
            <span className="text-xs italic text-purple-200/80">
              Need to register a new store?
            </span>
            <button
              type="button"
              onClick={onNavigateToRegister}
              className="text-sm font-bold text-white underline underline-offset-4 hover:text-purple-200 transition cursor-pointer"
            >
              Register Store
            </button>
          </div>
        </div>
      </div>

      {/* Right Column - Crisp White Sign In Panel */}
      <div className="w-full h-full min-h-0 flex flex-col justify-center items-center overflow-y-auto p-6 sm:p-10 lg:p-14 bg-white">
        <div className="w-full max-w-[400px] mx-auto my-auto py-6">
          {/* Top Centered Brand Lockup */}
          <div className="flex flex-col items-center text-center mb-6">
            <div className="mb-2.5 flex h-12 w-12 items-center justify-center rounded-xl bg-purple-50 border border-purple-100 text-[#5E0CF3] overflow-hidden shadow-xs">
              <img src={RETAIL_POS_LOGO} alt={displayBusinessName} className="h-9 w-9 object-contain" />
            </div>
            <h2 className="text-2xl font-bold tracking-wide text-[#5E0CF3] uppercase">
              {displayBusinessName}
            </h2>
            <p className="mt-1 text-xs font-medium text-slate-400 tracking-wide">
              Sign in to manage your store billing &amp; inventory
            </p>
          </div>

          {error && (
            <div className="p-3.5 mb-5 rounded-lg bg-red-50 border border-red-200 text-red-700 text-xs flex items-center gap-2" role="alert">
              <span className="w-2 h-2 rounded-full bg-red-500 shrink-0" />
              <span className="font-medium leading-relaxed">{error}</span>
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-4">
            <fieldset disabled={busy} className="space-y-4">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                  Username
                </label>
                <div className="relative">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400">
                    <Icon name="user" size={16} />
                  </span>
                  <input
                    required
                    autoFocus
                    autoComplete="username"
                    value={username}
                    onChange={e => setUsername(e.target.value)}
                    placeholder="Enter your username"
                    className="w-full h-11 pl-10 pr-3 rounded-xl border border-slate-200 text-sm text-slate-900 focus:outline-none focus:border-[#5E0CF3] focus:ring-2 focus:ring-[#5E0CF3]/15"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                  Password
                </label>
                <div className="relative">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400">
                    <Icon name="lock" size={16} />
                  </span>
                  <input
                    required
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="current-password"
                    value={password}
                    onChange={e => setPassword(e.target.value)}
                    placeholder="Enter your password"
                    className="w-full h-11 pl-10 pr-10 rounded-xl border border-slate-200 text-sm text-slate-900 focus:outline-none focus:border-[#5E0CF3] focus:ring-2 focus:ring-[#5E0CF3]/15"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(p => !p)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 cursor-pointer"
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                  >
                    <Icon name={showPassword ? 'eyeOff' : 'eye'} size={16} />
                  </button>
                </div>
              </div>

              <button
                type="submit"
                disabled={busy}
                style={{ backgroundColor: '#5E0CF3', color: '#ffffff' }}
                className="w-full h-11 rounded-xl hover:opacity-95 font-bold text-sm shadow-sm transition flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60"
              >
                <Icon name="unlock" size={17} />
                <span>{busy ? 'Signing In…' : 'Sign In'}</span>
              </button>
            </fieldset>
          </form>

          <div className="mt-6 pt-5 border-t border-slate-100 flex items-center justify-between text-xs text-slate-500">
            <button
              type="button"
              onClick={onNavigateToActivate}
              className="inline-flex items-center gap-1.5 text-[#5E0CF3] font-semibold hover:underline cursor-pointer"
            >
              <Icon name="key" size={14} />
              <span>License Status</span>
            </button>
            <button
              type="button"
              onClick={onNavigateToRegister}
              className="inline-flex items-center gap-1.5 text-slate-600 font-semibold hover:underline cursor-pointer"
            >
              <Icon name="store" size={14} />
              <span>Register Store</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
