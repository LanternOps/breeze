// Retry only registry reads. Never retry Compose startup, migrations or tests.
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const docker = promisify(execFile);

// Compose service selection includes transitive dependencies (Caddy brings in
// all the apps). Read the exact service refs from the rendered config instead.
export function dependencies({ services }, guided) {
  const names = ['postgres', 'redis', 'binaries-init'];
  // Only the Multi-API stack has a second API service. It starts Caddy
  // and, when present, the model stub. The two APIs and worker are local.
  const multiApi = !guided && Object.hasOwn(services ?? {}, 'api-2');
  if (guided || multiApi) names.push('caddy');
  if (multiApi && Object.hasOwn(services, 'llm-stub')) names.push('llm-stub');
  const refs = names.map((name) => {
    const ref = services?.[name]?.image;
    if (typeof ref !== 'string' || !/^[a-z0-9][^\s]*$/i.test(ref)
        || (multiApi && ['api', 'api-2', 'worker'].some((app) => services[app]?.image === ref))
        || /(?:^|\/)(?:api|web|portal)(?:$|[:@])|ci-smoke-/i.test(ref)) {
      throw new Error(`Invalid smoke dependency for ${name}`);
    }
    return ref;
  });
  if (guided) refs.push('registry:2');
  return refs;
}

export async function pullImage(ref, {
  pull = (image) => docker('docker', ['pull', '--quiet', image]),
  wait = sleep,
} = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      await pull(ref);
      return;
    } catch (error) {
      // Docker also prefixes token-service 500s with "failed to authorize".
      // Match the status itself. Bad credentials and missing tags fail at once.
      const message = error.stderr ?? '';
      const permanent = /\b(?:unauthorized|forbidden|denied|manifest unknown|no basic auth credentials|not found)\b/i;
      const serverError = /\b(?:500 Internal Server Error|502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout|status(?: code)?:? 50[0234])\b/i;
      const networkError = /\b(?:connection reset by peer|i\/o timeout|TLS handshake timeout|temporary failure in name resolution)\b/i;
      const cause = message.match(serverError)?.[0] ?? message.match(networkError)?.[0];
      if (attempt >= 3 || permanent.test(message) || !cause) throw error;
      const delay = 2000 * attempt + Math.floor(Math.random() * 1000);
      console.warn(`Pull of ${ref} failed with ${cause}. Retrying in ${delay} ms (${attempt}/2).`);
      await wait(delay);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Never log the rendered Compose config. It contains the stack credentials.
  let config;
  try {
    config = JSON.parse(readFileSync(0, 'utf8'));
  } catch {
    throw new Error('Cannot read the smoke stack configuration');
  }
  const refs = dependencies(config, process.argv[2] === '--guided');
  await Promise.all(refs.map((ref) => pullImage(ref)));
}
