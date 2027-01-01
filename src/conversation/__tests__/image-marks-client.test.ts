/** Marks on a picture: what a press or a drag is, and the words that say where it is. */
import { describe, expect, it } from 'vitest';
import { IMAGE_MARKS_JS } from '../image-marks-client';

const page = new Function('document', `${IMAGE_MARKS_JS}\nreturn { imMarkOf, imText, imName, imInto, imStands };`)({
  addEventListener() {},
}) as {
  imMarkOf(from: object, to: object, box: object): { x: number; y: number; w: number; h: number };
  imText(name: string, width: number, height: number, marks: object[]): string;
  imName(name: string): string;
  imStands(it: object): boolean;
  imInto(box: object, file: unknown, text: string, replace?: unknown): boolean;
};
const box = { width: 200, height: 100 };

describe('a mark', () => {
  it('is a point for a press, and an area for a drag, whichever way it goes and never past the picture', () => {
    expect(page.imMarkOf({ x: 100, y: 25 }, { x: 103, y: 27 }, box)).toEqual({ x: 0.5, y: 0.25, w: 0, h: 0 });
    expect(page.imMarkOf({ x: 100, y: 50 }, { x: 50, y: 25 }, box)).toEqual({ x: 0.25, y: 0.25, w: 0.25, h: 0.25 });
    expect(page.imMarkOf({ x: 150, y: 50 }, { x: 900, y: -10 }, box)).toEqual({ x: 0.75, y: 0, w: 0.25, h: 0.5 });
  });

  it('is named in the words with its picture, in per cent and in the picture’s own pixels', () => {
    const marks = [
      { x: 0.25, y: 0.25, w: 0.25, h: 0.5 },
      { x: 0.5, y: 0.1, w: 0, h: 0 },
    ];
    expect(page.imText('shot.png', 1000, 800, marks).split('\n')).toEqual([
      '[그림 표시 1: shot.png (1000×800)] 구역 x 25–50% y 25–75% (px 250, 200 – 500, 600)',
      '[그림 표시 2: shot.png (1000×800)] 점 x 50% y 10% (px 500, 80)',
    ]);
    expect(page.imName('my shot.jpeg')).toBe('my shot-marked.png');
  });

  it('goes into the field after what is there, and its picture in the place of the one that was attached', () => {
    const events: string[] = [];
    const files: unknown[] = ['a', 'b'];
    const field = {
      value: 'look  ',
      files,
      removeFile: (at: number) => files.splice(at, 1),
      addFiles: (more: unknown[]) => files.push(...more),
      dispatchEvent: (e: Event) => events.push(e.type),
      focus() {},
    };
    page.imInto(field, 'b-marked', 'here', 'b');
    expect(field.value).toBe('look\nhere');
    expect(files).toEqual(['a', 'b-marked']);
    expect(events).toEqual(['ui-input']);
  });

  it('goes into no other task’s field, and not beside a picture that has left it', () => {
    const composer = { _imFor: 't1', files: ['a'] };
    expect(page.imStands({ composer, for: 't1', replace: 'a' })).toBe(true);
    expect(page.imStands({ composer, for: 't1', replace: 'gone' })).toBe(false);
    composer._imFor = '';
    expect(page.imStands({ composer, for: 't1' })).toBe(false);
    expect(page.imStands({ composer: null, for: undefined })).toBe(true);
  });

  it('a field that does not take it keeps what it has: the picture it was made of, and no words', () => {
    const files: unknown[] = ['a', 'b'];
    const field = {
      value: 'look',
      files,
      removeFile: (at: number) => files.splice(at, 1),
      // Too large, all together.
      addFiles: (more: unknown[]) => files.push(...more.filter((each) => each !== 'b-marked')),
      dispatchEvent: () => {
        throw new Error('nothing changed');
      },
      focus() {},
    };
    expect(page.imInto(field, 'b-marked', 'here', 'b')).toBe(false);
    expect(field.value).toBe('look');
    expect(files).toEqual(['a', 'b']);
  });
});
