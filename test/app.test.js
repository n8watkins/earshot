import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { startMocks } from './mocks.js';

const PORT = 4790 + Math.floor(Math.random() * 100);
const URL_ = `http://127.0.0.1:${PORT}`;
const HOUR = 3_600_000;
const data = mkdtempSync(path.join(tmpdir(), 'earshot-'));
let mocks; let app; let log = '';

async function launch() {
  app = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/server.js'], { env: {
    PATH: process.env.PATH, PORT, DATA_DIR: data, SYNC_MS: 600_000, POLL_MS: 100,
    CALENDAR_ICAL_URL: `${mocks.base}/cal.ics`, ATTENDEE_URL: mocks.base, ATTENDEE_API_KEY: 'att-key',
    DEEPGRAM_URL: mocks.base, DEEPGRAM_API_KEY: 'dg', ANTHROPIC_BASE_URL: mocks.base, ANTHROPIC_API_KEY: 'sk-test',
  } });
  app.stdout.on('data', (d) => { log += d; }); app.stderr.on('data', (d) => { log += d; });
  await until(async () => (await fetch(`${URL_}/api/home`).catch(() => null))?.ok);
}
async function until(fn, label = 'condition') {
  for (let i = 0; i < 100; i++) { const value = await fn(); if (value) return value; await new Promise((r) => setTimeout(r, 50)); }
  throw new Error(`Timed out waiting for ${label}\n${log}`);
}
const call = async (method, p, body, headers = {}) => {
  const r = await fetch(URL_ + p, { method, headers: { 'x-earshot': '1', ...headers }, body: body instanceof Buffer ? body : body && JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const home = async () => (await call('GET', '/api/home')).body;
const sync = () => call('POST', '/api/sync');

before(async () => { mocks = await startMocks(); await launch(); });
after(() => { app.kill(); mocks.close(); rmSync(data, { recursive: true, force: true }); });

test('books notetakers from the calendar and follows changes', async () => {
  const { state } = mocks;
  const start = Math.floor(Date.now() / 1000) * 1000 + 3 * HOUR;
  state.events = [
    { uid: 'meet', title: 'Weekly review', start, url: 'https://meet.google.com/abc-defg-hij' },
    { uid: 'myzoom', title: 'My Zoom', start, url: 'https://zoom.us/j/1?pwd=a' },
    { uid: 'theirzoom', title: 'Their Zoom', start, url: 'https://zoom.us/j/2?pwd=b', organizer: 'x@other.com' },
    { uid: 'far', title: 'Far away', start: start + 72 * HOUR, url: 'https://meet.google.com/zzz-zzzz-zzz' },
  ];
  await sync(); await sync();
  assert.equal(state.created.length, 2, 'one each, no duplicates, none for a Zoom call hosted elsewhere or beyond two days');
  const [meet, zoom] = ['meet.google', 'zoom.us'].map((s) => state.created.find((b) => b.meeting_url.includes(s)));
  assert.equal(Date.parse(meet.join_at), start);
  assert.deepEqual(meet.transcription_settings, { meeting_closed_captions: { merge_consecutive_captions: true } });
  assert.deepEqual(zoom.transcription_settings, { deepgram: { language: 'multi' } });
  assert.match(meet.bot_chat_message.message, /recording/);
  assert.equal((await home()).upcoming.find((m) => m.title === 'Their Zoom').plan.reason, 'zoom-external');

  state.events[0].start += HOUR; // moved
  state.events.splice(1, 1); // cancelled
  await sync();
  assert.equal(state.cancelled.length, 2);
  assert.equal(Date.parse(state.created.at(-1).join_at), start + HOUR);

  state.calendarDown = true;
  await sync();
  assert.equal(state.cancelled.length, 2, 'a calendar outage cancels nothing');
  assert.equal((await home()).calendar.ok, false);
  state.calendarDown = false;

  const review = (await home()).upcoming.find((m) => m.title === 'Weekly review');
  await call('PATCH', `/api/meetings/${review.id}`, { bot: false });
  assert.equal(state.cancelled.length, 3);
  await sync();
  assert.equal((await home()).upcoming.find((m) => m.id === review.id).booked, false, 'your choice sticks');
  state.dropNextCreate = true; // the request works but its answer is lost
  await call('PATCH', `/api/meetings/${review.id}`, { bot: true });
  await sync();
  assert.equal((await home()).upcoming.find((m) => m.id === review.id).booked, true);
  assert.equal([...state.bots.values()].length, 1, 'the same notetaker is picked up again');
});

test('a pasted link goes from joining to finished notes', async () => {
  const { state } = mocks;
  assert.equal((await call('POST', '/api/meetings', { url: 'https://example.com' })).status, 400);
  const { body: m } = await call('POST', '/api/meetings', { url: 'https://meet.google.com/qqq-qqqq-qqq' });
  assert.equal(state.created.at(-1).join_at, undefined);
  const bot = [...state.bots.values()].at(-1);
  const get = async () => (await call('GET', `/api/meetings/${m.id}`)).body;
  bot.state = 'waiting_room';
  await until(async () => (await get()).status === 'waiting', 'waiting');
  bot.state = 'joined_recording';
  await until(async () => (await get()).segments.length, 'live transcript');
  Object.assign(bot, { state: 'ended', transcription_state: 'complete', recording_state: 'complete' });
  const done = await until(async () => { const x = await get(); return x.notes && x; }, 'notes');
  assert.equal(done.status, 'done');
  assert.deepEqual(done.segments.map((s) => [s.speaker, s.start_ms, s.end_ms, s.text]), [
    ['Priya', 2000, 5000, 'Shall we ship the pricing page on Thursday?'],
    ['Sam', 6000, 9500, 'Yes. I will send the final copy tomorrow. Before lunch.']]);
  assert.equal(done.notes.action_items[0].owner, 'Sam');

  const part = await fetch(`${URL_}/api/meetings/${m.id}/recording`, { headers: { Range: 'bytes=5-9' } });
  assert.equal(part.status, 206); assert.equal(await part.text(), 'video');

  assert.equal((await call('GET', '/api/search?q=final%20cop')).body[0].id, m.id);
  assert.deepEqual((await call('GET', '/api/search?q=%22%20OR%20*')).body, []);
  await call('PATCH', `/api/meetings/${m.id}`, { rename: { from: 'Sam', to: 'Samira' } });
  await call('PATCH', `/api/meetings/${m.id}`, { action: { index: 0, done: true } });
  const text = await (await fetch(`${URL_}/api/meetings/${m.id}/transcript.md`)).text();
  assert.match(text, /\*\*Samira\*\* \[0:06\]/); assert.match(text, /- \[x\] Send the final copy/);
  assert.match((await call('POST', `/api/meetings/${m.id}/ask`, { question: 'When?' })).body.answer, /\[0:06\]/);

  await call('DELETE', `/api/meetings/${m.id}`);
  assert.deepEqual(state.deleted, [bot.id]);
  assert.equal((await fetch(`${URL_}/api/meetings/${m.id}/recording`)).status, 404);
  assert.deepEqual((await call('GET', '/api/search?q=pricing')).body, []);
});

test('explains why Zoom kept the notetaker out', async () => {
  const { body: m } = await call('POST', '/api/meetings', { url: 'https://zoom.us/j/77?pwd=x' });
  const bot = [...mocks.state.bots.values()].at(-1);
  const heard = mocks.state.utterances; mocks.state.utterances = [];
  Object.assign(bot, { state: 'fatal_error', events: [{ type: 'could_not_join_meeting', sub_type: 'unpublished_zoom_app' }] });
  const failed = await until(async () => { const x = (await call('GET', `/api/meetings/${m.id}`)).body; return x.status === 'failed' && x; }, 'failure');
  assert.match(failed.note, /Record this one from your computer/);
  mocks.state.utterances = heard;
});

test('a computer recording survives a restart and is transcribed by side', async () => {
  const { body: m } = await call('POST', '/api/recordings', { title: 'Client call' });
  await call('POST', `/api/recordings/${m.id}/piece`, Buffer.from('one'));
  await call('POST', `/api/recordings/${m.id}/piece`, Buffer.from('two'));
  app.kill(); await new Promise((r) => app.once('exit', r)); await launch();
  const done = await until(async () => { const x = (await call('GET', `/api/meetings/${m.id}`)).body; return x.status === 'done' && x.notes && x; }, 'transcript');
  assert.deepEqual(done.segments.map((s) => s.speaker), ['You', 'Speaker 1']);
  const sent = mocks.state.deepgram.at(-1);
  assert.equal(sent.raw.toString(), 'onetwo'); assert.equal(sent.query.multichannel, 'true');
  const up = await call('POST', '/api/upload?name=..%2F..%2Fold%20call.mp3', Buffer.from('abc'));
  assert.equal(up.body.title, 'old call');
  await until(async () => mocks.state.deepgram.at(-1).type === 'audio/mpeg', 'upload');
  assert.equal((await call('POST', '/api/upload?name=x.exe', Buffer.from('abc'))).status, 400);
});

test('keeps other sites out and keys hidden', async () => {
  assert.equal((await fetch(`${URL_}/api/sync`, { method: 'POST' })).status, 403);
  assert.equal((await call('POST', '/api/sync', undefined, { Origin: 'https://evil.example' })).status, 403);
  const rebound = await new Promise((resolve) => http.get({ port: PORT, host: '127.0.0.1', path: '/api/home', headers: { Host: 'evil.example' } }, (r) => { r.resume(); resolve(r.statusCode); }));
  assert.equal(rebound, 403);
  const settings = JSON.stringify((await call('GET', '/api/settings')).body);
  assert.ok(!settings.includes('att-key') && !settings.includes('cal.ics') && !settings.includes('sk-test'));
  assert.equal((await fetch(`${URL_}/data/earshot.db`)).status, 404);
  assert.equal((await call('PUT', '/api/settings', { calendarUrl: 'https://calendar.google.com/calendar/u/0/r' })).status, 400);
});
