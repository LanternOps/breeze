import { useId, type InputHTMLAttributes } from 'react';
import { useSoftwareNameOptions } from '../devices/useSoftwareNameOptions';

/**
 * A text box for the name of one program that offers the full names in the inventory which contain
 * what is typed: a version is compared only for the full name, so "Chrome" alone finds no device.
 * A name that is not offered can be typed all the same, also when the names cannot be read.
 */
export function SoftwareNameInput({ onChange, ...input }: InputHTMLAttributes<HTMLInputElement>) {
  const { softwareOptions, onSoftwareSearch } = useSoftwareNameOptions();
  const listId = useId();
  return (
    <>
      <input
        {...input}
        list={listId}
        autoComplete="off"
        onChange={(event) => {
          onSoftwareSearch(event.target.value);
          onChange?.(event);
        }}
      />
      <datalist id={listId} data-testid="software-version-name-options">
        {softwareOptions.map((name) => <option key={name} value={name} />)}
      </datalist>
    </>
  );
}
