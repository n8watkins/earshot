import { createWriteStream } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import path from 'node:path';
import { db, REC_DIR, createMeeting, updateMeeting, getMeeting, getSegments, replaceSegments } from './db.js';
import { get } from './settings.js';
import { fetchCalendar, parseCalendar } from './calendar.js';
import * as attendee from './attendee.js';
import { transcribe } from './whisper.js';
import { writeNotes } from './notes.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const LOOK_AHEAD = 7 * 24 * HOUR;
const BOOK_AHEAD = 48 * HOUR; // notetakers are booked this early, so the computer can be off when the call starts
const LIVE = ['joining', 'waiting', 'recording', 'processing'];

export const calendarState = { ok: null, message: '', checked_ms: null };

// Everything that books or cancels a notetaker runs one at a time, so a call never gets two.
let queue = Promise.resolve();
const inOrder = (fn) => (queue = queue.then(fn, fn));

/** Whether the notetaker should join, and why not when it shouldn't. */
export function plan(m) {
  if (!m.url) return { join: false, reason: 'no-link' };
  if (m.bot_choice !== null) return { join: m.bot_choice === 1, reason: 'choice' };
  if (m.declined) return { join: false, reason: 'declined' };
  if (get('autoJoin') !== 'on') return { join: false, reason: 'auto-off' };
  if (m.platform === 'zoom' && m.hosted_by_me === 0 && get('zoomExternal') !== 'on') return { join: false, reason: 'zoom-external' };
  return { join: true, reason: 'auto' };
}

export const syncCalendar = () => inOrder(async () => {
  if (!get('calendarUrl')) {
    Object.assign(calendarState, { ok: null, message: '', checked_ms: null });
    await bookAll();
    return;
  }
  const now = Date.now();
  let calls;
  try {
    calls = parseCalendar(await fetchCalendar(get('calendarUrl')), now, now + LOOK_AHEAD, get('ownerEmail'));
    Object.assign(calendarState, { ok: true, message: '', checked_ms: now });
  } catch (error) {
    // Keep what is already booked: a calendar outage is no reason to cancel notetakers.
    Object.assign(calendarState, { ok: false, message: error.message, checked_ms: now });
    await bookAll();
    return;
  }
  const seen = new Set();
  for (const { key, ...call } of calls) {
    seen.add(key);
    const row = db.prepare('SELECT * FROM meetings WHERE calendar_key = ?').get(key);
    if (!row) createMeeting({ calendar_key: key, source: 'calendar', ...call });
    else if (row.status === 'upcoming') updateMeeting(row.id, call);
  }
  for (const row of db.prepare(`SELECT * FROM meetings WHERE source = 'calendar' AND status = 'upcoming'`).all()) {
    if (seen.has(row.calendar_key)) continue;
    const ranOut = row.end_ms < now;
    if (ranOut && row.bot_id) continue; // the poller finds out how that call went
    if (row.bot_id && !(await dropBot(row))) continue;
    db.prepare('DELETE FROM meetings WHERE id = ?').run(row.id);
  }
  await bookAll();
});

async function dropBot(row) {
  try {
    await attendee.cancelBot(row.bot_id);
  } catch (error) {
    if (error.status !== 404) {
      // It may have left the "scheduled" stage already, so ask it to leave instead.
      try { await attendee.leave(row.bot_id); } catch (again) {
        if (!again.status) return false; // offline: try again on the next round
      }
    }
  }
  updateMeeting(row.id, { bot_id: null, bot_start_ms: null, bot_url: null });
  return true;
}

async function bookAll() {
  for (const row of db.prepare(`SELECT * FROM meetings WHERE status = 'upcoming' ORDER BY start_ms`).all()) await book(row);
}

async function book(row) {
  const now = Date.now();
  const { join } = plan(row);
  if (row.bot_id) {
    const moved = row.bot_start_ms !== row.start_ms || row.bot_url !== row.url;
    if (join && !moved) return;
    if (!(await dropBot(row))) return;
    row = getMeeting(row.id);
  }
  if (!join) { if (row.note) updateMeeting(row.id, { note: null }); return; }
  if (!get('attendeeKey') || row.start_ms > now + BOOK_AHEAD || (row.end_ms && row.end_ms - now < 2 * MINUTE)) return;
  const twin = db.prepare(`SELECT 1 FROM meetings WHERE url = ? AND id != ? AND bot_id IS NOT NULL
    AND status NOT IN ('done', 'failed') AND abs(start_ms - ?) < ?`).get(row.url, row.id, row.start_ms, 5 * MINUTE);
  if (twin) return; // the same call sits on the calendar twice
  try {
    const joinNow = row.start_ms - now < 2.5 * MINUTE;
    const bot = await attendee.createBot(row, joinNow ? null : row.start_ms);
    updateMeeting(row.id, { bot_id: bot.id, bot_start_ms: row.start_ms, bot_url: row.url, note: null, ...(joinNow && { status: 'joining' }) });
  } catch (error) {
    updateMeeting(row.id, { note: error.message });
  }
}

/** Sends the notetaker to a pasted link right away. */
export const joinNow = (link, title) => inOrder(async () => {
  const meeting = createMeeting({ source: 'link', title: title || (link.platform === 'zoom' ? 'Zoom call' : 'Google Meet call'), start_ms: Date.now(), ...link, bot_choice: 1 });
  await book(meeting);
  const after = getMeeting(meeting.id);
  if (after.bot_id) return after;
  db.prepare('DELETE FROM meetings WHERE id = ?').run(meeting.id);
  throw new Error(after.note || 'Add your Attendee key in Settings so the notetaker can join calls');
});

export const chooseBot = (id, wanted) => inOrder(async () => {
  const row = updateMeeting(id, { bot_choice: wanted ? 1 : 0 });
  if (row.status === 'upcoming') await book(row);
  return getMeeting(id);
});

export async function sendAway(meeting) {
  await attendee.leave(meeting.bot_id);
}

// ---- following calls as they happen ----

const STATUS = {
  joining: 'joining', waiting_room: 'waiting', leaving: 'processing', post_processing: 'processing',
  joined_not_recording: 'recording', joined_recording: 'recording', joined_recording_paused: 'recording',
  joining_breakout_room: 'recording', leaving_breakout_room: 'recording', joined_recording_permission_denied: 'recording',
};
const STATUS_NOTE = {
  waiting_room: 'The notetaker is in the waiting room. Let it in from the call.',
  joined_not_recording: 'The notetaker is in the call and waiting for the host to allow recording.',
  joined_recording_permission_denied: 'The host did not allow recording.',
  joined_recording_paused: 'Recording is paused.',
};

let polling = false;
export async function pollBots() {
  if (polling || !get('attendeeKey')) return;
  polling = true;
  try {
    const rows = db.prepare(`SELECT * FROM meetings WHERE bot_id IS NOT NULL AND status NOT IN ('done', 'failed')
      AND (status != 'upcoming' OR start_ms < ?)`).all(Date.now() + 3 * MINUTE);
    for (const row of rows) {
      if (transcribing.has(row.id)) continue;
      try { await follow(row); } catch (error) {
        if (error.status === 404) updateMeeting(row.id, { status: 'failed', note: 'Attendee no longer has this notetaker.' });
        else console.error(`Could not check on a notetaker: ${error.message}`);
      }
    }
  } finally {
    polling = false;
  }
}

async function follow(row) {
  const bot = await attendee.getBot(row.bot_id);
  if (getMeeting(row.id)?.bot_id !== row.bot_id) return; // cancelled while we were asking
  if (bot.state === 'data_deleted') {
    updateMeeting(row.id, { status: 'failed', note: 'The recording was deleted from Attendee before it was saved here.' });
  } else if (bot.state === 'ended' || bot.state === 'fatal_error') {
    await collect(row, bot);
  } else if (STATUS[bot.state]) {
    const status = STATUS[bot.state];
    updateMeeting(row.id, { status, note: STATUS_NOTE[bot.state] || null });
    if (status === 'recording' || status === 'processing') await saveTranscript(row, null);
  }
}

async function saveTranscript(row, recordingStart) {
  const segments = attendee.toSegments(await attendee.getTranscript(row.bot_id), recordingStart);
  if (segments.length) replaceSegments(row.id, segments);
  return segments;
}

async function collect(row, bot) {
  const now = Date.now();
  if (!row.ended_seen_ms) row = updateMeeting(row.id, { ended_seen_ms: now });
  const failed = bot.state === 'fatal_error';
  const settled = !['in_progress', 'not_started'].includes(bot.transcription_state) || failed;
  if (!settled && now - row.ended_seen_ms < 10 * MINUTE) {
    updateMeeting(row.id, { status: 'processing', note: null });
    await saveTranscript(row, null);
    return;
  }

  let recordingStart = null;
  let recordingMissing = false;
  if (bot.recording_state === 'complete' || (!failed && bot.recording_state !== 'not_started')) {
    updateMeeting(row.id, { status: 'processing' });
    try {
      const recording = await attendee.getRecording(row.bot_id);
      recordingStart = recording.start_timestamp_ms;
      if (!row.recording) await download(row, recording.url);
    } catch (error) {
      row = updateMeeting(row.id, { recording_tries: row.recording_tries + 1 });
      if (row.recording_tries < 5) return; // the file can take a moment to appear; try again next round
      recordingMissing = true;
      console.error(`Gave up on a recording: ${error.message}`);
    }
  }

  const segments = await saveTranscript(row, recordingStart);
  if (failed && !segments.length) {
    updateMeeting(row.id, { status: 'failed', note: attendee.failureReason(bot) });
    return;
  }
  row = updateMeeting(row.id, { end_ms: Math.max(row.start_ms, row.ended_seen_ms) });
  const note = recordingMissing ? 'The transcript is here, but the recording could not be downloaded from Attendee.'
    : failed ? `The notetaker dropped out early. ${attendee.failureReason(bot)}` : null;
  if (row.recording && (!segments.length || get('callTranscript') === 'whisper')) transcribeCall(row, recordingStart, note);
  else await finish(row.id, note);
}

const showProgress = (id) => (n) => updateMeeting(id, { note: `Turning speech into text on this computer, ${n}% done.` });

/** Runs Whisper on a call the notetaker recorded, while other calls are still being followed. */
const transcribing = new Set();
async function transcribeCall(row, recordingStart, note) {
  transcribing.add(row.id);
  const file = path.join(REC_DIR, row.recording);
  try {
    const spoken = recordingStart ? await attendee.getSpoken(row.bot_id, recordingStart).catch((error) => {
      console.error(`Could not get the speakers' names: ${error.message}`);
      return null;
    }) : null;
    const turns = await transcribe(file, { spoken, onProgress: showProgress(row.id) });
    if (turns.length) replaceSegments(row.id, turns);
    await finish(row.id, note);
  } catch (error) {
    if (getSegments(row.id).length) {
      await finish(row.id, `This is the call's own captions, because Whisper could not run. ${error.message}`);
    } else updateMeeting(row.id, { status: 'failed', note: `The recording is saved, but the call had no captions. ${error.message}` });
  } finally {
    transcribing.delete(row.id);
  }
}

async function download(row, url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(30 * MINUTE) });
  if (!response.ok || !response.body) throw new Error(`download answered ${response.status}`);
  const extension = /\.mp3$/i.test(new URL(url).pathname) ? 'mp3' : 'mp4';
  const name = `${row.id}.${extension}`;
  const partial = path.join(REC_DIR, `${name}.part`);
  try {
    await pipeline(Readable.fromWeb(response.body), createWriteStream(partial, { mode: 0o600 }));
    await rename(partial, path.join(REC_DIR, name));
  } catch (error) {
    await rm(partial, { force: true });
    throw error;
  }
  updateMeeting(row.id, { recording: name, recording_type: extension === 'mp3' ? 'audio/mpeg' : 'video/mp4' });
}

/** Marks a meeting ready, then adds Claude's notes if a key is set. */
async function finish(id, note = null) {
  const segments = getSegments(id);
  if (!segments.length) {
    updateMeeting(id, { status: 'done', note: note || 'Nobody was heard speaking, so there is no transcript.' });
    return;
  }
  updateMeeting(id, { status: 'done', note });
  if (get('anthropicKey')) await makeNotes(id).catch((error) => updateMeeting(id, { note: `The transcript is ready, but the notes failed. ${error.message}` }));
}

export const writingNotes = new Set();
export async function makeNotes(id) {
  if (!get('anthropicKey')) throw new Error('Add a Claude key in Settings to get written notes');
  if (writingNotes.has(id)) return;
  writingNotes.add(id);
  try {
    const notes = await writeNotes(getMeeting(id), getSegments(id));
    if (getMeeting(id)) updateMeeting(id, { notes: JSON.stringify(notes), note: null });
  } finally {
    writingNotes.delete(id);
  }
}

/** Transcribes a recording made on this computer or uploaded. */
export async function processLocal(id) {
  const row = updateMeeting(id, { status: 'processing', note: null });
  try {
    const segments = await transcribe(path.join(REC_DIR, row.recording), { twoSided: row.source !== 'upload', onProgress: showProgress(id) });
    if (!getMeeting(id)) return;
    replaceSegments(id, segments);
    await finish(id);
  } catch (error) {
    updateMeeting(id, { status: 'failed', note: `The recording is saved. ${error.message}` });
  }
}

// If the recording tab is closed or crashes, keep what was captured and transcribe it.
export const lastPiece = new Map();
function rescueAbandoned() {
  for (const row of db.prepare(`SELECT id FROM meetings WHERE source = 'computer' AND status = 'recording'`).all()) {
    const seen = lastPiece.get(row.id);
    if (seen && Date.now() - seen > 2 * MINUTE) {
      lastPiece.delete(row.id);
      updateMeeting(row.id, { end_ms: seen });
      processLocal(row.id);
    }
  }
}

export const isLive = (m) => LIVE.includes(m.status);

export function start() {
  // Pick up recordings that were cut off when the app last closed.
  for (const row of db.prepare(`SELECT * FROM meetings WHERE bot_id IS NULL AND status IN ('recording', 'processing') AND recording IS NOT NULL`).all()) processLocal(row.id);
  const loop = (fn, every) => {
    const run = async () => {
      try { await fn(); } catch (error) { console.error(error); }
      setTimeout(run, every).unref();
    };
    run();
  };
  loop(syncCalendar, Number(process.env.SYNC_MS) || 2 * MINUTE);
  loop(rescueAbandoned, MINUTE / 2);
  loop(pollBots, Number(process.env.POLL_MS) || 10_000);
}
