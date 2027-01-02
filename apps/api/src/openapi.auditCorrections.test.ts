import { describe, expect, it } from 'vitest';
import { openApiSpec } from './openapi';

/** The list, the search and the single entry share the AuditLog schema (#14783). */
describe('OpenAPI: audit entries and their corrections', () => {
  const { properties } = openApiSpec.components.schemas.AuditLog as { properties: Record<string, any> };

  it('describes both directions, null on an ordinary entry', () => {
    expect(properties.correction).toMatchObject({ nullable: true, required: ['id', 'outcome', 'part'] });
    expect(properties.corrects).toMatchObject({ nullable: true, required: ['id', 'action', 'outcome'] });
    for (const field of [properties.correction, properties.corrects]) {
      expect(Object.keys(field.properties)).toEqual(field.required);
      expect(field.properties.outcome.enum).toEqual(['not_saved', 'unknown']);
    }
    expect(properties.correction.properties.part.enum).toEqual(['request', 'savepoint']);
    expect(properties.errorMessage.type).toBe('string');
  });

  it('describes the last export column', () => {
    const { description } = openApiSpec.paths['/audit/logs/export'].get.responses['200'];
    expect(description).toContain('The last CSV column is `correction`');
  });
});
