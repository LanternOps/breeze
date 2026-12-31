import { act, fireEvent, render, screen } from '@testing-library/react';
import { useEffect, useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { useFormChanged } from './useFormChanged';

/** A form with a list that is read after it opened, and a field that takes the first entry of it. */
function LateListForm({ list, onChange }: { list: string[]; onChange: (changed: boolean) => void }) {
  const [name, setName] = useState('Nightly');
  const [channel, setChannel] = useState('');
  useEffect(() => { if (!channel && list[0]) setChannel(list[0]); }, [list, channel]);
  return (
    <form {...useFormChanged({ name, channel }, onChange)}>
      <input aria-label="name" value={name} onChange={(e) => setName(e.target.value)} />
      <select aria-label="channel" value={channel} onChange={(e) => setChannel(e.target.value)}>
        {list.map((id) => <option key={id}>{id}</option>)}
      </select>
    </form>
  );
}

describe('useFormChanged', () => {
  const setup = () => {
    const onChange = vi.fn();
    const view = render(<LateListForm list={[]} onChange={onChange} />);
    const listArrives = () => act(() => view.rerender(<LateListForm list={['Ops', 'Night shift']} onChange={onChange} />));
    return { onChange, listArrives, changed: () => onChange.mock.lastCall![0] as boolean };
  };

  it('a list that arrives late and fills a default is no change', () => {
    const { onChange, listArrives, changed } = setup();
    listArrives();
    expect(screen.getByLabelText('channel')).toHaveValue('Ops');
    expect(onChange).not.toHaveBeenCalledWith(true);

    // What it was filled with is what the form opened with.
    fireEvent.change(screen.getByLabelText('channel'), { target: { value: 'Night shift' } });
    expect(changed()).toBe(true);
    fireEvent.change(screen.getByLabelText('channel'), { target: { value: 'Ops' } });
    expect(changed()).toBe(false);
  });

  it('an edit made before the list arrives stays a change', () => {
    const { listArrives, changed } = setup();
    fireEvent.change(screen.getByLabelText('name'), { target: { value: 'Weekly' } });
    listArrives();
    expect(changed()).toBe(true);
  });
});
