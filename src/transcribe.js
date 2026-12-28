import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { get } from './settings.js';

const DEEPGRAM = process.env.DEEPGRAM_URL || 'https://api.deepgram.com';

export async function checkDeepgram() {
  const response = await fetch(`${DEEPGRAM}/v1/projects`, {
    headers: { Authorization: `Token ${get('deepgramKey')}` }, signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error('Deepgram rejected the key');
}

/**
 * Sends a recording to Deepgram.
 * twoSided recordings hold your microphone on the left channel and everyone else on the right.
 */
export async function transcribeFile(file, type, { twoSided }) {
  const key = get('deepgramKey');
  if (!key) throw new Error('The recording is saved. Add a Deepgram key in Settings, then choose Try again to get the transcript.');
  const query = new URLSearchParams({
    model: 'nova-3', language: get('language'), smart_format: 'true', utterances: 'true', diarize: 'true',
    ...(twoSided && { multichannel: 'true' }),
  });
  const { size } = await stat(file);
  let response;
  try {
    response = await fetch(`${DEEPGRAM}/v1/listen?${query}`, {
      method: 'POST',
      headers: { Authorization: `Token ${key}`, 'Content-Type': type || 'application/octet-stream', 'Content-Length': String(size) },
      body: createReadStream(file),
      duplex: 'half',
      signal: AbortSignal.timeout(20 * 60_000),
    });
  } catch {
    throw new Error('The recording is saved, but Deepgram could not be reached. Choose Try again.');
  }
  if (!response.ok) {
    const detail = await response.json().catch(() => ({}));
    throw new Error(response.status === 401
      ? 'Deepgram rejected the key. Check it in Settings, then choose Try again.'
      : `Deepgram could not transcribe the recording: ${detail.err_msg || `error ${response.status}`}`);
  }
  const data = await response.json();
  return (data.results?.utterances || [])
    .filter((u) => u.transcript?.trim())
    .map((u) => ({
      speaker: twoSided && u.channel === 0 ? 'You' : `Speaker ${(u.speaker ?? 0) + 1}`,
      start_ms: Math.round(u.start * 1000),
      end_ms: Math.round(u.end * 1000),
      text: u.transcript.trim(),
    }))
    .sort((a, b) => a.start_ms - b.start_ms);
}
