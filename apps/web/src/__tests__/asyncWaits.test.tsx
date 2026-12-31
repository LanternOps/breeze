import { fireEvent, getConfig, render, screen } from '@testing-library/react';
import { useEffect, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Testing Library waits one second by default. On a slow CI machine a lazy import
// or a chain of mocked requests takes longer, so correct tests failed at random.
describe('waits in web tests', () => {
  it('findBy and waitFor wait five seconds', () => {
    expect(getConfig().asyncUtilTimeout).toBe(5_000);
  });

  it('a test outlasts a wait that fails, so the report names the missing element', ({ task }) => {
    expect(task.timeout).toBeGreaterThan(getConfig().asyncUtilTimeout * 2);
  });
});

// Dialogs and search boxes set their fields in an effect when they appear. No person types before that effect
// ran, but on a busy machine a test did, and lost its text.
describe('a field that has just appeared', () => {
  const busy = (ms: number) => { const end = performance.now() + ms; while (performance.now() < end); };

  function Field() {
    const [text, setText] = useState('');
    useEffect(() => setText(''), []);
    busy(10); // Longer than React works in one go, so it runs the effect in a later turn.
    return <input aria-label="Name" value={text} onChange={(event) => setText(event.target.value)} />;
  }

  function Page() {
    const [open, setOpen] = useState(false);
    useEffect(() => {
      const timer = setTimeout(() => setOpen(true), 20);
      return () => clearTimeout(timer);
    }, []);
    return open ? <Field /> : null;
  }

  afterEach(() => vi.restoreAllMocks());

  it('has run its effects when findBy returns, also on a slow machine', async () => {
    render(<Page />);
    const real = globalThis.setTimeout;
    // Testing Library waits for one timer of 0 ms. Here it is always due before React's next turn.
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms?: number) => {
      const timer = real(run, ms);
      if (ms === 0) busy(5);
      return timer;
    }) as typeof setTimeout);
    const field = await screen.findByRole('textbox', { name: 'Name' });
    fireEvent.change(field, { target: { value: 'typed' } });
    expect(field).toHaveValue('typed');
  });
});
