import { describe, expect, it } from 'vitest';
import { openApiSpec } from './openapi';
import { addIncidentNoteSchema, changeIncidentStatusSchema, closeIncidentSchema } from './routes/incidents.validation';

const paths = openApiSpec.paths;

describe('incident OpenAPI contract', () => {
  it('names every step the status route takes, and leaves closing to its own route', () => {
    const { status } = paths['/incidents/{id}/status'].post.requestBody.content['application/json'].schema.properties;
    expect([...status.enum, 'closed']).toEqual(changeIncidentStatusSchema.shape.status.options);
  });

  it('has the limits of a note and of the closing texts', () => {
    const { text } = paths['/incidents/{id}/notes'].post.requestBody.content['application/json'].schema.properties;
    expect(addIncidentNoteSchema.safeParse({ text: 'x'.repeat(text.maxLength) }).success).toBe(true);
    expect(addIncidentNoteSchema.safeParse({ text: 'x'.repeat(text.maxLength + 1) }).success).toBe(false);
    const { summary } = paths['/incidents/{id}/close'].post.requestBody.content['application/json'].schema.properties;
    expect(closeIncidentSchema.safeParse({ summary: 'x'.repeat(summary.minLength - 1) }).success).toBe(false);
    expect(closeIncidentSchema.safeParse({ summary: 'x'.repeat(summary.maxLength) }).success).toBe(true);
    expect(closeIncidentSchema.safeParse({ summary: 'x'.repeat(summary.maxLength + 1) }).success).toBe(false);
  });
});
