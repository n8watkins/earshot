#!/usr/bin/env node
// Stands in for whisper-cli: checks the sound it was given and writes words in whisper-cli's own JSON shape.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const after = (flag) => args[args.indexOf(flag) + 1];
if (process.env.FAKE_WHISPER_BROKEN) { console.error('out of memory'); process.exit(3); }
const wav = readFileSync(after('-f'));
const at = wav.indexOf('data') + 8;
let crossings = 0; let loud = 0;
for (let i = at + 2; i + 1 < wav.length; i += 2) {
  if (Math.abs(wav.readInt16LE(i)) > 500) loud++;
  if ((wav.readInt16LE(i) < 0) !== (wav.readInt16LE(i - 2) < 0)) crossings++;
}
const seconds = (wav.length - at) / 32000;
appendFileSync(process.env.FAKE_WHISPER_LOG, `${JSON.stringify({ name: after('-of'), model: after('-m'), language: after('-l'), rate: wav.readUInt32LE(24), channels: wav.readUInt16LE(22), hz: Math.round(crossings / 2 / seconds) })}\n`);
const SAID = {
  left: [[500, ' Hello'], [900, ' from'], [1200, ' my'], [1500, ' side.']],
  right: [[2200, ' And'], [2500, ' hello'], [2900, ' back.']],
  all: [[1000, ' Shall'], [1300, ' we'], [1600, ' start?'], [2100, ' Yes,'], [2400, ' go'], [2700, ' ahead.']],
};
const words = loud ? SAID[after('-of')] : [];
console.error('whisper_print_progress_callback: progress =  50%');
writeFileSync(`${after('-of')}.json`, JSON.stringify({ transcription: words.map(([from, text]) => ({ offsets: { from, to: from + 250 }, text })) }));
