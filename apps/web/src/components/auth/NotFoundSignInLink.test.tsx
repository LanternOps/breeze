import { act, render, screen } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import NotFoundSignInLink from './NotFoundSignInLink';
import { useAuthStore } from '../../stores/auth';

const link = <NotFoundSignInLink href="/login?next=%2Fnowhere" label="Sign in" />;

describe('NotFoundSignInLink', () => {
  beforeEach(() => useAuthStore.setState({ isAuthenticated: false }));
  afterEach(() => act(() => useAuthStore.setState({ isAuthenticated: false })));

  it('offers sign-in, back to the requested address, to a person who is signed out', () => {
    render(link);
    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login?next=%2Fnowhere');
  });

  it('does not offer sign-in to a person who is signed in', () => {
    useAuthStore.setState({ isAuthenticated: true });
    render(link);
    expect(screen.queryByRole('link', { name: 'Sign in' })).toBeNull();
  });

  it('is in the server\'s page, which does not know who is signed in', () => {
    useAuthStore.setState({ isAuthenticated: true });
    expect(renderToString(link)).toContain('Sign in');
  });
});
