import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useAuth } from './hooks/useAuth'
import { goToLogin, consumeReturnPath } from './lib/viewPath'
import LoginPage from './pages/LoginPage'
import DashboardPage from './pages/DashboardPage'
import TermsGate from './components/TermsGate'

export default function App() {
  const { session, profile, companyName, loading, signOut } = useAuth()
  const { t } = useTranslation()
  const [stuck, setStuck] = useState(false)

  // Signed out (on arrival or after signing out): park where we were and show
  // /login in the address bar. Gated on !loading — doing this while the session
  // is still resolving would flash /login into the URL on every refresh. An
  // effect is right HERE (unlike the consume below) because nothing about the
  // login screen reads the path, and it is idempotent under StrictMode.
  useEffect(() => {
    if (!loading && (!session || !profile)) goToLogin()
  }, [loading, session, profile])

  useEffect(() => {
    if (!loading) {
      setStuck(false)
      return
    }
    const t = setTimeout(() => setStuck(true), 8000)
    return () => clearTimeout(t)
  }, [loading])

  if (loading) return (
    <div style={{
      minHeight: '100vh', background: 'var(--c-bg)',
      display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
      fontFamily: "'Inter', system-ui, sans-serif", color: 'var(--c-text-2)', fontSize: 16, gap: 14,
    }}>
      <div>{t('common.loading')}</div>
      {stuck && (
        <>
          <div style={{ color: 'var(--c-text-2)', fontSize: 13 }}>{t('app.takingLonger')}</div>
          <button
            onClick={() => window.location.reload()}
            style={{
              background: 'var(--c-brand-fill)', color: 'var(--c-on-brand)', border: 'none', borderRadius: 8,
              padding: '8px 18px', fontSize: 13, fontWeight: 600, cursor: 'pointer',
            }}
          >
            {t('common.reload')}
          </button>
        </>
      )}
    </div>
  )

  if (!session || !profile) return <LoginPage />

  if (profile.role !== 'admin' && profile.role !== 'dispatcher') return (
    <div style={{
      minHeight: '100vh', background: 'var(--c-bg)',
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      fontFamily: 'system-ui, sans-serif',
    }}>
      <div style={{
        background: 'var(--c-surface)', borderRadius: 16, padding: '40px 36px',
        textAlign: 'center', border: '1px solid var(--c-border)',
      }}>
        <div style={{ fontSize: 32, fontWeight: 700, color: 'var(--c-text)', marginBottom: 8 }}>{companyName ?? 'M&G C&J'}</div>
        <div style={{ color: 'var(--c-red)', marginBottom: 16 }}>{t('app.accessDenied')}</div>
        <button
          style={{ background: 'transparent', color: 'var(--c-text-2)', border: 'none', cursor: 'pointer' }}
          onClick={() => signOut()}
        >
          {t('common.signOut')}
        </button>
      </div>
    </div>
  )

  if (!profile.is_active) return (
    <div style={{
      minHeight: '100vh', background: 'var(--c-bg)',
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      fontFamily: 'system-ui, sans-serif',
    }}>
      <div style={{
        background: 'var(--c-surface)', borderRadius: 16, padding: '40px 36px',
        textAlign: 'center', border: '1px solid var(--c-border)', maxWidth: 360,
      }}>
        <div style={{ fontSize: 32, fontWeight: 700, color: 'var(--c-text)', marginBottom: 8 }}>{companyName ?? 'M&G C&J'}</div>
        <div style={{ color: 'var(--c-red)', marginBottom: 4 }}>{t('app.deactivated')}</div>
        <div style={{ color: 'var(--c-text-2)', fontSize: 13, marginBottom: 16 }}>{t('app.deactivatedHelp')}</div>
        <button
          style={{ background: 'transparent', color: 'var(--c-text-2)', border: 'none', cursor: 'pointer' }}
          onClick={() => signOut()}
        >
          {t('common.signOut')}
        </button>
      </div>
    </div>
  )

  // Restore the path we parked at goToLogin() before DashboardPage renders.
  // Deliberately below the access-denied and deactivated branches: both of
  // those run with a session present, and rewriting the URL to a dashboard
  // section for someone who can't open one would be a lie in the address bar.
  // Deliberately in render, not an effect — see consumeReturnPath's comment.
  consumeReturnPath()

  return (
    <TermsGate accountId={profile.id} onSignOut={() => signOut()}>
      <DashboardPage
        profile={profile}
        companyName={companyName}
        onSignOut={() => signOut()}
      />
    </TermsGate>
  )
}
