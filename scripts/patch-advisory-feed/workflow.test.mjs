// Invariants of .github/workflows/patch-advisory-feed.yml (#14138, spec §10.1 and §18 item 3).
// Text checks on purpose: they hold for any YAML layout, and a change that breaks one needs a
// reviewer to look again.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const WORKFLOW = readFileSync(path.join(ROOT, '.github/workflows/patch-advisory-feed.yml'), 'utf8');
const SCRIPT = readFileSync(path.join(ROOT, 'scripts/patch-advisory-feed/publish.mjs'), 'utf8');

/** The workflow without comment lines, so a comment never satisfies a check. */
const code = WORKFLOW.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');

function triggerBlock() {
  const lines = code.split('\n');
  const start = lines.findIndex((l) => /^on:\s*$/.test(l));
  assert.notEqual(start, -1, 'workflow has an on: block');
  const out = [];
  for (const l of lines.slice(start + 1)) {
    if (/^\S/.test(l)) break;
    out.push(l);
  }
  return out;
}

test('runs only when a person dispatches it', () => {
  const triggers = triggerBlock().filter((l) => /^ {2}\S/.test(l)).map((l) => l.trim().replace(/:.*$/, ''));
  assert.deepEqual(triggers, ['workflow_dispatch']);
  for (const word of ['schedule', 'push:', 'pull_request', 'workflow_run', 'repository_dispatch', 'cron']) {
    assert.ok(!code.includes(word), `workflow must not contain ${word}`);
  }
});

test('the job runs in signing-production, from a release tag', () => {
  assert.match(code, /environment:\s*\n\s+name: signing-production\b/);
  assert.match(code, /if: startsWith\(github\.ref, 'refs\/tags\/v'\)/);
});

test('least privilege: nothing at workflow level, contents: write for the job only', () => {
  assert.match(code, /^permissions: \{\}$/m);
  const grants = [...code.matchAll(/^\s+([a-z-]+): (write|read)\b/gm)].map((m) => `${m[1]}: ${m[2]}`);
  assert.deepEqual(grants, ['contents: write']);
  assert.match(code, /persist-credentials: false/);
});

test('every action is pinned by commit SHA', () => {
  const uses = [...code.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1]);
  assert.ok(uses.length > 0);
  for (const u of uses) assert.match(u, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, u);
});

test('reads only the feed secrets, never a release-signing secret or the whole context', () => {
  const secrets = new Set([...code.matchAll(/\$\{\{\s*secrets\.([A-Za-z0-9_]+)/g)].map((m) => m[1]));
  assert.deepEqual([...secrets].sort(), [
    'PATCH_ADVISORY_EXPORT_TOKEN', 'PATCH_ADVISORY_EXPORT_URLS', 'PATCH_ADVISORY_FEED_ED25519_PRIVATE_KEY',
  ]);
  assert.ok(!/toJSON\(secrets\)|secrets\[|secrets: inherit/i.test(code));
  for (const text of [WORKFLOW, SCRIPT]) {
    for (const name of ['RELEASE_MANIFEST', 'TAURI_SIGNING', 'APPLE_', 'SSLCOM_']) {
      assert.ok(!text.includes(name), `must not name ${name}`);
    }
  }
});

test('no URL, host or address in the workflow or the script', () => {
  for (const [label, text] of [['workflow', WORKFLOW], ['publish.mjs', SCRIPT]]) {
    assert.ok(!/https?:\/\/[A-Za-z0-9]/.test(text), `${label} contains a URL`);
    assert.ok(!/\b\d{1,3}(?:\.\d{1,3}){3}\b/.test(text), `${label} contains an IP address`);
  }
});

test('the input check runs before anything is downloaded, signed or uploaded', () => {
  const at = (needle) => {
    const i = code.indexOf(needle);
    assert.notEqual(i, -1, `missing ${needle}`);
    return i;
  };
  const check = at('bash scripts/patch-advisory-feed/check-secrets.sh');
  const firstNetwork = Math.min(at('gh api'), at('curl '), at('gh release download'));
  assert.ok(check < firstNetwork, 'check-secrets.sh runs before the first download');
  assert.ok(at('curl ') < at('node scripts/patch-advisory-feed/publish.mjs'));
  assert.ok(at('node scripts/patch-advisory-feed/publish.mjs') < at('gh release upload'));
});

test('pages are uploaded before the manifest, and the manifest before its signature', () => {
  const pages = code.indexOf('"${new_pages[@]}"');
  const manifest = code.indexOf('--clobber manifest.json\n');
  const signature = code.indexOf('--clobber manifest.json.ed25519');
  assert.ok(pages > 0 && manifest > pages && signature > manifest, `${pages} ${manifest} ${signature}`);
  assert.ok(!/upload[^\n]*--clobber[^\n]*entries-/.test(code), 'a page is never clobbered');
});

test('the export token and URLs are never echoed', () => {
  assert.ok(!/echo[^\n]*\$\{?PATCH_ADVISORY_EXPORT_(TOKEN|URLS)/.test(code));
  assert.ok(!/echo[^\n]*\$\{?url\b/.test(code));
  assert.ok(!/set -x|--show-error|curl[^\n]*-S\b|--verbose|curl[^\n]* -v\b/.test(code));
  assert.ok(!/curl[^\n]*(-L\b|--location)/.test(code), 'a redirect is never followed with the token');
  assert.ok(!/Bearer \$\{?PATCH_ADVISORY_EXPORT_TOKEN[^\n]*curl|curl[^\n]*Bearer/.test(code), 'the token is not on a curl command line');
});

test('the feed release is never marked latest', () => {
  assert.match(code, /gh release create[\s\S]*--latest=false/);
  assert.match(code, /gh release create[\s\S]*--prerelease/);
});

test('a failed or non-200 export download stops the run before anything is signed', () => {
  assert.match(code, /if ! code="\$\(curl /);
  assert.match(code, /if \[ "\$code" != "200" \]; then[\s\S]{0,200}?exit 1/);
  const download = code.slice(code.indexOf('name: Download exports'), code.indexOf('name: Download the current feed'));
  assert.equal((download.match(/exit 1/g) ?? []).length, 2);
  assert.ok(download.includes('set -euo pipefail'));
});

test('first_publish is refused when a manifest, or pages without one, are on the release; the asset list is paginated', () => {
  const find = code.slice(code.indexOf('name: Find the current feed'), code.indexOf('name: Download exports'));
  assert.match(find, /gh api --paginate "repos\/\$\{GITHUB_REPOSITORY\}\/releases\/\$\{release_id\}\/assets/);
  assert.match(find, /"\$published" = true \] && \[ "\$FIRST_PUBLISH" = true \][\s\S]{0,250}?exit 1/);
  assert.match(find, /grep -q '\^entries-'[\s\S]{0,400}?exit 1/);
  assert.match(find, /HTTP 404/);
});

test('a failed manifest upload puts the previous manifest and signature back', () => {
  assert.match(code, /trap 'restore_previous' ERR\n\s+gh release upload [^\n]*--clobber manifest\.json\n[^\n]*--clobber manifest\.json\.ed25519\n\s+trap - ERR/);
  assert.match(code, /restore_previous\(\) \{[\s\S]*?previous\/manifest\.json" "\$RUNNER_TEMP\/previous\/manifest\.json\.ed25519"/);
});
