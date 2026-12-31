import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

vi.mock('../../stores/auth', () => ({ registerOrgIdProvider: vi.fn(), fetchWithAuth: vi.fn(), useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: null }) }));

import { fetchWithAuth } from '../../stores/auth';
import { useFeaturesStore } from '../../stores/featuresStore';
import FlowEditorPage from './editor/FlowEditorPage';
import FlowRunPage from './FlowRunPage';
import FlowsPage from './FlowsPage';

// "/config could not be read" says nothing about flows: never "not found".
const PAGES: Array<[string, () => React.JSX.Element]> = [
  ['the run page', () => <FlowRunPage runId="run-1" />],
  ['the editor', () => <FlowEditorPage flowId="f1" />],
  ['the list', () => <FlowsPage />],
];

const reload = vi.fn(async () => {});
beforeEach(() => {
  vi.clearAllMocks();
  useFeaturesStore.setState((s) => ({ loaded: true, configOk: false, reloading: false, reload, features: { ...s.features, flows: false } }));
});

describe.each(PAGES)('%s', (_name, page) => {
  it('offers Retry while the config could not be read', async () => {
    render(page());
    fireEvent.click(await screen.findByTestId('flows-config-failed-retry'));
    expect(reload).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('flow-not-found')).toBeNull();
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });

  it('says that there is no such page where flows are off', async () => {
    useFeaturesStore.setState({ configOk: true });
    render(page());
    await waitFor(() => expect(screen.getByTestId('flow-not-found')).toBeInTheDocument());
    expect(screen.queryByTestId('flows-config-failed')).toBeNull();
  });

  it('says nothing until the config was asked', () => {
    useFeaturesStore.setState({ loaded: false, load: async () => {} });
    render(page());
    expect(screen.queryByTestId('flow-not-found')).toBeNull();
    expect(screen.queryByTestId('flows-config-failed')).toBeNull();
  });
});
