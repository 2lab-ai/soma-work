import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Contract for the host's release-notes policy in `local:release-notes`.
 *
 * A host can keep some tracker issues private while its release notes go to channels that people outside that
 * tracker read. The host's environment plugin then provides `<plugin>:release-notes-policy`, and this skill:
 *  - invokes it before reading any change, and follows it for the whole range;
 *  - writes no notes when it cannot follow it (denied, error, or the policy says no) — one `withheld` line instead,
 *    which the deploy workflow turns into "no release_notes directive";
 *  - behaves as before on a host without one.
 */

const md = readFileSync(resolve(__dirname, '..', 'SKILL.md'), 'utf8');
const section = (start: string, end: string) => md.slice(md.indexOf(start), md.indexOf(end));

describe('release-notes follows the environment release-notes policy', () => {
  const policy = section('### 2. Environment Policy', '### 3. Gather Raw Data');

  it('checks the policy before gathering or analyzing any change', () => {
    const order = [
      '### 1. Parse & Validate Arguments',
      '### 2. Environment Policy',
      '### 3. Gather Raw Data (parallel)',
      '### 4. Analyze Changes',
      '### 5. Generate English Release Notes',
      '### 6. Generate Korean Release Notes',
      '### 7. Output',
    ].map((heading) => md.indexOf(heading));
    for (const at of order) expect(at).toBeGreaterThan(-1);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(policy).toContain('`<plugin>:release-notes-policy`');
    expect(policy).toContain('invoke it with `BASE_REF HEAD_REF` before Step 3');
  });

  it('keeps a limited change out of every other part of the notes, in both languages', () => {
    expect(policy).toMatch(/appears only in the form it gives, in both languages, and nowhere else/);
    expect(policy).toMatch(/not in the theme sentence, the Highlights, another bullet, or a heading/);
    expect(policy).toContain("Do not read such a change's diff or files for Step 4.");
  });

  it('fails closed: no policy answer means no notes, never notes without the policy', () => {
    expect(policy).toMatch(
      /\*\*The skill is denied\*\*[^\n]*\*\*errors, or answers that the notes cannot be written\*\*: write no notes/,
    );
    expect(policy).toContain('`release notes withheld: <plugin>:release-notes-policy <reason>`');
    expect(policy).toContain('Never fall back to notes written without the policy.');
    expect(section('### 7. Output', '## Error Handling')).toContain(
      'When Step 2 withheld the notes, its one line is the whole output.',
    );
  });

  it('changes nothing on a host without the policy skill', () => {
    expect(policy).toContain('- **No such skill**: continue with Step 3.');
  });

  it('points the output at the renumbered steps', () => {
    const output = section('### 7. Output', '## Error Handling');
    expect(output).toContain('[English release notes from Step 5]');
    expect(output).toContain('[Korean release notes from Step 6]');
  });
});
