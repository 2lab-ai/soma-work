import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const skill = readFileSync(join(__dirname, '..', 'SKILL.md'), 'utf8');

describe('do-that: reference to work', () => {
  it('names the trigger and distinguishes the reference from the destination', () => {
    expect(skill).toMatch(/^---\nname: "do-that"\ndescription: "do-that\?/);
    expect(skill).toContain('A는 참고할 자료, B는 바꿀 작업');
    expect(skill).toContain('A를 열었다고 B가 바뀌지 않는다');
  });

  it('requires a briefing and a fresh user decision before any execution or handoff', () => {
    const steps = skill.match(/^## .+$/gm) ?? [];
    expect(steps).toHaveLength(4);
    expect(steps[1]).toContain('PRD');
    expect(steps[2]).toContain('반드시 멈춤');
    expect(steps[3]).toContain('승인 후 실행');
    expect(skill).toContain('사용자의 다음 답변을 기다린다');
    expect(skill).toContain('작업 지시 전송, 파일 업로드, 위임');
    expect(skill).toContain('일부 승인 시 그 부분만 진행');
    expect(skill).toContain('전송만 확인했다면 구현 완료로 보고하지 않는다');
  });
});
