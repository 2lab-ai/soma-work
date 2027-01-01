/** A cron job's schedule on a project's page: kept in UTC, said and taken in the browser's own time. */
import { describe, expect, it } from 'vitest';
import { PROJECT_CRONS_JS } from '../projects-crons-client';

interface Schedule {
  kind: string;
  minute: number;
  time: string;
  day: number;
  expression: string;
}
/** The script's schedule functions, in a browser this many minutes ahead of UTC. */
function clientAt(ahead: number) {
  const js = `var PJ_ACTS = {};\n${PROJECT_CRONS_JS}\ncrOffset = function () { return ${-ahead}; };\nreturn { read: crRead, write: crWrite, words: crWords };`;
  return new Function(js)() as {
    read(expression: string): Schedule;
    write(schedule: Partial<Schedule>): string;
    words(expression: string): string;
  };
}
const SEOUL = 9 * 60;
const NEW_YORK = -5 * 60;
const DELHI = 5 * 60 + 30;

describe('a job’s row', () => {
  it('names the channels it posts in, by name where the page knows it', () => {
    const js = `var PJ_ACTS = {}, _pjCtx = { channels: [{ id: 'C0A', name: 'team' }] };
      function pjFind(list, k, v) { return (list || []).find(function (x) { return x[k] === v; }); }
      function esc(s) { return String(s).replace(/</g, '&lt;'); }
      ${PROJECT_CRONS_JS}
      return crOutputs;`;
    const outputs = new Function(js)() as (job: object) => string;
    expect(outputs({ outputs: ['C0A', 'C0<B'] })).toBe('<span>게시 채널: #team, C0&lt;B</span>');
    expect(outputs({})).toBe('');
    // A person: their DM with the bot, by name when the page knows it.
    expect(outputs({ outputs: ['C0A', 'U0ANN'], outputNames: { U0ANN: 'Ann <3' } })).toBe(
      '<span>게시 채널: #team, DM Ann &lt;3 (U0ANN)</span>',
    );
    expect(outputs({ outputs: ['U0ANN'] })).toBe('<span>게시 채널: DM U0ANN</span>');
  });
});

describe('the schedule of a project’s cron job', () => {
  it.each([
    [SEOUL, { kind: 'daily', time: '09:00' }, '0 0 * * *', '매일 09:00'],
    [SEOUL, { kind: 'weekdays', time: '09:30' }, '30 0 * * 1,2,3,4,5', '평일 09:30'],
    // Early in the day here is the day before in UTC.
    [SEOUL, { kind: 'weekdays', time: '07:00' }, '0 22 * * 0,1,2,3,4', '평일 07:00'],
    [SEOUL, { kind: 'weekly', time: '08:00', day: 0 }, '0 23 * * 6', '매주 일요일 08:00'],
    [NEW_YORK, { kind: 'weekly', time: '20:00', day: 6 }, '0 1 * * 0', '매주 토요일 20:00'],
    [DELHI, { kind: 'daily', time: '05:00' }, '30 23 * * *', '매일 05:00'],
    [DELHI, { kind: 'hourly', minute: 0 }, '30 * * * *', '매시간 0분'],
    [0, { kind: 'weekly', time: '00:00', day: 1 }, '0 0 * * 1', '매주 월요일 00:00'],
  ])('%i minutes ahead, %j is %s, and reads back', (ahead, schedule, expression, words) => {
    const client = clientAt(ahead);
    expect(client.write(schedule)).toBe(expression);
    expect(client.read(expression)).toMatchObject(schedule);
    expect(client.words(expression)).toBe(words);
  });

  it.each([
    ['0 9 * * 1-5', 'weekdays'],
    ['0 9 * * 0-6', 'daily'],
    ['0 9 * * 7', 'weekly'],
    ['*/10 * * * *', 'custom'],
    ['0 9 1 * *', 'custom'],
    ['0 9 * * 1,3', 'custom'],
    ['0 9,18 * * *', 'custom'],
    ['5 * * * 1', 'custom'],
    ['nonsense', 'custom'],
  ])('%s is read as %s', (expression, kind) => {
    expect(clientAt(0).read(expression)).toMatchObject({ kind, ...(kind === 'custom' ? { expression } : {}) });
  });

  it('one the form has no words for is kept as it is written, and said as UTC', () => {
    const client = clientAt(SEOUL);
    expect(client.write({ kind: 'custom', expression: '  0   9,18 * *  * ' })).toBe('0 9,18 * * *');
    expect(client.words('0 9,18 * * *')).toBe('cron 0 9,18 * * * (UTC)');
    expect(client.write({ kind: 'daily', time: '' })).toBe('');
  });
});
