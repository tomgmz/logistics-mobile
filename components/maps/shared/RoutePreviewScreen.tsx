import React, { useCallback, useEffect, useRef, useState } from 'react'
import {
  ActivityIndicator,
  StatusBar,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { MapView, type MapViewController } from '@googlemaps/react-native-navigation-sdk'
import { ChevronLeft, Eye, TriangleAlert } from 'lucide-react-native'

import api from '../../../lib/api/auth.api'
import { fetchBookingBody } from '../../../lib/driverBookings'
import { loadBookingCache } from '../../../lib/navCache'
import { decodePolyline } from '../../../utils/geo'
import { FONTS } from '../../../lib/config/fonts'
import { PH_MIN_ZOOM, useKeepCameraInPhilippines } from '../../../lib/philippinesMap'
import { fitZoom } from '../../../lib/mapFit'
import type { LatLng } from '../../../types/navigation.types'
import { useLiveSignal } from '../../../hooks/useLiveSignal'
import { readCurrentFix } from '../../../lib/stopGeofence'
import { formatDuration } from '../../../lib/duration'

/**
 * The route, to look at — no guidance, no GPS, no confirmations.
 *
 * This is what a driver gets before the scheduled day: enough to judge the run
 * (how far, which way, what order) without being able to touch the booking. It
 * shares no state with the navigation screens, so there is no path from here to
 * a pickup or a drop-off confirmation.
 *
 * Drawn with the Google Maps SDK's plain MapView — the same provider the
 * navigation screens use, not a second map stack just for the preview.
 *
 * The job line (cyan) runs from the PICKUP through the drop-offs. A second,
 * white line (user 2026-12-01) runs from where the driver is now to the pickup,
 * with its distance and drive time, so they can judge when to leave. It needs
 * the phone's location: without it (permission off, no fix) the job line
 * still shows and the footer says why the other one is missing.
 */

interface Props {
  bookingId: string
  onBack:    () => void
}

interface Destination {
  destination_id: string
  address:        string
  sequence_order: number
  status:         string
  latitude:       number | null
  longitude:      number | null
}

interface Booking {
  origin:            string
  origin_latitude:   number | null
  origin_longitude:  number | null
  booking_destinations?: Destination[]
}

interface PreviewStop {
  id:        string
  address:   string
  latitude:  number
  longitude: number
  delivered: boolean
}

const C = {
  bg:      '#000000',
  card:    '#0e1010',
  line:    '#424242',
  white:   '#ffffff',
  faint:   '#818181',
  cyan:    '#4df9ed',
  cyanDim: 'rgba(77,249,237,0.19)',
  green:   '#3af626',
  red:     '#f62626',
}

/** The drive from the driver's position to the pickup. */
interface Approach {
  points:  LatLng[]
  meters:  number
  seconds: number
}

const secondsOf = (d: unknown) => (typeof d === 'string' ? parseInt(d, 10) || 0 : 0)

function formatDistance(meters: number): string {
  if (meters < 1000) return `${Math.round(meters)} m`
  return `${(meters / 1000).toFixed(meters < 100_000 ? 1 : 0)} km`
}

/** Our coords are {latitude, longitude}; the Google SDK speaks {lat, lng}. */
const g = (p: LatLng) => ({ lat: p.latitude, lng: p.longitude })


export default function RoutePreviewScreen({ bookingId, onBack }: Props) {
  const insets = useSafeAreaInsets()

  const controller = useRef<MapViewController | null>(null)
  // Philippines only: pull the camera back if it is panned out of the country.
  useKeepCameraInPhilippines(controller)
  const drawnRef   = useRef(false)

  const [loading,  setLoading]  = useState(true)
  const [error,    setError]    = useState<string | null>(null)
  const [origin,   setOrigin]   = useState<{ latitude: number; longitude: number; address: string } | null>(null)
  const [stops,    setStops]    = useState<PreviewStop[]>([])
  const [polyline, setPolyline] = useState<LatLng[]>([])
  // Driver → pickup. `approachNote` says why it is missing, when it is.
  const [me,          setMe]          = useState<LatLng | null>(null)
  const [approach,    setApproach]    = useState<Approach | null>(null)
  const [approachNote, setApproachNote] = useState<string | null>(null)
  const [mapReady, setMapReady] = useState(false)
  // The native map reported ready; the controller may arrive before or after it.
  const nativeReady = useRef(false)
  // Measured from layout: the fit below needs the real viewport, not a guess.
  const [viewport, setViewport] = useState({ width: 0, height: 0 })

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)

    let booking: Booking | null = null
    try {
      const data = await fetchBookingBody(bookingId)
      booking = data.data
    } catch {
      booking = await loadBookingCache<Booking>(bookingId)
    }

    if (!booking) {
      setError('Could not load this booking.')
      setLoading(false)
      return
    }

    if (booking.origin_latitude == null || booking.origin_longitude == null) {
      setError('This booking has no pickup coordinates to map.')
      setLoading(false)
      return
    }

    const start = {
      latitude:  booking.origin_latitude,
      longitude: booking.origin_longitude,
      address:   booking.origin,
    }

    const mapped: PreviewStop[] = [...(booking.booking_destinations ?? [])]
      .filter((d) => d.latitude != null && d.longitude != null)
      .sort((a, b) => a.sequence_order - b.sequence_order)
      .map((d) => ({
        id:        d.destination_id,
        address:   d.address,
        latitude:  d.latitude as number,
        longitude: d.longitude as number,
        delivered: d.status === 'delivered',
      }))

    setOrigin(start)
    setStops(mapped)

    // The pins already make the map useful, so a failed directions call degrades
    // to "no line drawn" rather than to an error screen.
    if (mapped.length > 0) {
      try {
        const intermediates = mapped.slice(0, -1).map((s) => ({
          location: { latLng: { latitude: s.latitude, longitude: s.longitude } },
        }))
        const last = mapped[mapped.length - 1]

        const { data } = await api.post('/directions', {
          origin:      { location: { latLng: { latitude: start.latitude, longitude: start.longitude } } },
          destination: { location: { latLng: { latitude: last.latitude, longitude: last.longitude } } },
          ...(intermediates.length > 0 && { intermediates }),
          travelMode:        'DRIVE',
          routingPreference: 'TRAFFIC_AWARE',
          units:             'METRIC',
          // No traffic colouring, no snapping: this is a still picture.
          fast:              true,
          extraComputations: [],
        })

        const encoded = data?.data?.routes?.[0]?.polyline?.encodedPolyline
        if (encoded) setPolyline(decodePolyline(encoded))
      } catch {
        // Pins only.
      }
    }

    setLoading(false)
  }, [bookingId])

  useEffect(() => { load() }, [load])

  // Driver → pickup, once the pickup is known (and again when it moves).
  const pickupLat = origin?.latitude
  const pickupLng = origin?.longitude
  const loadApproach = useCallback(async () => {
    if (pickupLat == null || pickupLng == null) return
    setApproachNote(null)
    const fix = await readCurrentFix()
    if (!fix) {
      setMe(null)
      setApproach(null)
      setApproachNote('Turn on location to see the way from you to the pickup.')
      return
    }
    const here = { latitude: fix.latitude, longitude: fix.longitude }
    setMe(here)
    try {
      const { data } = await api.post('/directions', {
        origin:      { location: { latLng: here } },
        destination: { location: { latLng: { latitude: pickupLat, longitude: pickupLng } } },
        travelMode:        'DRIVE',
        routingPreference: 'TRAFFIC_AWARE',
        units:             'METRIC',
        fast:              true,
        extraComputations: [],
      })
      const r = data?.data?.routes?.[0]
      const encoded = r?.polyline?.encodedPolyline
      if (!encoded) {
        setApproach(null)
        setApproachNote('No road route from you to the pickup.')
        return
      }
      setApproach({
        points:  decodePolyline(encoded),
        meters:  Number(r.distanceMeters) || 0,
        seconds: secondsOf(r.duration),
      })
    } catch {
      setApproach(null)
      setApproachNote('Could not get the way from you to the pickup right now.')
    }
  }, [pickupLat, pickupLng])
  useEffect(() => { void loadApproach() }, [loadApproach])

  // Live: the office moving, adding or removing a stop redraws the preview.
  // The road line is a billed Google call, so only a real change to the
  // points (not every booking signal) reloads it.
  const stopsKey = (b: any): string => JSON.stringify([
    b?.origin_latitude, b?.origin_longitude,
    ((b?.booking_destinations ?? []) as any[])
      .map((d) => [d.sequence_order, d.latitude, d.longitude, d.status])
      .sort((x, y) => Number(x[0]) - Number(y[0])),
  ])
  const shownKey = useRef<string | null>(null)
  const checkStops = useCallback(() => {
    fetchBookingBody(bookingId)
      .then((data) => {
        const key = stopsKey(data?.data)
        if (shownKey.current === null) { shownKey.current = key; return }
        if (key !== shownKey.current) { shownKey.current = key; void load() }
      })
      .catch(() => {})
  }, [bookingId, load])
  useEffect(() => { checkStops() }, [checkStops])
  useLiveSignal('live:bookings', (ids) => { if (ids.size === 0 || ids.has(bookingId)) checkStops() }, { debounceMs: 1500 })
  useLiveSignal(`route:booking:${bookingId}`, checkStops, { debounceMs: 1500 })

  // Markers and the line go on once, when both the map and the booking are in
  // hand. Adding them twice would stack duplicates on the same coordinates.
  useEffect(() => {
    const map = controller.current
    if (!map || !mapReady || !origin || drawnRef.current) return
    drawnRef.current = true

    void map.addMarker({
      id:       'origin',
      position: g(origin),
      title:    'Pickup',
      snippet:  origin.address,
    })

    stops.forEach((s, i) => {
      void map.addMarker({
        id:       s.id,
        position: g(s),
        title:    `Drop-off ${i + 1}`,
        snippet:  s.address,
      })
    })
  }, [mapReady, origin, stops])

  // The driver's own pin and the white driver → pickup line. Stable ids, so a
  // redraw replaces them instead of stacking copies.
  useEffect(() => {
    const map = controller.current
    if (!map || !mapReady || !me) return
    void map.addMarker({ id: 'me', position: g(me), title: 'You', snippet: 'Your position now' })
  }, [mapReady, me])

  useEffect(() => {
    const map = controller.current
    if (!map || !mapReady || !approach || approach.points.length < 2) return
    void map.addPolyline({
      id:     'preview-approach',
      points: approach.points.map(g),
      color:  C.white,
      width:  6,
    })
  }, [mapReady, approach])

  // Drawing the route line is separate: it arrives after the markers do, once
  // /directions answers.
  useEffect(() => {
    const map = controller.current
    if (!map || !mapReady || polyline.length < 2) return

    void map.addPolyline({
      // A stable id means a redraw replaces the line rather than layering another.
      id:     'preview-route',
      points: polyline.map(g),
      color:  C.cyan,
      width:  8,
    })
  }, [mapReady, polyline])

  // Framing is its own effect, deliberately NOT one-shot: the route line lands
  // after the pins do and widens the bounds, and the viewport isn't known until
  // layout. Both have to be able to re-frame.
  useEffect(() => {
    const map = controller.current
    if (!map || !mapReady || !origin || viewport.height === 0) return

    const points: LatLng[] = [
      ...(polyline.length > 0
        ? polyline
        : [origin, ...stops.map((s) => ({ latitude: s.latitude, longitude: s.longitude }))]),
      // The way from the driver widens the frame too.
      ...(approach ? approach.points : me ? [me] : []),
    ]

    const lats = points.map((p) => p.latitude)
    const lngs = points.map((p) => p.longitude)
    const north = Math.max(...lats), south = Math.min(...lats)
    const east  = Math.max(...lngs), west  = Math.min(...lngs)

    // Fit against the area the overlays leave free, not the whole screen, so the
    // route never ends up tucked behind the header or the footer strip. This is
    // what padding means to fitBounds; we apply it to the viewport rather than
    // via setPadding so it isn't counted twice.
    const usable = {
      width:  Math.max(viewport.width  - 64, 1),
      height: Math.max(viewport.height - (insets.top + 60) - (insets.bottom + 60), 1),
    }

    map.moveCamera({
      target:  g({ latitude: (north + south) / 2, longitude: (east + west) / 2 }),
      zoom:    fitZoom({ north, south, east, west }, usable),
      tilt:    0,
      bearing: 0,
    })
  }, [mapReady, origin, stops, polyline, approach, me, viewport, insets.top, insets.bottom])

  // A retry has to be able to redraw.
  const retry = useCallback(() => {
    drawnRef.current = false
    setPolyline([])
    load()
    void loadApproach()
  }, [load, loadApproach])

  return (
    <View
      style={s.root}
      onLayout={(e) => {
        const { width, height } = e.nativeEvent.layout
        setViewport({ width, height })
      }}
    >
      <StatusBar barStyle="light-content" backgroundColor="transparent" translucent />

      <MapView
        minZoomLevel={PH_MIN_ZOOM}
        style={StyleSheet.absoluteFill}
        // Ready only when the native map says so. The controller exists earlier
        // (when the ref attaches), and lines or pins added in that window are
        // accepted and silently dropped: the route line never appeared (user
        // 2026-12-06), the same fault OfflineRoutePreview measured on a device.
        onMapViewControllerCreated={(c) => { controller.current = c; if (nativeReady.current) setMapReady(true) }}
        onMapReady={() => { nativeReady.current = true; if (controller.current) setMapReady(true) }}
        // No initialCameraPosition: it is read once at mount, and the booking
        // that decides where to look has not loaded by then. The framing effect
        // owns the camera instead.
      />

      {/* Header */}
      <View style={[s.header, { paddingTop: insets.top + 8 }]}>
        <TouchableOpacity
          onPress={onBack}
          activeOpacity={0.75}
          accessibilityRole="button"
          accessibilityLabel="Back to booking details"
          style={s.backBtn}
        >
          <ChevronLeft size={20} color={C.white} strokeWidth={2} />
        </TouchableOpacity>

        <View style={s.titleWrap}>
          <Text style={s.title}>Route preview</Text>
          <View style={s.viewOnly}>
            <Eye size={11} color={C.cyan} />
            <Text style={s.viewOnlyText}>View only</Text>
          </View>
        </View>
      </View>

      {loading && (
        <View style={s.overlay}>
          <ActivityIndicator size="large" color={C.cyan} />
          <Text style={s.overlayText}>Drawing the route…</Text>
        </View>
      )}

      {error && !loading && (
        <View style={s.overlay}>
          <TriangleAlert size={36} color={C.faint} />
          <Text style={s.overlayText}>{error}</Text>
          <TouchableOpacity onPress={retry} activeOpacity={0.8} style={s.retryBtn}>
            <Text style={s.retryText}>Retry</Text>
          </TouchableOpacity>
        </View>
      )}

      {!loading && !error && (
        <View style={[s.footer, { paddingBottom: insets.bottom + 14 }]}>
          {approach ? (
            <Text style={s.footerLead}>
              From you to the pickup: {formatDistance(approach.meters)} · about {formatDuration(approach.seconds / 60)}
            </Text>
          ) : approachNote ? (
            <Text style={s.footerText}>{approachNote}</Text>
          ) : null}
          <Text style={s.footerText}>
            Pickup + {stops.length} drop-off{stops.length === 1 ? '' : 's'}
            {polyline.length === 0 ? ' · route line unavailable offline' : ''}
          </Text>
        </View>
      )}
    </View>
  )
}

const s = StyleSheet.create({
  root: {
    flex:            1,
    backgroundColor: C.bg,
  },

  header: {
    position:          'absolute',
    top:               0,
    left:              0,
    right:             0,
    flexDirection:     'row',
    alignItems:        'center',
    gap:               11,
    paddingHorizontal: 19,
    paddingBottom:     12,
  },
  backBtn: {
    width:           35,
    height:          35,
    borderRadius:    17.5,
    backgroundColor: C.card,
    borderWidth:     0.5,
    borderColor:     C.line,
    alignItems:      'center',
    justifyContent:  'center',
  },
  titleWrap: {
    flexDirection: 'row',
    alignItems:    'center',
    gap:           8,
    flex:          1,
  },
  title: {
    color:      C.white,
    fontSize:   20,
    fontFamily: FONTS.spartan.medium,
    // The map shows through behind it, so give the text its own weight.
    textShadowColor:  'rgba(0,0,0,0.9)',
    textShadowOffset: { width: 0, height: 1 },
    textShadowRadius: 6,
  },
  viewOnly: {
    flexDirection:     'row',
    alignItems:        'center',
    gap:               4,
    paddingHorizontal: 8,
    height:            20,
    borderRadius:      16,
    backgroundColor:   C.cyanDim,
    borderWidth:       0.5,
    borderColor:       C.cyan,
  },
  viewOnlyText: {
    color:      C.cyan,
    fontSize:   11,
    fontWeight: '700',
  },

  overlay: {
    ...StyleSheet.absoluteFillObject,
    alignItems:        'center',
    justifyContent:    'center',
    gap:               12,
    paddingHorizontal: 32,
    backgroundColor:   'rgba(0,0,0,0.72)',
  },
  overlayText: {
    color:     C.faint,
    fontSize:  14,
    textAlign: 'center',
  },
  retryBtn: {
    marginTop:         4,
    paddingVertical:   10,
    paddingHorizontal: 28,
    borderRadius:      10,
    backgroundColor:   C.cyanDim,
    borderWidth:       1,
    borderColor:       C.cyan,
  },
  retryText: {
    color:      C.cyan,
    fontSize:   14,
    fontWeight: '700',
  },

  footer: {
    position:          'absolute',
    left:              0,
    right:             0,
    bottom:            0,
    paddingHorizontal: 24,
    paddingTop:        12,
    backgroundColor:   'rgba(0,0,0,0.75)',
  },
  footerText: {
    color:     C.faint,
    fontSize:  12,
    textAlign: 'center',
  },
  footerLead: {
    color:        C.white,
    fontSize:     13,
    fontWeight:   '700',
    textAlign:    'center',
    marginBottom: 4,
  },
})
