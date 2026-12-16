import { useState, type FormEvent } from 'react'
import { Icon } from '../../shared/ui/Icon'
import { RETAIL_POS_LOGO } from '../../shared/assets/logoDataUrl'
import { AuthSupportLinks } from './AuthSupportLinks'
import {
  createLocalId,
  getRegistrationIdentity,
  registerRetailBusiness,
  storeRegistration,
  type CloudRegistrationInput,
} from '../../services/cloudLicensing'

type RegisterPageProps = {
  onSuccess: () => void
  onNavigateToLogin?: () => void
  onNavigateToActivate: () => void
}

export function RegisterPage({ onSuccess, onNavigateToLogin, onNavigateToActivate }: RegisterPageProps) {
  const identity = getRegistrationIdentity()
  const [freshBusinessId] = useState(() => createLocalId('biz_retail'))
  const [formData, setFormData] = useState({
    businessId: freshBusinessId,
    existingRegistrationId: '',
    businessName: '',
    ownerName: '',
    phone: '',
    email: '',
    city: 'Karachi',
    businessType: 'Retail Mart / POS',
    username: '',
    password: '',
    confirmPassword: '',
  })
  const [showPassword, setShowPassword] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const handleChange = (field: string, value: string) => {
    setFormData(prev => ({ ...prev, [field]: value }))
  }

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    if (busy) return
    setError('')

    if (formData.password !== formData.confirmPassword) {
      setError('Passwords do not match.')
      return
    }

    if (formData.password.length < 4) {
      setError('Password should be at least 4 characters long.')
      return
    }

    setBusy(true)

    try {
      const finalBusinessId = formData.existingRegistrationId.trim() || formData.businessId || freshBusinessId
      const regInput: CloudRegistrationInput = {
        businessId: finalBusinessId,
        businessName: formData.businessName.trim(),
        ownerName: formData.ownerName.trim(),
        phone: formData.phone.trim(),
        email: formData.email.trim(),
        city: formData.city.trim(),
        businessType: formData.businessType.trim() || 'Retail Mart / POS',
      }

      if (window.vertexia?.auth) {
        try {
          await window.vertexia.auth.setup({
            businessName: formData.businessName.trim(),
            branchName: 'Main Branch',
            city: formData.city.trim() || 'Karachi',
            ownerName: formData.ownerName.trim(),
            username: formData.username.trim(),
            password: formData.password,
            resetForNewBusiness: !formData.existingRegistrationId.trim(),
          } as any)
          // Never auto-enter the POS after registration before license activation
          await window.vertexia.auth.logout().catch(() => {})
        } catch (setupErr: any) {
          console.error('Local setup error:', setupErr)
          setError(setupErr?.message || 'Failed to initialize local store credentials.')
          setBusy(false)
          return
        }
      }

      localStorage.setItem(
        'vertexiaRegistrationIdentity',
        JSON.stringify({
          businessId: finalBusinessId,
          installationId: identity.installationId,
          deviceIdentifier: identity.deviceIdentifier,
        })
      )
      localStorage.removeItem('vertexia_cloud_license')

      try {
        await registerRetailBusiness(regInput)
      } catch (cloudErr: any) {
        console.warn('Online cloud registration notice:', cloudErr?.message || cloudErr)
      }
      storeRegistration(regInput)

      onSuccess()
    } catch (err: any) {
      setError(err?.message || 'Registration failed. Please check details and retry.')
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
            <img src={RETAIL_POS_LOGO} alt="Vertexia Retail POS" className="h-8 w-8 object-contain" />
          </div>
          <div>
            <h1 className="text-sm font-bold tracking-wide text-white leading-tight">
              Vertexia Retail POS
            </h1>
            <p className="text-[11px] text-purple-200/80 font-medium">
              Store Setup &amp; Onboarding
            </p>
          </div>
        </div>

        {/* Center-Bottom Hero Summary & Actions */}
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
            Set up your retail store profile, owner login, fast thermal billing &amp; inventory in one unified POS suite.
          </p>

          <AuthSupportLinks />

          <div className="flex flex-col items-center gap-1 pt-1">
            <span className="text-xs italic text-purple-200/80">
              Already have a registered store?
            </span>
            <button
              type="button"
              onClick={onNavigateToLogin || onNavigateToActivate}
              className="text-sm font-bold text-white underline underline-offset-4 hover:text-purple-200 transition cursor-pointer"
            >
              Sign In
            </button>
          </div>
        </div>
      </div>

      {/* Right Column - Crisp White Compact Form Panel (Zero Scroll) */}
      <div className="w-full h-full min-h-0 flex flex-col justify-center items-center overflow-y-auto px-5 py-3 sm:px-8 lg:px-10 bg-white">
        <div className="w-full max-w-xl mx-auto">
          {/* Top Centered Brand Lockup */}
          <div className="flex flex-col items-center text-center mb-3.5">
            <div className="mb-1.5 flex h-10 w-10 items-center justify-center rounded-xl bg-purple-50 border border-purple-100 shadow-xs">
              <img src={RETAIL_POS_LOGO} alt="Vertexia Retail POS" className="h-7 w-7 object-contain" />
            </div>
            <p className="text-[10px] font-bold uppercase tracking-[0.18em] text-slate-400">
              Step 1 of 3 &middot; Store Setup
            </p>
            <h2 className="text-xl font-bold tracking-wide text-[#5E0CF3] uppercase mt-0.5">
              Register Your Store
            </h2>
            <p className="mt-0.5 text-xs text-slate-500 max-w-md">
              Enter your store details and owner credentials to generate your official Registration ID for licensing.
            </p>
          </div>

          {error && (
            <div className="mb-2.5 p-2.5 rounded-lg bg-red-50 border border-red-200 text-red-700 text-xs font-medium flex items-center gap-2" role="alert">
              <Icon name="warning" size={15} className="shrink-0" />
              <span>{error}</span>
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-2.5">
            <fieldset disabled={busy} className="space-y-2.5">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div>
                  <label className="block text-[11px] font-semibold text-slate-700 mb-0.5">Store / Mart Name *</label>
                  <input
                    required
                    value={formData.businessName}
                    onChange={e => handleChange('businessName', e.target.value)}
                    placeholder="e.g. Al-Noor Super Mart"
                    className="w-full h-9 px-3 rounded-lg border border-slate-200 text-xs text-slate-900 focus:outline-none focus:border-[#5E0CF3] focus:ring-2 focus:ring-[#5E0CF3]/15"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-slate-700 mb-0.5">Owner Full Name *</label>
                  <input
                    required
                    value={formData.ownerName}
                    onChange={e => handleChange('ownerName', e.target.value)}
                    placeholder="e.g. Tariq Mahmood"
                    className="w-full h-9 px-3 rounded-lg border border-slate-200 text-xs text-slate-900 focus:outline-none focus:border-[#5E0CF3] focus:ring-2 focus:ring-[#5E0CF3]/15"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-slate-700 mb-0.5">Phone / WhatsApp *</label>
                  <input
                    required
                    value={formData.phone}
                    onChange={e => handleChange('phone', e.target.value)}
                    placeholder="e.g. 0300-1234567"
                    className="w-full h-9 px-3 rounded-lg border border-slate-200 text-xs text-slate-900 focus:outline-none focus:border-[#5E0CF3] focus:ring-2 focus:ring-[#5E0CF3]/15"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-slate-700 mb-0.5">City *</label>
                  <input
                    required
                    value={formData.city}
                    onChange={e => handleChange('city', e.target.value)}
                    placeholder="e.g. Karachi"
                    className="w-full h-9 px-3 rounded-lg border border-slate-200 text-xs text-slate-900 focus:outline-none focus:border-[#5E0CF3] focus:ring-2 focus:ring-[#5E0CF3]/15"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-slate-700 mb-0.5">Email (Optional)</label>
                  <input
                    type="email"
                    value={formData.email}
                    onChange={e => handleChange('email', e.target.value)}
                    placeholder="owner@store.com"
                    className="w-full h-9 px-3 rounded-lg border border-slate-200 text-xs text-slate-900 focus:outline-none focus:border-[#5E0CF3] focus:ring-2 focus:ring-[#5E0CF3]/15"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-slate-700 mb-0.5">Store Category</label>
                  <input
                    value={formData.businessType}
                    onChange={e => handleChange('businessType', e.target.value)}
                    placeholder="Retail Mart / POS"
                    className="w-full h-9 px-3 rounded-lg border border-slate-200 text-xs text-slate-900 focus:outline-none focus:border-[#5E0CF3] focus:ring-2 focus:ring-[#5E0CF3]/15"
                  />
                </div>
              </div>

              <div className="pt-1.5 border-t border-slate-100">
                <p className="text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1.5">
                  Owner Login Credentials
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-700 mb-0.5">Username *</label>
                    <input
                      required
                      minLength={3}
                      maxLength={64}
                      value={formData.username}
                      onChange={e => handleChange('username', e.target.value)}
                      placeholder="e.g. admin"
                      className="w-full h-9 px-3 rounded-lg border border-slate-200 text-xs text-slate-900 focus:outline-none focus:border-[#5E0CF3] focus:ring-2 focus:ring-[#5E0CF3]/15"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-700 mb-0.5">Password *</label>
                    <div className="relative">
                      <input
                        required
                        type={showPassword ? 'text' : 'password'}
                        minLength={4}
                        maxLength={128}
                        value={formData.password}
                        onChange={e => handleChange('password', e.target.value)}
                        placeholder="Min 4 chars"
                        className="w-full h-9 px-3 pr-8 rounded-lg border border-slate-200 text-xs text-slate-900 focus:outline-none focus:border-[#5E0CF3] focus:ring-2 focus:ring-[#5E0CF3]/15"
                      />
                      <button
                        type="button"
                        onClick={() => setShowPassword(p => !p)}
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 cursor-pointer"
                        aria-label={showPassword ? 'Hide password' : 'Show password'}
                      >
                        <Icon name={showPassword ? 'eyeOff' : 'eye'} size={15} />
                      </button>
                    </div>
                  </div>
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-700 mb-0.5">Confirm Password *</label>
                    <input
                      required
                      type={showPassword ? 'text' : 'password'}
                      minLength={4}
                      maxLength={128}
                      value={formData.confirmPassword}
                      onChange={e => handleChange('confirmPassword', e.target.value)}
                      placeholder="Repeat password"
                      className="w-full h-9 px-3 rounded-lg border border-slate-200 text-xs text-slate-900 focus:outline-none focus:border-[#5E0CF3] focus:ring-2 focus:ring-[#5E0CF3]/15"
                    />
                  </div>
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-slate-700 mb-0.5">
                  Existing Registration ID (Optional — only if transferring license)
                </label>
                <input
                  value={formData.existingRegistrationId}
                  onChange={e => handleChange('existingRegistrationId', e.target.value)}
                  placeholder="Leave blank to generate a new Registration ID"
                  className="w-full h-9 px-3 rounded-lg border border-slate-200 text-xs font-mono text-slate-700 focus:outline-none focus:border-[#5E0CF3] focus:ring-2 focus:ring-[#5E0CF3]/15"
                />
              </div>

              <button
                type="submit"
                disabled={busy}
                style={{ backgroundColor: '#5E0CF3', color: '#ffffff' }}
                className="w-full h-10 rounded-xl hover:opacity-95 font-bold text-sm shadow-sm transition flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60"
              >
                <Icon name="shieldCheck" size={17} />
                <span>{busy ? 'Registering Store…' : 'Register Store & Continue to Activation'}</span>
              </button>

              <div className="flex items-center justify-between pt-0.5 text-xs text-slate-500">
                <button
                  type="button"
                  onClick={onNavigateToActivate}
                  className="text-[#5E0CF3] font-semibold hover:underline cursor-pointer"
                >
                  Already registered? Activate License &rarr;
                </button>
                <button
                  type="button"
                  onClick={onNavigateToLogin || onNavigateToActivate}
                  className="text-slate-600 font-semibold hover:underline cursor-pointer"
                >
                  Sign In &rarr;
                </button>
              </div>
            </fieldset>
          </form>
        </div>
      </div>
    </div>
  )
}
