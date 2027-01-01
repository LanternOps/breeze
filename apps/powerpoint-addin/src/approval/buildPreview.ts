/**
 * PowerPoint write-preview builder. PowerPoint edits (a new slide, a text box, a
 * font change on the selection) aren't a revertible grid. insert_text_box uses
 * the `text` WritePreview variant with the full text; the others are a `summary`
 * with the values that will be set.
 *
 * insert_text_box and format_selection write to an implicit target (the
 * selected slide, the selected shapes). Their target is captured HERE, when the
 * change is proposed: the card names it, the write is pinned to it
 * (`targetInput`: the slide's id, the shape ids), and Apply is refused if the
 * slide no longer exists or the selection changed.
 */
import type { TargetCheck, WritePreview } from '@breeze/office-addin-core';
import {
  isPowerPointApiSupported,
  optionalNonNegativeInt,
  optionalString,
  POWERPOINT_WRITE_API_SET,
  requireString,
  sameIdSet,
  ToolInputError,
} from '../tools/helpers';

const SELECTION_CHANGED = 'The selection changed since this change was proposed.';

/** The slide insert_text_box will write to, resolved now exactly as the tool does. */
async function captureSlide(slideIndex: number | undefined): Promise<{ id: string; index: number }> {
  return PowerPoint.run(async (context) => {
    const slides = context.presentation.slides;
    slides.load('items/id');
    const selected = context.presentation.getSelectedSlides();
    selected.load('items/id');
    await context.sync();
    const deckIds = slides.items.map((s) => s.id);
    const index =
      slideIndex !== undefined
        ? slideIndex
        : selected.items.length > 0
          ? Math.max(0, deckIds.indexOf(selected.items[0]!.id))
          : 0;
    if (index >= deckIds.length)
      throw new ToolInputError(
        `slideIndex ${index} is past the end of the deck (${deckIds.length} slide${deckIds.length === 1 ? '' : 's'})`,
      );
    return { id: deckIds[index]!, index };
  });
}

function slideStillExists(slideId: string, slideNumber: number): TargetCheck {
  return () =>
    PowerPoint.run(async (context) => {
      const slides = context.presentation.slides;
      slides.load('items/id');
      await context.sync();
      return slides.items.some((s) => s.id === slideId)
        ? null
        : `The slide this change was proposed for (slide ${slideNumber} at the time) no longer exists.`;
    });
}

async function readSelectedShapes(): Promise<Array<{ id: string; name: string }>> {
  return PowerPoint.run(async (context) => {
    const shapes = context.presentation.getSelectedShapes();
    shapes.load('items/id,items/name');
    await context.sync();
    return shapes.items.map((shape) => ({ id: shape.id, name: shape.name }));
  });
}

function describeShapes(shapes: Array<{ name: string }>): string {
  if (shapes.length === 0) return 'no selected shapes';
  if (shapes.length === 1) return `selected shape "${shapes[0]!.name}"`;
  return `${shapes.length} selected shapes (${shapes.map((s) => `"${s.name}"`).join(', ')})`;
}

/** The formatting format_selection will apply, as values: "bold, font color #FF0000". */
function describeFormat(raw: unknown): string {
  const format = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const parts: string[] = [];
  if (typeof format.bold === 'boolean') parts.push(format.bold ? 'bold' : 'not bold');
  if (typeof format.italic === 'boolean') parts.push(format.italic ? 'italic' : 'not italic');
  if (typeof format.underline === 'boolean') parts.push(format.underline ? 'underlined' : 'not underlined');
  if (typeof format.fontColor === 'string') parts.push(`font color ${format.fontColor}`);
  if (typeof format.fontSize === 'number') parts.push(`font size ${format.fontSize}`);
  if (parts.length === 0) throw new ToolInputError('format contained nothing that can be applied');
  return parts.join(', ');
}

export async function buildPptPreview(
  toolName: string,
  input: Record<string, unknown>,
): Promise<WritePreview> {
  switch (toolName) {
    case 'add_slide': {
      const layoutName = optionalString(input, 'layoutName');
      const layoutPart = layoutName ? ` with layout "${layoutName}"` : '';
      return {
        kind: 'summary',
        toolName,
        target: layoutName ?? 'deck',
        description: `Add a slide${layoutPart}`,
      };
    }
    case 'insert_text_box': {
      const text = requireString(input, 'text');
      const slideIndex = optionalNonNegativeInt(input, 'slideIndex');
      if (!isPowerPointApiSupported(POWERPOINT_WRITE_API_SET)) {
        // The tool reports the missing capability itself; nothing to pin.
        const where = slideIndex !== undefined ? `slide ${slideIndex + 1}` : 'the selected slide';
        return { kind: 'text', toolName, target: where, after: text };
      }
      const slide = await captureSlide(slideIndex);
      const where = `slide ${slide.index + 1}`;
      return {
        kind: 'text',
        toolName,
        target: where,
        after: text,
        targetInput: { slideId: slide.id },
        targetCheck: slideStillExists(slide.id, slide.index + 1),
      };
    }
    case 'format_selection': {
      const values = describeFormat(input.format);
      if (!isPowerPointApiSupported(POWERPOINT_WRITE_API_SET))
        return {
          kind: 'summary',
          toolName,
          target: 'selection',
          description: `Format the selected shapes: ${values}`,
        };
      const shapes = await readSelectedShapes();
      const shapeIds = shapes.map((shape) => shape.id);
      const target = describeShapes(shapes);
      return {
        kind: 'summary',
        toolName,
        target,
        description: `Format the ${target}: ${values}`,
        targetInput: { shapeIds },
        targetCheck: async () => {
          const now = await readSelectedShapes();
          return sameIdSet(shapeIds, now.map((shape) => shape.id)) ? null : SELECTION_CHANGED;
        },
      };
    }
    default:
      return { kind: 'summary', toolName, target: '', description: `Run ${toolName}` };
  }
}
