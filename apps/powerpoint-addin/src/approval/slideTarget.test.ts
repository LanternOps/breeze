/**
 * insert_text_box and format_selection write to an implicit target (the
 * selected slide, the selected shapes). The target is captured when the
 * change is PROPOSED, named on the card, and the write goes to exactly that
 * target at Apply — or is refused when it no longer exists or the selection
 * moved. Exercised through the core ApprovalStore with the real PowerPoint
 * preview builder and tool layer.
 */
import { describe, expect, it, vi } from 'vitest';
import { ApprovalStore, type ToolResultBody } from '@breeze/office-addin-core';
import { getOfficeMock, MockShapeState, MockSlideState } from '../__tests__/officeMock';
import { POWERPOINT_TOOL_EXECUTORS } from '../tools/dispatcher';
import { formatSelection } from '../tools/formatSelection';
import { buildPptPreview } from './buildPreview';

async function execute(toolName: string, input: Record<string, unknown>) {
  try {
    return { status: 'success' as const, output: await POWERPOINT_TOOL_EXECUTORS[toolName]!(input) };
  } catch (err) {
    return { status: 'error' as const, output: { error: err instanceof Error ? err.message : String(err) } };
  }
}

function makeStore() {
  const postToolResult = vi.fn<(result: ToolResultBody) => Promise<void>>(async () => undefined);
  const store = new ApprovalStore({ postToolResult, execute, buildPreview: buildPptPreview });
  return { store, postToolResult };
}

function request(toolUseId: string, toolName: string, input: Record<string, unknown>) {
  return { type: 'tool_request' as const, toolUseId, toolName, input, mutating: true };
}

function threeSlides() {
  const mock = getOfficeMock();
  mock.setSlides([['One'], ['Two'], ['Three']]);
  return mock;
}

const texts = (slide: MockSlideState) => slide.shapes.map((s) => s.text);

describe('insert_text_box goes to the slide shown on the card', () => {
  it('no slideIndex: Apply after selecting another slide still inserts on the slide selected at proposal', async () => {
    const mock = threeSlides();
    mock.selectSlides([1]);
    const { store, postToolResult } = makeStore();
    await store.enqueue(request('tu-1', 'insert_text_box', { text: 'Caption' }));
    const preview = store.getPending()[0]!.preview;
    expect(preview.target).toBe('slide 2');
    expect(preview.targetInput).toEqual({ slideId: mock.slides[1]!.id });

    mock.selectSlides([2]);
    await store.apply('tu-1');

    expect(postToolResult).toHaveBeenCalledWith(expect.objectContaining({ toolUseId: 'tu-1', status: 'success' }));
    expect(texts(mock.slides[1]!)).toEqual(['Two', 'Caption']);
    expect(texts(mock.slides[2]!)).toEqual(['Three']);
  });

  it('with slideIndex: a slide added in front before Apply does not shift the insert to another slide', async () => {
    const mock = threeSlides();
    const original = mock.slides[0]!;
    const { store } = makeStore();
    await store.enqueue(request('tu-2', 'insert_text_box', { text: 'Note', slideIndex: 0 }));
    expect(store.getPending()[0]!.preview.target).toBe('slide 1');

    mock.slides.unshift(new MockSlideState([new MockShapeState('New first')]));
    await store.apply('tu-2');

    expect(texts(original)).toEqual(['One', 'Note']);
    expect(texts(mock.slides[0]!)).toEqual(['New first']);
  });

  it('refuses Apply when the proposed slide was deleted, and inserts nothing anywhere', async () => {
    const mock = threeSlides();
    mock.selectSlides([1]);
    const { store, postToolResult } = makeStore();
    await store.enqueue(request('tu-3', 'insert_text_box', { text: 'Gone' }));

    mock.setSlides([mock.slides[0]!, mock.slides[2]!]);
    mock.selectSlides([0]);
    await store.apply('tu-3');

    expect(mock.slides.flatMap(texts)).toEqual(['One', 'Three']);
    const posted = postToolResult.mock.calls[0]![0];
    expect(posted).toMatchObject({ toolUseId: 'tu-3', status: 'error' });
    const error = (posted.output as { error: string }).error;
    expect(error).toMatch(/slide 2/);
    expect(error).toMatch(/no longer exists/i);
    expect(error).toMatch(/propose/i);
  });
});

describe('format_selection goes to the shapes shown on the card', () => {
  function seedShapes() {
    const mock = getOfficeMock();
    const a = new MockShapeState('Alpha');
    const b = new MockShapeState('Beta');
    a.name = 'Title 1';
    b.name = 'Box 2';
    mock.setSlides([new MockSlideState([a, b])]);
    return { mock, a, b };
  }

  it('the card names the selected shapes, and Apply with the same selection formats exactly them (honest path)', async () => {
    const { mock, a, b } = seedShapes();
    mock.selectShapes([a]);
    const { store, postToolResult } = makeStore();
    await store.enqueue(request('tu-4', 'format_selection', { format: { bold: true } }));
    const preview = store.getPending()[0]!.preview;
    expect(preview.target).toBe('selected shape "Title 1"');
    expect(preview.targetInput).toEqual({ shapeIds: [a.id] });

    await store.apply('tu-4');
    expect(postToolResult).toHaveBeenCalledWith(expect.objectContaining({ toolUseId: 'tu-4', status: 'success' }));
    expect(a.fontPatches).toEqual([{ bold: true }]);
    expect(b.fontPatches).toEqual([]);
  });

  it('refuses Apply when the selection changed since the card was proposed, and formats nothing', async () => {
    const { mock, a, b } = seedShapes();
    mock.selectShapes([a]);
    const { store, postToolResult } = makeStore();
    await store.enqueue(request('tu-5', 'format_selection', { format: { italic: true } }));

    mock.selectShapes([b]);
    await store.apply('tu-5');

    expect(a.fontPatches).toEqual([]);
    expect(b.fontPatches).toEqual([]);
    const posted = postToolResult.mock.calls[0]![0];
    expect(posted).toMatchObject({ toolUseId: 'tu-5', status: 'error' });
    expect((posted.output as { error: string }).error).toMatch(/selection changed/i);
  });

  it('the tool itself refuses a pinned shape set that is no longer the selection', async () => {
    const { mock, a, b } = seedShapes();
    mock.selectShapes([b]);
    await expect(formatSelection({ format: { bold: true }, shapeIds: [a.id] })).rejects.toThrow(/selection changed/i);
    expect(b.fontPatches).toEqual([]);
  });
});

describe('add_slide', () => {
  it('appends to the deck and is not pinned to a slide', async () => {
    const preview = await buildPptPreview('add_slide', {});
    expect(preview.targetInput).toBeUndefined();
    expect(preview.targetCheck).toBeUndefined();
  });
});
