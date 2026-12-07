import { logout } from './api/auth.api'
import { unregisterPushNotifications } from './push'
import { stopTracking } from './locationTracking'
import { endNavSession } from './navSession'
import { releaseNavigator } from './releaseNavigator'
import { useAuthStore } from './store/auth.store'
import { useAvailabilityStore } from './store/availability.store'
import { clearAllMessageDrafts } from './messageDraft'

/**
 * Leave nothing of the signed-in driver running or showing on this phone:
 * position sharing, Google's turn-by-turn (voice and GPS), the per-driver
 * availability switch and unsent chat text. Local only, no server call, so it
 * also works when the server has already ended the session (account
 * deactivated or archived, signed in elsewhere): that path has no tokens left
 * to call the API with, and before 2026-12-08 it only cleared the user, so a
 * driver deactivated mid-delivery kept hearing directions and sharing their
 * position from the sign-in screen.
 *
 * Safe to call more than once; every step is a no-op when there is nothing to
 * stop.
 */
export async function releaseDriverDevice(): Promise<void> {
  // The background position task would otherwise keep reporting the previous
  // driver's truck, with nobody's session behind it.
  await stopTracking().catch(() => {})
  // Google's navigator keeps the GPS and voice guidance on until it is told to
  // let go; it outlives the map screen on purpose (navSession).
  endNavSession()
  await releaseNavigator()
  // Availability is per driver: drop it so the next sign-in on this device
  // doesn't show the previous driver's switch state.
  useAvailabilityStore.getState().reset()
  // Unsent chat text belongs to this driver too.
  await clearAllMessageDrafts().catch(() => {})
}

/**
 * Sign the driver on this phone out, and leave nothing of theirs running.
 *
 * One place for it because there are three ways to get here: the top bar, the
 * dashboard shell, and a vendor driver setting up their own account on a phone
 * someone else is signed in to. Each used to clean up a different subset.
 *
 * What it deliberately keeps: the offline queue. Entries carry the driver who
 * made them and are only sent while that driver is signed in (offlineQueue), so
 * a delivery confirmed in a dead zone survives a sign-out and goes out the next
 * time its driver signs back in on this phone.
 */
export async function signOutDriver(): Promise<void> {
  await releaseDriverDevice()
  try {
    await unregisterPushNotifications()
    await logout()
  } catch {
    // Offline or the session is already gone: the local sign-out below still
    // happens, and the server session expires on its own.
  } finally {
    useAuthStore.getState().clearUser()
  }
}
