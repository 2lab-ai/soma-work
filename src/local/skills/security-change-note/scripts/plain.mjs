/**
 * Plain-words check for the words people read in a security change note (title, the three header lines,
 * checks, to-do, details). Each rule names a kind of technical token that belongs in the folded record
 * (raw[] / links[]), not in the reader's words.
 *
 *   import { techTokens } from './plain.mjs';
 *   techTokens('SQLSTATE 23505 오류', { allowWords: [] })  // → [{ rule: 'error-code', token: 'SQLSTATE', at: 1, fix: '…' }]
 *
 * A floor, not proof: it catches the token shapes that make a note unreadable; a person still reads the words.
 */

/** @type {Array<{ rule: string, re: RegExp, fix: string }>} */
export const RULES = [
  { rule: 'url', re: /https?:\/\/\S+/g, fix: 'put the address in links[]' },
  {
    rule: 'pr-number',
    re: /(?:^|(?<=[^\w&]))#\d+\b|\bPR\s*#?\s*\d+\b|\bpull\/\d+\b/g,
    fix: 'say what changed, not which PR (the PR goes in links[] or raw[])',
  },
  {
    rule: 'utc-time',
    re: /\b\d{1,2}:\d{2}(?::\d{2})?\s?Z\b|\bUTC\b|\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/g,
    fix: 'leave the time out; the builder writes meta.deployedAt in the reader time zone',
  },
  {
    rule: 'error-code',
    re: /\bSQLSTATE\b|\bSqlState\b|\b[A-Z][A-Z0-9]*_[A-Z0-9_]*[A-Z0-9]\b|\b[A-Za-z]+(?:Exception|Error)\b/g,
    fix: 'describe what went wrong in words (the code goes in raw[])',
  },
  {
    rule: 'sql',
    re: /\b(?:SELECT|INSERT INTO|UPDATE|DELETE FROM|WHERE|JOIN|IS NOT NULL|IS NULL|ALTER TABLE|CREATE INDEX|DROP)\b/g,
    fix: 'say what the data rule means (the query goes in raw[])',
  },
  // A statement in any case. Each form needs its SQL shape (a table name after insert into / delete from / … table,
  // `set <column> =` after update), so "update the page", "delete the link", "insert a card", "delete from the list"
  // and "create a table" stay plain English.
  {
    rule: 'sql',
    re: /\bselect\s+(?:\*|[\w.]+(?:\s*,\s*[\w.]+)*)\s+from\b|\bupdate\s+["`[]?[\w.]+["`\]]?\s+set\s+["`[]?[\w.]+["`\]]?\s*=|\b(?:insert\s+into|delete\s+from|(?:alter|drop|create|truncate)\s+table)\s+(?!(?:the|a|an|this|that|these|those|my|our|your|their|its|his|her|each|every|all|any|some)\b)["`[]?[\w.]+|\bis\s+(?:not\s+)?null\b|\bwhere\s+\w+\s*(?:=|<>|!=)/gi,
    fix: 'say what the data rule means (the query goes in raw[])',
  },
  { rule: 'code', re: /`[^`]*`?|\b\w+\(\)/g, fix: 'say what the code does (the code goes in raw[])' },
  {
    rule: 'identifier',
    re: /\b[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]+)+\b|\b[a-z]+[A-Z][A-Za-z0-9]*\b|\b[a-z][a-z0-9]*_[a-z0-9_]+\b/g,
    fix: 'name the thing as a person would (column, class and field names go in raw[]; a product name may go in allowWords)',
  },
  {
    rule: 'path',
    re: /\b[\w-]+\.(?:cs|ts|tsx|js|mjs|cjs|py|go|java|kt|rb|sql|json|ya?ml|sh|csproj|xml)\b(?::\d+)?|\b(?=[\w.\/-]*[a-z])[A-Za-z_][\w.-]*\/[A-Za-z_][\w.\/-]*/g,
    fix: 'name the screen or feature, not the file or branch (paths go in raw[])',
  },
  {
    rule: 'test-count',
    re: /\b(?:RED|GREEN)\b|\b\d+\s*(?:passed|failed|tests?|specs?)\b|(?:테스트|시험)\s*\d+\s*(?:개|건)/g,
    fix: 'say what was checked, not how many tests ran',
  },
  { rule: 'run-id', re: /\b\d{9,}\b/g, fix: 'leave run ids out (they go in raw[])' },
  {
    rule: 'commit',
    re: /\b(?=[0-9A-Fa-f]*[A-Fa-f])(?=[0-9A-Fa-f]*\d)[0-9A-Fa-f]{7,40}\b/g,
    fix: 'leave commit hashes out (they go in raw[] or links[])',
  },
];

/**
 * Technical tokens in one reader-facing string.
 * @param {string} text
 * @param {{ allowWords?: string[] }} [opts] allowWords exempts exact words from the identifier rule only.
 * @returns {Array<{ rule: string, token: string, at: number, fix: string }>} `at` is the 1-based character position.
 */
export function techTokens(text, opts = {}) {
  const allow = new Set(opts.allowWords || []);
  const found = [];
  const seen = new Set(); // one problem per rule and position, though two sql patterns can match the same words
  for (const { rule, re, fix } of RULES) {
    for (const m of String(text).matchAll(re)) {
      const token = m[0].trim();
      if (!token) continue;
      if (rule === 'identifier' && allow.has(token)) continue;
      const at = [...String(text).slice(0, m.index + m[0].indexOf(token))].length + 1;
      if (seen.has(`${rule}@${at}`)) continue;
      seen.add(`${rule}@${at}`);
      found.push({ rule, token, at, fix });
    }
  }
  return found;
}
