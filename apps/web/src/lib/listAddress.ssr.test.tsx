// @vitest-environment node
import { renderToString } from 'react-dom/server';
import { expect, it } from 'vitest';
import { useListAddress } from './listAddress';

it('on the server the way back is the plain list', () => {
  const Back = () => <a href={useListAddress('jobs')}>Back</a>;
  expect(renderToString(<Back />)).toBe('<a href="/jobs">Back</a>');
});
