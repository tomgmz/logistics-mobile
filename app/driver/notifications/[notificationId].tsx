import React, { useEffect, useState } from 'react'
import { View, Text, ScrollView, TouchableOpacity, ActivityIndicator, StyleSheet } from 'react-native'
import { useLocalSearchParams, useRouter } from 'expo-router'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { ArrowLeft, Bell, ChevronRight } from 'lucide-react-native'
import { useNotificationStore } from '../../../lib/store/notification.store'
import { expandText } from '../../../lib/roles'
import type { AppNotification } from '../../../lib/api/notification.api'

const C = {
  bg:     '#0a0a0a',
  raised: '#1a1a1a',
  border: '#2a2a2a',
  cyan:   '#4df9ed',
  white:  '#ffffff',
  muted:  '#818181',
}

const PHT = 'Asia/Manila'

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
]

function toUtc(iso: string): Date {
  return new Date(iso.endsWith('Z') || iso.includes('+') ? iso : `${iso}Z`)
}

function timeAgo(iso: string): string {
  const m = Math.floor((Date.now() - toUtc(iso).getTime()) / 60_000)
  if (m < 1) return 'just now'
  if (m < 60) return `${m} min ago`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h} h ago`
  const d = Math.floor(h / 24)
  return d === 1 ? '1 day ago' : `${d} days ago`
}

function receivedAt(iso: string): string {
  return toUtc(iso).toLocaleString('en-PH', {
    timeZone: PHT, month: 'long', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit',
  })
}

/** A plain calendar date ("2026-12-30") read as written, never through a time zone. */
function calendarDate(value: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(value)
  if (!m) return value
  return `${MONTHS[Number(m[2]) - 1] ?? m[2]} ${Number(m[3])}, ${m[1]}`
}

const humanize = (s: string): string =>
  s.replace(/[._]/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())

// Same labels as the web's notification details (NotificationIcon.tsx), limited
// to what a driver's notifications carry. Unknown keys show humanized.
const FIELD_LABELS: Record<string, string> = {
  reference_number: 'Reference',
  plate_number:     'Plate number',
  driver_name:      'Driver',
  stage:            'Stage',
  window:           'Window',
  license_expiry:   'License valid until',
  incident_type:    'Incident',
  reason:           'Reason given',
}

const VALUE_LABELS: Record<string, Record<string, string>> = {
  stage: {
    assigned:                  'Assigned to you',
    vehicle_assigned:          'Vehicle assigned',
    driver_call_reminder:      'Call time reminder',
    late_start_driver:         'Your delivery has not started',
    trip_paused:               'Delivery paused',
    trip_paused_staff:         'Delivery paused by the office',
    trip_paused_by_staff:      'Delivery paused by the office',
    trip_resumed:              'Delivery moving again',
    trip_resumed_staff:        'Delivery resumed',
    trip_resumed_by_staff:     'Delivery resumed by the office',
    pause_continuation_driver: 'Delivery continues on a new date',
    pause_resume_declined:     'Not yet: stay paused',
    crew_replaced_on:          'You were added to this delivery',
    crew_replaced_off:         'You were taken off this delivery',
    crew_roles_swapped:        'Main and second driver swapped',
    stop_order_changed:        'Drop-off order changed',
    dropoff_order_later:       'Drop-off later than planned',
    delivery_delayed:          'Running late',
  },
  window: {
    day_before: 'Day before dispatch',
    day_of:     'Day of dispatch',
  },
}

// Shown exactly as sent: a plate, a name or a reference must not be re-cased.
const AS_IS_FIELDS = new Set(['reference_number', 'plate_number', 'driver_name', 'reason'])
const DATE_FIELDS  = new Set(['license_expiry'])
const HIDDEN_FIELDS = new Set(['action_url', 'type', 'handler_group', 'latitude', 'longitude'])

function detailFields(n: AppNotification): { label: string; value: string }[] {
  const fields: { label: string; value: string }[] = []
  for (const [key, raw] of Object.entries(n.data ?? {})) {
    if (HIDDEN_FIELDS.has(key) || key.endsWith('_id')) continue
    if (raw === null || raw === undefined || raw === '' || typeof raw === 'object') continue
    const text = String(raw)
    const value =
      typeof raw === 'boolean' ? (raw ? 'Yes' : 'No')
      : AS_IS_FIELDS.has(key) ? text
      : DATE_FIELDS.has(key) ? calendarDate(text)
      : VALUE_LABELS[key]?.[text] ?? humanize(expandText(text))
    fields.push({ label: FIELD_LABELS[key] ?? humanize(key), value })
  }
  return fields
}

function bookingIdOf(n: AppNotification): string | null {
  // A license reminder is about the driver, not a delivery.
  if (n.type === 'driver.license_expiring') return null
  return n.booking_id ?? (typeof n.data?.booking_id === 'string' ? n.data.booking_id : null)
}

export default function NotificationDetailScreen() {
  const router = useRouter()
  const insets = useSafeAreaInsets()
  const { notificationId } = useLocalSearchParams<{ notificationId: string }>()

  const n        = useNotificationStore((s) => s.items.find((i) => i.notification_id === notificationId) ?? null)
  const hydrate  = useNotificationStore((s) => s.hydrate)
  const markRead = useNotificationStore((s) => s.markRead)

  // Opened with an empty list (the app was restored straight onto this screen):
  // load the list once before saying the notification is gone.
  const [checked, setChecked] = useState(n !== null)
  useEffect(() => {
    if (n || checked) return
    void hydrate().finally(() => setChecked(true))
  }, [n, checked, hydrate])

  const unread = !!n && !n.read_at
  useEffect(() => {
    if (unread && notificationId) void markRead(notificationId)
  }, [unread, notificationId, markRead])

  const goBack = () => (router.canGoBack() ? router.back() : router.replace('/driver/notifications'))

  const bookingId = n ? bookingIdOf(n) : null
  const fields = n ? detailFields(n) : []

  return (
    <View style={[styles.container, { paddingTop: insets.top }]}>
      <View style={styles.header}>
        <TouchableOpacity onPress={goBack} activeOpacity={0.7} style={styles.backBtn} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
          <ArrowLeft size={22} color={C.white} />
        </TouchableOpacity>
        <Text style={styles.title}>Notification</Text>
      </View>
      <View style={styles.sep} />

      {!n ? (
        <View style={styles.center}>
          {checked ? (
            <>
              <Bell size={36} color="rgba(255,255,255,0.12)" />
              <Text style={styles.emptyText}>This notification is no longer available.</Text>
            </>
          ) : (
            <ActivityIndicator size="small" color={C.cyan} />
          )}
        </View>
      ) : (
        <>
          <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent}>
            <View style={styles.metaCard}>
              <View style={styles.metaRow}>
                <Text style={styles.metaLabel}>Received:</Text>
                <Text style={styles.metaValue}>{receivedAt(n.created_at)} ({timeAgo(n.created_at)})</Text>
              </View>
              <View style={styles.metaRow}>
                <Text style={styles.metaLabel}>Subject:</Text>
                <Text style={styles.metaValue}>{n.title}</Text>
              </View>
            </View>

            <View style={styles.divider} />

            <View style={styles.message}>
              <View style={styles.iconCircle}>
                <Bell size={24} color={C.cyan} />
              </View>
              <Text style={styles.body} selectable>{n.body}</Text>
            </View>

            {fields.length > 0 && (
              <View style={styles.fields}>
                {fields.map((f, i) => (
                  <View key={f.label} style={[styles.fieldRow, i > 0 && styles.fieldRowBorder]}>
                    <Text style={styles.fieldLabel}>{f.label}</Text>
                    <Text style={styles.fieldValue}>{f.value}</Text>
                  </View>
                ))}
              </View>
            )}
          </ScrollView>

          {bookingId && (
            <View style={[styles.footer, { paddingBottom: insets.bottom + 16 }]}>
              <TouchableOpacity
                activeOpacity={0.85}
                style={styles.actionBtn}
                onPress={() => router.push({ pathname: '/driver/maps/[bookingId]', params: { bookingId } })}
              >
                <Text style={styles.actionText}>Open booking</Text>
                <ChevronRight size={16} color={C.bg} />
              </TouchableOpacity>
            </View>
          )}
        </>
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: C.bg },
  header: {
    flexDirection: 'row', alignItems: 'center', gap: 8,
    paddingHorizontal: 16, paddingTop: 12, paddingBottom: 12,
  },
  backBtn: { padding: 4, borderRadius: 8 },
  title: { color: C.white, fontSize: 26, fontWeight: '900', letterSpacing: -0.5, flex: 1 },
  sep: { height: 1, backgroundColor: C.border, marginHorizontal: 16 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 32, gap: 12 },
  emptyText: { color: C.muted, fontSize: 13, textAlign: 'center' },
  scroll: { flex: 1 },
  scrollContent: { padding: 16, paddingBottom: 24, gap: 20 },
  metaCard: { backgroundColor: 'rgba(255,255,255,0.04)', borderRadius: 12, paddingHorizontal: 14, paddingVertical: 12, gap: 8 },
  metaRow: { flexDirection: 'row', gap: 12 },
  metaLabel: { color: 'rgba(255,255,255,0.6)', fontSize: 13, fontWeight: '700', width: 72 },
  metaValue: { color: 'rgba(255,255,255,0.85)', fontSize: 13, flex: 1 },
  divider: { height: 1, backgroundColor: 'rgba(255,255,255,0.06)' },
  message: { alignItems: 'center', gap: 16 },
  iconCircle: {
    width: 56, height: 56, borderRadius: 28,
    alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(77,249,237,0.1)',
  },
  body: { color: C.white, fontSize: 16, fontWeight: '600', lineHeight: 24, textAlign: 'center' },
  fields: { borderWidth: 1, borderColor: 'rgba(255,255,255,0.06)', backgroundColor: 'rgba(255,255,255,0.02)', borderRadius: 12 },
  fieldRow: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', gap: 12, paddingHorizontal: 14, paddingVertical: 10 },
  fieldRowBorder: { borderTopWidth: 1, borderTopColor: 'rgba(255,255,255,0.05)' },
  fieldLabel: { color: 'rgba(255,255,255,0.35)', fontSize: 10, fontWeight: '700', letterSpacing: 1.5, textTransform: 'uppercase', flexShrink: 0 },
  fieldValue: { color: 'rgba(255,255,255,0.8)', fontSize: 13, textAlign: 'right', flex: 1 },
  footer: { borderTopWidth: 1, borderTopColor: C.border, paddingHorizontal: 16, paddingTop: 12, backgroundColor: C.bg },
  actionBtn: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6,
    backgroundColor: C.cyan, borderRadius: 12, paddingVertical: 14,
  },
  actionText: { color: C.bg, fontSize: 13, fontWeight: '800', letterSpacing: 1.2, textTransform: 'uppercase' },
})
