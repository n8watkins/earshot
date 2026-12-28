import { db } from './db.js';

// secret: never sent back to the browser, only whether it is set.
const FIELDS = {
  calendarUrl: { env: 'CALENDAR_ICAL_URL', secret: true },
  ownerEmail: { env: 'OWNER_EMAIL' },
  autoJoin: { env: 'AUTO_JOIN', default: 'on' },
  botName: { env: 'BOT_NAME', default: 'Earshot notetaker (recording)' },
  announce: { env: 'ANNOUNCE', default: 'on' },
  attendeeKey: { env: 'ATTENDEE_API_KEY', secret: true },
  attendeeUrl: { env: 'ATTENDEE_URL', default: 'https://app.attendee.dev' },
  callTranscript: { env: 'CALL_TRANSCRIPT', default: 'captions' },       // captions | whisper
  recordingFormat: { env: 'RECORDING_FORMAT', default: 'mp4' },          // mp4 | mp3
  zoomExternal: { env: 'ZOOM_EXTERNAL', default: 'off' },
  whisperModel: { env: 'WHISPER_MODEL' },                                // empty = the most accurate one
  language: { env: 'TRANSCRIPT_LANGUAGE', default: 'multi' },
  anthropicKey: { env: 'ANTHROPIC_API_KEY', secret: true },
  anthropicModel: { env: 'ANTHROPIC_MODEL', default: 'claude-opus-5-6' },
};

export function get(key) {
  const field = FIELDS[key];
  if (process.env[field.env]) return process.env[field.env];
  return db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value || field.default || '';
}

const isHttps = (value) => { try { return new URL(value).protocol === 'https:'; } catch { return false; } };

export function save(changes) {
  for (const [key, raw] of Object.entries(changes)) {
    if (!FIELDS[key]) throw new Error(`Unknown setting: ${key}`);
    if (typeof raw !== 'string') throw new Error(`${key} must be text`);
    let value = raw.trim();
    if (key === 'calendarUrl' && value) {
      value = value.replace(/^webcal:/i, 'https:');
      if (!isHttps(value)) throw new Error('The calendar address should start with https:// and end in .ics');
      if (/calendar\.google\.com\/calendar\/(u\/\d+\/)?(r|embed)/.test(value)) {
        throw new Error('That is the calendar web page. Copy the "Secret address in iCal format" instead; it ends in basic.ics');
      }
    }
    if (key === 'attendeeUrl' && value) {
      value = value.replace(/\/+$/, '');
      if (!/^https?:\/\//.test(value)) throw new Error('The Attendee address should start with https://');
    }
    if (value) {
      db.prepare('INSERT INTO settings VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
    } else {
      db.prepare('DELETE FROM settings WHERE key = ?').run(key);
    }
  }
}

export function publicView() {
  const view = {};
  for (const [key, field] of Object.entries(FIELDS)) {
    view[key] = field.secret ? { set: Boolean(get(key)) } : { value: get(key) };
    if (process.env[field.env]) view[key].fromEnv = true;
  }
  return view;
}
