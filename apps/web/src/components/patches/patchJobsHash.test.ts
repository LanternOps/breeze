import { describe, expect, it } from 'vitest';
import {
  adoptPatchListLink, openJobFromHash, orgAgnosticPatchesHash, ringEditorFromHash,
  withJobsPageSize, withOpenJob, withPatchesTab, withRingEditor,
} from './patchesHash';

const JOB = '33333333-3333-4333-8333-333333333333';
const RING = '11111111-1111-4111-8111-111111111111';

describe('an open patch job in the address', () => {
  it('is added to the tab it was opened on, and every other key stays', () => {
    expect(withOpenJob('#jobs&jobs.page=3', JOB)).toBe(`#jobs&jobs.page=3&job=${JOB}`);
    expect(withOpenJob('', JOB)).toBe(`#job=${JOB}`);
    expect(withOpenJob(`#compliance&status=failed&job=${JOB}`, null)).toBe('#compliance&status=failed');
  });

  it('is read back on any tab, and a value that is no id opens nothing', () => {
    expect(openJobFromHash(`#jobs&job=${JOB}`)).toBe(JOB);
    expect(openJobFromHash(`job=${JOB}`)).toBe(JOB);
    expect(openJobFromHash('#jobs')).toBeNull();
    expect(openJobFromHash('#jobs&job=..%2F..%2Fdevices')).toBeNull();
  });

  it('takes the search, filter, order and page of its results with it when it closes or another one opens', () => {
    const open = `#jobs&jobs.page=3&job=${JOB}&job.q=host&job.filters=x&job.sort=device&job.page=2&job.size=25`;
    expect(withOpenJob(open, null)).toBe('#jobs&jobs.page=3');
    expect(withOpenJob(open, RING)).toBe(`#jobs&jobs.page=3&job=${RING}`);
    expect(withOpenJob(open, JOB)).toBe(open);
    expect(openJobFromHash(open)).toBe(JOB);
    expect(orgAgnosticPatchesHash(open)).toBe('jobs');
  });

  it('leaves the search and the order of the list of jobs when it opens and closes', () => {
    const list = '#jobs&jobs.q=ring&jobs.sort=name';
    expect(withOpenJob(withOpenJob(list, JOB), null)).toBe(list);
    // They were about the jobs of the organization that is left.
    expect(orgAgnosticPatchesHash(list)).toBe('jobs');
  });

  it('stays behind with the organization it belongs to', () => {
    expect(orgAgnosticPatchesHash(`#jobs&jobs.page=3&job=${JOB}`)).toBe('jobs');
  });
});

describe('a link to a page of the job list', () => {
  it('from before the list wrote its page size means pages of 25', () => {
    expect(withJobsPageSize('#jobs&jobs.page=2')).toBe('#jobs&jobs.page=2&jobs.size=25');
    expect(withJobsPageSize(`#jobs&jobs.page=2&job=${JOB}`)).toContain('jobs.size=25');
  });

  it.each(['#jobs', '#jobs&jobs.page=2&jobs.size=50', '#jobs&jobs.filters=x', ''])('%s stays as it is', (hash) => {
    expect(withJobsPageSize(hash)).toBe(hash);
  });
});

describe('the update ring editor in the address', () => {
  it('names the ring, or a new one', () => {
    expect(withRingEditor(RING)).toBe(`#rings/${RING}`);
    expect(withRingEditor('new')).toBe('#rings/new');
    expect(withRingEditor(null)).toBe('#rings');
    expect(ringEditorFromHash(`#rings/${RING}`)).toBe(RING);
    expect(ringEditorFromHash('#rings/new&patches.q=edge')).toBe('new');
  });

  it('is on the rings tab only', () => {
    expect(ringEditorFromHash('#rings')).toBeNull();
    expect(ringEditorFromHash(`#patches/${RING}`)).toBeNull();
    expect(ringEditorFromHash(withPatchesTab(`#rings/${RING}`, 'rings', null))).toBeNull();
  });

  it('keeps the search of the patches list for the way back', () => {
    expect(adoptPatchListLink(withRingEditor(RING), '#rings&patches.q=edge')).toBe(`#rings/${RING}&patches.q=edge`);
  });
});
