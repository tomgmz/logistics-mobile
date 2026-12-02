import { create } from 'zustand'
import { persist, createJSONStorage, StateStorage } from 'zustand/middleware'
import * as SecureStore from 'expo-secure-store'
import { Platform } from 'react-native'
import type { AuthUser } from '../api/auth.api'

const secureStorage: StateStorage = Platform.OS === 'web'
  ? {
      getItem:    (key)        => Promise.resolve(localStorage.getItem(key)),
      setItem:    (key, value) => Promise.resolve(localStorage.setItem(key, value)),
      removeItem: (key)        => Promise.resolve(localStorage.removeItem(key)),
    }
  : {
      getItem:    (key)        => SecureStore.getItemAsync(key),
      setItem:    (key, value) => SecureStore.setItemAsync(key, value),
      removeItem: (key)        => SecureStore.deleteItemAsync(key),
    }

interface AuthStore {
  user:           AuthUser | null
  accessToken:    string | null
  refreshToken:   string | null
  hasHydrated:    boolean

  setUser:        (user: AuthUser) => void
  setTokens:      (access: string, refresh: string) => void
  clearUser:      () => void
  setHasHydrated: (val: boolean) => void
}

export const useAuthStore = create<AuthStore>()(
  persist(
    (set) => ({
      user:         null,
      accessToken:  null,
      refreshToken: null,
      hasHydrated:  false,

      /**
       * Stores the signed-in user, but never downgrades one we already have.
       *
       * The login and verify-otp responses carry no `drivers` block — only
       * /auth/me does — so writing one of those over a complete user strips the
       * driver_id every driver screen keys off, and the app then looks signed
       * out of the driver role while holding a valid session. Persisted, that
       * survives restarts and only heals if a later /auth/me happens to get
       * through. So a payload for the same user that is missing the role blocks
       * keeps the ones already on file; anything else replaces wholesale, which
       * is what a sign-in as a DIFFERENT user has to do.
       */
      setUser: (user) => set((s) => {
        const prev = s.user
        if (!prev || prev.user_id !== user.user_id) return { user }
        return {
          user: {
            ...user,
            drivers: user.drivers ?? prev.drivers ?? null,
            clients: user.clients ?? prev.clients ?? null,
          },
        }
      }),
      setTokens: (accessToken, refreshToken) => set({ accessToken, refreshToken }),
      clearUser: () => set({ user: null, accessToken: null, refreshToken: null }),
      setHasHydrated: (val) => set({ hasHydrated: val }),
    }),
    {
      name:    'auth-user',
      storage: createJSONStorage(() => secureStorage),

      partialize: (state) =>
        state.user
          ? {
              user: {
                user_id:    state.user.user_id,
                email:      state.user.email,
                username:   state.user.username,
                first_name: state.user.first_name,
                last_name:  state.user.last_name,
                role:                  state.user.role,
                status:                state.user.status,
                must_change_password:  state.user.must_change_password ?? false,
                must_change_reason:    state.user.must_change_reason ?? null,
                drivers:              state.user.drivers ?? null,
                clients:               state.user.clients ?? null,
              },
              // Tokens are NOT saved here: TokenStore (secure storage) is their
              // only home and is updated on every refresh. A copy saved here
              // went stale at the first rotation and was restored over the
              // live one (2026-11-16 fix). Older installs' saved copies are
              // dropped at the next write.
              accessToken:  null,
              refreshToken: null,
            }
          : { user: null, accessToken: null, refreshToken: null },

      onRehydrateStorage: () => (state) => {
        state?.setHasHydrated(true)
      },
    }
  )
)

export function useUserId(): string | null {
  return useAuthStore((s) => s.user?.user_id ?? null)
}

export function useDriverId(): string | null {
  return useAuthStore((s) => s.user?.drivers?.driver_id ?? null)
}

export function useUserRole(): string | null {
  return useAuthStore((s) => s.user?.role ?? null)
}

export function useAuthHydrated(): boolean {
  return useAuthStore((s) => s.hasHydrated)
}