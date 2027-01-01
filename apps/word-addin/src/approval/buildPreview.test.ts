import { describe, expect, it } from 'vitest';
import { getOfficeMock } from '../__tests__/officeMock';
import { buildWordPreview } from './buildPreview';

describe('buildWordPreview', () => {
  const long = `${'A whole page of new text. '.repeat(40)}The end.`;

  it('insert_text with Replace shows the full text that goes and the full text that comes', async () => {
    const mock = getOfficeMock();
    const page = `${'Old page. '.repeat(50)}\rSecond paragraph.`;
    mock.setBody(`Intro ${page}`);
    mock.select(6, 6 + page.length);
    const preview = await buildWordPreview('insert_text', { text: long, location: 'Replace' });
    expect(preview).toMatchObject({
      kind: 'text',
      toolName: 'insert_text',
      target: 'Replaces the selected text',
      before: page.replace('\r', '\n'), // Word separates paragraphs with \r, which a browser does not break at
      after: long,
    });
  });

  it('insert_text with Replace and only a cursor replaces nothing', async () => {
    const preview = await buildWordPreview('insert_text', { text: 'x', location: 'Replace' });
    expect(preview).toMatchObject({ kind: 'text', target: 'At the cursor', after: 'x' });
    expect((preview as { before?: string }).before).toBeUndefined();
  });

  it('insert_text with Replace over a selected picture says that it goes', async () => {
    getOfficeMock().pictureSelected = true;
    const preview = await buildWordPreview('insert_text', { text: 'x', location: 'Replace' });
    expect(preview.target).toBe('Replaces the selected picture or object');
  });

  it('formatting that the tool would refuse gets no card', async () => {
    await expect(buildWordPreview('format_text', { format: { sparkle: 1 } })).rejects.toThrow(/format/);
  });

  it.each([
    ['Start', 'At the start of the selection'],
    ['End', 'At the end of the selection'],
    ['Before', 'Before the selection'],
    ['After', 'After the selection'],
  ])('insert_text at %s says where, and that nothing goes', async (location, target) => {
    const mock = getOfficeMock();
    mock.setBody('some text');
    mock.select(0, 4);
    const preview = await buildWordPreview('insert_text', { text: long, location });
    expect(preview).toMatchObject({ kind: 'text', target, after: long });
    expect((preview as { before?: string }).before).toBeUndefined();
  });

  it('format_text says the values, not the names of the fields', async () => {
    const preview = await buildWordPreview('format_text', {
      format: { bold: true, italic: false, underline: true, fontColor: '#FF0000', fontSize: 12, sparkle: 1 },
    });
    expect(preview.kind).toBe('summary');
    const { description } = preview as { description: string };
    expect(description).toBe('Format the selected text: bold, not italic, underlined, font color #FF0000, font size 12');
  });

  it('find_replace counts the places and shows both texts in full', async () => {
    const query = `old ${'phrase '.repeat(20)}`.trim();
    getOfficeMock().setBody(`${query}. Then ${query}, and ${query.toUpperCase()}.`);
    const preview = await buildWordPreview('find_replace', { query, replace: long });
    expect(preview).toMatchObject({ kind: 'text', before: query, after: long });
    expect(preview.target).toMatch(/^3 places/);
    const exact = await buildWordPreview('find_replace', { query, replace: '', matchCase: true });
    expect(exact).toMatchObject({ after: '' });
    expect(exact.target).toMatch(/^2 places/);
    expect(exact.target).toMatch(/upper and lower case/);
  });

  it('find_replace says when there is one place, or none', async () => {
    getOfficeMock().setBody('only one here');
    expect((await buildWordPreview('find_replace', { query: 'one', replace: '1' })).target).toMatch(/^1 place\b/);
    expect((await buildWordPreview('find_replace', { query: 'two', replace: '2' })).target).toMatch(/^No place/);
  });
});

describe('buildWordPreview — selection captured when the change is proposed', () => {
  it('insert_text: Apply is allowed while the selection is unchanged', async () => {
    const mock = getOfficeMock();
    mock.setBody('Hello OLD world');
    mock.select(6, 9);
    const preview = await buildWordPreview('insert_text', { text: 'NEW', location: 'Replace' });
    expect(preview.targetCheck).toBeTypeOf('function');
    await expect(preview.targetCheck!()).resolves.toBeNull();
  });

  it('insert_text: refused when the selection moved to other text', async () => {
    const mock = getOfficeMock();
    mock.setBody('Hello OLD world');
    mock.select(6, 9);
    const preview = await buildWordPreview('insert_text', { text: 'NEW', location: 'Replace' });
    mock.select(0, 5);
    await expect(preview.targetCheck!()).resolves.toMatch(/selection changed/i);
  });

  it('insert_text: refused when the cursor moved, even with nothing selected either time', async () => {
    const mock = getOfficeMock();
    mock.setBody('first paragraph\nsecond paragraph');
    mock.select(0, 0);
    const preview = await buildWordPreview('insert_text', { text: 'X', location: 'Start' });
    mock.select(20, 20);
    await expect(preview.targetCheck!()).resolves.toMatch(/selection changed/i);
  });

  it('insert_text: refused when the selected text was edited', async () => {
    const mock = getOfficeMock();
    mock.setBody('Hello OLD world');
    mock.select(6, 9);
    const preview = await buildWordPreview('insert_text', { text: 'NEW', location: 'Replace' });
    mock.setBody('Hello ODD world');
    await expect(preview.targetCheck!()).resolves.toMatch(/selection changed/i);
  });

  it('format_text: refused when the selection moved', async () => {
    const mock = getOfficeMock();
    mock.setBody('alpha beta');
    mock.select(0, 5);
    const preview = await buildWordPreview('format_text', { format: { bold: true } });
    await expect(preview.targetCheck!()).resolves.toBeNull();
    mock.select(6, 10);
    await expect(preview.targetCheck!()).resolves.toMatch(/selection changed/i);
  });

  describe('when the selection-change event could not be registered', () => {
    function failEventRegistration(how: 'status' | 'throw'): void {
      const doc = (globalThis as unknown as {
        Office: { context: { document: { addHandlerAsync: unknown } } };
      }).Office.context.document;
      doc.addHandlerAsync = (_type: string, _handler: () => void, done?: (r: { status: string }) => void) => {
        if (how === 'throw') throw new Error('not supported');
        done?.({ status: 'failed' });
      };
    }

    it('insert_text: refused with nothing selected, since a moved cursor cannot be told apart', async () => {
      const mock = getOfficeMock();
      failEventRegistration('status');
      mock.setBody('first paragraph\nsecond paragraph');
      mock.select(0, 0);
      const preview = await buildWordPreview('insert_text', { text: 'X', location: 'Start' });
      mock.select(20, 20);
      await expect(preview.targetCheck!()).resolves.toMatch(/selection changed/i);
    });

    it('format_text: refused with nothing selected when registration threw', async () => {
      const mock = getOfficeMock();
      failEventRegistration('throw');
      mock.setBody('alpha beta');
      mock.select(3, 3);
      const preview = await buildWordPreview('format_text', { format: { bold: true } });
      await expect(preview.targetCheck!()).resolves.toMatch(/selection changed/i);
    });

    it('insert_text: refused when the same text is selected at another occurrence', async () => {
      const mock = getOfficeMock();
      failEventRegistration('status');
      mock.setBody('Hello OLD world, goodbye OLD world');
      mock.select(6, 9);
      const preview = await buildWordPreview('insert_text', { text: 'NEW', location: 'Replace' });
      mock.select(25, 28);
      await expect(preview.targetCheck!()).resolves.toMatch(/selection changed/i);
    });

    it('insert_text: refused even with the same occurrence still selected, since it cannot be told apart from another', async () => {
      const mock = getOfficeMock();
      failEventRegistration('status');
      mock.setBody('Hello OLD world');
      mock.select(6, 9);
      const preview = await buildWordPreview('insert_text', { text: 'NEW', location: 'Replace' });
      await expect(preview.targetCheck!()).resolves.toMatch(/selection changed|cannot/i);
    });
  });

  it('find_replace is document-wide: the selection does not matter, the number of places does', async () => {
    const mock = getOfficeMock();
    mock.setBody('old and old');
    const preview = await buildWordPreview('find_replace', { query: 'old', replace: 'new' });
    mock.select(0, 3);
    await expect(preview.targetCheck!()).resolves.toBeNull();
    mock.setBody('old and old and old');
    await expect(preview.targetCheck!()).resolves.toMatch(/2 places.*3 places/);
  });
});
