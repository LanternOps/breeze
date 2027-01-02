import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuthMock = vi.fn();

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: (...args: unknown[]) => fetchWithAuthMock(...args),
}));

import RingAppRulesSection, { type RingAppRule } from './RingAppRulesSection';

const options = [
  { source: 'third_party', packageId: 'Mozilla.Firefox', vendor: 'Mozilla', displayName: 'Firefox', inCatalog: true },
  { source: 'third_party', packageId: 'VideoLAN.VLC', vendor: 'VideoLAN', displayName: 'VLC', inCatalog: false },
];

describe('RingAppRulesSection', () => {
  beforeEach(() => {
    fetchWithAuthMock.mockReset();
    fetchWithAuthMock.mockResolvedValue({ ok: true, json: async () => ({ data: options }) });
  });

  it('renders existing rules with action and pinned version', () => {
    const rules: RingAppRule[] = [
      { source: 'third_party', packageId: 'Mozilla.Firefox', displayName: 'Firefox', action: 'block' },
      { source: 'third_party', packageId: 'VideoLAN.VLC', displayName: 'VLC', action: 'pin', pinnedVersion: '3.0.20' },
    ];

    render(<RingAppRulesSection rules={rules} onChange={() => {}} />);

    expect(screen.getByText('Firefox')).toBeTruthy();
    expect(screen.getByTestId('app-rule-action-third_party|mozilla.firefox')).toHaveValue('block');
    expect(screen.getByDisplayValue('3.0.20')).toBeTruthy();
  });

  it('adds a block rule from picker search results', async () => {
    const onChange = vi.fn();
    render(<RingAppRulesSection rules={[]} onChange={onChange} />);

    fireEvent.click(screen.getByTestId('app-rules-add'));
    fireEvent.change(screen.getByTestId('app-rules-search'), { target: { value: 'fire' } });

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
    fireEvent.click(await screen.findByTestId('app-option-third_party-Mozilla.Firefox'));

    expect(onChange).toHaveBeenCalledWith([
      expect.objectContaining({ source: 'third_party', packageId: 'Mozilla.Firefox', action: 'block' }),
    ]);
  });

  it('disables custom and third_party duplicates as the same app-rule bucket', async () => {
    const onChange = vi.fn();
    fetchWithAuthMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [
          { source: 'custom', packageId: 'Mozilla.Firefox', vendor: 'Mozilla', displayName: 'Firefox custom', inCatalog: false },
        ],
      }),
    });

    render(
      <RingAppRulesSection
        rules={[{ source: 'third_party', packageId: 'mozilla.firefox', action: 'block' }]}
        onChange={onChange}
      />
    );

    fireEvent.click(screen.getByTestId('app-rules-add'));
    fireEvent.change(screen.getByTestId('app-rules-search'), { target: { value: 'fire' } });

    const option = await screen.findByTestId('app-option-custom-Mozilla.Firefox');
    expect(option).toBeDisabled();
    fireEvent.click(option);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('removes a rule', () => {
    const onChange = vi.fn();
    render(
      <RingAppRulesSection
        rules={[{ source: 'third_party', packageId: 'Mozilla.Firefox', action: 'block' }]}
        onChange={onChange}
      />
    );

    fireEvent.click(screen.getByTestId('app-rule-remove-third_party|mozilla.firefox'));

    expect(onChange).toHaveBeenCalledWith([]);
  });

  it('switches a rule to pin and sets the version', () => {
    const onChange = vi.fn();
    render(
      <RingAppRulesSection
        rules={[{ source: 'third_party', packageId: 'VideoLAN.VLC', action: 'pin', pinnedVersion: '' }]}
        onChange={onChange}
      />
    );

    fireEvent.change(screen.getByTestId('app-rule-pin-version-third_party|videolan.vlc'), {
      target: { value: '3.0.20' },
    });

    expect(onChange).toHaveBeenCalledWith([
      expect.objectContaining({ action: 'pin', pinnedVersion: '3.0.20' }),
    ]);
  });

  it('uses source|lowercased-packageId identity so similar ids do not collide', () => {
    const onChange = vi.fn();
    const rules: RingAppRule[] = [
      // Under the old `${source}-${packageId}` scheme both rules keyed to 'third-party_Foo-Bar'-style collisions.
      { source: 'third_party', packageId: 'Foo-Bar', action: 'block' },
      { source: 'third_party-Foo', packageId: 'Bar', action: 'block' },
    ];
    render(<RingAppRulesSection rules={rules} onChange={onChange} />);

    fireEvent.click(screen.getByTestId('app-rule-remove-third_party|foo-bar'));

    expect(onChange).toHaveBeenCalledWith([rules[1]]);
  });

  it('shows a load error and clears stale options when the fetch returns non-OK', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<RingAppRulesSection rules={[]} onChange={() => {}} />);

    fireEvent.click(screen.getByTestId('app-rules-add'));
    fireEvent.change(screen.getByTestId('app-rules-search'), { target: { value: 'fire' } });
    await screen.findByTestId('app-option-third_party-Mozilla.Firefox');

    fetchWithAuthMock.mockResolvedValue({ ok: false, status: 500 });
    fireEvent.change(screen.getByTestId('app-rules-search'), { target: { value: 'firefox' } });

    const error = await screen.findByTestId('app-rules-load-error');
    expect(error.textContent).toMatch(/couldn't load applications/i);
    expect(screen.queryByTestId('app-option-third_party-Mozilla.Firefox')).toBeNull();
    expect(screen.queryByText('No matches.')).toBeNull();
    expect(consoleSpy).toHaveBeenCalled();
    consoleSpy.mockRestore();
  });

  it('shows the load error instead of "No matches." when the fetch rejects', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchWithAuthMock.mockRejectedValue(new Error('network down'));
    render(<RingAppRulesSection rules={[]} onChange={() => {}} />);

    fireEvent.click(screen.getByTestId('app-rules-add'));
    fireEvent.change(screen.getByTestId('app-rules-search'), { target: { value: 'fire' } });

    const error = await screen.findByTestId('app-rules-load-error');
    expect(error.textContent).toMatch(/couldn't load applications/i);
    expect(screen.queryByText('No matches.')).toBeNull();
    expect(consoleSpy).toHaveBeenCalled();
    consoleSpy.mockRestore();
  });

  it('recovers from a load error once a fetch succeeds again', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchWithAuthMock.mockResolvedValueOnce({ ok: false, status: 500 });
    render(<RingAppRulesSection rules={[]} onChange={() => {}} />);

    fireEvent.click(screen.getByTestId('app-rules-add'));
    fireEvent.change(screen.getByTestId('app-rules-search'), { target: { value: 'fire' } });
    await screen.findByTestId('app-rules-load-error');

    fireEvent.change(screen.getByTestId('app-rules-search'), { target: { value: 'firefox' } });
    await screen.findByTestId('app-option-third_party-Mozilla.Firefox');
    expect(screen.queryByTestId('app-rules-load-error')).toBeNull();
    consoleSpy.mockRestore();
  });

  // #8187: a manual entry's source is the literal API value, never a
  // translated string, and the section carries the ring-form test ids.
  it('adds a manual package id as a third_party block rule', () => {
    const onChange = vi.fn();
    render(<RingAppRulesSection rules={[]} onChange={onChange} />);

    expect(screen.getByTestId('ring-app-rules-section')).toBeTruthy();
    fireEvent.click(screen.getByTestId('app-rules-add'));
    fireEvent.change(screen.getByTestId('app-rules-manual-id'), { target: { value: 'Contoso.Agent' } });
    fireEvent.click(screen.getByTestId('app-rules-manual-add'));

    expect(onChange).toHaveBeenCalledWith([
      { source: 'third_party', packageId: 'Contoso.Agent', displayName: undefined, action: 'block' },
    ]);
  });

  // #9370: a Linux OS package (apt/dnf) can be blocked or pinned by name.
  it('adds a manual Linux package as a linux block rule', () => {
    const onChange = vi.fn();
    render(<RingAppRulesSection rules={[]} onChange={onChange} />);

    fireEvent.click(screen.getByTestId('app-rules-add'));
    fireEvent.change(screen.getByTestId('app-rules-manual-source'), { target: { value: 'linux' } });
    fireEvent.change(screen.getByTestId('app-rules-manual-id'), { target: { value: 'docker-ce' } });
    fireEvent.click(screen.getByTestId('app-rules-manual-add'));

    expect(onChange).toHaveBeenCalledWith([
      { source: 'linux', packageId: 'docker-ce', displayName: undefined, action: 'block' },
    ]);
  });

  it('labels Linux rules and treats apt:/yum: ids as the same package', async () => {
    fetchWithAuthMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [{ source: 'linux', packageId: 'docker-ce', vendor: null, displayName: 'docker-ce', inCatalog: false }],
      }),
    });
    const rules: RingAppRule[] = [{ source: 'linux', packageId: 'apt:docker-ce', action: 'block' }];
    render(<RingAppRulesSection rules={rules} onChange={() => {}} />);

    expect(screen.getByTestId('app-rule-action-linux|docker-ce')).toHaveValue('block');
    expect(screen.getByTestId('app-rule-linux-tag-linux|docker-ce')).toBeTruthy();

    fireEvent.click(screen.getByTestId('app-rules-add'));
    expect(await screen.findByTestId('app-option-linux-docker-ce')).toBeDisabled();
  });

  it('asks the picker for partner-wide options (no orgId)', async () => {
    render(<RingAppRulesSection rules={[]} onChange={() => {}} />);
    fireEvent.click(screen.getByTestId('app-rules-add'));
    fireEvent.change(screen.getByTestId('app-rules-search'), { target: { value: 'fire' } });
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
    const url = String(fetchWithAuthMock.mock.calls.at(-1)![0]);
    expect(url).toMatch(/^\/patches\/app-options\?/);
    expect(url).not.toContain('orgId');
  });
});

describe('RingAppRulesSection: names', () => {
  it('names the fields of a rule after its application', () => {
    render(
      <RingAppRulesSection
        rules={[
          { source: 'third_party', packageId: 'VideoLAN.VLC', displayName: 'VLC', action: 'pin', pinnedVersion: '3.0.20' },
          { source: 'third_party', packageId: 'Foo.Bar', action: 'block' },
        ]}
        onChange={() => {}}
      />,
    );
    expect(screen.getByTestId('app-rule-action-third_party|videolan.vlc')).toHaveAccessibleName('Rule for VLC');
    expect(screen.getByTestId('app-rule-pin-version-third_party|videolan.vlc')).toHaveAccessibleName('Max version for VLC');
    expect(screen.getByTestId('app-rule-action-third_party|foo.bar')).toHaveAccessibleName('Rule for Foo.Bar');
  });

  it('names the search and the package ID', () => {
    render(<RingAppRulesSection rules={[]} onChange={() => {}} />);
    fireEvent.click(screen.getByTestId('app-rules-add'));
    expect(screen.getByTestId('app-rules-search')).toHaveAccessibleName('Search catalog and detected applications...');
    expect(screen.getByTestId('app-rules-manual-id')).toHaveAccessibleName('Or enter a package ID manually');
  });
});
