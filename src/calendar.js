import ICAL from 'ical.js';

const MEET = /https?:\/\/meet\.google\.com\/([a-z]{3}-[a-z]{4}-[a-z]{3})/i;
const ZOOM = /https?:\/\/(?:[\w-]+\.)?zoom\.us\/(?:j|w|my|wc\/join)\/[^\s<>"'\\)\]]+/i;

/** Finds the first Meet or Zoom link in free text (calendar descriptions hold HTML and wrapped links). */
export function findMeetingLink(text) {
  if (!text) return null;
  let plain = String(text).replace(/&amp;/gi, '&');
  if (/google\.com\/url\?/i.test(plain)) {
    plain = plain.replace(/https?:\/\/www\.google\.com\/url\?[^\s<>"']*/gi, (link) => {
      try { return new URL(link).searchParams.get('q') || link; } catch { return link; }
    });
  }
  const zoom = plain.match(ZOOM);
  const meet = plain.match(MEET);
  if (zoom && (!meet || zoom.index < meet.index)) return { platform: 'zoom', url: zoom[0].replace(/[.,;]+$/, '') };
  if (meet) return { platform: 'meet', url: `https://meet.google.com/${meet[1].toLowerCase()}` };
  return null;
}

const email = (value) => String(value || '').replace(/^mailto:/i, '').trim().toLowerCase();

function describe(event, start, end, key, owner) {
  const component = event.component;
  const text = (name) => component.getFirstPropertyValue(name);
  if (String(text('status') || '').toUpperCase() === 'CANCELLED' || start.isDate) return null;
  // The location wins: Google adds a Meet link by itself even when the call is on Zoom.
  const link = [event.location, text('x-google-conference'), text('url'), event.description]
    .map(findMeetingLink).find(Boolean);
  if (!link) return null;
  const organizer = email(text('organizer'));
  const me = component.getAllProperties('attendee').find((a) => email(a.getFirstValue()) === owner);
  return {
    key,
    title: event.summary || 'Untitled meeting',
    start_ms: start.toJSDate().getTime(),
    end_ms: (end || start).toJSDate().getTime(),
    ...link,
    hosted_by_me: !owner ? null : (!organizer || organizer === owner) ? 1 : 0,
    declined: me?.getParameter('partstat')?.toUpperCase() === 'DECLINED' ? 1 : 0,
  };
}

/** Turns an iCal feed into the individual calls that fall between two moments. */
export function parseCalendar(ics, fromMs, toMs, ownerEmail = '') {
  const calendar = new ICAL.Component(ICAL.parse(ics));
  if (calendar.name !== 'vcalendar') throw new Error('That address did not return a calendar');
  for (const zone of calendar.getAllSubcomponents('vtimezone')) ICAL.TimezoneService.register(zone);

  // Google names a primary calendar after its owner's address.
  const calendarName = String(calendar.getFirstPropertyValue('x-wr-calname') || '');
  const owner = email(ownerEmail || (/^\S+@\S+\.\S+$/.test(calendarName) ? calendarName : ''));

  const byUid = new Map();
  for (const component of calendar.getAllSubcomponents('vevent')) {
    const uid = component.getFirstPropertyValue('uid');
    if (!byUid.has(uid)) byUid.set(uid, { master: null, changed: [] });
    const group = byUid.get(uid);
    if (component.hasProperty('recurrence-id')) group.changed.push(component);
    else group.master = component;
  }

  const found = new Map();
  const add = (event, start, end, key) => {
    const startMs = start.toJSDate().getTime();
    const endMs = (end || start).toJSDate().getTime();
    if (endMs < fromMs || startMs > toMs) return;
    const call = describe(event, start, end, key, owner);
    if (call) found.set(key, call);
  };
  const instanceKey = (uid, time) => `${uid}|${time.toJSDate().toISOString()}`;

  for (const [uid, { master, changed }] of byUid) {
    try {
      if (master) {
        const event = new ICAL.Event(master, { exceptions: changed });
        if (!event.isRecurring()) {
          add(event, event.startDate, event.endDate, uid);
          continue;
        }
        const occurrences = event.iterator();
        for (let next = occurrences.next(); next; next = occurrences.next()) {
          if (next.toJSDate().getTime() > toMs) break;
          const o = event.getOccurrenceDetails(next);
          add(o.item, o.startDate, o.endDate, instanceKey(uid, o.recurrenceId));
        }
      }
      // Covers single invitations to a series, and occurrences moved into the window from outside it.
      for (const component of changed) {
        const event = new ICAL.Event(component);
        add(event, event.startDate, event.endDate, instanceKey(uid, event.recurrenceId));
      }
    } catch (error) {
      console.error(`Skipped one calendar event that could not be read: ${error.message}`);
    }
  }
  return [...found.values()].sort((a, b) => a.start_ms - b.start_ms);
}

export async function fetchCalendar(url) {
  let response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  } catch {
    throw new Error('Could not reach the calendar address. Check your internet connection.'); // never echo the secret URL
  }
  if (response.status === 404) throw new Error('Google says that calendar address does not exist. Copy the secret iCal address again.');
  if (!response.ok) throw new Error(`The calendar address answered with error ${response.status}`);
  const body = await response.text();
  if (!body.trimStart().startsWith('BEGIN:VCALENDAR')) throw new Error('That address is not an iCal feed. It should end in .ics');
  return body;
}
