import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { BACKUP_FAILURE_CATEGORIES, BACKUP_FAILURE_CAUSES, type BackupFailureCategory } from '@breeze/shared';

import BackupFailureCategoryBadge from './BackupFailureCategoryBadge';

const EN_COPY: Record<BackupFailureCategory, { label: string; hint: string }> = {
  device_offline: {
    label: 'Device offline',
    hint: 'The device lost its connection to Breeze during the backup. Keep it powered on and online through the backup window.',
  },
  timeout: {
    label: 'Stalled or timed out',
    hint: "The backup stopped making progress or ran past its time limit. Very large backups can need more than one window. Check the device's load and the size of the backup selection.",
  },
  storage: {
    label: 'Storage problem',
    hint: 'Breeze could not write to the backup destination, or the upload authorization expired. Run Test connection on the destination and check its credentials and free space.',
  },
  staging_volume_low: {
    label: 'Staging drive low on space',
    hint: 'The Hyper-V host ran out of room for the temporary copy it makes of each VM before uploading. Free up space on the volume named in the message, or move staging to a volume with more room (see the Hyper-V backup docs).',
  },
  device_disk_low: {
    label: 'Device low on disk space',
    hint: "The device ran out of disk space for the backup's working files. Free up space on the drive named in the message. The next backup will resume.",
  },
  agent: {
    label: 'Agent problem',
    hint: "The backup component on the device stopped unexpectedly. Update the agent and run the backup again. If it keeps happening, check the device's agent logs.",
  },
  configuration: {
    label: 'Configuration problem',
    hint: "There was nothing valid to back up, or the backup configuration changed while the job was starting. Review the device's backup profile.",
  },
  source_access: {
    label: 'Files could not be read',
    hint: 'Some files were locked, in use, or not readable by the agent. Check the files listed below and the VSS status.',
  },
  cancelled: {
    label: 'Cancelled',
    hint: 'Stopped by a user, or by Breeze, before it finished.',
  },
  unknown: {
    label: 'Other error',
    hint: 'Breeze does not recognise this error yet. The full message is shown below.',
  },
};

describe('BackupFailureCategoryBadge (#11027)', () => {
  it.each([...BACKUP_FAILURE_CATEGORIES])('renders label and hint for every category: %s', (category) => {
    render(<BackupFailureCategoryBadge category={category} />);

    const badge = screen.getByTestId('backup-failure-category');
    expect(badge.getAttribute('data-category')).toBe(category);
    expect(badge.textContent).toBe(EN_COPY[category].label);
    expect(badge.getAttribute('title')).toBe(EN_COPY[category].hint);
  });

  it.each(['staging_volume_low', 'device_disk_low'] as const)('uses the destructive tone for %s', category => {
    render(<BackupFailureCategoryBadge category={category} />);
    expect([...screen.getByTestId('backup-failure-category').classList]).toEqual(
      expect.arrayContaining(['border-destructive/30', 'bg-destructive/10', 'text-destructive-ink']),
    );
  });

  it('keeps the hint out of the visible text unless showHint is set', () => {
    render(<BackupFailureCategoryBadge category="storage" />);

    expect(screen.queryByText(EN_COPY.storage.hint)).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('shows the hint and links the troubleshooting doc with showHint', () => {
    render(<BackupFailureCategoryBadge category="storage" showHint />);

    expect(screen.getByText(EN_COPY.storage.hint)).toBeTruthy();
    const link = screen.getByRole('link', { name: 'Troubleshooting guide' });
    expect(link.getAttribute('href')).toBe(
      'https://docs.breezermm.com/backup/troubleshooting/#reading-a-failed-backups-category',
    );
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toContain('noopener');
  });

  it.each([null, undefined])('renders nothing for %s (nothing failed, or an older API)', (category) => {
    const { container } = render(<BackupFailureCategoryBadge category={category} showHint />);

    expect(container.firstChild).toBeNull();
  });
});

describe('BackupFailureCategoryBadge cause (#11768)', () => {
  it.each([...BACKUP_FAILURE_CAUSES])('shows a translated hint, not the key, for cause %s', (cause) => {
    render(<BackupFailureCategoryBadge category="storage" cause={cause} showHint />);

    const badge = screen.getByTestId('backup-failure-category');
    // The badge keeps the category label; the cause only replaces the hint.
    expect(badge.textContent).toBe(EN_COPY.storage.label);
    expect(badge.getAttribute('data-cause')).toBe(cause);
    const hint = badge.getAttribute('title') ?? '';
    expect(hint).not.toContain('failureCause.');
    expect(hint).not.toBe(EN_COPY.storage.hint);
    expect(hint.length).toBeGreaterThan(20);
  });

  it('names a lost shadow copy instead of unreadable files', () => {
    render(<BackupFailureCategoryBadge category="source_access" cause="shadow_copy_lost" showHint />);

    expect(screen.getByTestId('backup-failure-category').textContent).toBe('Shadow copy lost');
    expect(screen.getByText(/Windows removed the shadow copy/)).toBeTruthy();
    expect(screen.queryByText(EN_COPY.source_access.hint)).toBeNull();
  });

  it('replaces the category hint with the cause hint', () => {
    render(<BackupFailureCategoryBadge category="storage" cause="storage_access_denied" showHint />);

    expect(screen.getByText(/refused the request/)).toBeTruthy();
    expect(screen.queryByText(EN_COPY.storage.hint)).toBeNull();
  });

  it('points a provider cap at the provider account, not at the key or bucket (#12623)', () => {
    render(<BackupFailureCategoryBadge category="storage" cause="storage_cap_exceeded" showHint />);

    const text = document.body.textContent ?? '';
    expect(text).toMatch(/account cap or quota was reached/);
    expect(text).not.toMatch(/bucket policy|access key/i);
  });

  it('never tells the user their bucket is at fault for a provider-side operation failure', () => {
    render(<BackupFailureCategoryBadge category="storage" cause="storage_operation_failed" showHint />);

    const text = document.body.textContent ?? '';
    expect(text).toMatch(/usually temporary/);
    expect(text).not.toMatch(/bucket policy|access key/i);
  });

  it('falls back to the category hint when there is no cause', () => {
    render(<BackupFailureCategoryBadge category="storage" cause={null} showHint />);

    expect(screen.getByText(EN_COPY.storage.hint)).toBeTruthy();
  });
});


describe('BackupFailureCategoryBadge skipped', () => {
  it('shows a neutral Skipped badge with its own explanation instead of the Cancelled copy', () => {
    render(<BackupFailureCategoryBadge category="cancelled" skipped showHint />);

    const badge = screen.getByTestId('backup-failure-category');
    expect(badge.textContent).toBe('Skipped');
    expect(badge.getAttribute('data-category')).toBe('skipped');
    expect(badge.className).not.toContain('destructive');
    expect(
      screen.getByText(/A previous backup of this selection was still running, so this scheduled run was skipped\. Nothing failed\./),
    ).toBeTruthy();
    expect(document.body.textContent).not.toContain('Stopped by a user');
  });

  it('keeps the plain Cancelled presentation without the skipped flag', () => {
    render(<BackupFailureCategoryBadge category="cancelled" showHint />);

    expect(screen.getByTestId('backup-failure-category').textContent).toBe('Cancelled');
    expect(screen.getByText(EN_COPY.cancelled.hint)).toBeTruthy();
  });
});

describe('BackupFailureCategoryBadge agent restart (#13804)', () => {
  it('labels a run the agent restart ended as an interruption, not an agent problem', () => {
    render(<BackupFailureCategoryBadge category="cancelled" cause="agent_restarted" showHint />);

    const badge = screen.getByTestId('backup-failure-category');
    expect(badge.textContent).toBe('Interrupted by an agent restart');
    expect(badge.getAttribute('data-category')).toBe('cancelled');
    expect(badge.getAttribute('data-cause')).toBe('agent_restarted');
    expect(badge.className).not.toContain('destructive');
    expect(document.body.textContent).not.toContain(EN_COPY.agent.label);
    expect(screen.getByText(/next run continues from where this one stopped/)).toBeTruthy();
  });

  it('keeps the crash presentation for a helper that stopped on its own', () => {
    render(<BackupFailureCategoryBadge category="agent" cause="helper_stopped" />);
    expect(screen.getByTestId('backup-failure-category').title)
      .toBe('The session with the backup helper ended early. Check whether the device went to sleep, restarted or shut down. Keep it awake and on during the backup window and run the backup again.');

    expect(screen.getByTestId('backup-failure-category').textContent).toBe(EN_COPY.agent.label);
  });
});
