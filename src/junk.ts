// Shared by the extraction write path (tools.ts) and the nightly junk prune (cron.ts).

// Only the retrieve hook's formatter output leaks ages into extracted text: the compact "23d ago"
// (optionally with its confidence marker), or a long-form age directly followed by a marker. General
// English ("Moved to Chicago 5 years ago") is a fact, not formatter drift, and is left alone.
export const FORMATTER_AGE = /\s*(?:\b(?:about|around|roughly)\s+|~\s*)?\b\d+(?:m|h|d|w|mo|y) ago\b(?:\s*[●◑○])?|\s*(?:\b(?:about|around|roughly)\s+|~\s*)?\b\d+ (?:minutes?|hours?|days?|weeks?|months?|years?) ago\s*[●◑○]/gi;

export const META_STARTER_PREFIXES = [
  'Established context', 'Current time', 'Used current date', 'Defined storage triggers', 'Session context updated',
];
const META_STARTERS = new RegExp(`^(${META_STARTER_PREFIXES.join('|')})`, 'i');

// "Received a 56 on STAT 513 exam 10 days ago" -> "Received a 56 on STAT 513 exam": the age drifts
// on every re-extraction, the fact does not.
export function stripRelativeAge(text: string): string {
  return text
    .replace(FORMATTER_AGE, '')
    .replace(/\(\s*\)/g, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([,.;:])/g, '$1')
    .replace(/[,;:]+(?=[.!?])/g, '')
    .replace(/[\s,;:(–—-]+$/, '')
    .trim();
}

export function isJunkFact(text: string): boolean {
  return META_STARTERS.test(text.trim());
}
