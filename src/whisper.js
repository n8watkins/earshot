import { spawn } from 'node:child_process';
import { accessSync, constants, readdirSync, rmSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import bundledFfmpeg from 'ffmpeg-static';
import { DATA_DIR } from './db.js';
import { get } from './settings.js';
import { joinTurns } from './turns.js';

/** Turns recordings into text on this computer, with the Whisper program and models that Scribe installed. */

const VAD = fileURLToPath(new URL('../models/silero-vad.bin', import.meta.url));
const WORK = path.join(DATA_DIR, 'work');
rmSync(WORK, { recursive: true, force: true }); // left over if Earshot was closed halfway

const env = process.env;
const home = (...parts) => path.join(os.homedir(), ...parts);
const PLACES = {
  win32: () => {
    const local = env.LOCALAPPDATA || home('AppData', 'Local');
    return {
      programs: ['Scribe', 'Scribe Dev'].map((name) => path.join(local, name, 'bin', 'windows', 'whisper-cli.exe')),
      data: env.APPDATA || home('AppData', 'Roaming'),
    };
  },
  darwin: () => ({ programs: ['/Applications/Scribe.app/Contents/Resources/bin/macos/whisper-cli', '/opt/homebrew/bin/whisper-cli'], data: home('Library', 'Application Support') }),
  linux: () => ({ programs: ['/usr/lib/Scribe/bin/linux/whisper-cli'], data: env.XDG_DATA_HOME || home('.local', 'share') }),
};
const { programs, data } = (PLACES[process.platform] || PLACES.linux)();
const exe = (name) => (process.platform === 'win32' ? `${name}.exe` : name);
const onPath = (name) => (env.PATH || '').split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, exe(name)));
const firstThatRuns = (files) => files.find((file) => { try { accessSync(file, constants.X_OK); return true; } catch { return false; } });

// WHISPER_CLI and WHISPER_MODEL_DIR point elsewhere. The program can't be chosen from the browser, because Earshot runs it.
const findProgram = () => firstThatRuns(env.WHISPER_CLI ? [env.WHISPER_CLI] : [...programs, ...onPath('whisper-cli')]);
const findFfmpeg = () => firstThatRuns([bundledFfmpeg, ...onPath('ffmpeg')].filter(Boolean));
const MODEL_DIRS = env.WHISPER_MODEL_DIR ? [env.WHISPER_MODEL_DIR]
  : [env.SCRIBE_MODEL_DIR, ...['com.natkins.scribe', 'com.natkins.scribe.dev'].map((id) => path.join(data, id, 'models'))].filter(Boolean);

const BEST_FIRST = ['large-v3-turbo', 'large-v3-turbo-q5_0', 'medium', 'medium.en', 'small.en', 'small', 'small.en-q5_1', 'base.en', 'base', 'tiny.en', 'tiny'];
const rank = (name) => { const i = BEST_FIRST.indexOf(name); return i < 0 ? BEST_FIRST.length : i; };

/** The Whisper models on this computer, most accurate first. Parakeet models need a different program. */
function findModels() {
  const found = new Map();
  for (const dir of MODEL_DIRS) {
    let files = [];
    try { files = readdirSync(dir); } catch { /* that copy of Scribe isn't installed */ }
    for (const file of files) {
      const name = /^ggml-(.+)\.bin$/.exec(file)?.[1];
      if (name && !/parakeet|silero/.test(name) && !found.has(name)) found.set(name, { name, file: path.join(dir, file), englishOnly: /\.en\b/.test(name) });
    }
  }
  return [...found.values()].sort((a, b) => rank(a.name) - rank(b.name));
}

export const describe = () => ({ program: Boolean(findProgram()), models: findModels().map(({ name, englishOnly }) => ({ name, englishOnly })) });

/** What a transcription needs, or an error that says how to get it. */
function tools() {
  const program = findProgram();
  if (!program) throw new Error('Scribe was not found on this computer. Earshot uses its speech engine, so install Scribe, then choose Try again.');
  const models = findModels();
  if (!models.length) throw new Error('Scribe has no Whisper model yet. Download one on its Models page, then choose Try again.');
  const language = get('language');
  const english = ['en', 'multi'].includes(language);
  const wanted = get('whisperModel');
  const model = wanted ? models.find((m) => m.name === wanted) : models.find((m) => english || !m.englishOnly);
  if (wanted && !model) throw new Error(`The ${wanted} model is no longer on this computer. Pick another one in Settings, then choose Try again.`);
  if (!model || (model.englishOnly && !english)) throw new Error('That Whisper model only knows English. In Scribe, download one marked Multilingual, then choose it in Settings.');
  const ffmpeg = findFfmpeg();
  if (!ffmpeg) throw new Error('The sound converter is missing. In the Earshot folder run "npm rebuild ffmpeg-static", then choose Try again.');
  return { program, model, ffmpeg, language: model.englishOnly ? 'en' : language === 'multi' ? 'auto' : language };
}

const running = new Set();
process.on('exit', () => { for (const child of running) child.kill(); });

function run(file, args, cwd, onText) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    running.add(child);
    try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* it just runs at normal priority */ }
    let tail = '';
    child.stderr.setEncoding('utf8').on('data', (text) => { tail = (tail + text).slice(-3000); onText?.(text); });
    child.on('error', (error) => { running.delete(child); reject(error); });
    child.on('close', (code) => { running.delete(child); if (code === 0) resolve(); else reject(new Error(`${path.basename(file)} stopped (${code}): ${tail.trim()}`)); });
  });
}

/** One entry per word, with its time in the recording. */
async function listen({ program, model, language }, dir, wav, onProgress) {
  const threads = Math.min(8, Math.max(1, os.availableParallelism() - 1));
  const args = ['-m', model.file, '-f', `${wav}.wav`, '-of', wav, '-oj', '-l', language, '-t', String(threads),
    '-ml', '1', '-sow', '-sns', '-pp', '--vad', '-vm', VAD];
  const progress = (text) => { for (const [, n] of text.matchAll(/progress =\s*(\d+)%/g)) onProgress?.(Number(n)); };
  try {
    await run(program, args, dir, progress);
  } catch (error) {
    console.error(`${error.message}\nTrying again without the graphics card.`);
    await run(program, [...args, '-ng'], dir, progress);
  }
  const { transcription } = JSON.parse(await readFile(path.join(dir, `${wav}.json`), 'utf8'));
  return transcription.map((w) => ({ text: w.text, start_ms: w.offsets.from, end_ms: w.offsets.to }));
}

/** Words into sentences, also breaking where someone pauses. */
export function sentences(words) {
  const out = [];
  for (const w of words) {
    if (!w.text.trim()) continue;
    const last = out.at(-1);
    if (last && w.start_ms - last.end_ms < 700 && !/[.?!。？！]["'”)]?$/.test(last.text)) {
      last.text += w.text;
      last.end_ms = Math.max(last.end_ms, w.end_ms);
    } else out.push({ ...w, text: w.text.trimStart() });
  }
  return out.map((s) => ({ ...s, text: s.text.trim() }));
}

/** Who was talking during a sentence, from the times the call reported. */
export function whoSpoke(sentence, spoken) {
  let best = null; let most = -3000; // a report can lag by a few seconds, so a near miss still counts
  for (const s of spoken) {
    const overlap = Math.min(sentence.end_ms, s.end_ms) - Math.max(sentence.start_ms, s.start_ms);
    if (overlap > most) { most = overlap; best = s.speaker; }
  }
  return best || 'Unknown speaker';
}

// One at a time: a large model fills the memory of most graphics cards.
let queue = Promise.resolve();
const inTurn = (fn) => { const result = queue.then(fn); queue = result.catch(() => {}); return result; };

async function inFolder(fn) {
  await mkdir(WORK, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(path.join(WORK, 'job-'));
  try { return await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

/**
 * twoSided recordings hold your microphone on the left channel and everyone else on the right.
 * spoken lists who talked when, for calls a notetaker recorded.
 */
export const transcribe = (file, { twoSided = false, spoken = null, onProgress } = {}) => inTurn(() => inFolder(async (dir) => {
  const kit = tools();
  const sides = twoSided ? [['left', 'You'], ['right', 'Others']] : [['all', null]];
  const wav = ['-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le'];
  try {
    await run(kit.ffmpeg, ['-nostdin', '-v', 'error', '-i', file, ...(twoSided
      ? ['-filter_complex', '[0:a:0]aformat=channel_layouts=stereo,channelsplit[l][r]', '-map', '[l]', ...wav, 'left.wav', '-map', '[r]', ...wav, 'right.wav']
      : ['-map', '0:a:0', ...wav, 'all.wav'])], dir);
  } catch (error) {
    console.error(error.message);
    throw new Error('No sound could be read from this recording.');
  }
  const heard = [];
  try {
    for (const [i, [name, speaker]] of sides.entries()) {
      const words = await listen(kit, dir, name, (n) => onProgress?.(Math.round((i * 100 + n) / sides.length)));
      for (const s of sentences(words)) heard.push({ ...s, speaker: speaker || (spoken?.length ? whoSpoke(s, spoken) : 'Speaker') });
    }
  } catch (error) {
    console.error(error.message);
    throw new Error('Whisper stopped before it finished. Choose Try again, or pick a smaller model in Settings. The terminal window has the details.');
  }
  return joinTurns(heard);
}));

/** Loads the chosen model and runs it on a second of silence. */
export const check = () => inTurn(() => inFolder(async (dir) => {
  const kit = tools();
  await run(kit.ffmpeg, ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono', '-t', '1', '-c:a', 'pcm_s16le', 'all.wav'], dir);
  try { await listen(kit, dir, 'all'); } catch (error) { console.error(error.message); throw new Error(`Whisper could not load the ${kit.model.name} model. The terminal window has the details.`); }
  return kit.model.name;
}));
