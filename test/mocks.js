// Stand-ins for Google Calendar, Attendee and Claude, shaped after their published API references.
import http from 'node:http';

export async function startMocks() {
  const state = { events: [], bots: new Map(), created: [], cancelled: [], deleted: [], claude: [], calendarDown: false, dropNextCreate: false };
  const T0 = 1_760_000_000_000;
  state.utterances = [
    { speaker_name: 'Priya', timestamp_ms: T0 + 2000, duration_ms: 3000, transcription: { transcript: 'Shall we ship the pricing page on Thursday?' } },
    { speaker_name: 'Sam', timestamp_ms: T0 + 6000, duration_ms: 2000, transcription: { transcript: 'Yes. I will send the final copy tomorrow.' } },
    { speaker_name: 'Sam', timestamp_ms: T0 + 8500, duration_ms: 1000, transcription: { transcript: 'Before lunch.' } },
    { speaker_name: 'Priya', timestamp_ms: T0 + 11000, duration_ms: 1000, transcription: { transcript: '' } },
  ].map((u) => ({ speaker_uuid: u.speaker_name, speaker_user_uuid: null, speaker_is_host: false, ...u }));
  // Two pages of who spoke when: Ana for the first two seconds, then Ben.
  state.events_pages = [
    [['Ana', 'join', 0], ['Ana', 'speech_start', 900], ['Ana', 'speech_stop', 2000]],
    [['Ben', 'speech_start', 2050]],
  ].map((page) => page.map(([name, event_type, at]) => ({ participant_uuid: name, participant_name: name, event_type, event_data: {}, timestamp_ms: T0 + at })));
  state.media = Buffer.from('fake-video-bytes');

  const stamp = (ms) => new Date(ms).toISOString().replace(/[-:]|\.\d+/g, '');
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    const url = new URL(req.url, 'http://x');
    const send = (status, body, type = 'application/json') => { res.writeHead(status, { 'Content-Type': type }); res.end(type === 'application/json' ? JSON.stringify(body) : body); };
    if (url.pathname === '/cal.ics') {
      if (state.calendarDown) return send(503, 'no', 'text/plain');
      return send(200, ['BEGIN:VCALENDAR', 'VERSION:2.0', 'X-WR-CALNAME:me@example.com', ...state.events.flatMap((e) => ['BEGIN:VEVENT', `UID:${e.uid}`, `SUMMARY:${e.title}`, `DTSTART:${stamp(e.start)}`, `DTEND:${stamp(e.start + 1_800_000)}`, `ORGANIZER:mailto:${e.organizer || 'me@example.com'}`, `LOCATION:${e.url}`, 'END:VEVENT']), 'END:VCALENDAR'].join('\r\n'), 'text/calendar');
    }
    if (url.pathname === '/media.mp4') return send(200, state.media, 'video/mp4');
    if (url.pathname.startsWith('/api/v1/bots')) {
      if (req.headers.authorization !== 'Token att-key') return send(401, { detail: 'Invalid token.' });
      const [, , , , id, sub] = url.pathname.split('/');
      if (!id && req.method === 'GET') return send(200, { next: null, previous: null, results: [...state.bots.values()].filter((b) => !url.searchParams.get('deduplication_key') || b.deduplication_key === url.searchParams.get('deduplication_key')) });
      if (!id) {
        const body = JSON.parse(raw);
        if ([...state.bots.values()].some((b) => b.deduplication_key === body.deduplication_key && !['ended', 'fatal_error'].includes(b.state))) return send(400, { deduplication_key: ['Deduplication key already in use.'] });
        const bot = { id: `bot_${state.bots.size + 1}`, meeting_url: body.meeting_url, metadata: {}, deduplication_key: body.deduplication_key, join_at: body.join_at || null, state: body.join_at ? 'scheduled' : 'joining', events: [], transcription_state: 'not_started', recording_state: 'not_started' };
        state.bots.set(bot.id, bot); state.created.push(body);
        if (state.dropNextCreate) { state.dropNextCreate = false; return req.socket.destroy(); }
        return send(201, bot);
      }
      const bot = state.bots.get(id);
      if (!bot) return send(404, { error: 'Bot not found' });
      if (req.method === 'DELETE') { state.bots.delete(id); state.cancelled.push(id); return send(200, {}); }
      if (sub === 'transcript') return send(200, state.utterances);
      if (sub === 'participant_events') {
        const n = Number(url.searchParams.get('cursor') || 0);
        return send(200, { next: state.events_pages[n + 1] ? `http://attendee.example${url.pathname}?cursor=${n + 1}` : null, previous: null, results: state.events_pages[n] });
      }
      if (sub === 'recording') return send(200, { url: `http://127.0.0.1:${server.address().port}/media.mp4?sig=1`, start_timestamp_ms: T0 });
      if (sub === 'delete_data') { state.deleted.push(id); return send(200, bot); }
      if (sub === 'leave') { bot.state = 'leaving'; return send(200, bot); }
      return send(200, bot);
    }
    if (url.pathname.startsWith('/v1/models/')) return send(200, { id: url.pathname.split('/')[3], type: 'model' });
    if (url.pathname === '/v1/messages') {
      const body = JSON.parse(raw); state.claude.push(body);
      const text = body.output_config.format
        ? JSON.stringify({ overview: 'Priya and Sam agreed to ship the pricing page on Thursday.', key_points: ['The final copy is the last open piece.'], decisions: ['Ship the pricing page on Thursday.'], action_items: [{ task: 'Send the final copy', owner: 'Sam', due: 'tomorrow before lunch' }] })
        : 'Sam said the final copy arrives tomorrow [0:06].';
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      ev('message_start', { message: { id: 'msg_1', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
      ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text } });
      ev('content_block_stop', { index: 0 });
      ev('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 9 } });
      ev('message_stop', {});
      return res.end();
    }
    return send(404, { error: 'mock: no such page' });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { state, base: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections(); server.close(); } };
}
