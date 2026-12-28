import { get } from './settings.js';
import { joinTurns } from './turns.js';

/** Client for Attendee, the service that puts a notetaker into Meet and Zoom calls. */
async function call(method, path, body) {
  const key = get('attendeeKey');
  if (!key) throw new Error('Add your Attendee key in Settings so the notetaker can join calls');
  let response;
  try {
    response = await fetch(`${get('attendeeUrl')}/api/v1${path}`, {
      method,
      headers: { Authorization: `Token ${key}`, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new Error('Could not reach Attendee. Earshot will try again.');
  }
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* error pages are HTML */ }
  if (!response.ok) {
    const detail = response.status === 401 || response.status === 403
      ? 'Attendee rejected the key. Check it in Settings.'
      : `Attendee said: ${describeError(data) || `error ${response.status}`}`;
    throw Object.assign(new Error(detail), { status: response.status });
  }
  return data;
}

function describeError(data) {
  if (!data) return '';
  if (typeof data === 'string') return data;
  if (Array.isArray(data)) return data.map(describeError).join(' ');
  return Object.entries(data).map(([k, v]) =>
    (['error', 'detail', 'non_field_errors'].includes(k) ? '' : `${k}: `) + describeError(v)).join(' ').slice(0, 400);
}

export const check = () => call('GET', '/bots');
export const getBot = (id) => call('GET', `/bots/${encodeURIComponent(id)}`);
export const getTranscript = (id) => call('GET', `/bots/${encodeURIComponent(id)}/transcript`);
export const getRecording = (id) => call('GET', `/bots/${encodeURIComponent(id)}/recording`);
export const cancelBot = (id) => call('DELETE', `/bots/${encodeURIComponent(id)}`);
export const leave = (id) => call('POST', `/bots/${encodeURIComponent(id)}/leave`, {});
export const deleteData = (id) => call('POST', `/bots/${encodeURIComponent(id)}/delete_data`, {});

/** joinAt null means join now. */
export async function createBot(meeting, joinAt) {
  const key = `earshot-${meeting.id}`;
  const body = {
    meeting_url: meeting.url,
    bot_name: get('botName'),
    deduplication_key: key,
    transcription_settings: { meeting_closed_captions: { merge_consecutive_captions: true } },
    recording_settings: {
      ...(get('recordingFormat') === 'mp3' ? { format: 'mp3' } : { format: 'mp4', resolution: '720p' }),
      record_participant_speech_start_stop_events: true, // who spoke when, for transcripts made on this computer
    },
    ...(meeting.platform === 'zoom' && { zoom_settings: { sdk: 'web' } }), // the only Zoom client with captions
  };
  if (joinAt) body.join_at = new Date(joinAt).toISOString();
  if (get('announce') === 'on') {
    body.bot_chat_message = { to: 'everyone', message: 'Hi, I am recording and transcribing this call. Ask the host to remove me if you would rather not be recorded.' };
  }
  try {
    return await call('POST', '/bots', body);
  } catch (error) {
    // An earlier request may have worked even though its answer never arrived.
    if (error.status === 400) {
      const existing = await call('GET', `/bots?deduplication_key=${encodeURIComponent(key)}`).catch(() => null);
      const bot = existing?.results?.find((b) => !['ended', 'fatal_error', 'data_deleted'].includes(b.state));
      if (bot) return bot;
    }
    throw error;
  }
}

/** Speaker turns with times counted from the start of the recording. */
export function toSegments(utterances, recordingStartMs) {
  const spoken = utterances
    .map((u) => ({
      speaker: u.speaker_name || 'Unknown speaker',
      at: u.timestamp_ms,
      length: u.duration_ms,
      text: (typeof u.transcription === 'string' ? u.transcription : u.transcription?.transcript || '').trim(),
    }))
    .filter((u) => u.text)
    .sort((a, b) => a.at - b.at);
  if (!spoken.length) return [];
  const zero = recordingStartMs || spoken[0].at;
  return joinTurns(spoken.map((u) => {
    const start_ms = Math.max(0, u.at - zero);
    return { speaker: u.speaker, start_ms, end_ms: start_ms + Math.max(0, u.length || 0), text: u.text };
  }));
}

/** Who spoke when, with times counted from the start of the recording. */
export async function getSpoken(id, recordingStartMs) {
  const events = [];
  let query = '';
  do {
    const page = await call('GET', `/bots/${encodeURIComponent(id)}/participant_events${query}`);
    events.push(...page.results);
    query = page.next ? new URL(page.next).search : '';
  } while (query);
  const spoken = []; const open = new Map();
  for (const e of events.sort((a, b) => a.timestamp_ms - b.timestamp_ms)) {
    const at = e.timestamp_ms - recordingStartMs;
    if (e.event_type === 'speech_start' && !open.has(e.participant_uuid)) {
      const span = { speaker: e.participant_name || 'Unknown speaker', start_ms: at, end_ms: Infinity };
      open.set(e.participant_uuid, span); spoken.push(span);
    } else if (['speech_stop', 'leave'].includes(e.event_type) && open.has(e.participant_uuid)) {
      open.get(e.participant_uuid).end_ms = at;
      open.delete(e.participant_uuid);
    }
  }
  return spoken;
}

const REASONS = [
  [/unpublished_zoom/, 'Zoom only lets this notetaker into calls hosted from your own Zoom account. Record this one from your computer instead.'],
  [/zoom_authorization/, 'Zoom rejected the app details saved in Attendee. Check the Zoom client ID and secret there.'],
  [/request_to_join_denied/, 'Someone in the call declined to let the notetaker in.'],
  [/waiting_room_timeout/, 'Nobody let the notetaker in from the waiting room.'],
  [/waiting_for_host|not_started/, 'The host never started the call.'],
  [/meeting_not_found/, 'The meeting link did not lead to a call.'],
  [/login_required/, 'This call only lets signed-in people join, so the notetaker could not enter.'],
];

export function failureReason(bot) {
  const event = [...(bot.events || [])].reverse().find((e) => /could_not_join|fatal/.test(`${e.type} ${e.sub_type}`));
  const code = `${event?.type || ''} ${event?.sub_type || ''}`;
  const known = REASONS.find(([pattern]) => pattern.test(code));
  return known ? known[1] : `The notetaker could not finish this call${event?.sub_type ? ` (${event.sub_type.replaceAll('_', ' ')})` : ''}.`;
}
