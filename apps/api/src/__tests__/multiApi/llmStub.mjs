/**
 * TEST ONLY (#13656 W4d): the model provider of the two-process stack. It
 * answers a streamed Messages request with the start of an answer and then
 * only keeps the stream alive, so an AI turn stays live until it is
 * interrupted, and the suite can act on a running session from any entry.
 * A request that does not stream gets a short complete answer (titles, checks).
 *
 * Plain Node, no dependencies: docker-compose.multi-api.test.yml runs it in the
 * stock Node image.
 */
import { createServer } from 'node:http';

const PORT = Number(process.env.PORT || 8080);
const PING_MS = 1_000;

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch { resolve(null); }
    });
  });
}

const usage = { input_tokens: 10, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };

function sse(res, type, data) {
  res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://stub');
  const body = req.method === 'POST' ? await readBody(req) : {};
  if (body === null) {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'body is not JSON' } }));
    return;
  }
  console.log(`${new Date().toISOString()} ${req.method} ${url.pathname} stream=${body.stream === true}`);

  if (req.method === 'POST' && url.pathname === '/v1/messages/count_tokens') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ input_tokens: 10 }));
    return;
  }
  if (req.method === 'GET' && url.pathname === '/v1/models') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [], has_more: false, first_id: null, last_id: null }));
    return;
  }
  if (req.method !== 'POST' || url.pathname !== '/v1/messages') {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'not found' } }));
    return;
  }

  const message = { id: `msg_stub_${Date.now()}`, type: 'message', role: 'assistant', model: body.model ?? 'stub', stop_reason: null, stop_sequence: null, usage };
  if (body.stream !== true) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ...message, content: [{ type: 'text', text: 'Stub title' }], stop_reason: 'end_turn' }));
    return;
  }

  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  sse(res, 'message_start', { message: { ...message, content: [] } });
  sse(res, 'content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
  sse(res, 'content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Working on it' } });
  // Never finishes: the turn stays live until the client goes away.
  const ping = setInterval(() => sse(res, 'ping', {}), PING_MS);
  const stop = () => clearInterval(ping);
  req.on('close', stop);
  res.on('close', stop);
});

server.listen(PORT, () => console.log(`llm stub on :${PORT}`));
