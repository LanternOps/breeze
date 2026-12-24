import { describe, expect, it } from 'vitest';
import { openApiSpec } from './openapi';
import { addIncidentNoteSchema, changeIncidentStatusSchema, closeIncidentSchema } from './routes/incidents.validation';

const bodyOf = (path: '/incidents/{id}/status' | '/incidents/{id}/notes' | '/incidents/{id}/close') =>
  openApiSpec.paths[path].post.requestBody.content['application/json'].schema;

describe('incident OpenAPI contract', () => {
  it('names every step the status route takes, and leaves closing to its own route', () => {
    const { status } = bodyOf('/incidents/{id}/status').properties as { status: { enum: string[] } };
    expect([...status.enum, 'closed']).toEqual(changeIncidentStatusSchema.shape.status.options);
  });

  it('has the limits of a note and of the closing texts', () => {
    const { text } = bodyOf('/incidents/{id}/notes').properties as { text: { maxLength: number } };
    expect(addIncidentNoteSchema.safeParse({ text: 'x'.repeat(text.maxLength) }).success).toBe(true);
    expect(addIncidentNoteSchema.safeParse({ text: 'x'.repeat(text.maxLength + 1) }).success).toBe(false);
    const { summary } = bodyOf('/incidents/{id}/close').properties as { summary: { minLength: number; maxLength: number } };
    expect(closeIncidentSchema.safeParse({ summary: 'x'.repeat(summary.minLength - 1) }).success).toBe(false);
    expect(closeIncidentSchema.safeParse({ summary: 'x'.repeat(summary.maxLength) }).success).toBe(true);
    expect(closeIncidentSchema.safeParse({ summary: 'x'.repeat(summary.maxLength + 1) }).success).toBe(false);
  });
});
