/** Joins what one person says in a row into a single turn. */
export function joinTurns(pieces) {
  const turns = [];
  for (const { speaker, start_ms, end_ms, text } of [...pieces].sort((a, b) => a.start_ms - b.start_ms)) {
    const last = turns.at(-1);
    if (last && last.speaker === speaker && start_ms - last.end_ms < 1500 && last.text.length < 400) {
      last.text += ` ${text}`;
      last.end_ms = Math.max(last.end_ms, end_ms);
    } else turns.push({ speaker, start_ms, end_ms, text });
  }
  return turns;
}
