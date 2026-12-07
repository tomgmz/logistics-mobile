import axios, {
  AxiosInstance,
  AxiosError,
  InternalAxiosRequestConfig,
} from 'axios'
import * as SecureStore from 'expo-secure-store'
import { Platform } from 'react-native'
import { jwtDecode } from 'jwt-decode'
import { cachedFetch } from '../query/useApiQuery'
import { qk } from '../query/keys'

function getApiUrl(): string {
  const url = process.env.EXPO_PUBLIC_API_URL
  if (!url) throw new Error('EXPO_PUBLIC_API_URL is not set in your environment.')
  return url
}

const KEYS = {
  ACCESS_TOKEN:  'access_token',
  REFRESH_TOKEN: 'refresh_token',
} as const

const webStorage = {
  getItemAsync:    (key: string) => Promise.resolve(localStorage.getItem(key)),
  setItemAsync:    (key: string, value: string) => { localStorage.setItem(key, value); return Promise.resolve() },
  deleteItemAsync: (key: string) => { localStorage.removeItem(key); return Promise.resolve() },
}

const storage = Platform.OS === 'web'
  ? webStorage
  : {
      getItemAsync:    SecureStore.getItemAsync.bind(SecureStore),
      setItemAsync:    SecureStore.setItemAsync.bind(SecureStore),
      deleteItemAsync: SecureStore.deleteItemAsync.bind(SecureStore),
    }

export const TokenStore = {
  getAccess:    () => storage.getItemAsync(KEYS.ACCESS_TOKEN),
  getRefresh:   () => storage.getItemAsync(KEYS.REFRESH_TOKEN),
  setAccess:    (t: string) => storage.setItemAsync(KEYS.ACCESS_TOKEN, t),
  setRefresh:   (t: string) => storage.setItemAsync(KEYS.REFRESH_TOKEN, t),
  clearAccess:  () => storage.deleteItemAsync(KEYS.ACCESS_TOKEN),
  clearRefresh: () => storage.deleteItemAsync(KEYS.REFRESH_TOKEN),
  clearAll:     async () => {
    await storage.deleteItemAsync(KEYS.ACCESS_TOKEN)
    await storage.deleteItemAsync(KEYS.REFRESH_TOKEN)

    // Losing the session must also stop the background location task. This is
    // the one place all three ways out converge — sign out, sign out
    // everywhere, and a refresh failure in the interceptors — so putting it
    // here is what makes it impossible to leave a signed-out driver's phone
    // reporting its position.
    //
    // Imported dynamically because locationTracking imports this module for
    // `api`; a static import would close the cycle at load time.
    try {
      const { stopTracking } = await import('../locationTracking')
      await stopTracking()
    } catch { /* nothing to stop, or the module never loaded */ }
  },
}

const api: AxiosInstance = axios.create({
  baseURL: getApiUrl(),
  headers: { 'Content-Type': 'application/json' },
  timeout: 15_000,
})

interface JwtPayload { exp: number }

function isTokenExpiredOrExpiringSoon(token: string): boolean {
  try {
    const { exp } = jwtDecode<JwtPayload>(token)
    return exp * 1000 < Date.now() + 10_000
  } catch {
    return true
  }
}

let isRefreshing = false

type QueueEntry = {
  resolve: (token: string) => void
  reject:  (e: unknown) => void
}
let failedQueue: QueueEntry[] = []

function processQueue(error: unknown, token: string | null = null) {
  failedQueue.forEach(e => (error ? e.reject(error) : e.resolve(token!)))
  failedQueue = []
}

/** Why the server ended the session, when it says so (shown to the driver). */
export interface SessionEndReason { code: string; message: string }

let _onSessionExpired: ((reason?: SessionEndReason) => void) | null = null
export function setSessionExpiredHandler(fn: (reason?: SessionEndReason) => void) {
  _onSessionExpired = fn
}

/** The server's code + message on a refused refresh, for the codes worth explaining. */
const EXPLAINED_CODES = ['NO_ACTIVE_ASSIGNMENT', 'ACCOUNT_INACTIVE', 'SESSION_REPLACED', 'SESSION_REUSED']
function sessionEndReason(err: unknown): SessionEndReason | undefined {
  if (!axios.isAxiosError(err)) return undefined
  const body = err.response?.data as { code?: string; message?: string } | undefined
  return body?.code && EXPLAINED_CODES.includes(body.code) && body.message
    ? { code: body.code, message: body.message }
    : undefined
}

/**
 * True when a refresh failed because the session is really over: the API
 * answered 401, or there is no refresh token to try. Anything else (no signal,
 * the API waking up, a 5xx) is temporary: the driver stays signed in and the
 * next request tries again. Drivers lose signal on the road all the time.
 */
function isSessionDead(err: unknown): boolean {
  if ((err as { noRefreshToken?: boolean } | null)?.noRefreshToken) return true
  return axios.isAxiosError(err) && err.response?.status === 401
}

async function doRefresh(): Promise<string> {
  const refreshToken = await TokenStore.getRefresh()
  if (!refreshToken) throw Object.assign(new Error('No refresh token stored.'), { noRefreshToken: true })

  // rotate: this build keeps the new refresh token the server hands back
  // (refresh-token rotation, 2026-11-14); the one just sent stops working. If
  // the reply is lost on weak signal, resending the old one within 60 s gets the
  // same new token back, so a retry never signs the driver out.
  const { data } = await axios.post<{
    status: string
    data: { accessToken: string; refreshToken?: string }
  }>(
    `${getApiUrl()}/auth/refresh`,
    { refreshToken, rotate: true },
    { headers: { 'Content-Type': 'application/json' } }
  )

  const newToken = data?.data?.accessToken
  if (!newToken) throw new Error('Refresh response missing accessToken.')

  // The refresh token first: it is the one that can't be got back if the app
  // stops between the two writes.
  if (data.data.refreshToken) await TokenStore.setRefresh(data.data.refreshToken)
  await TokenStore.setAccess(newToken)
  return newToken
}

/**
 * The access token, refreshed first if it is about to expire, for requests
 * that can't go through `api` (2026-11-08: stored-file images, which the API
 * only serves to the account the link was issued to). Shares the refresh
 * queue with the interceptors, so a burst of images triggers one refresh.
 * Null when signed out or the refresh failed.
 */
export async function getFreshAccessToken(): Promise<string | null> {
  const token = await TokenStore.getAccess()
  if (!token || !isTokenExpiredOrExpiringSoon(token)) return token
  if (isRefreshing) {
    return new Promise<string>((resolve, reject) => { failedQueue.push({ resolve, reject }) })
      .catch(() => null)
  }
  isRefreshing = true
  try {
    const fresh = await doRefresh()
    processQueue(null, fresh)
    return fresh
  } catch (e) {
    processQueue(e)
    if (isSessionDead(e)) {
      await TokenStore.clearAll()
      _onSessionExpired?.()
    }
    return null
  } finally {
    isRefreshing = false
  }
}

api.interceptors.request.use(async (config: InternalAxiosRequestConfig) => {
  // The phone's clock at the moment this goes out. The server compares it with
  // its own to learn how far off this phone is right now, and corrects the
  // times the phone recorded earlier (a tap queued offline, a pause, a photo)
  // by the same amount — see backend lib/device-clock.
  config.headers['X-Device-Time'] = new Date().toISOString()

  const url = config.url ?? ''
  const isExcluded =
    url.includes('/auth/refresh')     ||
    url.includes('/auth/verify-otp')  ||
    url.includes('/auth/request-otp') ||
    url.includes('/auth/status')      ||
    url.includes('/auth/login')       ||
    url.includes('/auth/logout')      ||
    // Reset is for people who cannot sign in. Attaching a stale token here, or
    // worse triggering a refresh that fails and wipes the session, would break
    // the one flow that has to work without one.
    url.includes('/auth/reset-password') ||
    url.includes('/auth/forgot-password') ||
    // Passkey enrolment and sign-in are how a driver gets a session in the first
    // place. Attaching a stale token — or triggering a refresh that fails and
    // clears the store mid-ceremony — would break the flow it is meant to start.
    url.includes('/auth/passkey/enroll') ||
    url.includes('/auth/passkey/authenticate')

  if (isExcluded) return config

  let token = await TokenStore.getAccess()

  if (token && isTokenExpiredOrExpiringSoon(token)) {
    if (!isRefreshing) {
      isRefreshing = true
      try {
        token = await doRefresh()
        processQueue(null, token)
      } catch (e) {
        processQueue(e)
        if (isSessionDead(e)) {
          await TokenStore.clearAll()
          _onSessionExpired?.()
        }
        throw e
      } finally {
        isRefreshing = false
      }
    } else {
      token = await new Promise<string>((resolve, reject) => {
        failedQueue.push({ resolve, reject })
      })
    }
  }

  if (token) config.headers['Authorization'] = `Bearer ${token}`
  return config
})

api.interceptors.response.use(
  res => res,
  async (error: AxiosError) => {
    const original = error.config as InternalAxiosRequestConfig & { _retry?: boolean }

    const url = original?.url ?? ''
    const isExcluded =
      url.includes('/auth/refresh')     ||
      url.includes('/auth/verify-otp')  ||
      url.includes('/auth/request-otp') ||
      url.includes('/auth/status')      ||
      url.includes('/auth/login')       ||
      url.includes('/auth/logout')      ||
      url.includes('/auth/passkey/enroll') ||
      url.includes('/auth/passkey/authenticate')

    if (error.response?.status === 401 && !original?._retry && !isExcluded) {
      if (isRefreshing) {
        return new Promise<string>((resolve, reject) => {
          failedQueue.push({ resolve, reject })
        })
          .then(token => {
            original.headers['Authorization'] = `Bearer ${token}`
            return api(original)
          })
          .catch(e => Promise.reject(e))
      }

      original._retry = true
      isRefreshing    = true

      try {
        const newToken = await doRefresh()
        original.headers['Authorization'] = `Bearer ${newToken}`
        processQueue(null, newToken)
        return api(original)
      } catch (refreshError) {
        processQueue(refreshError)
        if (!isSessionDead(refreshError)) return Promise.reject(error)
        await TokenStore.clearAll()
        _onSessionExpired?.(sessionEndReason(refreshError))
        return Promise.reject(refreshError)
      } finally {
        isRefreshing = false
        failedQueue  = []
      }
    }

    return Promise.reject(error)
  }
)

function getDeviceInfo(): string {
  return `React Native — ${Platform.OS} ${Platform.Version}`
}

export interface AuthStatusResponse {
  locked:        boolean
  permanent?:    boolean
  locked_until?: string
  /** Seconds left on a temporary lock, counted on the server (count down from this, not locked_until). */
  locked_seconds?: number
  // No role since 2026-11-19 (security review F-03).
}

export interface AuthUser {
  user_id:    string
  email:      string
  username:   string
  first_name: string | null
  last_name:  string | null
  role:                  string
  status:                string
  must_change_password?: boolean
  /** Why the password change is forced: null = a new account, 'it_reset' = the IT Administrator reset it. */
  must_change_reason?:   'it_reset' | null

  drivers?: {
    driver_id:        string
    license_number:   string
    license_expiry:   string
    status:           string
    /** A vendor's driver (crewed per booking, not in the company pool). */
    is_external?:     boolean
  } | null

  clients?: {
    client_id:       string
    company_name:    string | null
    billing_address: string | null
  } | null
}

export interface AuthResponse {
  accessToken:      string
  refreshToken:     string
  accessExpiresAt:  string
  refreshExpiresAt: string
  user:             AuthUser
}

/** Sign-in email step: does this address have an account? Archived (deleted) ones don't. */
export async function checkEmailRegistered(email: string): Promise<boolean> {
  const { data } = await api.post<{ status: string; data: { registered: boolean } }>(
    '/auth/check-email',
    { email }
  )
  return data.data.registered
}

export async function getAuthStatus(email: string): Promise<AuthStatusResponse> {
  const { data } = await api.post<{ status: string; data: AuthStatusResponse }>(
    '/auth/status',
    { email }
  )
  return data.data
}

export async function requestOtp(email: string): Promise<void> {
  await api.post('/auth/request-otp', { email })
}

export async function verifyOtp(email: string, code: string): Promise<AuthResponse> {
  const { data } = await api.post<{ status: string; data: AuthResponse }>(
    '/auth/verify-otp',
    {
      email,
      code,
      device_info: getDeviceInfo(),
      platform:    'mobile',
    }
  )

  const auth = data.data
  if (!auth?.accessToken || !auth?.refreshToken) {
    throw new Error('verify-otp response is missing token fields.')
  }

  await TokenStore.setAccess(auth.accessToken)
  await TokenStore.setRefresh(auth.refreshToken)
  return auth
}

export async function loginWithPassword(email: string, password: string): Promise<AuthResponse> {
  const { data } = await api.post<{ status: string; data: AuthResponse }>(
    '/auth/login',
    {
      email,
      password,
      device_info: getDeviceInfo(),
      platform:    'mobile',
    }
  )

  const auth = data.data
  if (!auth?.accessToken || !auth?.refreshToken) {
    throw new Error('login response is missing token fields.')
  }

  await TokenStore.setAccess(auth.accessToken)
  await TokenStore.setRefresh(auth.refreshToken)
  return auth
}

export async function changePassword(password: string): Promise<void> {
  await api.post('/auth/change-password', { password })
}

/**
 * Ask an administrator to send a password reset link.
 *
 * Drivers sign in only on this app, so for them this is the only way back from a
 * lockout. The API answers identically whether or not the address has an account,
 * so the UI must not read anything into a success.
 *
 * The reset itself happens on the web page the emailed link points at — there is
 * no in-app reset screen, by design: the token belongs in the email, not here.
 */
export async function requestPasswordReset(email: string): Promise<void> {
  await api.post('/auth/forgot-password', { email })
}

/** The account's own details for the Profile screen (GET /auth/profile, same as the web Profile page). */
export interface Profile {
  user_id:       string
  email:         string
  phone:         string | null
  role:          string
  status:        string
  first_name:    string | null
  middle_name:   string | null
  last_name:     string | null
  suffix:        string | null
  created_at:    string
  last_login_at: string | null
}

export async function getProfile(): Promise<Profile> {
  return cachedFetch(qk.profile(), async () => {
    const { data } = await api.get<{ status: string; data: Profile }>('/auth/profile')
    return data.data
  })
}

let _getMePromise: Promise<AuthUser> | null = null

export async function getMe(): Promise<AuthUser> {
  if (_getMePromise) return _getMePromise
  _getMePromise = api
    .get<{ status: string; data: AuthUser }>('/auth/me')
    .then(({ data }) => data.data)
    .finally(() => { _getMePromise = null })
  return _getMePromise
}

export interface ResetTokenCheck {
  valid:       boolean
  /** Masked, e.g. "j•••@gmail.com" — enough to recognise, not to harvest. */
  email?:      string
  expires_at?: string
}

/**
 * Check an emailed reset token before showing the form.
 *
 * Asked first so a link that has expired or already been spent says so, rather
 * than letting someone compose a password and lose it to an error on submit.
 * Same two endpoints the web page uses; no session is involved either way.
 */
export async function verifyResetToken(token: string): Promise<ResetTokenCheck> {
  const { data } = await api.post<{ status: string; data: ResetTokenCheck }>(
    '/auth/reset-password/verify',
    { token },
  )
  return data.data
}

/** Spend the token and set the new password. */
export async function completePasswordReset(token: string, password: string): Promise<void> {
  await api.post('/auth/reset-password', { token, password })
}

export async function logout(): Promise<void> {
  try {
    await api.post('/auth/logout')
  } finally {
    await TokenStore.clearAll()
  }
}

export async function logoutAll(): Promise<void> {
  try {
    await api.post('/auth/logout-all')
  } finally {
    await TokenStore.clearAll()
  }
}

// ---------------------------------------------------------------------------
// Passkeys — an optional way in for every driver (company and vendor).

export interface EnrollmentInvitePreview {
  valid:        boolean
  firstName?:   string | null
  emailMasked?: string
  expiresAt?:   string
}

/**
 * Check the emailed setup link before showing the driver a button.
 *
 * Always resolves — the server answers `{ valid: false }` rather than erroring,
 * so an expired link produces a clear screen instead of a crash.
 */
export async function verifyEnrollmentInvite(token: string): Promise<EnrollmentInvitePreview> {
  const { data } = await api.post<{ status: string; data: EnrollmentInvitePreview }>(
    '/auth/passkey/enroll/verify-invite',
    { token },
  )
  return data.data
}

export async function passkeyEnrollOptions(token: string): Promise<any> {
  const { data } = await api.post<{ status: string; data: any }>(
    '/auth/passkey/enroll/options',
    { token },
  )
  return data.data
}

/**
 * Hand the created credential back for verification.
 *
 * Returns a full session: the driver has just proved a single-use emailed token
 * and a user-verified registration, so they are signed in on the spot rather
 * than bounced to the login screen.
 */
export async function passkeyEnrollVerify(
  token:      string,
  credential: any,
  label?:     string,
): Promise<AuthResponse> {
  const { data } = await api.post<{ status: string; data: AuthResponse }>(
    '/auth/passkey/enroll/verify',
    { token, credential, device_label: label, device_info: getDeviceInfo() },
  )

  const auth = data.data
  if (!auth?.accessToken || !auth?.refreshToken) {
    throw new Error('passkey setup response is missing token fields.')
  }

  await TokenStore.setAccess(auth.accessToken)
  await TokenStore.setRefresh(auth.refreshToken)
  return auth
}

/** No arguments, deliberately: a discoverable-credential sign-in sends no email. */
export async function passkeyAuthOptions(): Promise<any> {
  const { data } = await api.post<{ status: string; data: any }>(
    '/auth/passkey/authenticate/options',
    {},
  )
  return data.data
}

export async function passkeyAuthVerify(credential: any): Promise<AuthResponse> {
  const { data } = await api.post<{ status: string; data: AuthResponse }>(
    '/auth/passkey/authenticate/verify',
    { credential, device_info: getDeviceInfo() },
  )

  const auth = data.data
  if (!auth?.accessToken || !auth?.refreshToken) {
    throw new Error('passkey sign-in response is missing token fields.')
  }

  await TokenStore.setAccess(auth.accessToken)
  await TokenStore.setRefresh(auth.refreshToken)
  return auth
}

// ---------------------------------------------------------------------------
// Signed-in passkey setup — for 8338's own drivers, who already have a session.
//
// These carry the Bearer token like any other signed-in call; '/auth/passkey/register'
// is deliberately NOT in the interceptor's exclusion list above.

export interface MyPasskey {
  credential_pk: string
  device_label:  string | null
  backed_up:     boolean
  last_used_at:  string | null
  created_at:    string
}

export async function passkeyRegisterOptions(): Promise<any> {
  const { data } = await api.post<{ status: string; data: any }>(
    '/auth/passkey/register/options',
    {},
  )
  return data.data
}

/** No session comes back: the driver is already signed in. */
export async function passkeyRegisterVerify(credential: any, label?: string): Promise<void> {
  await api.post('/auth/passkey/register/verify', { credential, device_label: label })
}

export async function listMyPasskeys(): Promise<MyPasskey[]> {
  return cachedFetch(qk.passkeys(), async () => {
    const { data } = await api.get<{ status: string; data: MyPasskey[] }>('/auth/passkey/credentials')
    return data.data ?? []
  })
}

export async function removeMyPasskey(credentialPk: string): Promise<void> {
  await api.delete(`/auth/passkey/credentials/${encodeURIComponent(credentialPk)}`)
}

export default api