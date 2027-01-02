// Serves a built web application with gzip, as the proxy of an installation does (the Node server of
// Astro sends its files uncompressed). With `count`, the chunk that holds i18next also writes down
// every text that is read, in `window.__textReads`, and every one that was asked for and is not there, in
// `window.__textMisses`.
import { spawn } from 'node:child_process';
import http from 'node:http';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

const COUNTER = (i18next) => `;(()=>{const s=${i18next}.services.resourceStore,get=s.getResource.bind(s),seen=window.__textReads??={},missed=window.__textMisses??={};`
  + `s.getResource=(lng,ns,key,o)=>{const v=get(lng,ns,key,o);const k=Array.isArray(key)?key.join('.'):String(key);`
  + `if(v!==undefined&&!(lng+'|'+ns+'|'+k in seen))seen[lng+'|'+ns+'|'+k]=document.querySelector('astro-island[ssr]')?'alive':'later';if(v===undefined&&k!=='undefined')missed[lng+'|'+ns+'|'+k]=1;return v}})();`;

export async function serve(dist, port, { count = false } = {}) {
  const inner = port + 1;
  const child = spawn('node', [join(dist, 'server/entry.mjs')], { env: { ...process.env, HOST: '127.0.0.1', PORT: String(inner) }, stdio: 'ignore' });
  const files = new Map();
  const server = http.createServer((request, response) => {
    const isFile = request.url.startsWith('/_astro/');
    const send = ({ status, headers, body }) => { response.writeHead(status, headers); response.end(body); };
    if (isFile && files.has(request.url)) return send(files.get(request.url));
    const headers = { ...request.headers, 'accept-encoding': 'identity' };
    http.request({ host: '127.0.0.1', port: inner, path: request.url, method: request.method, headers }, (answer) => {
      const parts = [];
      answer.on('data', (part) => parts.push(part));
      answer.on('end', () => {
        let body = Buffer.concat(parts);
        const out = { ...answer.headers };
        const type = String(out['content-type'] ?? '');
        if (count && type.includes('javascript')) {
          const i18next = /!([\w$]+)\.isInitialized\)?(?:\|\||\{)/.exec(body.toString());
          if (i18next && body.includes('fallbackLng')) body = Buffer.from(body + COUNTER(i18next[1]));
        }
        delete out['transfer-encoding'];
        if (body.length > 500 && /javascript|css|html|json|svg/.test(type)) { body = gzipSync(body); out['content-encoding'] = 'gzip'; }
        out['content-length'] = String(body.length);
        const answered = { status: answer.statusCode, headers: out, body };
        if (isFile) files.set(request.url, answered);
        send(answered);
      });
    }).on('error', () => send({ status: 502, headers: {}, body: '' })).end();
  });
  await new Promise((done) => server.listen(port, '127.0.0.1', done));
  for (let i = 0; i < 100; i += 1) {
    const up = await fetch(`http://127.0.0.1:${port}/login`).then((r) => r.ok, () => false);
    if (up) break;
    await new Promise((done) => setTimeout(done, 100));
  }
  return () => { server.close(); child.kill(); };
}
