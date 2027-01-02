import { useId, useMemo, type InputHTMLAttributes } from 'react';
import { optionsOrgInit, useListOptionsOrgId } from '../devices/listOptionsOrg';
import { useSoftwareNameOptions } from '../devices/useSoftwareNameOptions';

/**
 * A text box for the name of one program that offers the full names in the inventory which contain
 * what is typed: a version is compared only for the full name, so "Chrome" alone finds no device.
 * A name that is not offered can be typed all the same, also when the names cannot be read.
 * The names come from the organization of the list or group that the filter belongs to.
 */
export function SoftwareNameInput({ onChange, ...input }: InputHTMLAttributes<HTMLInputElement>) {
  const orgId = useListOptionsOrgId();
  const { softwareOptions, onSoftwareSearch } = useSoftwareNameOptions(useMemo(() => optionsOrgInit(orgId), [orgId]));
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
