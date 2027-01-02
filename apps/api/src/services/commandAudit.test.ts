import { describe, expect, it } from 'vitest';
import { commandAuditDetails, sanitizeCommandForHistory } from './commandAudit';

describe('commandAudit', () => {
  it('redacts file-write content while preserving metadata', () => {
    const details = commandAuditDetails('cmd-1', 'file_write', {
      path: '/tmp/secret.txt',
      encoding: 'utf8',
      content: 'super-secret-file-body',
    });

    expect(details).toMatchObject({
      commandId: 'cmd-1',
      type: 'file_write',
      payload: {
        path: '/tmp/secret.txt',
        encoding: 'utf8',
        content: {
          redacted: true,
          length: 22,
          sizeBytes: 22,
        },
      },
    });
    expect(JSON.stringify(details)).not.toContain('super-secret-file-body');
  });

  it('redacts script bodies and secret parameters', () => {
    const details = commandAuditDetails('cmd-2', 'script', {
      scriptId: 'script-1',
      executionId: 'exec-1',
      content: 'Write-Host $env:TOKEN',
      parameters: {
        username: 'alice',
        password: 'hunter2',
      },
      runAs: 'system',
    });

    expect(details).toMatchObject({
      payload: {
        scriptId: 'script-1',
        executionId: 'exec-1',
        content: {
          redacted: true,
          length: 21,
        },
        parameters: {
          username: 'alice',
          password: '[REDACTED]',
        },
        runAs: 'system',
      },
    });
    expect(JSON.stringify(details)).not.toContain('Write-Host');
    expect(JSON.stringify(details)).not.toContain('hunter2');
  });

  it('sanitizes command history payload and output fields', () => {
    const command = sanitizeCommandForHistory({
      id: 'cmd-3',
      type: 'script',
      payload: { content: 'echo secret', parameters: { token: 'abc123' } },
      result: { status: 'completed', stdout: 'token=abc123', stderr: 'password=hunter2' },
    });

    expect(JSON.stringify(command)).not.toContain('echo secret');
    expect(JSON.stringify(command)).not.toContain('abc123');
    expect(JSON.stringify(command)).not.toContain('hunter2');
    expect(command.result).toMatchObject({
      stdout: '[REDACTED]: stdout omitted from command history',
      stderr: '[REDACTED]: stderr omitted from command history',
    });
  });

  describe('script commands and scripts:read', () => {
    const script = {
      id: 'cmd-s', type: 'script', status: 'failed',
      payload: { scriptId: 's-1', executionId: 'e-1', runAs: 'system', content: 'echo hi', parameters: { path: 'C:/PARAM-MARKER', password: 'hunter2-hunter2' } },
      result: { status: 'failed', exitCode: 3, durationMs: 12, stdout: 'OUT-MARKER', stderr: 'ERR-MARKER', error: 'ERROR-MARKER', data: { note: 'DATA-MARKER' } },
    };

    it('withholds parameters and failure text unless the caller may read scripts', () => {
      // No option at all is the same as no permission.
      for (const command of [sanitizeCommandForHistory(script), sanitizeCommandForHistory(script, { canReadScripts: false })]) {
        expect(command.payload).toMatchObject({ scriptId: 's-1', executionId: 'e-1', runAs: 'system', parameters: null });
        expect(command.result).toMatchObject({ status: 'failed', exitCode: 3, durationMs: 12, error: null, data: null });
        expect(JSON.stringify(command)).not.toContain('MARKER');
      }
    });

    it('gives a script reader both, with sensitive names masked and the output still omitted', () => {
      const command = sanitizeCommandForHistory(script, { canReadScripts: true });
      expect(command.payload).toMatchObject({ parameters: { path: 'C:/PARAM-MARKER', password: '[REDACTED]' } });
      expect(command.result).toMatchObject({ error: 'ERROR-MARKER', data: { note: 'DATA-MARKER' } });
      expect(JSON.stringify(command)).not.toMatch(/OUT-MARKER|ERR-MARKER/);
    });

    it('adds no keys to a script command that has no result or no failure text', () => {
      expect(sanitizeCommandForHistory({ ...script, result: null }).result).toBeNull();
      expect(sanitizeCommandForHistory({ ...script, result: { status: 'completed' } }).result)
        .toEqual({ status: 'completed', stdout: undefined, stderr: undefined });
      expect(sanitizeCommandForHistory({ ...script, payload: null }).payload).toBeNull();
    });

    it('leaves other command types as they are', () => {
      const other = { id: 'c', type: 'software_uninstall', payload: { name: 'App', parameters: { a: 1 } }, result: { status: 'failed', error: 'msiexec exit code 1618' } };
      expect(sanitizeCommandForHistory(other)).toMatchObject({
        payload: { name: 'App', parameters: { a: 1 } }, result: { error: 'msiexec exit code 1618' },
      });
    });
  });

  describe('capture_pprof raw stdout pass-through (#2401)', () => {
    const pprofStdout = JSON.stringify({
      capturedAt: '2026-07-12T10:00:00Z',
      heapProfileBase64: 'aGVhcC1wcm9maWxlLWJ5dGVz',
      heapProfileBytes: 2048,
    });

    it('passes multi-KB stdout through byte-for-byte, bypassing the 4096-char truncation and secret patterns', () => {
      // Real pprof stdout is megabytes of base64. The sanitizer's default
      // pass truncates strings at 4096 chars and rewrites secret-shaped
      // substrings — either would silently corrupt the profile. This pins
      // that the raw override wins: exact equality on a >4096-char payload
      // containing a secret-shaped substring.
      const bigBase64 = 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo='.repeat(300); // ~10,800 chars
      const withSecretShape = JSON.stringify({
        capturedAt: '2026-07-12T10:00:00Z',
        heapProfileBase64: `${bigBase64}token=abcdefgh12345678${bigBase64}`,
        heapProfileBytes: 999999,
      });
      expect(withSecretShape.length).toBeGreaterThan(4096);

      const command = sanitizeCommandForHistory(
        {
          id: 'cmd-big',
          type: 'capture_pprof',
          payload: { profile: 'heap' },
          result: { status: 'completed', stdout: withSecretShape },
        },
        { allowRawStdout: true },
      );

      expect((command.result as { stdout: string }).stdout).toBe(withSecretShape);
    });

    it('keeps capture_pprof stdout when allowRawStdout is set (single-command GET)', () => {
      const command = sanitizeCommandForHistory(
        {
          id: 'cmd-4',
          type: 'capture_pprof',
          payload: { profile: 'heap' },
          result: { status: 'completed', stdout: pprofStdout, stderr: 'noise' },
        },
        { allowRawStdout: true },
      );

      expect((command.result as { stdout: string }).stdout).toBe(pprofStdout);
      // stderr is never passed through, even for allowlisted types.
      expect((command.result as { stderr: string }).stderr).toContain('stderr omitted');
    });

    it('still redacts capture_pprof stdout without the opt-in (list endpoints)', () => {
      const command = sanitizeCommandForHistory({
        id: 'cmd-5',
        type: 'capture_pprof',
        payload: { profile: 'heap' },
        result: { status: 'completed', stdout: pprofStdout },
      });

      expect((command.result as { stdout: string }).stdout).toContain('stdout omitted');
      expect(JSON.stringify(command)).not.toContain('aGVhcC1wcm9maWxlLWJ5dGVz');
    });

    it('never passes through stdout for non-allowlisted command types, even with the opt-in', () => {
      const command = sanitizeCommandForHistory(
        {
          id: 'cmd-6',
          type: 'script',
          payload: { content: 'echo secret' },
          result: { status: 'completed', stdout: 'token=abc123' },
        },
        { allowRawStdout: true },
      );

      expect((command.result as { stdout: string }).stdout).toContain('stdout omitted');
      expect(JSON.stringify(command)).not.toContain('abc123');
    });
  });

  it('never copies a storage destination into audit or history payloads', () => {
    const payload = {
      snapshotId: 'snap-1',
      provider: 's3',
      providerConfig: {
        bucket: 'tenant-bucket',
        endpoint: 'https://storage.other-origin.example',
        accessKey: 'AKIA-SYNTHETIC-ACCESS',
        secretKey: 'synthetic-secret-value',
      },
      providerConfigEnvelope: 'enc:v3:current:synthetic-ciphertext',
      providerConfigRef: { configId: 'cfg-1', orgId: 'org-1' },
    };

    const details = commandAuditDetails('cmd-9', 'backup_restore', payload);
    const history = sanitizeCommandForHistory({ type: 'backup_restore', payload, result: null });

    for (const out of [details.payload, history.payload]) {
      const record = out as Record<string, unknown>;
      expect(record.providerConfig).toBe('[REDACTED]');
      expect(record.providerConfigEnvelope).toBe('[REDACTED]');
      // The stable reference is not secret and keeps the audit row useful.
      expect(record.providerConfigRef).toEqual({ configId: 'cfg-1', orgId: 'org-1' });
      expect(JSON.stringify(out)).not.toContain('tenant-bucket');
      expect(JSON.stringify(out)).not.toContain('synthetic-ciphertext');
    }
  });

  // #6958 (n): an install script is SYSTEM/root code; its body does not belong
  // in an append-only audit row any more than a `script` command's does.
  it('reduces software_install script content to contentMetadata and sanitizes its parameters', () => {
    const body = 'C:\\ControlD\\ctrld.exe start --cd-org {{var_controld_code}}';
    const payload = {
      deploymentId: 'dep-1',
      retryCount: 0,
      downloadUrl: 'https://dl.example/ctrld.zip',
      fileType: 'zip',
      softwareName: 'Control D',
      postInstallScript: {
        language: 'powershell',
        content: body,
        parameters: { var_controld_code: '<provisioning-code>', api_password: 'hunter2' },
        timeoutSeconds: 600,
      },
    };

    const details = commandAuditDetails('cmd-sw', 'software_install', payload);
    const history = sanitizeCommandForHistory({ type: 'software_install', payload, result: null });

    for (const out of [details.payload, history.payload]) {
      const record = out as Record<string, any>;
      expect(record.deploymentId).toBe('dep-1');
      expect(record.fileType).toBe('zip');
      expect(record.postInstallScript).toMatchObject({
        language: 'powershell',
        timeoutSeconds: 600,
        // The explicit branch, not the generic key-name sanitizer: sizeBytes
        // is only produced by contentMetadata (as for `script` commands).
        content: { redacted: true, length: body.length, sizeBytes: Buffer.byteLength(body, 'utf8') },
        parameters: { var_controld_code: '<provisioning-code>', api_password: '[REDACTED]' },
      });
      expect(record.postInstallScript.content.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(record).not.toHaveProperty('preInstallScript');
      expect(JSON.stringify(out)).not.toContain('ctrld.exe start');
      expect(JSON.stringify(out)).not.toContain('hunter2');
    }
  });

  it('fails closed on a malformed (non-object) script value: metadata only, never the body', () => {
    const payload = { deploymentId: 'dep-1', preInstallScript: 'rm -rf / --no-preserve-root', postInstallScript: ['x'] };
    const out = commandAuditDetails('cmd-bad', 'software_install', payload).payload as Record<string, any>;
    expect(out.preInstallScript).toMatchObject({ content: { redacted: true } });
    expect(out.postInstallScript).toMatchObject({ content: { redacted: true } });
    expect(JSON.stringify(out)).not.toContain('no-preserve-root');
  });

  it('leaves a software_install payload without scripts as the generic sanitizer produced it', () => {
    const payload = { deploymentId: 'dep-1', downloadUrl: 'https://dl.example/a.msi', silentInstallArgs: '/qn' };
    expect(commandAuditDetails('cmd-a', 'software_install', payload).payload)
      .toEqual(commandAuditDetails('cmd-a', 'some_other_type', payload).payload);
  });
});

describe('software_install payloads of framework EDR providers (#8170)', () => {
  const LINK = 'https://download.example.test/Packages/setupdownloader_%5Bsynthetic%5D.exe';
  const NAME = 'setupdownloader_[synthetic].exe';
  const payload = { deploymentId: 'dep-1', downloadUrl: LINK, fileName: NAME, fileType: 'exe', integrationProvider: 'bitdefender' };

  it('the audit row carries neither the link nor the file name', () => {
    const details = JSON.stringify(commandAuditDetails('cmd-1', 'software_install', payload));
    expect(details).not.toContain('download.example.test');
    expect(details).not.toContain('synthetic');
    expect(details).toContain('[installer]');
    expect(details).toContain('dep-1');
  });

  it('command history shows neither', () => {
    const history = sanitizeCommandForHistory({ id: 'cmd-1', type: 'software_install', payload, result: null } as never);
    expect(JSON.stringify(history)).not.toContain('synthetic');
  });

  it('a payload without the marker is unchanged (Huntress stays as before)', () => {
    const plain = { deploymentId: 'dep-1', downloadUrl: LINK, fileName: NAME };
    expect(JSON.stringify(commandAuditDetails('cmd-1', 'software_install', plain))).toContain('download.example.test');
  });
});


describe('claim-eligibility cancel detail in command history (#12493)', () => {
  it('keeps the ids of the patches that stopped being eligible, so the operator can see which ones', () => {
    const ids = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
    const out = sanitizeCommandForHistory({
      type: 'install_patches',
      payload: null,
      result: {
        status: 'cancelled',
        reason: 'requested_patches_no_longer_eligible',
        cancelledBy: 'claim_eligibility',
        detail: { ineligiblePatchIds: ids },
      },
    });
    expect(out.result).toMatchObject({
      reason: 'requested_patches_no_longer_eligible',
      detail: { ineligiblePatchIds: ids },
    });
  });
});

describe('the captured requester stays server-side (#5137)', () => {
  it('command history does not return authorizationSubject', () => {
    const out = sanitizeCommandForHistory({
      id: 'cmd-1', type: 'rollback_patches', payload: null, result: null, createdBy: 'u1',
      authorizationSubject: { v: 1, kind: 'user', userId: 'u1', permission: { resource: 'devices', action: 'execute' } },
    });
    expect(out).not.toHaveProperty('authorizationSubject');
    expect(out).toMatchObject({ id: 'cmd-1', createdBy: 'u1' });
  });

  it('nor queueSeq, which counts the commands of every tenant (#16022)', () => {
    const out = sanitizeCommandForHistory({ id: 'cmd-1', type: 'refresh_inventory', payload: null, result: null, queueSeq: 42 });
    expect(out).not.toHaveProperty('queueSeq');
    expect(out).toMatchObject({ id: 'cmd-1' });
  });
});
