import { useCallback, useEffect, useState } from 'react'
import {
  ActivityIndicator,
  Text,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from 'react-native'
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller'
import { router } from 'expo-router'
import { useAuthStore, useAuthHydrated } from '../../lib/store/auth.store'
import { changePassword, getMe } from '../../lib/api/auth.api'
import {
  BG_CARD, BG_MAIN, CYAN, ERROR, MUTED,
  PasswordField, RequirementRow, REQUIREMENTS, StrengthBar, getStrength,
} from '../../components/auth/password-fields'


const ROLE_ROUTES: Record<string, string> = {
  admin: '/admin',
  driver: '/driver',
}

function getMobileRoute(role: string): string {
  return ROLE_ROUTES[role] ?? '/sign-in'
}


function SuccessView() {
  return (
    <View style={{
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      gap: 20,
      paddingHorizontal: 24,
    }}>
      <View style={{
        width: 80,
        height: 80,
        borderRadius: 40,
        backgroundColor: 'rgba(77,249,237,0.08)',
        borderWidth: 1,
        borderColor: 'rgba(77,249,237,0.25)',
        alignItems: 'center',
        justifyContent: 'center',
      }}>
        <Text style={{ fontSize: 32 }}>✓</Text>
      </View>

      <View style={{ alignItems: 'center', gap: 6 }}>
        <Text style={{
          color: '#fff',
          fontSize: 20,
          fontWeight: '800',
          letterSpacing: 3,
          textTransform: 'uppercase',
          textAlign: 'center',
        }}>
          Password Updated
        </Text>
        <Text style={{ color: MUTED, fontSize: 13, textAlign: 'center' }}>
          Redirecting to your dashboard…
        </Text>
      </View>

      <View style={{ flexDirection: 'row', gap: 6 }}>
        {[0, 1, 2].map(i => (
          <View key={i} style={{
            width: 6,
            height: 6,
            borderRadius: 3,
            backgroundColor: CYAN,
            opacity: 0.6 + i * 0.2,
          }} />
        ))}
      </View>
    </View>
  )
}

export default function ChangePasswordPage() {
  const authReady = useAuthHydrated()
  const user = useAuthStore(s => s.user)
  const setUser = useAuthStore(s => s.setUser)

  const [password, setPassword] = useState('')
  const [confirmPw, setConfirmPw] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [showConfirm, setShowConfirm] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [done, setDone] = useState(false)

  const { width, height } = useWindowDimensions()

  // Breakpoints
  const isSmall = width < 360   // tiny phones
  const isCompact = width < 420   // most phones
  const isTablet = width >= 600  // tablets / landscape

  const cardMaxWidth = isTablet ? 480 : '100%'
  const cardPadding = isSmall ? 12 : isCompact ? 14 : 18
  const contentHorizontal = isSmall ? 12 : isCompact ? 16 : isTablet ? 48 : 24
  const headerIconSize = isSmall ? 30 : isCompact ? 34 : 38
  const headerTitleSize = isSmall ? 14 : isCompact ? 16 : 18
  const bodyTextSize = isSmall ? 10 : 11
  const requirePadding = isSmall ? 10 : isCompact ? 12 : 14
  const buttonPadding = isSmall ? 11 : isCompact ? 13 : 15
  const cardGap = isSmall ? 12 : 14

  const reqColumns = isSmall ? 1 : 2

  const strength = getStrength(password)
  const allMet = strength === REQUIREMENTS.length
  const passwordsMatch = password === confirmPw && confirmPw.length > 0
  const canSubmit = allMet && passwordsMatch && !loading

  useEffect(() => {
    if (!authReady || done) return
    if (!user) { router.replace('/sign-in'); return }
    if (!user.must_change_password) {
      router.replace(getMobileRoute(user.role) as any)
    }
  }, [authReady, user, done])

  const handleSubmit = useCallback(async () => {
    if (!canSubmit) return
    setError(null)
    setLoading(true)
    try {
      await changePassword(password)
      const me = await getMe()
      setUser({ ...me, must_change_password: false })
      setDone(true)
      setTimeout(() => {
        router.replace(getMobileRoute(me.role) as any)
      }, 1800)
    } catch (err: any) {
      setError(
        err?.response?.data?.message ??
        err?.message ??
        'Failed to update password. Please try again.',
      )
    } finally {
      setLoading(false)
    }
  }, [canSubmit, password, setUser])

  if (!authReady || !user) {
    return (
      <View style={{ flex: 1, backgroundColor: BG_MAIN, alignItems: 'center', justifyContent: 'center' }}>
        <ActivityIndicator color={CYAN} />
      </View>
    )
  }

  if (done) {
    return (
      <View style={{ flex: 1, backgroundColor: BG_MAIN }}>
        <SuccessView />
      </View>
    )
  }

  const confirmBorder =
    confirmPw.length > 0
      ? passwordsMatch
        ? 'rgba(77,249,237,0.3)'
        : 'rgba(246,38,38,0.35)'
      : undefined

  return (
    <View style={{ flex: 1, backgroundColor: BG_MAIN }}>

      {/* Top cyan accent line */}
      <View style={{ height: 1, backgroundColor: CYAN, opacity: 0.35 }} />

      {/* A scroll view, not a fixed centred column: with the keyboard up (the
          first field auto-focuses) the column overflowed and the "Set Password
          & Continue" button sat under the keyboard with no way to reach it,
          worst on small and edge-to-edge Android phones. Same pattern as the
          reset-password screen. */}
      <KeyboardAwareScrollView
        style={{ flex: 1 }}
        bottomOffset={120}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{
          flexGrow: 1,
          justifyContent: 'center',
          alignItems: 'center',
          paddingHorizontal: contentHorizontal,
          paddingTop: Math.max(16, height * 0.04),
          paddingBottom: 32,
        }}
      >

          {/* ── Header ── */}
          <View style={{
            width: '100%',
            maxWidth: cardMaxWidth,
            marginBottom: isSmall ? 16 : 20,
          }}>
            <Text style={{
              fontSize: 9,
              letterSpacing: 3.5,
              textTransform: 'uppercase',
              color: 'rgba(255,255,255,0.2)',
              marginBottom: 12,
            }}>
              Security Setup
            </Text>

            <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 12 }}>
              <View style={{
                width: headerIconSize,
                height: headerIconSize,
                borderRadius: headerIconSize / 3,
                backgroundColor: 'rgba(77,249,237,0.1)',
                borderWidth: 1,
                borderColor: 'rgba(77,249,237,0.2)',
                alignItems: 'center',
                justifyContent: 'center',
                marginTop: 2,
              }}>
                <Text style={{ fontSize: isSmall ? 13 : 15 }}>🔒</Text>
              </View>

              <View style={{ flex: 1, gap: 3 }}>
                <Text style={{
                  color: '#fff',
                  fontSize: headerTitleSize,
                  fontWeight: '800',
                  letterSpacing: 2,
                  textTransform: 'uppercase',
                  lineHeight: headerTitleSize + 6,
                }}>
                  {/* A new account sets its first password; after an IT reset it is a new one. */}
                  {user.must_change_reason === 'it_reset' ? 'Set a New\nPassword' : 'Set\nPassword'}
                </Text>
                <Text style={{
                  color: 'rgba(255,255,255,0.35)',
                  fontSize: bodyTextSize,
                  lineHeight: 16,
                  letterSpacing: 0.2,
                }}>
                  {/* Says why: an IT Administrator reset, or a new account's first sign-in. */}
                  {user.must_change_reason === 'it_reset' ? (
                    'Your password was reset by the IT Administrator. Set your own password to continue.'
                  ) : (
                    <>
                      Welcome,{' '}
                      <Text style={{ color: 'rgba(77,249,237,0.75)' }}>
                        {user.first_name ?? user.email}
                      </Text>
                      .{' '}Set your own password to continue.
                    </>
                  )}
                </Text>
              </View>
            </View>
          </View>

          {/* ── Card ── */}
          <View style={{
            backgroundColor: BG_CARD,
            borderRadius: 16,
            borderWidth: 1,
            borderColor: 'rgba(255,255,255,0.07)',
            padding: cardPadding,
            gap: cardGap,
            width: '100%',
            maxWidth: cardMaxWidth,
            shadowColor: '#000',
            shadowOffset: { width: 0, height: 12 },
            shadowOpacity: 0.5,
            shadowRadius: 24,
            elevation: 12,
          }}>

            {/* New password */}
            <View style={{ gap: 4 }}>
              <PasswordField
                label="New Password"
                value={password}
                onChange={v => { setPassword(v); setError(null) }}
                placeholder="Create a strong password"
                showPassword={showPassword}
                onToggleShow={() => setShowPassword(v => !v)}
                autoFocus
              />
              {password.length > 0 && <StrengthBar strength={strength} />}
            </View>

            {/* Confirm password */}
            <View style={{ gap: 4 }}>
              <PasswordField
                label="Confirm Password"
                value={confirmPw}
                onChange={v => { setConfirmPw(v); setError(null) }}
                placeholder="Repeat your password"
                showPassword={showConfirm}
                onToggleShow={() => setShowConfirm(v => !v)}
                borderColor={confirmBorder}
              />
              {confirmPw.length > 0 && !passwordsMatch && (
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 2 }}>
                  <View style={{ width: 4, height: 4, borderRadius: 2, backgroundColor: ERROR }} />
                  <Text style={{ color: 'rgba(246,38,38,0.8)', fontSize: 10, letterSpacing: 0.2 }}>
                    Passwords do not match
                  </Text>
                </View>
              )}
            </View>

            {/* Requirements */}
            <View style={{
              backgroundColor: 'rgba(255,255,255,0.03)',
              borderWidth: 1,
              borderColor: 'rgba(255,255,255,0.07)',
              borderRadius: 12,
              padding: requirePadding,
              gap: 3,
            }}>
              <Text style={{
                fontSize: 9,
                letterSpacing: 2.5,
                textTransform: 'uppercase',
                color: 'rgba(255,255,255,0.25)',
                marginBottom: 4,
              }}>
                Requirements
              </Text>

              {reqColumns === 1 ? (
                <View style={{ gap: 1 }}>
                  {REQUIREMENTS.map((req, i) => (
                    <RequirementRow key={i} label={req.label} met={req.test(password)} />
                  ))}
                </View>
              ) : (
                <View style={{ flexDirection: 'row', gap: 8 }}>
                  <View style={{ flex: 1, gap: 1, minWidth: 0 }}>
                    {REQUIREMENTS.slice(0, 3).map((req, i) => (
                      <RequirementRow key={i} label={req.label} met={req.test(password)} />
                    ))}
                  </View>
                  <View style={{ flex: 1, gap: 1, minWidth: 0 }}>
                    {REQUIREMENTS.slice(3).map((req, i) => (
                      <RequirementRow key={i} label={req.label} met={req.test(password)} />
                    ))}
                  </View>
                </View>
              )}
            </View>

            {/* Error */}
            {error && (
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                <View style={{ width: 4, height: 4, borderRadius: 2, backgroundColor: ERROR }} />
                <Text style={{ color: 'rgba(246,38,38,0.85)', fontSize: 11, flex: 1 }}>
                  {error}
                </Text>
              </View>
            )}

            {/* Submit. A TouchableOpacity with a plain style object, NOT a
                Pressable with style={({ pressed }) => ...}: NativeWind v4 wraps
                Pressable and drops a function style, so the button's background
                never rendered and drivers saw no button at all (only faint dark
                text). The disabled look is a visible grey button too. */}
            <TouchableOpacity
              onPress={handleSubmit}
              disabled={!canSubmit}
              activeOpacity={0.8}
              accessibilityRole="button"
              accessibilityState={{ disabled: !canSubmit, busy: loading }}
              style={{
                backgroundColor: canSubmit ? '#ffffff' : '#2a2a2a',
                borderWidth: 1,
                borderColor: canSubmit ? '#ffffff' : '#4a4a4a',
                borderRadius: 12,
                paddingVertical: buttonPadding,
                alignItems: 'center',
              }}
            >
              {loading ? (
                <ActivityIndicator color="#0a0a0a" size="small" />
              ) : (
                <Text style={{
                  color: canSubmit ? '#0a0a0a' : 'rgba(255,255,255,0.6)',
                  fontSize: 11,
                  fontWeight: '700',
                  letterSpacing: 2.5,
                  textTransform: 'uppercase',
                }}>
                  Set Password & Continue
                </Text>
              )}
            </TouchableOpacity>
          </View>

          {/* Footer */}
          <Text style={{
            textAlign: 'center',
            color: 'rgba(255,255,255,0.2)',
            fontSize: 10,
            letterSpacing: 1.5,
            marginTop: 14,
          }}>
            You will only need to do this once.
          </Text>
      </KeyboardAwareScrollView>
    </View>
  )
}