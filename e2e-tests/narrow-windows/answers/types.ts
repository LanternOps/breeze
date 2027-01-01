/**
 * Made-up answers of the API: `"GET /devices/:id"` to the body of a 200.
 * `:name` stands for one segment. An exact address wins over one with a `:name`.
 * A function gets the address, for an answer that depends on the query.
 */
export type Answer = Record<string, unknown> | readonly unknown[] | null | ((url: URL) => unknown);
export type Answers = Record<string, Answer>;
