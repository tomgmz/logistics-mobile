import * as Location from 'expo-location'
import * as TaskManager from 'expo-task-manager'
import AsyncStorage from '@react-native-async-storage/async-storage'
import NetInfo from '@react-native-community/netinfo'
import { AppState, Linking } from 'react-native'

import api, { TokenStore } from './api/auth.api'
import { endNavSession } from './navSession'
import { releaseNavigator } from './releaseNavigator'
import { distanceInMetres, type Coordinates } from './stopGeofence'
import { appAlert } from './appAlert'

/**
 * The driver's position, streamed to the client's map while a booking runs.
 *
 * This is the only write path in the app that is deliberately LOSSY, and it sits
 * next to code that is deliberately the opposite. Stop confirmations go through
 * `offlineQueue` and survive for hours because losing one erases a delivery that
 * happened. A position is worth something only while it is current: a ping
 * replayed later would drag the truck backwards across the client's map to
 * somewhere it no longer is, and a stuck ping in a FIFO queue would hold up
 * every confirmation behind it. So pings are fire-and-forget — never queued,
 * dropped on any failure, newest wins. Do not "fix" this by routing them through
 * the queue.
 *
 * WHY A BACKGROUND TASK, not a foreground position watcher: the Google Nav SDK
 * hands guidance to native code and exposes no JS position stream. Reporting
 * from a background task is what makes tracking work at all — and it keeps
 * working when the driver locks the screen, which is most of a long haul.
 */

export const LOCATION_TASK = 'DRIVER_LOCATION_TRACKING'

/* ── How often a fix is actually sent ──────────────────────────────────────
 *
 * The OS is asked for fixes far more often than we upload; the tier is decided
 * here, per fix. Sampling is nearly free — the GPS is already running for
 * turn-by-turn — while uploading costs battery, mobile data and a DB write.
 *
 * 10 s is the moving default because at 60 km/h it is 167 m of travel, close
 * enough for the map to interpolate into continuous motion. At 15 s it is 250 m
 * and the marker visibly jumps; below 10 s the extra cost buys a difference
 * invisible at the zoom a client actually watches.
 */

/** Moving normally. The default. */
const MOVING_MS = 10_000

/** Closing on a stop — the window where the receiving clerk is actually watching. */
const NEAR_STOP_MS = 5_000

/** Parked. A heartbeat, so the map can tell "stopped" from "app died". */
const STOPPED_MS = 60_000

/** Screen locked or the driver is in another app. The OS throttles us anyway. */
const BACKGROUND_MS = 30_000

/** How close to the next stop counts as "arriving". */
const NEAR_STOP_RADIUS_M = 2_000

/** Below this the truck is standing still — about 3 km/h. */
const MOVING_SPEED_MPS = 0.8

/**
 * Don't spend a request to say the truck hasn't moved. Trucks idle a great deal
 * in city traffic, and this gate is where most of the saving comes from.
 */
const MIN_MOVE_M = 25

/** The same gate, looser, while backgrounded. */
const MIN_MOVE_BACKGROUND_M = 100

/**
 * ...but always send something within this long, however still the truck is.
 * Silence has to mean "something is wrong", not "parked", or the client's
 * staleness indicator says nothing.
 */
const MAX_SILENCE_MS = 60_000

/**
 * Trip context, in AsyncStorage rather than module state.
 *
 * The task can be invoked in a fresh JS context after the OS has evicted the app,
 * with no memory of what the UI knew. Anything the tier logic needs has to be
 * readable from disk.
 */
const CONTEXT_KEY = 'driver_tracking_context'

interface TrackingContext {
  bookingId: string
  /** The stop being driven to, for the "arriving" tier. Null between stops. */
  nextStop:  Coordinates | null
  /** The last fix actually uploaded — the distance gate measures against this. */
  lastSent:  { latitude: number; longitude: number; at: number } | null
  /**
   * What happened since the last upload, so a silence reaches the server with
   * its cause (sent once as `gap` on the next ping that goes out). Optional:
   * a context written by an older build has none.
   */
  gap?: GapStats
}

interface GapStats {
  /** Fixes the OS delivered. Zero over a long silence = the task wasn't running. */
  fixes:      number
  /** Skipped because the phone had no connection. */
  offline:    number
  /** Upload attempts that errored. */
  failed:     number
  lastError:  string | null
  /** The task was started again for a trip it had already been tracking. */
  restarted:  boolean
}

const EMPTY_GAP: GapStats = { fixes: 0, offline: 0, failed: 0, lastError: null, restarted: false }

/** A silence longer than this is reported with the next ping. */
const GAP_REPORT_MS = 2 * 60 * 1000

async function readContext(): Promise<TrackingContext | null> {
  try {
    const raw = await AsyncStorage.getItem(CONTEXT_KEY)
    return raw ? (JSON.parse(raw) as TrackingContext) : null
  } catch {
    return null
  }
}

async function writeContext(context: TrackingContext): Promise<void> {
  try {
    await AsyncStorage.setItem(CONTEXT_KEY, JSON.stringify(context))
  } catch { /* non-critical — the next fix re-reads and re-decides */ }
}

/** Which cadence applies to this fix, in milliseconds. */
function intervalFor(
  coords:   { latitude: number; longitude: number; speed: number | null },
  nextStop: Coordinates | null,
): number {
  // Backgrounded first: the OS is already rationing us, so asking for 5 s there
  // buys nothing but battery.
  if (AppState.currentState !== 'active') return BACKGROUND_MS

  const speed = coords.speed ?? 0
  if (speed >= 0 && speed < MOVING_SPEED_MPS) return STOPPED_MS

  if (nextStop) {
    const toStop = distanceInMetres(nextStop, coords)
    if (toStop <= NEAR_STOP_RADIUS_M) return NEAR_STOP_MS
  }

  return MOVING_MS
}

/**
 * Decide whether this fix earns an upload, and send it if so.
 *
 * Split out from the task handler so the tier rules can be reasoned about (and
 * exercised) without the OS in the way.
 */
async function considerFix(location: Location.LocationObject): Promise<void> {
  const context = await readContext()
  if (!context) return

  const now      = Date.now()
  const coords   = location.coords
  const interval = intervalFor(
    { latitude: coords.latitude, longitude: coords.longitude, speed: coords.speed },
    context.nextStop,
  )

  const last = context.lastSent
  const gap  = { ...EMPTY_GAP, ...context.gap, fixes: (context.gap?.fixes ?? 0) + 1 }
  // Only bookkeep once a silence is already long; a write per fix would be waste.
  const inGap = !!last && now - last.at > MAX_SILENCE_MS
  const noteGap = async (patch: Partial<GapStats>) => {
    if (inGap || patch.failed !== undefined) await writeContext({ ...context, gap: { ...gap, ...patch } })
  }

  if (last) {
    const since = now - last.at
    if (since < interval) { await noteGap({}); return }

    const moved   = distanceInMetres(last, coords)
    const minMove = AppState.currentState === 'active' ? MIN_MOVE_M : MIN_MOVE_BACKGROUND_M
    if (moved < minMove && since < MAX_SILENCE_MS) return
  }

  const silenceMs = last ? now - last.at : 0

  // Recorded on the device, because only the device knows when it looked. The
  // backend refuses fixes that reach it too late to be worth drawing.
  const body = {
    latitude:    coords.latitude,
    longitude:   coords.longitude,
    accuracy_m:  coords.accuracy,
    speed_mps:   coords.speed,
    heading_deg: coords.heading,
    recorded_at: new Date(location.timestamp).toISOString(),
    ...(silenceMs > GAP_REPORT_MS && {
      gap: {
        since_ms:   Math.round(silenceMs),
        fixes:      gap.fixes,
        offline:    gap.offline,
        failed:     gap.failed,
        last_error: gap.lastError,
        background: AppState.currentState !== 'active',
        restarted:  gap.restarted,
      },
    }),
  }

  // Never fire a request with no connectivity to refresh a token against. The
  // axios interceptor refreshes before each call and clears the session when
  // that fails, so an offline ping can sign a driver out in the middle of a
  // delivery — and because clearing the session also stops this task, they
  // would stay dark after signal came back. `offlineQueue.flush` guards its
  // drain for exactly this reason; a dead zone is a normal part of the job.
  //
  // It also stops the app hammering a dead network: the OS keeps delivering
  // fixes every few seconds, and without this each one would burn a radio wake
  // and an HTTP timeout.
  //
  // Only `isConnected === false` skips (2026-11-06). The cached reachability
  // flag (isOnline) is re-tested on JS timers, which Android pauses for a
  // backgrounded app: one failed /health check could hold it false and silence
  // every ping for an hour while the truck drove. The sign-out worry above no
  // longer applies either: the app signs out only on a real 401 (isSessionDead).
  const net = await NetInfo.fetch().catch(() => null)
  if (net && net.isConnected === false) { await noteGap({ offline: gap.offline + 1 }); return }

  try {
    // Short timeout: a ping is worthless once late, and a hung request would
    // stack up behind the next fixes.
    const res = await api.post(`/driver/bookings/${context.bookingId}/location`, body, { timeout: 10_000 })

    // 202 means the server took the ping and deliberately did nothing with it.
    // `booking_ended` is the authoritative "stop tracking" signal — it
    // covers what the app cannot see for itself: operations cancelled the trip,
    // or an admin closed it out. Every other reason is transient and must NOT
    // stop the task. In particular `not_started`: the first fixes after a pickup
    // routinely beat the pickup confirmation to the server (it uploads a photo
    // first, or sits in the offline queue), and stopping on those switched
    // tracking off at the start of every trip.
    //
    // `other_phone` (2026-11-21) is transient: the other driver's phone is
    // navigating and is the truck's position. This phone keeps reporting so the
    // server can fall back to it if that phone goes silent. `not_lead` is no
    // longer sent by the server; still final here for safety.
    if (res.status === 202) {
      const reason = res.data?.reason
      if (reason === 'booking_ended' || reason === 'not_lead') { await stopTracking(); return }
      await noteGap({ failed: gap.failed + 1, lastError: `202 ${reason ?? 'not recorded'}` })
      return
    }
  } catch (e: any) {
    // The office handed the booking to another crew: this phone is no longer
    // the truck's position, and every further ping would be refused the same way.
    if (e?.response?.status === 403 && /not assigned/i.test(e?.response?.data?.message ?? '')) {
      await stopTracking()
    }
    // The session is over: the account was deactivated or archived, or signed
    // in on another phone. The interceptor clears the tokens only on a real
    // 401 from the refresh (never on lost signal), so a 401 with no refresh
    // token left means nobody is signed in on this phone any more. Stop here
    // as well as in the app's session-expired handler: with the app swiped
    // away this task runs on its own, no handler is registered, and it would
    // otherwise ping (and Google would keep giving directions) for good.
    // (`noRefreshToken`: a later ping, after the tokens were already cleared,
    // fails before it reaches the server and carries no HTTP status.)
    const authRefused = e?.response?.status === 401 || e?.noRefreshToken === true
    if (authRefused && !(await TokenStore.getRefresh().catch(() => null))) {
      await stopTracking()
      endNavSession()
      await releaseNavigator()
      return
    }
    // Otherwise dropped on purpose. Retrying would send a position that is
    // already stale by the time it lands, and the next fix is seconds away.
    const status = e?.response?.status
    await noteGap({
      failed:    gap.failed + 1,
      lastError: (status ? `HTTP ${status}` : String(e?.code ?? e?.message ?? 'error')).slice(0, 200),
    })
    return
  }

  // Only advance the gate on a fix that actually went out, so a run of failures
  // can't make the app think it has been reporting.
  await writeContext({
    ...context,
    lastSent: { latitude: coords.latitude, longitude: coords.longitude, at: now },
    gap:      undefined,
  })
}

/**
 * Registered at module scope: the OS may invoke the task before any screen has
 * mounted, so importing this file is what makes the task exist. It is imported
 * from the driver layout for that reason and no other.
 */
TaskManager.defineTask(LOCATION_TASK, async ({ data, error }) => {
  if (error) {
    console.warn('[tracking] location task error:', error.message)
    return
  }

  const { locations } = (data ?? {}) as { locations?: Location.LocationObject[] }
  if (!locations?.length) return

  // A batch means the OS held fixes back while we were suspended. Only the newest
  // is worth anything — the older ones describe where the truck already isn't.
  const newest = locations.reduce((a, b) => (b.timestamp > a.timestamp ? b : a))
  await considerFix(newest).catch(() => {})
})

/**
 * Ask for background location, having already been granted foreground.
 *
 * Staged deliberately: Android and iOS both want the foreground grant settled
 * before the background one is asked for, and a driver who refuses background
 * should still be able to navigate.
 */
export async function requestTrackingPermissions(): Promise<boolean> {
  const foreground = await Location.requestForegroundPermissionsAsync()
  if (foreground.status !== 'granted') return false

  const background = await Location.requestBackgroundPermissionsAsync()
  return background.status === 'granted'
}

/**
 * What `startTracking` ended up doing. `denied` is the one the driver needs to
 * hear about: the delivery runs fine without it, but the customer's map stays
 * empty, and nothing else on the phone would tell them why.
 */
export type TrackingStart = 'started' | 'already_running' | 'denied'

/**
 * Begin reporting position for a booking that is now in transit.
 *
 * Safe to call again for the same booking — a remount of the navigation screen,
 * or the resume check on every app launch, must not restart the task and reset
 * the gate.
 */
export async function startTracking(
  bookingId: string,
  nextStop: Coordinates | null = null,
): Promise<TrackingStart> {
  const existing = await readContext()
  const already  = await Location.hasStartedLocationUpdatesAsync(LOCATION_TASK).catch(() => false)

  if (already && existing?.bookingId === bookingId) {
    // Same trip, new leg: keep the gate, just update where we're heading.
    if (nextStop) await writeContext({ ...existing, nextStop })
    return 'already_running'
  }

  const granted = await requestTrackingPermissions()
  if (!granted) return 'denied'

  // Same trip but the task had died (OS killed it, phone rebooted): keep the
  // last upload so the silence is measured, and say it was restarted.
  const resumed = existing?.bookingId === bookingId
  await writeContext(resumed
    ? { ...existing!, nextStop: nextStop ?? existing!.nextStop, gap: { ...EMPTY_GAP, ...existing!.gap, restarted: true } }
    : { bookingId, nextStop, lastSent: null })

  if (already) await stopUpdates()

  await Location.startLocationUpdatesAsync(LOCATION_TASK, {
    accuracy: Location.Accuracy.High,
    // The floor the OS delivers on, not the rate we upload at — `considerFix`
    // decides that. Sampling is already paid for by turn-by-turn.
    timeInterval:     5_000,
    // Zero, not MIN_MOVE_M: with a distance filter the OS delivers nothing at
    // all while the truck stands still, so `considerFix` never runs and the
    // MAX_SILENCE_MS heartbeat never fires — a parked truck went "stale" on the
    // client's map after two minutes. The distance gate lives in `considerFix`.
    distanceInterval: 0,
    // Android stops delivering to a backgrounded app without one of these, and
    // a truck being tracked should be visible to the driver as a notification
    // rather than a surprise.
    foregroundService: {
      notificationTitle: 'Delivery in progress',
      notificationBody:  'Sharing your location with the customer while you deliver.',
      notificationColor: '#4df9ed',
    },
    // iOS pauses updates when it decides the user has stopped moving, which is
    // exactly when the client most wants a heartbeat.
    pausesUpdatesAutomatically: false,
    activityType: Location.ActivityType.AutomotiveNavigation,
    showsBackgroundLocationIndicator: true,
  })
  return 'started'
}

/** Bookings already told about in this app session — see below. */
const deniedWarned = new Set<string>()

/**
 * Tell the driver their location isn't being shared, once per booking per app
 * session. The delivery runs fine without it — refusing background location is
 * the driver's call — but otherwise nothing on the phone says why the customer's
 * map is empty. Repeating it on every foreground would turn a choice already
 * made into nagging.
 */
export function explainTrackingDenied(bookingId: string): void {
  if (deniedWarned.has(bookingId)) return
  deniedWarned.add(bookingId)
  appAlert(
    'Location sharing is off',
    'The customer cannot see where your truck is. To share it, allow location access "All the time" for this app in Settings.',
    [
      { text: 'Not now', style: 'cancel' },
      { text: 'Open Settings', onPress: () => { void Linking.openSettings() } },
    ],
  )
}

/** Whether the task is running right now — for the resume check. */
export async function isTracking(): Promise<boolean> {
  return Location.hasStartedLocationUpdatesAsync(LOCATION_TASK).catch(() => false)
}

/** The stop the driver is now driving to, which moves the "arriving" tier along. */
export async function setNextStop(nextStop: Coordinates | null): Promise<void> {
  const context = await readContext()
  if (!context) return
  await writeContext({ ...context, nextStop })
}

async function stopUpdates(): Promise<void> {
  const running = await Location.hasStartedLocationUpdatesAsync(LOCATION_TASK).catch(() => false)
  if (running) await Location.stopLocationUpdatesAsync(LOCATION_TASK).catch(() => {})
}

/**
 * Stop reporting — the delivery is done, or the driver signed out.
 *
 * The context is cleared as well as the task stopped, so a fix already in flight
 * finds nothing to report against. Tracking a driver who isn't working is the
 * line this feature must not cross, and the backend refuses pings for a booking
 * that isn't `in_transit` for the same reason.
 */
export async function stopTracking(): Promise<void> {
  await stopUpdates()
  try {
    await AsyncStorage.removeItem(CONTEXT_KEY)
  } catch { /* the task returns early without a context anyway */ }
}
