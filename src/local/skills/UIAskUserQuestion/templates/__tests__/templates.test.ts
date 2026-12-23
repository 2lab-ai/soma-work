import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { UserChoice } from 'somalib/model-commands/session-types';
import type { AskUserQuestionParams } from 'somalib/model-commands/types';
import { checkAskUserQuestionQuality, validateModelCommandRunArgs } from 'somalib/model-commands/validator';
import { describe, expect, it } from 'vitest';

/**
 * Defect C — the UIAskUserQuestion caller templates.
 *
 * Each template must pass BOTH:
 *   1. Hard gate: `validateModelCommandRunArgs({ commandId, params: { payload } })`
 *      returns `{ ok: true }` — i.e. the schema validator accepts the shape.
 *   2. Soft gate: `checkAskUserQuestionQuality({ question })` returns `[]` —
 *      i.e. all six quality rules (options 2..4, tier prefix, context ≥ 80,
 *      forbidden labels, Recommended marker, non-empty question) are clean.
 *
 * Metadata keys (`_comment`, `$schema`) in each template file are stripped
 * before validation — they document intent and never reach the wire. `{tier}` is
 * filled as a caller fills it: the soft gate reads the size, so an unfilled one
 * must warn.
 */

const TEMPLATE_NAMES = ['z-phase4-pr-approval', 'zcheck-pr-approve', 'decision-gate-irreversible'] as const;

type TemplateName = (typeof TEMPLATE_NAMES)[number];

interface RawTemplate {
  $schema?: string;
  _comment?: string;
  type: 'user_choice' | 'user_choice_group';
  question: string;
  context?: string;
  choices: Array<{ id: string; label: string; description?: string }>;
}

function loadTemplate(name: TemplateName): RawTemplate {
  const path = join(__dirname, '..', `${name}.json`);
  const raw = readFileSync(path, 'utf8');
  const parsed = JSON.parse(raw) as RawTemplate;
  return parsed;
}

function stripMetadata(raw: RawTemplate): UserChoice {
  // Drop documentation keys. The remaining shape must be a valid UserChoice.
  const { $schema: _schema, _comment: _note, ...payload } = raw;
  void _schema;
  void _note;
  return payload as unknown as UserChoice;
}

function fillTier(payload: UserChoice, tier: string): UserChoice {
  return { ...payload, question: payload.question.replace('{tier}', tier) };
}

describe('UIAskUserQuestion caller templates', () => {
  for (const name of TEMPLATE_NAMES) {
    describe(name, () => {
      const raw = loadTemplate(name);
      const payload = fillTier(stripMetadata(raw), 'medium');

      it('parses as valid JSON', () => {
        expect(raw).toBeTypeOf('object');
        expect(raw.type).toBe('user_choice');
      });

      it('passes hard gate (validateModelCommandRunArgs)', () => {
        const result = validateModelCommandRunArgs({
          commandId: 'ASK_USER_QUESTION',
          params: { payload },
        });
        if (!result.ok) {
          throw new Error(`validateModelCommandRunArgs failed: ${result.error.message}`);
        }
        expect(result.ok).toBe(true);
        expect(result.request.commandId).toBe('ASK_USER_QUESTION');
      });

      it('passes soft gate (checkAskUserQuestionQuality — 0 warnings)', () => {
        const askParams: AskUserQuestionParams = { question: payload };
        const warnings = checkAskUserQuestionQuality(askParams);
        expect(warnings).toEqual([]);
      });

      // A fixed size is wrong for every change of another size, and nothing would say so.
      it('leaves the size to the caller: every tier fits, and an unfilled one warns', () => {
        expect(raw.question.startsWith('[{tier}] ')).toBe(true);
        for (const tier of ['tiny', 'small ~20 lines', 'large', 'xlarge'])
          expect(checkAskUserQuestionQuality({ question: fillTier(stripMetadata(raw), tier) }), tier).toEqual([]);
        expect(checkAskUserQuestionQuality({ question: stripMetadata(raw) })).toEqual([
          expect.stringContaining('missing tier prefix'),
        ]);
      });
    });
  }

  it('checks every template in the folder', () => {
    const onDisk = readdirSync(join(__dirname, '..')).filter((file) => file.endsWith('.json'));
    expect(onDisk.sort()).toEqual(TEMPLATE_NAMES.map((name) => `${name}.json`).sort());
  });

  // z shows the plan and goes on, ztrace and zexplore settle scenarios and scope themselves: what is left to ask is a
  // merge approval or a choice that cannot be undone.
  it('has no template that confirms a plan, scenarios or a scope; the decision-gate one is for what cannot be undone', () => {
    expect(TEMPLATE_NAMES.filter((name) => /plan|scenario|scope/.test(name))).toEqual([]);
    const raw = loadTemplate('decision-gate-irreversible') as RawTemplate & { reversible?: boolean };
    expect(raw.reversible).toBe(false);
  });

  it('zcheck-pr-approve has 4 options (per zcheck/SKILL.md Step 4 spec)', () => {
    const raw = loadTemplate('zcheck-pr-approve');
    expect(raw.choices).toHaveLength(4);
  });

  // #917 — every question: 1 = recommended, 2–3 = alternatives, the host's 직접 입력 last.
  it('every other template has 3 options, the recommended one first', () => {
    const threeOptionTemplates: TemplateName[] = ['z-phase4-pr-approval', 'decision-gate-irreversible'];
    for (const name of threeOptionTemplates) {
      const raw = loadTemplate(name);
      expect(raw.choices, `${name} must have 3 options`).toHaveLength(3);
      expect(raw.choices[0].label, `${name}: option 1 is the recommended one`).toMatch(/\(Recommended/);
    }
  });
});
