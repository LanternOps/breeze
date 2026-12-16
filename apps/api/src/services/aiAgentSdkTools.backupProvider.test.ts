/**
 * The chat/agent SDK declaration of `manage_backup_configs` hand-mirrors the
 * core tool schema. Its `provider` enum must offer exactly the providers the
 * core schema accepts (s3, local), so a model is never told a value the
 * handler then refuses.
 *
 * No vi.mock: this needs the real declaration, same as
 * aiAgentSdkTools.registryParity.contract.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { buildBreezeSdkTools } from './aiAgentSdkTools';
import { toolInputSchemas } from './aiToolSchemas';

function sdkProviderSchema(): z.ZodType {
  const built = buildBreezeSdkTools(() => {
    throw new Error('handlers must not run in this test');
  });
  const tool = built.find((t) => t.name === 'manage_backup_configs');
  if (!tool) throw new Error('manage_backup_configs is not declared on the SDK server');
  const provider = (tool.inputSchema as z.ZodRawShape).provider;
  if (!provider) throw new Error('manage_backup_configs SDK declaration has no provider field');
  return provider as z.ZodType;
}

describe('manage_backup_configs SDK declaration: provider', () => {
  it.each(['s3', 'local'])('accepts %s', (provider) => {
    expect(sdkProviderSchema().safeParse(provider).success).toBe(true);
  });

  it.each(['azure_blob', 'google_cloud', 'backblaze'])('refuses %s, which the core schema refuses', (provider) => {
    expect(sdkProviderSchema().safeParse(provider).success).toBe(false);
  });

  it('offers the same providers as the core tool schema', () => {
    const core = toolInputSchemas['manage_backup_configs'] as unknown as { shape: z.ZodRawShape };
    const coreProvider = core.shape.provider as unknown as z.ZodOptional<z.ZodEnum>;
    const sdkProvider = sdkProviderSchema() as unknown as z.ZodOptional<z.ZodEnum>;
    expect(sdkProvider.unwrap().options).toEqual(coreProvider.unwrap().options);
  });
});
