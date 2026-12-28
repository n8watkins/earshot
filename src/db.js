import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

export const DATA_DIR = path.resolve(process.env.DATA_DIR || 'data');
export const REC_DIR = path.join(DATA_DIR, 'recordings');
mkdirSync(REC_DIR, { recursive: true, mode: 0o700 });

export const db = new DatabaseSync(path.join(DATA_DIR, 'earshot.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS meetings (
    id TEXT PRIMARY KEY,
    calendar_key TEXT UNIQUE,
    source TEXT NOT NULL,             -- calendar | link | computer | upload
    title TEXT NOT NULL,
    start_ms INTEGER NOT NULL,
    end_ms INTEGER,
    url TEXT,
    platform TEXT,                    -- meet | zoom
    hosted_by_me INTEGER,             -- 1 | 0 | NULL when unknown
    declined INTEGER NOT NULL DEFAULT 0,
    bot_choice INTEGER,               -- 1 | 0 | NULL = follow the automatic rule
    bot_id TEXT,
    bot_start_ms INTEGER,
    bot_url TEXT,
    status TEXT NOT NULL,             -- upcoming | joining | waiting | recording | processing | done | failed
    note TEXT,                        -- plain-language problem, shown to the user
    recording TEXT,                   -- file name inside data/recordings
    recording_type TEXT,
    recording_tries INTEGER NOT NULL DEFAULT 0,
    ended_seen_ms INTEGER,
    notes TEXT,                       -- JSON written by Claude
    created_ms INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS meetings_start ON meetings(start_ms);
  CREATE TABLE IF NOT EXISTS segments (
    id INTEGER PRIMARY KEY,
    meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
    speaker TEXT NOT NULL,
    start_ms INTEGER NOT NULL,
    end_ms INTEGER NOT NULL,
    text TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS segments_meeting ON segments(meeting_id, start_ms);
  CREATE VIRTUAL TABLE IF NOT EXISTS segments_fts USING fts5(text, content='segments', content_rowid='id');
  CREATE TRIGGER IF NOT EXISTS seg_ai AFTER INSERT ON segments BEGIN
    INSERT INTO segments_fts(rowid, text) VALUES (new.id, new.text);
  END;
  CREATE TRIGGER IF NOT EXISTS seg_ad AFTER DELETE ON segments BEGIN
    INSERT INTO segments_fts(segments_fts, rowid, text) VALUES ('delete', old.id, old.text);
  END;
`);

export function transaction(fn) {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export const getMeeting = (id) => db.prepare('SELECT * FROM meetings WHERE id = ?').get(id);

export function createMeeting(fields) {
  const row = { id: randomUUID(), status: 'upcoming', created_ms: Date.now(), ...fields };
  const keys = Object.keys(row);
  db.prepare(`INSERT INTO meetings (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`)
    .run(...Object.values(row));
  return getMeeting(row.id);
}

export function updateMeeting(id, fields) {
  const keys = Object.keys(fields);
  db.prepare(`UPDATE meetings SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`)
    .run(...Object.values(fields), id);
  return getMeeting(id);
}

export const getSegments = (id) => db.prepare(
  'SELECT id, speaker, start_ms, end_ms, text FROM segments WHERE meeting_id = ? ORDER BY start_ms, id').all(id);

export function replaceSegments(id, segments) {
  transaction(() => {
    db.prepare('DELETE FROM segments WHERE meeting_id = ?').run(id);
    const insert = db.prepare('INSERT INTO segments (meeting_id, speaker, start_ms, end_ms, text) VALUES (?,?,?,?,?)');
    for (const s of segments) insert.run(id, s.speaker, s.start_ms, s.end_ms, s.text);
  });
}

/** Full-text search over transcripts, plus titles. Returns meeting ids with a snippet each. */
export function search(query) {
  const words = query.match(/[\p{L}\p{N}]+/gu) || [];
  if (!words.length) return [];
  const match = words.map((w) => `"${w}"*`).join(' ');
  const hits = new Map();
  for (const m of db.prepare(`SELECT id FROM meetings WHERE title LIKE ? ESCAPE '\\' AND status != 'upcoming'`)
    .all(`%${query.trim().replace(/[\\%_]/g, '\\$&')}%`)) hits.set(m.id, { id: m.id, hits: [] });
  for (const s of db.prepare(`
    SELECT s.meeting_id AS id, s.speaker, s.start_ms, s.text FROM segments_fts f
    JOIN segments s ON s.id = f.rowid WHERE segments_fts MATCH ? ORDER BY rank LIMIT 200`).all(match)) {
    if (!hits.has(s.id)) hits.set(s.id, { id: s.id, hits: [] });
    const entry = hits.get(s.id);
    if (entry.hits.length < 3) entry.hits.push({ speaker: s.speaker, start_ms: s.start_ms, text: s.text });
  }
  return [...hits.values()];
}
