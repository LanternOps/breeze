/** An empty editor keeps `<p></p>`: true when a person sees nothing of `html`, no text and no picture, table or line. */
export function isEmptyHtml(html: string): boolean {
  if (html.trim() === '') return true;
  const { body } = new DOMParser().parseFromString(html, 'text/html');
  return (body.textContent ?? '').trim() === '' && body.querySelector('img, table, hr') === null;
}
