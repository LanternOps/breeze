/**
 * The base URL of a signed feed (#14137): an https directory with no credentials, query string or
 * fragment, normalised to end in `/` so bare page file names resolve inside it. Throws an Error
 * naming the problem. Pure, so the System → Connections report can use it too.
 */
export function signedFeedDirectoryUrl(baseUrl: string): URL {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error('feed URL is not a valid URL');
  }
  if (url.protocol !== 'https:') throw new Error('feed URL must use https');
  if (url.username || url.password) throw new Error('feed URL must not carry credentials');
  if (url.search || url.hash) throw new Error('feed URL must not carry a query string or fragment');
  if (!url.pathname.endsWith('/')) url.pathname = `${url.pathname}/`;
  return url;
}
