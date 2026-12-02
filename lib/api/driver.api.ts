import api from './auth.api'
import { cachedFetch } from '../query/useApiQuery'

/**
 * Whether the driver can be given delivery work.
 *
 * There is no on/off switch — the calendar is the driver's opt-in, and the days
 * they tick are the only days operations can put them on a booking. This status
 * records the things that stop work regardless of any plan: 'assigned' while a
 * delivery is in flight (system-owned), and 'on_leave' / 'inactive' when the
 * fleet manager has stood them down. 'available' and 'unavailable' are left over
 * from the old switch and mean nothing beyond "not stopped".
 */
export type DriverAvailabilityStatus =
  | 'available'
  | 'unavailable'
  | 'assigned'
  | 'on_leave'
  | 'inactive'

export interface DriverAvailability {
  driver_id:   string
  status:      DriverAvailabilityStatus
  // True while crewed onto a delivery. Nothing the driver can change from their side.
  on_delivery: boolean
  // True once that delivery is under way (booking 'in_transit'); before that the
  // driver is only assigned. Optional: an older backend doesn't send it.
  in_transit?: boolean
}

/**
 * The driver's plan for one calendar month: the days they can be given a
 * delivery, ticked on the calendar behind the availability pill.
 *
 * These days ARE the opt-in. A day left unticked is a day the driver cannot be
 * assigned, and a month left empty means no work that month — so the calendar is
 * the one thing that decides whether the driver gets given a delivery at all.
 */
export interface DriverAvailabilityMonth {
  driver_id: string
  /** 'YYYY-MM' */
  month: string
  /** Marked days, ascending, as 'YYYY-MM-DD'. */
  days: string[]
  /** Today in Philippine time — the server's day, not the device's. */
  today: string
  /**
   * The days of this month the driver may change right now; every other day is
   * read-only. Optional: an older backend doesn't send it (then today onward).
   */
  editable?: string[]
  /** Days of this month the driver already has a delivery on; fixed. */
  booked?: string[]
  /** The last day that can be set: one month from today. */
  window_to?: string
  /** No longer used by the app (the weekly lock is gone); older backends send it. */
  week_locked?: boolean
  /**
   * Next month, whose days up to `window_to` are open. Only on a read of the
   * current month.
   */
  next?: DriverAvailabilityMonth | null
}

export const driverApi = {
  getAvailability: async (): Promise<DriverAvailability> => {
    const data = await cachedFetch(['availability'], async () => (await api.get('/driver/availability')).data)
    return data.data
  },

  getAvailabilityDays: async (month: string): Promise<DriverAvailabilityMonth> => {
    const data = await cachedFetch(['availability', 'days', month], async () => (await api.get('/driver/availability/days', { params: { month } })).data)
    return data.data
  },

  // The whole month is sent, not a diff — the calendar screen holds the month,
  // so a save means "these are my days". Days already past are ignored server
  // side, so a stale screen can never rewrite history; a change to any other
  // locked day (a fixed week, next month too early) is refused with the reason.
  setAvailabilityDays: async (month: string, days: string[]): Promise<DriverAvailabilityMonth> => {
    const { data } = await api.put('/driver/availability/days', { month, days })
    return data.data
  },
}
