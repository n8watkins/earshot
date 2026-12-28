import { startRecording } from './recorder.js';

// ---- small tools ----

function h(tag, props = {}, ...children) {
  const svg = ['svg', 'rect'].includes(tag);
  const el = svg ? document.createElementNS('http://www.w3.org/2000/svg', tag) : document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key in el && !svg && key !== 'list' && key !== 'style') el[key] = value;
    else el.setAttribute(key === 'className' ? 'class' : key, value === true ? '' : value);
  }
  el.append(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

const page = document.querySelector('#page');
const canRecord = Boolean(navigator.mediaDevices?.getDisplayMedia); // phones can't
const $ = (selector) => document.querySelector(selector);

async function api(method, path, body) {
  const response = await fetch(path, {
    method,
    headers: { 'x-earshot': '1', ...(body && !(body instanceof Blob) && { 'Content-Type': 'application/json' }) },
    body: body instanceof Blob ? body : body && JSON.stringify(body),
  }).catch(() => { throw new Error('Earshot is not answering. Check that it is still running.'); });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Error ${response.status}`);
  return data;
}

let toastTimer;
function toast(message) {
  $('#toast').textContent = message;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('#toast').textContent = ''; }, 3000 + message.length * 45);
}
/** Wraps a click so the button is disabled while it works and problems are shown. */
const act = (fn) => async (event) => {
  event.preventDefault?.();
  const button = event.submitter || (event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null);
  if (button) button.disabled = true;
  try { await fn(event); } catch (error) { toast(error.message); } finally { if (button) button.disabled = false; }
};

const clock = (ms) => {
  const s = Math.floor(ms / 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return s >= 3600 ? `${Math.floor(s / 3600)}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}` : `${Math.floor(s / 60)}:${pad(s % 60)}`;
};
const time = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
function day(ms) {
  const date = new Date(ms); const today = new Date();
  const apart = Math.round((new Date(date).setHours(0, 0, 0, 0) - today.setHours(0, 0, 0, 0)) / 86_400_000);
  if (apart === 0) return 'Today';
  if (apart === 1) return 'Tomorrow';
  if (apart === -1) return 'Yesterday';
  return date.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric', ...(date.getFullYear() !== today.getFullYear() && { year: 'numeric' }) });
}
const length = (ms) => (ms < 60_000 ? 'under a minute' : `${Math.round(ms / 60_000)} min`);
const PLACE = { meet: 'Google Meet', zoom: 'Zoom' };

function dialog(build) {
  const box = h('dialog', { onclose: () => box.remove() });
  box.append(build(() => box.close()));
  document.body.append(box);
  box.showModal();
}

// ---- who spoke when ----

const names = (spans) => [...new Set(spans.map((s) => s[0]))];

function strip(spans, total, { rows, only } = {}) {
  const speakers = names(spans);
  const lanes = rows ? Math.min(speakers.length, 6) : 1;
  const svg = h('svg', { className: 'lanes', viewBox: `0 0 1000 ${lanes * 10}`, preserveAspectRatio: 'none', 'aria-hidden': 'true', ...(rows && { height: lanes * 9 }) });
  for (const [speaker, start, end] of spans) {
    if (only && speaker !== only) continue;
    const n = speakers.indexOf(speaker);
    svg.append(h('rect', { className: `s${n % 6}`, x: (start / total) * 1000, width: Math.max(2, ((end - start) / total) * 1000), y: rows ? (n % 6) * 10 + 1 : 0, height: rows ? 7 : 10 }));
  }
  return svg;
}

// ---- home ----

function whyNot(m) {
  if (m.note) return m.note;
  switch (m.plan.reason) {
    case 'zoom-external': return 'Someone else hosts this Zoom call, so record it from this computer when it starts.';
    case 'declined': return 'You declined this one.';
    default: return null;
  }
}

function upcomingItem(m, setup) {
  const box = h('input', { type: 'checkbox', role: 'switch', checked: m.plan.join, onchange: act(async () => {
    try { await api('PATCH', `/api/meetings/${m.id}`, { bot: box.checked }); } finally { show(); }
  }) });
  const soon = m.start_ms - Date.now() < 15 * 60_000;
  const why = whyNot(m);
  return h('li', { className: 'soon' },
    h('div', { className: 'head' }, h('h3', {}, m.title), h('span', { className: 'soft small' }, time(m.start_ms))),
    h('div', { className: 'head' },
      h('label', { className: 'switch' }, box, m.plan.join ? (m.booked ? 'Notetaker booked' : setup.attendee ? 'Notetaker will join' : 'Needs an Attendee key') : 'No notetaker'),
      h('span', { className: 'soft small' }, PLACE[m.platform])),
    why && h('p', { className: 'small soft' }, why),
    canRecord && soon && !m.plan.join && h('button', { onclick: act(() => beginRecording(m)) }, 'Record this computer'));
}

const LIVE = { joining: 'The notetaker is joining', waiting: 'The notetaker is in the waiting room', recording: 'Recording now', processing: 'Preparing the transcript' };

const liveCard = (m) => h('div', { className: 'livecard' },
  h('div', {}, h('h2', {}, h('a', { href: `#/m/${m.id}` }, m.title)), h('p', { className: 'soft' }, m.note || `${LIVE[m.status]}.`)),
  h('div', { className: 'actions' },
    h('a', { className: 'button', href: `#/m/${m.id}` }, m.status === 'recording' && m.booked ? 'Read along' : 'Open'),
    m.booked && ['joining', 'waiting', 'recording'].includes(m.status) && leaveButton(m)));

const leaveButton = (m) => h('button', { onclick: act(async () => { await api('POST', `/api/meetings/${m.id}/leave`); toast('The notetaker is leaving the call'); }) }, 'Send notetaker away');

function pastItem(m, hits, words) {
  const total = Math.max(1, ...m.lanes.map((l) => l[2]));
  const people = names(m.lanes);
  return h('li', {},
    h('a', { className: 'row', href: `#/m/${m.id}` },
      h('div', {}, h('h3', {}, m.title),
        h('p', { className: 'soft small' }, `${day(m.start_ms)}, ${time(m.start_ms)}${m.lanes.length ? `, ${length(total)}` : ''}`),
        h('p', { className: 'small' }, m.status === 'failed' ? m.note : people.slice(0, 4).join(', ') + (people.length > 4 ? ` and ${people.length - 4} more` : ''))),
      m.lanes.length ? strip(m.lanes, total, { rows: true }) : null),
    hits?.length && h('div', { className: 'hits small' }, hits.map((x) => h('a', { href: `#/m/${m.id}/${x.start_ms}` }, `${x.speaker}: `, highlight(x.text, words)))));
}

function highlight(text, words) {
  if (!words.length) return text;
  const pattern = new RegExp(`(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi');
  const first = text.search(pattern);
  const from = first > 90 ? text.indexOf(' ', first - 70) + 1 : 0;
  const part = (from ? '… ' : '') + text.slice(from, from + 220) + (text.length > from + 220 ? ' …' : '');
  return part.split(pattern).map((bit, i) => (i % 2 ? h('mark', {}, bit) : bit));
}

async function home(query) {
  const [data, found] = await Promise.all([api('GET', '/api/home'), query ? api('GET', `/api/search?q=${encodeURIComponent(query)}`) : null]);
  const past = found ? found.map((f) => ({ m: data.past.find((m) => m.id === f.id), hits: f.hits })).filter((f) => f.m) : data.past.map((m) => ({ m }));
  const words = query ? query.match(/[\p{L}\p{N}]+/gu) || [] : [];
  const needs = [
    !data.setup.calendar && 'your calendar, so it knows when you have calls',
    !data.setup.attendee && 'an Attendee key, so a notetaker can join them',
  ].filter(Boolean);

  const days = Map.groupBy(data.upcoming, (m) => day(m.start_ms));
  const link = h('input', { type: 'text', inputMode: 'url', placeholder: 'Meet or Zoom link', ariaLabel: 'Meet or Zoom link', required: true });
  const picker = h('input', { type: 'file', accept: 'audio/*,video/*', hidden: true, onchange: act(async () => {
    const file = picker.files[0];
    if (!file) return;
    toast('Uploading');
    const m = await api('POST', `/api/upload?name=${encodeURIComponent(file.name)}`, file);
    location.hash = `#/m/${m.id}`;
  }) });

  announceSoon(data.upcoming);
  return h('div', { className: 'stack' },
    needs.length > 0 && h('div', { className: 'notice head' }, h('p', {}, `To join calls by itself, Earshot needs ${needs.join(', and ')}.`), h('a', { className: 'button', href: '#/settings' }, 'Finish setup')),
    data.calendar.ok === false && h('p', { className: 'notice' }, `Your calendar could not be read. ${data.calendar.message}`),
    data.live.map(liveCard),
    h('div', { className: 'home' },
      h('section', { className: 'stack' },
        h('div', { className: 'head' }, h('h1', {}, query ? `“${query}”` : 'Your calls'),
          query ? h('a', { href: '#/' }, 'Show all calls') : h('span', {}, picker, h('button', { className: 'quiet', onclick: () => picker.click() }, 'Upload a recording'))),
        past.length ? h('ul', { className: 'ledger past' }, past.map(({ m, hits }) => pastItem(m, hits, words)))
          : h('div', { className: 'empty' }, query ? h('p', {}, 'Nobody said that in any recorded call. Try fewer words.')
            : [h('h2', {}, 'No calls recorded yet'), h('p', {}, 'Send a notetaker to a call you are in now, or record this computer. The transcript will show up here.')])),
      h('aside', { className: 'stack' },
        h('h2', {}, 'In a call now?'),
        h('form', { className: 'inline', onsubmit: act(async () => {
          const m = await api('POST', '/api/meetings', { url: link.value });
          location.hash = `#/m/${m.id}`;
        }) }, link, h('button', {}, 'Send notetaker')),
        h('h2', { className: 'day' }, 'Coming up'),
        data.upcoming.length ? [...days].map(([label, list]) => [h('h3', { className: 'soft' }, label), h('ul', { className: 'ledger' }, list.map((m) => upcomingItem(m, data.setup)))])
          : h('p', { className: 'soft' }, data.setup.calendar ? 'No Meet or Zoom calls in the next 7 days.' : 'Connect your calendar to see your calls here.'))));
}

// Reminds you, while Earshot is open, about calls only this computer can record.
const reminded = new Set();
function announceSoon(upcoming) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  for (const m of upcoming) {
    const wait = m.start_ms - Date.now();
    if (m.plan.join || m.plan.reason !== 'zoom-external' || wait > 90_000 || wait < -300_000 || reminded.has(m.id)) continue;
    reminded.add(m.id);
    const note = new Notification(m.title, { body: 'Starting now. Open Earshot to record it from this computer.', icon: '/icon.svg' });
    note.onclick = () => { window.focus(); location.hash = '#/'; };
  }
}

// ---- one meeting ----

async function meetingPage(id, seekTo) {
  const m = await api('GET', `/api/meetings/${id}`);
  const spans = m.segments.map((s) => [s.speaker, s.start_ms, s.end_ms]);
  const speakers = names(spans);
  const total = Math.max(1, ...spans.map((s) => s[2]));
  const colour = (speaker) => `s${speakers.indexOf(speaker) % 6}`;
  const live = Boolean(LIVE[m.status]);

  const player = m.has_recording && !live
    ? h(m.recording_type.startsWith('video') ? 'video' : 'audio', { controls: true, preload: 'metadata', src: `/api/meetings/${id}/recording` }) : null;
  const heads = [];
  const turns = m.segments.map((s) => h('div', { className: `turn ${colour(s.speaker)}` },
    h('div', {}, h('strong', {}, s.speaker), ' ', h('button', { className: 'time small', title: 'Play from here', onclick: () => go(s.start_ms) }, clock(s.start_ms))),
    h('p', {}, s.text)));

  function mark(ms, scroll) {
    let current = -1;
    m.segments.forEach((s, i) => { if (s.start_ms <= ms) current = i; });
    turns.forEach((t, i) => t.classList.toggle('now', i === current));
    heads.forEach((i) => { i.style.left = `${Math.min(100, (ms / total) * 100)}%`; });
    if (scroll) turns[current]?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }
  function go(ms) {
    if (player) { player.currentTime = ms / 1000; player.play().catch(() => {}); }
    mark(ms, true);
  }
  player?.addEventListener('timeupdate', () => mark(player.currentTime * 1000));

  const heading = h('input', { className: 'title', value: m.title, ariaLabel: 'Meeting title', onchange: act(async () => {
    heading.value = (await api('PATCH', `/api/meetings/${id}`, { title: heading.value })).title;
    toast('Title saved');
  }) });

  const rename = (speaker) => dialog((close) => {
    const input = h('input', { value: speaker, required: true, maxLength: 80, autofocus: true });
    return h('form', { onsubmit: act(async () => { await api('PATCH', `/api/meetings/${id}`, { rename: { from: speaker, to: input.value } }); close(); show(); }) },
      h('h2', {}, `Who is ${speaker}?`), input,
      h('div', { className: 'actions' }, h('button', { className: 'primary' }, 'Save name'), h('button', { type: 'button', onclick: close }, 'Cancel')));
  });

  const remove = () => dialog((close) => h('form', { onsubmit: act(async () => {
    const { message } = await api('DELETE', `/api/meetings/${id}`);
    close(); toast(message); location.hash = '#/';
  }) }, h('h2', {}, 'Delete this meeting?'), h('p', {}, 'The recording, transcript and notes are erased for good.'),
  h('div', { className: 'actions' }, h('button', { className: 'stop' }, 'Delete meeting'), h('button', { type: 'button', onclick: close }, 'Keep it'))));

  const view = h('div', { className: 'stack' },
    h('div', {}, heading, h('p', { className: 'soft' }, [`${day(m.start_ms)} at ${time(m.start_ms)}`, spans.length && length(total), PLACE[m.platform]].filter(Boolean).join(', '))),
    live && h('div', { className: 'livecard' }, h('p', {}, m.note || `${LIVE[m.status]}.`), m.booked && m.status !== 'processing' && leaveButton(m)),
    !live && m.note && h('div', { className: 'notice head' }, h('p', {}, m.note),
      m.status === 'failed' && m.has_recording && h('button', { onclick: act(async () => { await api('POST', `/api/meetings/${id}/retry`); show(); }) }, 'Try again')),
    (player || spans.length > 0) && h('div', { className: 'floor' }, player,
      h('div', { className: 'voices' }, speakers.map((speaker) => {
        const head = h('i'); heads.push(head);
        const share = spans.filter((s) => s[0] === speaker).reduce((sum, s) => sum + s[2] - s[1], 0) / Math.max(1, spans.reduce((sum, s) => sum + s[2] - s[1], 0));
        return h('div', { className: 'voice' },
          h('button', { className: colour(speaker), title: `Rename ${speaker}`, onclick: () => rename(speaker) }, speaker),
          h('div', { className: `track ${colour(speaker)}`, onclick: (e) => { const r = e.currentTarget.getBoundingClientRect(); go(((e.clientX - r.left) / r.width) * total); } }, strip(spans, total, { only: speaker }), head),
          h('span', { className: 'soft small' }, `${Math.round(share * 100)}%`));
      }))),
    h('div', { className: 'split' }, notesPanel(m, go, live),
      h('section', { className: 'stack' }, h('div', { className: 'head' }, h('h2', {}, 'Transcript'),
        !live && h('div', { className: 'actions' }, spans.length > 0 && h('a', { className: 'button', href: `/api/meetings/${id}/transcript.md` }, 'Download'), h('button', { onclick: remove }, 'Delete'))),
      turns.length ? h('div', { className: 'said' }, turns) : h('p', { className: 'soft' }, live ? 'Words appear here a few seconds after they are said.' : 'There is no transcript for this call.'))));
  if (seekTo !== undefined) requestAnimationFrame(() => { mark(seekTo, true); if (player) player.currentTime = seekTo / 1000; });
  view.live = live || m.writing_notes;
  view.follow = live;
  return view;
}

function linkTimes(text, go) {
  return text.split(/(\[\d{1,2}(?::\d{2}){1,2}\])/).map((bit, i) => {
    if (i % 2 === 0) return bit;
    const ms = bit.slice(1, -1).split(':').reduce((total, n) => total * 60 + Number(n), 0) * 1000;
    return h('button', { className: 'time', onclick: () => go(ms) }, bit.slice(1, -1));
  });
}

function notesPanel(m, go, live) {
  const n = m.notes;
  const write = act(async () => { toast('Claude is reading the transcript'); await api('POST', `/api/meetings/${m.id}/notes`); show(); });
  const answers = h('div', { className: 'stack' });
  const question = h('input', { type: 'text', placeholder: 'What did we agree on pricing?', ariaLabel: 'Ask about this call', required: true });
  return h('section', { className: 'notes' },
    h('div', { className: 'head' }, h('h2', {}, 'Notes'), n && h('button', { className: 'quiet', onclick: write }, 'Write again')),
    n ? [h('p', {}, n.overview),
      n.action_items.length > 0 && h('div', {}, h('h3', {}, 'Action items'), h('ul', { className: 'tasks' }, n.action_items.map((a, index) => h('li', {}, h('label', {},
        h('input', { type: 'checkbox', checked: a.done, onchange: act((e) => api('PATCH', `/api/meetings/${m.id}`, { action: { index, done: e.target.checked } })) }),
        h('span', {}, a.task, (a.owner || a.due) && h('span', { className: 'soft' }, ` ${[a.owner, a.due].filter(Boolean).join(', ')}`))))))),
      n.decisions.length > 0 && h('div', {}, h('h3', {}, 'Decisions'), h('ul', {}, n.decisions.map((x) => h('li', {}, x)))),
      n.key_points.length > 0 && h('div', {}, h('h3', {}, 'Key points'), h('ul', {}, n.key_points.map((x) => h('li', {}, x))))]
      : m.writing_notes ? h('p', { className: 'soft' }, 'Claude is writing the notes.')
        : live ? h('p', { className: 'soft' }, 'Notes are written when the call ends.')
          : m.segments.length > 0 && h('div', {}, h('button', { onclick: write }, 'Write notes')),
    m.segments.length > 0 && h('div', { className: 'stack' }, h('h3', {}, 'Ask about this call'), answers,
      h('form', { className: 'inline', onsubmit: act(async () => {
        const asked = question.value;
        const { answer } = await api('POST', `/api/meetings/${m.id}/ask`, { question: asked });
        answers.append(h('div', { className: 'answer' }, h('strong', {}, asked), '\n', linkTimes(answer, go)));
        question.value = '';
      }) }, question, h('button', {}, 'Ask'))));
}

// ---- settings ----

async function settingsPage() {
  const [s, whisper] = await Promise.all([api('GET', '/api/settings'), api('GET', '/api/whisper')]);
  const secret = (key, label, placeholder) => h('label', { className: 'field' }, h('span', {}, label),
    h('input', { type: 'password', name: key, autocomplete: 'off', placeholder: s[key].set ? 'Saved. Paste a new one to replace it.' : placeholder, disabled: s[key].fromEnv }));
  const plain = (key, label, hint) => h('label', { className: 'field' }, h('span', {}, label), h('input', { type: 'text', name: key, value: s[key].value, disabled: s[key].fromEnv }), hint && h('small', { className: 'soft' }, hint));
  const choice = (key, label, options) => h('label', { className: 'field' }, h('span', {}, label), h('select', { name: key, disabled: s[key].fromEnv }, Object.entries(options).map(([value, text]) => h('option', { value, selected: s[key].value === value }, text))));
  const toggle = (key, label) => h('label', { className: 'switch' }, h('input', { type: 'checkbox', role: 'switch', name: key, checked: s[key].value === 'on', disabled: s[key].fromEnv }), label);
  const out = (href, text) => h('a', { href, target: '_blank', rel: 'noreferrer' }, text);

  const card = (check, title, ...children) => {
    const result = h('p', { role: 'status' });
    const form = h('form', { className: 'card', onsubmit: act(async () => {
      const changes = {};
      for (const el of form.elements) {
        if (!el.name || el.disabled) continue;
        if (el.type === 'checkbox') changes[el.name] = el.checked ? 'on' : 'off';
        else if (el.type !== 'password' || el.value) changes[el.name] = el.value;
      }
      result.className = 'soft'; result.textContent = 'Checking';
      try {
        await api('PUT', '/api/settings', changes);
        const { message } = check ? await api('POST', `/api/settings/check/${check}`) : { message: 'Saved.' };
        result.className = 'ok'; result.textContent = message;
        form.querySelectorAll('[type=password]').forEach((el) => { if (el.value) { el.value = ''; el.placeholder = 'Saved. Paste a new one to replace it.'; } });
      } catch (error) { result.className = 'bad'; result.textContent = error.message; }
    }) }, h('h2', {}, title), children, h('div', { className: 'head' }, h('button', { className: 'primary' }, check ? 'Save and check' : 'Save'), result));
    return form;
  };

  return h('div', { className: 'settings' }, h('h1', {}, 'Settings'),
    card('calendar', 'Your calendar',
      h('p', {}, 'Earshot reads your calendar to find Meet and Zoom calls. It can’t change anything there.'),
      h('ol', {}, h('li', {}, 'Open ', out('https://calendar.google.com/calendar/u/0/r/settings', 'Google Calendar settings'), ' and pick your calendar on the left.'),
        h('li', {}, 'Scroll to “Integrate calendar”.'), h('li', {}, 'Copy “Secret address in iCal format” and paste it here. Treat it like a password.')),
      secret('calendarUrl', 'Secret iCal address', 'https://calendar.google.com/calendar/ical/…/basic.ics'),
      plain('ownerEmail', 'Your email on calendar invitations', 'Used to skip calls you declined and to tell which Zoom calls you host. Leave it empty if you connected your main Google calendar.')),
    card('attendee', 'Notetaker that joins calls',
      h('p', {}, 'Attendee is the service that puts a visible notetaker into the call. Create an account at ', out('https://app.attendee.dev/accounts/signup/', 'app.attendee.dev'), ', then copy a key from “API Keys”.'),
      secret('attendeeKey', 'Attendee API key', 'Paste the key'),
      toggle('autoJoin', 'Join calls on my calendar by itself'),
      toggle('announce', 'Post a message in the call chat saying it is being recorded'),
      plain('botName', 'Name people see in the call'),
      choice('callTranscript', 'Final transcript', { captions: 'Keep the captions from Google Meet or Zoom', whisper: 'Redo it with Whisper on this computer after the call' }),
      choice('recordingFormat', 'Save', { mp4: 'Video and sound', mp3: 'Sound only' }),
      toggle('zoomExternal', 'My Zoom app is approved by Zoom, so also join Zoom calls other people host'),
      h('p', { className: 'small soft' }, 'For Zoom, add your Zoom app’s client ID and secret inside Attendee, under Settings then Credentials.'),
      plain('attendeeUrl', 'Attendee address', 'Change this only if you run your own copy of Attendee.')),
    card('whisper', 'Speech to text on this computer',
      h('p', {}, 'Earshot uses the Whisper models you already have in Scribe. It’s free, and the sound never leaves this computer.'),
      !whisper.program ? h('p', { className: 'bad' }, 'Scribe was not found on this computer.')
        : !whisper.models.length && h('p', { className: 'bad' }, 'Scribe is here, but it has no Whisper model yet. Download one on its Models page.'),
      choice('whisperModel', 'Model', { '': 'The most accurate one', ...Object.fromEntries(whisper.models.map((m) => [m.name, m.englishOnly ? `${m.name} (English only)` : m.name])) }),
      choice('language', 'Spoken language', { multi: 'Detect it', en: 'English', es: 'Spanish', fr: 'French', de: 'German', pt: 'Portuguese', it: 'Italian', nl: 'Dutch', hi: 'Hindi', ja: 'Japanese' })),
    card('claude', 'Written notes',
      h('p', {}, 'Claude writes the summary, decisions and action items, and answers questions about a call. Get a key at ', out('https://platform.claude.com/settings/keys', 'platform.claude.com'), '. Without one you still get full transcripts.'),
      secret('anthropicKey', 'Claude API key', 'sk-ant-…'),
      plain('anthropicModel', 'Model')),
    'Notification' in window && h('section', { className: 'card' }, h('h2', {}, 'Reminders'),
      h('p', {}, 'Get a notification when a Zoom call that only this computer can record is about to start. Earshot has to be open in a tab.'),
      h('div', {}, Notification.permission === 'granted' ? h('p', { className: 'ok' }, 'Reminders are on.') : h('button', { onclick: act(async () => { if (await Notification.requestPermission() !== 'granted') throw new Error('The browser is blocking notifications for Earshot. Allow them in the address bar.'); show(); }) }, 'Turn on reminders'))));
}

// ---- recording this computer ----

let current = null;
async function beginRecording(meeting) {
  if (current) throw new Error('Earshot is already recording');
  const bar = $('#recording');
  const you = h('i'); const them = h('i');
  current = await startRecording({
    api, meetingId: meeting?.id, title: meeting?.title || `Call on ${new Date().toLocaleDateString([], { month: 'long', day: 'numeric' })}`,
    onLevels: ([a, b]) => { you.style.width = `${2 + a * 98}%`; them.style.width = `${2 + b * 98}%`; elapsed.textContent = clock(Date.now() - current.startedAt); },
    onEnd: (id, problem) => {
      current = null; bar.hidden = true; bar.replaceChildren();
      if (problem) toast(problem.message);
      location.hash = `#/m/${id}`; show();
    },
  });
  const elapsed = h('span', {}, '0:00');
  bar.replaceChildren(h('span', {}, `Recording ${current.title}`), elapsed,
    h('span', { className: 'meter', title: 'Top: you. Bottom: the other people.' }, you, them),
    h('span', {}, 'Let everyone know you are recording.'),
    h('button', { onclick: act(() => current.stop()) }, 'Stop and transcribe'));
  bar.hidden = false;
}

$('#record').hidden = !canRecord;
$('#record').addEventListener('click', () => dialog((close) => {
  const input = h('input', { placeholder: 'What is this call about?' });
  return h('form', { onsubmit: act(async () => { const title = input.value; close(); await beginRecording({ title }); }) },
    h('h2', {}, 'Record this computer'),
    h('p', {}, 'Works with any call, including Zoom calls other people host. The browser will ask what to share: pick the call’s tab or your whole screen, and turn on “Also share audio”. Only sound is saved.'),
    h('p', {}, 'Use headphones so voices don’t get mixed, and tell people you are recording.'),
    h('label', { className: 'field' }, h('span', {}, 'Title'), input),
    h('div', { className: 'actions' }, h('button', { className: 'primary' }, 'Choose what to share'), h('button', { type: 'button', onclick: close }, 'Cancel')));
}));
addEventListener('beforeunload', (event) => { if (current) event.preventDefault(); });

// ---- moving between pages ----

$('#search').addEventListener('submit', (event) => {
  event.preventDefault();
  const q = event.target.q.value.trim();
  location.hash = q ? `#/search/${encodeURIComponent(q)}` : '#/';
});

let refresh; let turn = 0; let lastHash = null;
async function show() {
  clearTimeout(refresh);
  const mine = ++turn;
  const [, name = '', arg, extra] = location.hash.split('/');
  const moved = lastHash !== location.hash;
  let view; let every = 0;
  try {
    if (name === 'm') { view = await meetingPage(arg, moved && extra ? Number(extra) : undefined); every = view.live ? 4000 : 0; }
    else if (name === 'settings') view = await settingsPage();
    else { view = await home(name === 'search' ? decodeURIComponent(arg) : ''); every = 15_000; }
  } catch (error) {
    view = h('div', { className: 'empty' }, h('h2', {}, 'This page could not be opened'), h('p', {}, error.message), h('button', { onclick: show }, 'Try again'));
    every = 5000;
  }
  if (mine !== turn) return;
  // Never redraw underneath someone who is typing.
  const typing = !moved && page.contains(document.activeElement) && document.activeElement.matches('input:not([type=checkbox]), textarea, select');
  if (!typing) {
    const atEnd = innerHeight + scrollY > document.body.scrollHeight - 80;
    page.replaceChildren(view);
    if (moved && !extra) scrollTo(0, 0);
    else if (view.follow && atEnd) scrollTo(0, document.body.scrollHeight);
    if (moved && lastHash !== null) page.focus({ preventScroll: true });
    document.title = view.querySelector('.title')?.value || 'Earshot';
  }
  lastHash = location.hash;
  if (every) refresh = setTimeout(show, every);
}
addEventListener('hashchange', show);
show();
