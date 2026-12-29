import type { NotFoundHandler } from 'hono';

/**
 * The API's answer for a path no route matches: index.ts registers it as `app.notFound`.
 * `requireFeature` answers with it too, so a hidden feature's route is indistinguishable
 * from a route that does not exist. `c.req.path` is the full request path, whichever
 * router the matched route sits in.
 */
export const notFoundResponse: NotFoundHandler = (c) => c.json({ error: 'Not Found', path: c.req.path }, 404);
