import { describe, expect, it } from 'vitest';
import { getOfficeMock } from '../__tests__/officeMock';
import { buildPptPreview } from './buildPreview';

describe('buildPptPreview', () => {
  it('summarizes add_slide with its layout', async () => {
    const preview = await buildPptPreview('add_slide', { layoutName: 'Title Slide' });
    expect(preview.kind).toBe('summary');
    expect(preview.toolName).toBe('add_slide');
    const desc = (preview as { description: string }).description;
    expect(desc.toLowerCase()).toContain('slide');
    expect(desc).toContain('Title Slide');
  });

  it('insert_text_box shows the full text and the slide', async () => {
    getOfficeMock().setSlides([['One'], ['Two'], ['Three']]);
    const text = `${'A long caption. '.repeat(20)}The end.`;
    const preview = await buildPptPreview('insert_text_box', { text, slideIndex: 2 });
    expect(preview).toMatchObject({ kind: 'text', target: 'slide 3', after: text });
    expect((preview as { before?: string }).before).toBeUndefined();
  });

  it('refuses to build a card for a slideIndex past the end of the deck', async () => {
    await expect(buildPptPreview('insert_text_box', { text: 't', slideIndex: 5 })).rejects.toThrow(/slideIndex/);
  });

  it('formatting that the tool would refuse gets no card', async () => {
    await expect(buildPptPreview('format_selection', { format: { sparkle: 1 } })).rejects.toThrow(/format/);
  });

  it('format_selection says the values, not the names of the fields', async () => {
    const preview = await buildPptPreview('format_selection', {
      format: { bold: true, italic: false, underline: true, fontColor: '#FF0000', fontSize: 12, sparkle: 1 },
    });
    expect(preview.kind).toBe('summary');
    const { description } = preview as { description: string };
    expect(description).toContain('bold, not italic, underlined, font color #FF0000, font size 12');
    expect(description).not.toMatch(/fontColor|fontSize|sparkle/);
  });
});
