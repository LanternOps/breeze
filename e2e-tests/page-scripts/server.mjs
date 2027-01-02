// Starts the built web application on a free port of this machine.
import { spawn } from 'node:child_process';
import { join } from 'node:path';

export async function startWeb(distDir, port) {
  const child = spawn(process.execPath, [join(distDir, 'server/entry.mjs')], { env: { ...process.env, HOST: '127.0.0.1', PORT: String(port) }, stdio: 'ignore' });
  const origin = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 150; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`The web server ended with ${child.exitCode}`);
    if (await fetch(`${origin}/login`).then((answer) => answer.ok, () => false)) return { origin, stop: () => child.kill() };
    await new Promise((done) => setTimeout(done, 100));
  }
  child.kill();
  throw new Error('The web server did not answer within 15 seconds');
}
