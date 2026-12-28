import http from 'node:http';
import { createReadStream, createWriteStream, appendFileSync, writeFileSync } from 'node:fs';
import { rm, stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { timingSafeEqual, createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db, REC_DIR, createMeeting, updateMeeting, getMeeting, getSegments, search } from './db.js';
import * as settings from './settings.js';
import * as worker from './worker.js';
import * as attendee from './attendee.js';
import { findMeetingLink } from './calendar.js';
import * as whisper from './whisper.js';
import { answerQuestion, checkClaude, clock } from './notes.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT) || 4747;
const HOST = process.env.HOST || '127.0.0.1';
const PASSWORD = process.env.APP_PASSWORD || '';
const LOOPBACK = ['127.0.0.1', 'localhost', '::1'].includes(HOST);

if (!LOOPBACK && PASSWORD.length < 12) {
  console.error('Earshot holds private conversations. To open it to other computers, set APP_PASSWORD to at least 12 characters.');
  process.exit(1);
}

class Problem extends Error { constructor(status, message) { super(message); this.status = status; } }

// ---- who may talk to this server ----

const digest = (value) => createHash('sha256').update(value).digest();
function guard(req) {
  const hostname = (req.headers.host || '').replace(/:\d+$/, '');
  // Without a password only this computer's own address is served, so a web page can't reach in through DNS tricks.
  if (!PASSWORD && !['localhost', '127.0.0.1', '[::1]'].includes(hostname)) throw new Problem(403, 'Open Earshot at http://localhost');
  if (PASSWORD) {
    const [, encoded = ''] = (req.headers.authorization || '').split(' ');
    const given = Buffer.from(encoded, 'base64').toString().replace(/^[^:]*:/, '');
    if (!timingSafeEqual(digest(given), digest(PASSWORD))) throw new Problem(401, 'Password needed');
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const origin = req.headers.origin;
    if (origin && new URL(origin).host !== req.headers.host) throw new Problem(403, 'Request came from another site');
    if (req.headers['x-earshot'] !== '1') throw new Problem(403, 'Request did not come from Earshot');
  }
}

// ---- helpers ----

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Problem(413, 'That is too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(req) {
  const body = await readBody(req, 100_000);
  try { return body.length ? JSON.parse(body) : {}; } catch { throw new Problem(400, 'Unreadable request'); }
}

function need(id) {
  const meeting = getMeeting(id);
  if (!meeting) throw new Problem(404, 'That meeting is not here');
  return meeting;
}

const title = (value, fallback) => String(value || '').trim().slice(0, 200) || fallback;

function present(m) {
  const { calendar_key, bot_id, bot_start_ms, bot_url, recording, notes, recording_tries, ended_seen_ms, ...rest } = m;
  return {
    ...rest,
    notes: notes ? JSON.parse(notes) : null,
    has_recording: Boolean(recording) && !(m.status === 'recording'),
    booked: Boolean(bot_id),
    plan: worker.plan(m),
    writing_notes: worker.writingNotes.has(m.id),
  };
}

/** Who spoke when, small enough to draw beside every meeting in the list. */
function lanes(id) {
  return db.prepare('SELECT speaker, start_ms, end_ms FROM segments WHERE meeting_id = ? ORDER BY start_ms').all(id)
    .map((s) => [s.speaker, s.start_ms, s.end_ms]);
}

function asMarkdown(m) {
  const notes = m.notes && JSON.parse(m.notes);
  const lines = [`# ${m.title}`, '', new Date(m.start_ms).toLocaleString(), ''];
  if (notes) {
    lines.push('## Notes', '', notes.overview, '');
    if (notes.key_points.length) lines.push('### Key points', '', ...notes.key_points.map((x) => `- ${x}`), '');
    if (notes.decisions.length) lines.push('### Decisions', '', ...notes.decisions.map((x) => `- ${x}`), '');
    if (notes.action_items.length) {
      lines.push('### Action items', '', ...notes.action_items.map((a) =>
        `- [${a.done ? 'x' : ' '}] ${a.task}${a.owner ? ` (${a.owner}${a.due ? `, ${a.due}` : ''})` : a.due ? ` (${a.due})` : ''}`), '');
    }
  }
  lines.push('## Transcript', '', ...getSegments(m.id).map((s) => `**${s.speaker}** [${clock(s.start_ms)}] ${s.text}\n`));
  return lines.join('\n');
}

// ---- API ----

const AUDIO = { webm: 'audio/webm', mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg', flac: 'audio/flac', mp4: 'video/mp4', mov: 'video/quicktime' };

const routes = {
  'GET /api/home': () => {
    const now = Date.now();
    return {
      setup: { calendar: Boolean(settings.get('calendarUrl')), attendee: Boolean(settings.get('attendeeKey')), claude: Boolean(settings.get('anthropicKey')) },
      calendar: worker.calendarState,
      upcoming: db.prepare(`SELECT * FROM meetings WHERE status = 'upcoming' AND (end_ms IS NULL OR end_ms > ?) ORDER BY start_ms LIMIT 60`).all(now).map(present),
      live: db.prepare(`SELECT * FROM meetings WHERE status IN ('joining','waiting','recording','processing') ORDER BY start_ms DESC`).all().map(present),
      past: db.prepare(`SELECT * FROM meetings WHERE status IN ('done','failed') ORDER BY start_ms DESC LIMIT 200`).all()
        .map((m) => ({ ...present(m), lanes: lanes(m.id) })),
    };
  },
  'GET /api/search': (req, url) => search(url.searchParams.get('q') || ''),
  'POST /api/sync': async () => { await worker.syncCalendar(); return worker.calendarState; },

  'GET /api/settings': () => settings.publicView(),
  'GET /api/whisper': () => whisper.describe(),
  'PUT /api/settings': async (req) => {
    const changes = await readJson(req);
    try { settings.save(changes); } catch (error) { throw new Problem(400, error.message); }
    worker.syncCalendar().catch(console.error);
    return settings.publicView();
  },
  'POST /api/settings/check/:id': async (req, url, name) => {
    const checks = {
      calendar: async () => {
        await worker.syncCalendar();
        if (!worker.calendarState.ok) throw new Error(worker.calendarState.message || 'Add a calendar address first');
        const { n } = db.prepare(`SELECT count(*) AS n FROM meetings WHERE status = 'upcoming' AND source = 'calendar'`).get();
        return n ? `Connected. ${n} Meet or Zoom ${n === 1 ? 'call' : 'calls'} in the next 7 days.` : 'Connected. No Meet or Zoom calls in the next 7 days.';
      },
      attendee: async () => { await attendee.check(); return 'Connected.'; },
      whisper: async () => `Ready. Recordings will use the ${await whisper.check()} model.`,
      claude: async () => { await checkClaude(); return 'Connected.'; },
    };
    if (!Object.hasOwn(checks, name)) throw new Problem(404, 'Unknown check');
    try { return { message: await checks[name]() }; } catch (error) {
      throw new Problem(400, name === 'claude' ? 'Claude did not accept that key or model name' : error.message.replace(', then choose Try again', ''));
    }
  },

  'POST /api/meetings': async (req) => {
    const body = await readJson(req);
    const link = findMeetingLink(body.url);
    if (!link) throw new Problem(400, 'Paste a Google Meet or Zoom link');
    try { return present(await worker.joinNow(link, title(body.title, ''))); } catch (error) { throw new Problem(400, error.message); }
  },
  'GET /api/meetings/:id': (req, url, id) => ({ ...present(need(id)), segments: getSegments(id) }),
  'PATCH /api/meetings/:id': async (req, url, id) => {
    let meeting = need(id);
    const body = await readJson(req);
    if (body.title !== undefined) meeting = updateMeeting(id, { title: title(body.title, meeting.title) });
    if (typeof body.bot === 'boolean') meeting = await worker.chooseBot(id, body.bot);
    if (body.rename) {
      const from = String(body.rename.from); const to = title(body.rename.to, from).slice(0, 80);
      db.prepare('UPDATE segments SET speaker = ? WHERE meeting_id = ? AND speaker = ?').run(to, id, from);
    }
    if (body.action && meeting.notes) {
      const notes = JSON.parse(meeting.notes);
      const item = notes.action_items[body.action.index];
      if (item) { item.done = Boolean(body.action.done); meeting = updateMeeting(id, { notes: JSON.stringify(notes) }); }
    }
    return present(meeting);
  },
  'DELETE /api/meetings/:id': async (req, url, id) => {
    const meeting = need(id);
    if (worker.isLive(meeting) && meeting.bot_id) throw new Problem(409, 'Stop the notetaker first');
    let remote = true;
    if (meeting.bot_id && meeting.status !== 'upcoming') {
      remote = await attendee.deleteData(meeting.bot_id).then(() => true, (error) => error.status === 404);
    }
    if (meeting.recording) await rm(path.join(REC_DIR, path.basename(meeting.recording)), { force: true });
    db.prepare('DELETE FROM meetings WHERE id = ?').run(id);
    return { message: remote ? 'Meeting deleted' : 'Deleted here. Attendee may still hold a copy; delete it in the Attendee dashboard.' };
  },
  'POST /api/meetings/:id/leave': async (req, url, id) => {
    const meeting = need(id);
    if (!meeting.bot_id) throw new Problem(400, 'No notetaker is in this call');
    try { await worker.sendAway(meeting); } catch (error) { throw new Problem(502, error.message); }
    return { ok: true };
  },
  'POST /api/meetings/:id/retry': (req, url, id) => {
    const meeting = need(id);
    if (!['done', 'failed'].includes(meeting.status)) throw new Problem(409, 'Still working on this one');
    if (!meeting.bot_id && meeting.recording) worker.processLocal(id);
    else if (meeting.bot_id) updateMeeting(id, { status: 'processing', note: null, recording_tries: 0 });
    else throw new Problem(400, 'There is no recording to work from');
    return { ok: true };
  },
  'POST /api/meetings/:id/notes': async (req, url, id) => {
    need(id);
    if (!getSegments(id).length) throw new Problem(400, 'There is no transcript to write notes from');
    try { await worker.makeNotes(id); } catch (error) { throw new Problem(502, error.message); }
    return present(getMeeting(id));
  },
  'POST /api/meetings/:id/ask': async (req, url, id) => {
    const meeting = need(id);
    const { question } = await readJson(req);
    if (!String(question || '').trim()) throw new Problem(400, 'Type a question');
    if (!settings.get('anthropicKey')) throw new Problem(400, 'Add a Claude key in Settings to ask questions');
    try { return { answer: await answerQuestion(meeting, getSegments(id), String(question).slice(0, 2000)) }; } catch (error) { throw new Problem(502, error.message); }
  },

  // Recording on this computer: start, send small pieces as they are captured, finish.
  'POST /api/recordings': async (req) => {
    const body = await readJson(req);
    const existing = body.meetingId && getMeeting(body.meetingId);
    if (existing && existing.status !== 'upcoming') throw new Problem(409, 'That call is already being recorded');
    if (existing?.bot_id) await worker.chooseBot(existing.id, false);
    const now = Date.now();
    const base = existing || createMeeting({ source: 'computer', title: title(body.title, 'Recorded call'), start_ms: now });
    worker.lastPiece.set(base.id, now);
    const name = `${base.id}.webm`;
    writeFileSync(path.join(REC_DIR, name), '', { mode: 0o600 });
    return present(updateMeeting(base.id, { source: 'computer', start_ms: now, end_ms: null, status: 'recording', note: null, recording: name, recording_type: 'audio/webm' }));
  },
  'POST /api/recordings/:id/piece': async (req, url, id) => {
    const meeting = need(id);
    if (meeting.source !== 'computer' || meeting.status !== 'recording') throw new Problem(409, 'This recording has already ended');
    const piece = await readBody(req, 50_000_000);
    appendFileSync(path.join(REC_DIR, meeting.recording), piece);
    worker.lastPiece.set(id, Date.now());
    return { ok: true };
  },
  'POST /api/recordings/:id/finish': (req, url, id) => {
    const meeting = need(id);
    if (meeting.source !== 'computer' || meeting.status !== 'recording') throw new Problem(409, 'This recording has already ended');
    worker.lastPiece.delete(id);
    updateMeeting(id, { end_ms: Date.now() });
    worker.processLocal(id);
    return { ok: true };
  },
  'POST /api/upload': async (req, url) => {
    const given = path.basename(url.searchParams.get('name') || '');
    const extension = path.extname(given).slice(1).toLowerCase();
    if (!Object.hasOwn(AUDIO, extension)) throw new Problem(400, `Use one of these file types: ${Object.keys(AUDIO).join(', ')}`);
    const meeting = createMeeting({ source: 'upload', title: title(given.slice(0, -extension.length - 1), 'Uploaded recording'), start_ms: Date.now(), status: 'processing' });
    const name = `${meeting.id}.${extension}`;
    try {
      await pipeline(req, createWriteStream(path.join(REC_DIR, name), { mode: 0o600 }));
    } catch (error) {
      await rm(path.join(REC_DIR, name), { force: true });
      db.prepare('DELETE FROM meetings WHERE id = ?').run(meeting.id);
      throw error;
    }
    updateMeeting(meeting.id, { recording: name, recording_type: AUDIO[extension] });
    worker.processLocal(meeting.id);
    return present(getMeeting(meeting.id));
  },
};

// ---- files ----

async function sendFile(req, res, file, type, headers = {}) {
  const { size } = await stat(file).catch(() => { throw new Problem(404, 'Not found'); });
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  let start = 0; let end = size - 1; let status = 200;
  if (range && (range[1] || range[2])) {
    start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
    end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (start > end) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end(); return; }
    status = 206;
    headers = { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}` };
  }
  res.writeHead(status, { 'Content-Type': type, 'Content-Length': size ? end - start + 1 : 0, 'Accept-Ranges': 'bytes', ...headers });
  if (req.method === 'HEAD' || !size) { res.end(); return; }
  await pipeline(createReadStream(file, { start, end }), res).catch(() => {}); // players drop connections when seeking
}

const FONTS = 'node_modules/@fontsource-variable';
const STATIC = {
  '/': ['public/index.html', 'text/html; charset=utf-8'],
  '/app.js': ['public/app.js', 'text/javascript; charset=utf-8'],
  '/recorder.js': ['public/recorder.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['public/style.css', 'text/css; charset=utf-8'],
  '/icon.svg': ['public/icon.svg', 'image/svg+xml'],
  '/fonts/bricolage.woff2': [`${FONTS}/bricolage-grotesque/files/bricolage-grotesque-latin-wght-normal.woff2`, 'font/woff2'],
  '/fonts/atkinson.woff2': [`${FONTS}/atkinson-hyperlegible-next/files/atkinson-hyperlegible-next-latin-wght-normal.woff2`, 'font/woff2'],
};

async function handle(req, res) {
  guard(req);
  const url = new URL(req.url, 'http://localhost');
  if (Object.hasOwn(STATIC, url.pathname)) {
    const [file, type] = STATIC[url.pathname];
    return sendFile(req, res, path.join(ROOT, file), type, { 'Cache-Control': 'no-cache' });
  }
  const media = /^\/api\/meetings\/([\w-]+)\/(recording|transcript\.md)$/.exec(url.pathname);
  if (media && (req.method === 'GET' || req.method === 'HEAD')) {
    const meeting = need(media[1]);
    if (media[2] === 'recording') {
      if (!meeting.recording) throw new Problem(404, 'No recording');
      return sendFile(req, res, path.join(REC_DIR, path.basename(meeting.recording)), meeting.recording_type);
    }
    const name = encodeURIComponent(`${meeting.title}.md`);
    res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Content-Disposition': `attachment; filename*=UTF-8''${name}` });
    return res.end(asMarkdown(meeting));
  }
  const parts = url.pathname.split('/');
  const direct = routes[`${req.method} ${url.pathname}`];
  let result;
  if (direct) result = await direct(req, url);
  else {
    const slot = url.pathname.startsWith('/api/settings/check/') ? 4 : 3;
    const id = parts[slot];
    const pattern = parts.map((p, i) => (i === slot ? ':id' : p)).join('/');
    const route = id && routes[`${req.method} ${pattern}`];
    if (!route) throw new Problem(404, 'Not found');
    result = await route(req, url, id);
  }
  res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(result));
}

const server = http.createServer((req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  handle(req, res).catch((error) => {
    if (!error.status) console.error(error);
    if (res.headersSent) { res.destroy(); return; }
    if (error.status === 401) res.setHeader('WWW-Authenticate', 'Basic realm="Earshot"');
    res.writeHead(error.status || 500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: error.status ? error.message : 'Something broke inside Earshot. The terminal window has the details.' }));
  });
});
server.requestTimeout = 0; // long uploads
server.listen(PORT, HOST, () => {
  console.log(`Earshot is running. Open http://${LOOPBACK ? 'localhost' : HOST}:${PORT}`);
  worker.start();
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit());
