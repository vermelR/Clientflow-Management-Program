/* The calendar seam.

   Today the Google Calendar connection lives in the signed-in browser:
   there is no server-side credential, so the API cannot reach it and no
   provider is registered here. When one exists, implement this interface
   and call setCalendarProvider() from index.ts. /availability already
   merges whatever it returns, with `source: "calendar"`. */

import type { Instant, LocalDate } from "../time";
import type { Gig } from "../types";

export interface CalendarBusy {
  id: string;
  title: string;
  start: Instant;
  end: Instant;
  /** Set on events ClientFlow itself created, so a gig is never
      reported as clashing with its own calendar entry. */
  gigId?: string;
}

export interface CalendarProvider {
  listBusy(uid: string, from: LocalDate, to: LocalDate): Promise<CalendarBusy[]>;
  /** For gigs on hold or booked. Returns the calendar's event id. */
  createEvent(uid: string, gig: Gig): Promise<{ id: string }>;
  updateEvent(uid: string, eventId: string, gig: Gig): Promise<void>;
  deleteEvent(uid: string, eventId: string): Promise<void>;
}

let provider: CalendarProvider | null = null;
export const calendarProvider = () => provider;
export function setCalendarProvider(p: CalendarProvider | null) { provider = p; }
