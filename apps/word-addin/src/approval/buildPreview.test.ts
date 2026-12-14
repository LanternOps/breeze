import { describe, expect, it } from 'vitest';
import { getOfficeMock } from '../__tests__/officeMock';
import { buildWordPreview } from './buildPreview';

describe('buildWordPreview', () => {
  it('summarizes insert_text with its location', async () => {
    const preview = await buildWordPreview('insert_text', { text: 'Hello there', location: 'End' });
    expect(preview.kind).toBe('summary');
    expect(preview.toolName).toBe('insert_text');
    const desc = (preview as { description: string }).description;
    expect(desc).toContain('End');
    expect(desc.toLowerCase()).toContain('insert');
  });

  it('summarizes format_text with the applied keys', async () => {
    const preview = await buildWordPreview('format_text', {
      format: { bold: true, fontSize: 12 },
    });
    expect(preview.kind).toBe('summary');
    const desc = (preview as { description: string }).description;
    expect(desc).toContain('bold');
    expect(desc).toContain('fontSize');
  });

  it('summarizes find_replace with the query and replacement', async () => {
    const preview = await buildWordPreview('find_replace', { query: 'old', replace: 'new' });
    expect(preview.kind).toBe('summary');
    const desc = (preview as { description: string }).description;
    expect(desc).toContain('old');
    expect(desc).toContain('new');
  });

  it('always produces a summary variant (never grid)', async () => {
    for (const tool of ['insert_text', 'format_text', 'find_replace']) {
      const preview = await buildWordPreview(tool, {
        text: 't',
        location: 'End',
        format: { bold: true },
        query: 'q',
        replace: 'r',
      });
      expect(preview.kind).toBe('summary');
    }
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

  it('find_replace is document-wide and carries no selection check', async () => {
    const preview = await buildWordPreview('find_replace', { query: 'old', replace: 'new' });
    expect(preview.targetCheck).toBeUndefined();
  });
});
