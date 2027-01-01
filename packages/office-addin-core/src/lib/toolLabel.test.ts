import { describe, expect, it } from 'vitest';
import { CLIENT_TOOL_CONTRACT } from '../contract/clientToolContract';
import { toolLabel } from './toolLabel';

describe('toolLabel', () => {
  it('makes words from the wire name of a tool', () => {
    expect(toolLabel('write_range')).toBe('Write range');
    expect(toolLabel('create_pivot_table')).toBe('Create pivot table');
    expect(toolLabel('')).toBe('');
  });

  it('leaves no underscore for any tool of any program', () => {
    const names = Object.values(CLIENT_TOOL_CONTRACT).flatMap((tools) => Object.keys(tools));
    expect(names.length).toBeGreaterThan(10);
    for (const name of names) expect(toolLabel(name)).toMatch(/^[A-Z][a-z ]+$/);
  });
});
