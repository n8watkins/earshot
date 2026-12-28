import test from 'node:test';
import assert from 'node:assert/strict';
import { findMeetingLink, parseCalendar } from '../src/calendar.js';

const wrap = (events, name = 'me@example.com') => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Google Inc//Google Calendar//EN', `X-WR-CALNAME:${name}`,
  'BEGIN:VTIMEZONE', 'TZID:America/New_York',
  'BEGIN:DAYLIGHT', 'TZOFFSETFROM:-0500', 'TZOFFSETTO:-0400', 'TZNAME:EDT', 'DTSTART:19700308T020000', 'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU', 'END:DAYLIGHT',
  'BEGIN:STANDARD', 'TZOFFSETFROM:-0400', 'TZOFFSETTO:-0500', 'TZNAME:EST', 'DTSTART:19701101T020000', 'RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU', 'END:STANDARD',
  'END:VTIMEZONE', ...events.flatMap((e) => ['BEGIN:VEVENT', ...e, 'END:VEVENT']), 'END:VCALENDAR'].join('\r\n');
const FROM = Date.parse('2026-03-02T00:00:00Z');
const TO = Date.parse('2026-03-16T00:00:00Z');
const iso = (calls) => calls.map((c) => new Date(c.start_ms).toISOString());
const MEET = 'X-GOOGLE-CONFERENCE:https://meet.google.com/abc-defg-hij';

test('finds links in the forms calendars use', () => {
  assert.deepEqual(findMeetingLink('Join: https://meet.google.com/abc-defg-hij?authuser=0'), { platform: 'meet', url: 'https://meet.google.com/abc-defg-hij' });
  assert.equal(findMeetingLink('<a href="https://us02web.zoom.us/j/123456?pwd=aB.1&amp;x=1">go</a>').url, 'https://us02web.zoom.us/j/123456?pwd=aB.1&x=1');
  assert.equal(findMeetingLink('https://www.google.com/url?q=https%3A%2F%2Fzoom.us%2Fj%2F99%3Fpwd%3Dz&sa=D').url, 'https://zoom.us/j/99?pwd=z');
  assert.equal(findMeetingLink('https://acme.zoom.us/j/5.').url, 'https://acme.zoom.us/j/5');
  assert.equal(findMeetingLink('https://evilzoom.us/j/1 https://meet.google.com/new'), null);
  assert.equal(findMeetingLink(''), null);
});

test('weekly series keeps local time across daylight saving, honours removed and moved dates', () => {
  const calls = parseCalendar(wrap([
    ['UID:s1', 'SUMMARY:Standup', 'DTSTART;TZID=America/New_York:20260105T090000', 'DTEND;TZID=America/New_York:20260105T093000', 'RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR', 'EXDATE;TZID=America/New_York:20260304T090000', MEET],
    ['UID:s1', 'SUMMARY:Standup (moved)', 'RECURRENCE-ID;TZID=America/New_York:20260306T090000', 'DTSTART;TZID=America/New_York:20260306T150000', 'DTEND;TZID=America/New_York:20260306T153000', MEET],
    ['UID:s1', 'SUMMARY:Pulled in', 'RECURRENCE-ID;TZID=America/New_York:20260330T090000', 'DTSTART;TZID=America/New_York:20260314T100000', 'DTEND;TZID=America/New_York:20260314T103000', MEET],
  ]), FROM, TO);
  assert.deepEqual(iso(calls), ['2026-03-02T14:00:00.000Z', '2026-03-06T20:00:00.000Z', '2026-03-09T13:00:00.000Z', '2026-03-11T13:00:00.000Z', '2026-03-13T13:00:00.000Z', '2026-03-14T14:00:00.000Z']);
  assert.equal(calls[1].title, 'Standup (moved)');
  assert.equal(new Set(calls.map((c) => c.key)).size, 6);
});

test('skips cancelled, all-day and link-free events; knows host and declined', () => {
  const t = ['DTSTART:20260303T150000Z', 'DTEND:20260303T160000Z'];
  const calls = parseCalendar(wrap([
    ['UID:a', ...t, 'STATUS:CANCELLED', MEET], ['UID:b', 'DTSTART;VALUE=DATE:20260303', 'DTEND;VALUE=DATE:20260304', MEET], ['UID:c', ...t, 'SUMMARY:Dentist'],
    ['UID:mine', ...t, 'SUMMARY:Mine', 'ORGANIZER;CN=Me:mailto:Me@example.com', 'LOCATION:https://zoom.us/j/1', MEET],
    ['UID:theirs', ...t, 'SUMMARY:Theirs', 'ORGANIZER:mailto:them@other.com', 'ATTENDEE;PARTSTAT=DECLINED:mailto:me@example.com', 'DESCRIPTION:Zoom\\nhttps://zoom.us/j/2?pwd=q\\nbye'],
  ]), FROM, TO);
  assert.deepEqual(calls.map((c) => [c.title, c.platform, c.hosted_by_me, c.declined]), [['Mine', 'zoom', 1, 0], ['Theirs', 'zoom', 0, 1]]);
  assert.equal(calls[1].url, 'https://zoom.us/j/2?pwd=q');
});

test('a single invitation to someone else’s series is still found', () => {
  const calls = parseCalendar(wrap([['UID:x', 'RECURRENCE-ID:20260305T100000Z', 'DTSTART:20260305T100000Z', 'DTEND:20260305T110000Z', MEET]]), FROM, TO);
  assert.equal(calls.length, 1);
});
