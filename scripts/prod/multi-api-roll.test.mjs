// node --test scripts/prod/multi-api-roll.test.mjs
//
// Runs the real script against a fake `docker` (and a fake `sleep` and `date`,
// so ten minutes of waiting take none). The fake keeps one JSON state file:
// which image each slot runs, whether it serves, how many agent sockets it holds.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, 'multi-api-roll.sh');

const FAKE_DOCKER = String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const dir = process.env.FAKE_DIR;
const load = () => JSON.parse(fs.readFileSync(dir + '/state.json', 'utf8'));
const save = (s) => { fs.writeFileSync(dir + '/state.tmp.' + process.pid, JSON.stringify(s)); fs.renameSync(dir + '/state.tmp.' + process.pid, dir + '/state.json'); };
const clock = () => Number(fs.readFileSync(dir + '/clock', 'utf8'));
const say = (l) => fs.writeSync(1, l + '\n');
const log = (l) => fs.appendFileSync(dir + '/calls', clock() + ' ' + l + '\n');
let args = process.argv.slice(2);
if (process.env.LEAKED !== undefined) log('LEAKED ' + process.env.LEAKED);
const s = load();
for (const p of s.arrivals ?? []) if (!p.done && clock() >= p.at) { s.slots[p.svc].sockets += p.n; p.done = true; }
save(s);
if (args[0] === 'inspect') { const c = Object.values(s.slots).find((x) => x.cid === args.at(-1)); if (!c) process.exit(1); say((c.state === 'down' ? 'exited ' : 'running ') + c.image); process.exit(0); }
if (args[0] === 'image') { say(s.images[args.at(-1)] ?? process.exit(1)); process.exit(0); }
if (args[0] !== 'compose') process.exit(9);
args = args.slice(1);
if (process.env.COMPOSE_FILE !== (s.composeFile ?? 'docker-compose.yml:deploy/docker-compose.multi-api.yml')) { say('wrong COMPOSE_FILE'); process.exit(14); }
const [cmd, ...rest] = args;
const svcs = Object.keys(s.slots);
const profiles = (process.env.COMPOSE_PROFILES ?? '').split(',');
const active = svcs.filter((v) => !s.slots[v].profile || profiles.includes(s.slots[v].profile));
if (cmd === 'config') {
  if (rest[0] === '--services') { [...active, ...s.others].forEach(say); process.exit(0); }
  say('name: fake'); say('services:');
  for (const v of active) { say('  ' + v + ':'); say('    environment:'); say('      image: decoy'); say('    image: ' + s.ref); }
  process.exit(0);
}
if (cmd === 'pull') { log('pull ' + rest.join(' ')); process.exit(s.pullFails ? 1 : 0); }
if (cmd === 'ps') { if (s.psFails) process.exit(1); const c = s.slots[rest.at(-1)]; if (c) say(c.cid); process.exit(0); }
if (cmd === 'stop') { log('stop ' + rest.at(-1)); if (s.stopFails) process.exit(1); s.slots[rest.at(-1)].state = 'down'; s.slots[rest.at(-1)].sockets = 0; save(s); process.exit(0); }
if (cmd === 'up') {
  const names = rest.filter((a) => !a.startsWith('-'));
  log('up ' + names.join(' '));
  if (s.upFails === (names[0] === 'worker' ? 'others' : 'slots')) process.exit(1);
  for (const n of names) {
    const c = s.slots[n];
    if (!c) continue;
    const same = c.state !== 'down' && c.image === s.images[s.ref] && !rest.includes('--force-recreate');
    if (same) continue; // Compose: "Running", nothing happens
    if (!s.upKeepsImage) c.image = s.images[s.ref];
    c.cid = c.cid + 'x'; c.sockets = 0; c.state = s.newImageBroken ? 'broken' : 'serving';
  }
  save(s); process.exit(0);
}
if (cmd !== 'exec' || s.execFails === rest[1]) { process.stderr.write('Error response from daemon\n'); process.exit(9); }
const svc = rest[1]; const c = s.slots[svc]; const tool = rest.slice(2);
if (!c || c.state === 'down') process.exit(1);
if (tool[0] === 'wget') { if (c.state !== 'serving') process.exit(8); say('{"status":"ok"}'); process.exit(0); }
const verb = tool[2];
const status = (x) => JSON.stringify({ slot: svc, status: { state: x.state === 'serving' ? 'idle' : x.state, done: x.state === 'drained', sockets: x.sockets } });
if (verb !== 'status') log(verb + ' ' + svc + (verb === 'shed' ? ' ' + tool[3] : ''));
if (s.noToken) { say('BREEZE_API_DRAIN_TOKEN is not set in this container; the drain routes are off'); process.exit(1); }
if (c.state === 'broken' || c.mute) { process.stderr.write('[api-drain] failed: fetch failed\n'); process.exit(1); }
if (verb === 'status') { say(status(c)); process.exit(0); }
if (verb === 'cancel') { if (s.cancelFails) { say('{"error":"shutting_down"}'); process.exit(1); } c.shedding = false; if (c.state === 'drained' || c.state === 'draining') c.state = 'serving'; save(s); say(status(c)); process.exit(0); }
const refusal = verb === 'drain' && (s.refusals ?? []).shift();
if (refusal) { save(s); say(JSON.stringify({ error: refusal, message: 'nothing changed' })); process.exit(1); }
const others = svcs.filter((v) => v !== svc && s.slots[v].state === 'serving');
const spread = (n, to) => to.forEach((v, i) => { s.slots[v].sockets += Math.floor(n / to.length) + (i < n % to.length ? 1 : 0); });
if (verb === 'shed') {
  const n = Math.min(Number(tool[3]), c.sockets);
  if (s.shedFails) { say('the shed stopped'); process.exit(1); }
  if (s.blocks) { c.shedding = true; save(s); say(status(c)); setInterval(() => { if (!load().slots[svc].shedding) process.exit(1); say(status(c)); }, 50); return; }
  c.sockets -= n; spread(n, svcs.filter((v) => s.slots[v].state === 'serving')); save(s);
  fs.writeFileSync(dir + '/clock', String(clock() + 300)); say(status(c)); process.exit(0);
}
if (s.holdLimit) { say(status(c)); say('the drain stopped: its closes were held 120 s (continuous limit, takers_overloaded); 0 closed, 9 not closed.'); process.exit(1); }
c.state = 'draining'; save(s); say(status(c));
if (s.blocks) {
  setInterval(() => { const now = load().slots[svc]; if (now.state !== 'draining') { say('the drain is no longer running'); process.exit(1); } say(status(now)); }, 50);
} else { spread(c.sockets, others); c.sockets = 0; c.state = 'drained'; save(s); say(status(c)); process.exit(0); }
`;

const FAKE_SLEEP = `#!/bin/sh
t=$(cat "$FAKE_DIR/clock"); echo $((t + $1 * \${FAKE_SPEED:-1})) > "$FAKE_DIR/clock"; echo "$t sleep $1" >> "$FAKE_DIR/calls"
`;
const FAKE_DATE = '#!/bin/sh\ncat "$FAKE_DIR/clock"\n';

/** Three slots on the old image; `.env` as a real one: values with spaces, a command, a comment. */
function lab(over = {}, env = 'BREEZE_API_SLOTS=api-1,api-2,api-3\n') {
  const dir = mkdtempSync(path.join(tmpdir(), 'multi-api-roll-'));
  const slot = (cid, sockets) => ({ cid, image: 'sha256:old', state: 'serving', sockets });
  const state = {
    ref: 'breeze-api:9', images: { 'breeze-api:9': 'sha256:new' }, others: ['worker', 'web', 'portal', 'redis'],
    slots: { api: slot('c1', 667), 'api-2': slot('c2', 667), 'api-3': slot('c3', 666) }, ...over,
  };
  writeFileSync(`${dir}/state.json`, JSON.stringify(state));
  writeFileSync(`${dir}/clock`, '1000');
  writeFileSync(`${dir}/calls`, '');
  writeFileSync(`${dir}/.env`, env);
  for (const [name, text] of [['docker', FAKE_DOCKER], ['sleep', FAKE_SLEEP], ['date', FAKE_DATE]]) {
    writeFileSync(`${dir}/${name}`, text);
    chmodSync(`${dir}/${name}`, 0o755);
  }
  const children = [];
  return {
    dir,
    state: () => JSON.parse(readFileSync(`${dir}/state.json`, 'utf8')),
    set: (patch) => writeFileSync(`${dir}/state.json`, JSON.stringify({ ...JSON.parse(readFileSync(`${dir}/state.json`, 'utf8')), ...patch })),
    /** Every call that changes something, without the clock. */
    calls: () => readFileSync(`${dir}/calls`, 'utf8').split('\n').filter(Boolean).map((l) => l.replace(/^\d+ /, '')).filter((l) => !l.startsWith('sleep')),
    sleeps: (n) => readFileSync(`${dir}/calls`, 'utf8').split('\n').filter((l) => l.endsWith(` sleep ${n}`)).length,
    start(...args) {
      const child = spawn('bash', [SCRIPT, ...args], {
        cwd: dir, detached: true, env: { FAKE_SPEED: over.speed ?? 1, PATH: `${dir}:${process.env.PATH}`, FAKE_DIR: dir, HOME: dir }, stdio: ['ignore', 'pipe', 'pipe'],
      });
      children.push(child);
      const run = { child, out: '' };
      child.stdout.on('data', (d) => { run.out += d; });
      child.stderr.on('data', (d) => { run.out += d; });
      run.exit = new Promise((resolve) => { child.on('exit', (code, signal) => resolve(code ?? signal)); });
      return run;
    },
    async run(...args) {
      const run = this.start(...args);
      const code = await run.exit;
      return { code, out: run.out };
    },
    done() {
      for (const { pid } of children) { try { process.kill(-pid, 'SIGKILL'); } catch { /* ended */ } }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const cases = [];
const withLab = (name, args, body) => cases.push([name, async () => {
  const l = lab(...args);
  try { await body(l); } finally { l.done(); }
}]);

const until = async (what, probe) => {
  for (let i = 0; i < 400; i++) { if (probe()) return; await new Promise((r) => { setTimeout(r, 25); }); }
  throw new Error(`timed out waiting for ${what}`);
};

withLab('rolls every slot, one at a time, the AI slot last, then the other services', [], async (l) => {
  const { code, out } = await l.run('roll');
  assert.equal(code, 0, out);
  assert.deepEqual(l.calls(), [
    'pull api worker web portal', 'drain api-2', 'up api-2', 'drain api-3', 'up api-3', 'drain api', 'up api', 'up worker web portal',
  ]);
  assert.match(out, /rebalance --fleet 2000/);
  assert.equal(l.sleeps(12), 3); // each new process gets one registry refresh before the next drain
});

withLab('a failure of worker, web or portal is a failure of the roll', [{ upFails: 'others' }], async (l) => {
  const { code, out } = await l.run('roll');
  assert.equal(code, 1, out);
  assert.doesNotMatch(out, /Done/);
});

withLab('--no-pull pulls nothing', [], async (l) => {
  assert.equal((await l.run('roll', '--no-pull')).code, 0);
  assert.equal(l.calls()[0], 'drain api-2');
});

withLab('a slot that Compose leaves on the old image stops the roll', [{ upKeepsImage: true }], async (l) => {
  const { code, out } = await l.run('roll');
  assert.equal(code, 1, out);
  assert.match(out, /api-2 does not run the target image/);
});

withLab('an AI slot outside the list stops before anything', [{}, 'BREEZE_API_SLOTS=api-1,api-2\nBREEZE_AI_SLOT=api-7\n'], async (l) => {
  assert.equal((await l.run('roll')).code, 1);
  assert.deepEqual(l.calls(), []);
});

withLab('the last line of .env counts, and COMPOSE_FILE is read from it', [
  { composeFile: 'a.yml:b.yml' }, 'BREEZE_API_SLOTS=api-1,api-2\nCOMPOSE_FILE=a.yml:b.yml\nBREEZE_API_SLOTS=api-1,api-2,api-3\n',
], async (l) => {
  const { code, out } = await l.run('roll');
  assert.equal(code, 0, out);
  assert.equal(l.calls().filter((c) => c.startsWith('drain')).length, 3);
});

// A docker that does not answer is not a slot without agents.
withLab('a failing docker compose ps stops the roll', [{ psFails: true }], async (l) => {
  const { code, out } = await l.run('roll');
  assert.equal(code, 1, out);
  assert.deepEqual(l.calls().filter((c) => /^(drain|up|stop)/.test(c)), []);
});

withLab('a failing docker compose exec does not count as a dead process', [{ execFails: 'api-2' }], async (l) => {
  const { code, out } = await l.run('roll');
  assert.equal(code, 1, out);
  assert.deepEqual(l.calls().filter((c) => /^(drain|up|stop)/.test(c)), []);
  assert.match(out, /cannot tell whether api-2 holds agents/);
});

withLab('BREEZE_AI_SLOT goes last', [{}, 'BREEZE_API_SLOTS=api-1,api-2,api-3\nBREEZE_AI_SLOT=api-2\n'], async (l) => {
  await l.run('roll');
  assert.deepEqual(l.calls().filter((c) => c.startsWith('drain')), ['drain api', 'drain api-3', 'drain api-2']);
});

// Fault 4: .env was sourced as shell and every value exported over Compose's own reading of it.
withLab('reads .env as data: nothing in it runs, nothing else is exported', [{}, [
  'CADDY_TRUSTED_PROXIES=10.0.0.1 10.0.0.2',
  'LEAKED=secret',
  'JWT_SECRET=$(touch pwned)`touch pwned`',
  '# BREEZE_API_SLOTS=api-9',
  'BREEZE_API_SLOTS="api-1, api-2, api-3"  # the slots',
  "BREEZE_AI_SLOT='api-1'",
].join('\r\n')], async (l) => {
  const { code, out } = await l.run('roll');
  assert.equal(code, 0, out);
  assert.equal(existsSync(`${l.dir}/pwned`), false);
  assert.doesNotMatch(out, /command not found|No such file/);
  assert.deepEqual(l.calls().filter((c) => c.startsWith('LEAKED')), []);
  assert.equal(l.calls().filter((c) => c.startsWith('drain')).length, 3);
});

// Compose reads both forms too; a list the script missed would leave a slot on the old image.
for (const line of ['export BREEZE_API_SLOTS=api-1,api-2,api-3', 'BREEZE_API_SLOTS: api-1,api-2,api-3', '  BREEZE_API_SLOTS = api-1 api-2 api-3 # three']) {
  withLab(`reads the slots from "${line}"`, [{}, `${line}\n`], async (l) => {
    const { code, out } = await l.run('roll');
    assert.equal(code, 0, out);
    assert.equal(l.calls().filter((c) => c.startsWith('drain')).length, 3);
  });
}

withLab('a list it cannot read as slots stops, instead of falling back', [{}, 'BREEZE_API_SLOTS=${SLOTS}\n'], async (l) => {
  const { code, out } = await l.run('roll');
  assert.equal(code, 1, out);
  assert.deepEqual(l.calls(), []);
});

withLab('a slot behind a profile is found, and the profiles of .env stay on', [{}, 'BREEZE_API_SLOTS=api-1,api-2,api-3\nCOMPOSE_PROFILES=console\n'], async (l) => {
  const s = l.state();
  s.slots['api-3'].profile = 'api-3';
  s.slots['api-2'].profile = 'console';
  l.set(s);
  const { code, out } = await l.run('roll');
  assert.equal(code, 0, out);
  assert.equal(l.calls().filter((c) => c.startsWith('up api')).length, 3);
});

withLab('a slot that Compose does not know stops the roll before the first drain', [{}, 'BREEZE_API_SLOTS=api-1,api-2,api-3,api-9\n'], async (l) => {
  const { code, out } = await l.run('roll');
  assert.equal(code, 1, out);
  assert.deepEqual(l.calls().filter((c) => /^(drain|up)/.test(c)), []);
  assert.match(out, /api-9/);
});

// Fault 5: a rerun drained a slot that already ran the new image; `up -d` then did nothing.
withLab('a rerun skips a slot that already runs the target image', [], async (l) => {
  const s = l.state();
  s.slots['api-2'].image = 'sha256:new';
  l.set(s);
  const { code, out } = await l.run('roll');
  assert.equal(code, 0, out);
  assert.deepEqual(l.calls().filter((c) => c.endsWith('api-2')), []);
  assert.match(out, /api-2 already runs the target image/);
  assert.ok(Object.values(l.state().slots).every((x) => x.state === 'serving' && x.image === 'sha256:new'));
});

withLab('a skipped slot that an earlier run left drained serves again', [], async (l) => {
  const s = l.state();
  Object.assign(s.slots['api-2'], { image: 'sha256:new', state: 'drained', sockets: 0 });
  l.set(s);
  const { code, out } = await l.run('roll');
  assert.equal(code, 0, out);
  assert.deepEqual(l.calls().filter((c) => c.endsWith('api-2')), ['cancel api-2']);
  assert.equal(l.state().slots['api-2'].state, 'serving');
});

withLab('--recreate rolls a slot on the same image too (a change of .env only)', [{ images: { 'breeze-api:9': 'sha256:old' } }], async (l) => {
  assert.equal((await l.run('roll')).code, 0);
  assert.deepEqual(l.calls().filter((c) => c.startsWith('drain')), []);
  const { code, out } = await l.run('roll', '--recreate');
  assert.equal(code, 0, out);
  assert.equal(l.calls().filter((c) => c.startsWith('drain')).length, 3);
  assert.ok(Object.values(l.state().slots).every((x) => x.state === 'serving' && x.cid.endsWith('x')));
});

// Fault 6: the loop stopped at a normal refusal.
withLab('waits and tries again while the other processes shed load', [{ refusals: ['survivors_overloaded', 'survivor_load_unknown', 'survivors_overloaded'] }], async (l) => {
  const { code, out } = await l.run('roll');
  assert.equal(code, 0, out);
  assert.equal(l.calls().filter((c) => c === 'drain api-2').length, 4);
  assert.equal(l.sleeps(30), 3);
});

withLab('gives up after five more tries, with nothing replaced', [{ refusals: Array(9).fill('survivors_overloaded') }], async (l) => {
  const { code, out } = await l.run('roll');
  assert.equal(code, 1, out);
  assert.equal(l.calls().filter((c) => c === 'drain api-2').length, 6);
  assert.equal(l.sleeps(30), 5);
  assert.deepEqual(l.calls().filter((c) => c.startsWith('up')), []);
  assert.match(out, /STOP/);
});

withLab('any other refusal stops at once', [{ refusals: ['last_serving_process'] }], async (l) => {
  const { code, out } = await l.run('roll');
  assert.equal(code, 1, out);
  assert.deepEqual(l.calls().filter((c) => /^(drain|up)/.test(c)), ['drain api-2']);
  assert.equal(l.sleeps(30), 0);
});

// Fault 3: a dead operator session left the process drained.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  withLab(`${signal} during a drain cancels it`, [{ blocks: true }], async (l) => {
    const run = l.start('roll');
    await until('the drain', () => l.state().slots['api-2'].state === 'draining' && /draining/.test(run.out));
    run.child.kill(signal);
    assert.notEqual(await run.exit, 0);
    assert.equal(l.state().slots['api-2'].state, 'serving', run.out);
    assert.ok(l.calls().includes('cancel api-2'));
    assert.deepEqual(l.calls().filter((c) => c.startsWith('up')), []);
  });
}

withLab('a session that goes away (closed output) cancels the drain', [{ blocks: true }], async (l) => {
  const run = l.start('roll');
  await until('the drain', () => l.state().slots['api-2'].state === 'draining' && /draining/.test(run.out));
  run.child.stdout.destroy();
  run.child.stderr.destroy();
  assert.notEqual(await run.exit, 0);
  assert.equal(l.state().slots['api-2'].state, 'serving');
});

withLab('a drain that stopped at its hold bound: stops, and has nothing to cancel', [{ holdLimit: true }], async (l) => {
  const { code, out } = await l.run('roll');
  assert.equal(code, 1, out);
  assert.deepEqual(l.calls().filter((c) => /^(drain|cancel|up)/.test(c)), ['drain api-2']);
  assert.match(out, /--no-drain/);
});

withLab('a failed replacement cancels the drain', [{ upFails: 'slots' }], async (l) => {
  const { code, out } = await l.run('roll');
  assert.equal(code, 1);
  assert.match(out, /cancelled: api-2 serves again/);
  assert.doesNotMatch(out, /WARNING/);
  assert.equal(l.state().slots['api-2'].state, 'serving');
});

withLab('a new process that never serves stops the roll after ten minutes', [{ newImageBroken: true, speed: 12 }], async (l) => {
  const { code, out } = await l.run('roll');
  assert.equal(code, 1, out);
  assert.deepEqual(l.calls().filter((c) => c.startsWith('up')), ['up api-2']);
  assert.match(out, /runs the target image but did not serve.*previous version/);
  assert.deepEqual(l.calls().filter((c) => c.startsWith('cancel')), []);
});

withLab('a rollback replaces a process that answers nothing, without a drain', [], async (l) => {
  const s = l.state();
  s.slots['api-2'].state = 'broken';
  l.set(s);
  const { code, out } = await l.run('roll');
  assert.equal(code, 0, out);
  assert.deepEqual(l.calls().filter((c) => c.endsWith('api-2')), ['up api-2']);
});

// The last slot rolled does not start on the new image. The rollback must reach
// it, though every slot before it wants to see it serving first.
for (const state of ['broken', 'down']) {
  withLab(`a rollback starts with the slot that is ${state}, wherever it is in the order`, [], async (l) => {
    const s = l.state();
    Object.assign(s.slots.api, { state, sockets: 0 });
    l.set(s);
    const { code, out } = await l.run('roll');
    assert.equal(code, 0, out);
    assert.deepEqual(l.calls().filter((c) => /^(drain|up)/.test(c)), ['up api', 'drain api-2', 'up api-2', 'drain api-3', 'up api-3', 'up worker web portal']);
  });
}

for (const [slot, name] of [['api', 'api-1'], ['api-3', 'api-3']]) withLab(`stops while ${name} does not serve`, [], async (l) => {
  const s = l.state();
  s.slots[slot].state = 'drained';
  l.set(s);
  const { code, out } = await l.run('roll');
  assert.equal(code, 1, out);
  assert.deepEqual(l.calls().filter((c) => /^(drain|up)/.test(c)), []);
  assert.match(out, new RegExp(`${name} is not serving`));
});

withLab('without a drain token it stops, and does not replace anything undrained', [{ noToken: true }], async (l) => {
  const { code, out } = await l.run('roll');
  assert.equal(code, 1, out);
  assert.deepEqual(l.calls().filter((c) => c.startsWith('up')), []);
  assert.match(out, /BREEZE_API_DRAIN_TOKEN/);
});

// Fact 7: the roll without a drain.
withLab('--no-drain stops, starts and waits for each slot, and needs no token', [{ noToken: true }], async (l) => {
  const { code, out } = await l.run('roll', '--no-drain');
  assert.equal(code, 0, out);
  assert.deepEqual(l.calls().filter((c) => !c.startsWith('pull')), [
    'stop api-2', 'up api-2', 'stop api-3', 'up api-3', 'stop api', 'up api', 'up worker web portal',
  ]);
  assert.doesNotMatch(out, /Next: rebalance/);
});

for (const [what, over] of [['a failed stop', { stopFails: true }], ['a failed start', { upFails: 'slots' }]]) {
  withLab(`--no-drain: ${what} stops the roll and says what is down`, [over], async (l) => {
    const { code, out } = await l.run('roll', '--no-drain');
    assert.equal(code, 1, out);
    assert.equal(l.calls().filter((c) => c.startsWith('stop')).length, 1);
    if (over.upFails) assert.match(out, /WARNING: api-2 is stopped/); else assert.doesNotMatch(out, /WARNING/);
  });
}

withLab('a cancel that fails is not reported as done', [{ blocks: true, cancelFails: true }], async (l) => {
  const run = l.start('roll');
  await until('the drain', () => l.state().slots['api-2'].state === 'draining' && /draining/.test(run.out));
  run.child.kill('SIGTERM');
  await run.exit;
  assert.doesNotMatch(run.out, /serves again/);
  assert.match(run.out, /WARNING: api-2 did not take the cancel: .*shutting_down/);
  assert.match(run.out, /cd .* docker compose exec -T api-2 node dist\/scripts\/api-drain\.cjs cancel/);
});

withLab('a drained process that lives is drained to its end, not replaced as a dead one', [], async (l) => {
  const s = l.state();
  Object.assign(s.slots['api-2'], { state: 'drained', sockets: 0 });
  l.set(s);
  assert.equal((await l.run('roll')).code, 0);
  assert.deepEqual(l.calls().filter((c) => c.endsWith('api-2')), ['drain api-2', 'up api-2']);
});

withLab('--no-drain without a token also rolls back a slot that cannot start', [{ noToken: true }], async (l) => {
  const s = l.state();
  s.slots['api-3'].state = 'broken';
  l.set(s);
  const { code, out } = await l.run('roll', '--no-drain');
  assert.equal(code, 0, out);
  assert.equal(l.calls().find((c) => c.startsWith('up')), 'up api-3');
});

withLab('a slot that is stopped is started on the new image, without a drain', [], async (l) => {
  const s = l.state();
  Object.assign(s.slots['api-2'], { state: 'down', sockets: 0 });
  l.set(s);
  const { code, out } = await l.run('roll');
  assert.equal(code, 0, out);
  assert.deepEqual(l.calls().filter((c) => c.endsWith('api-2')), ['up api-2']);
});

withLab('a failed pull stops before anything else', [{ pullFails: true }], async (l) => {
  const { code } = await l.run('roll');
  assert.equal(code, 1);
  assert.deepEqual(l.calls(), ['pull api worker web portal']);
});

withLab('one slot has nowhere to send its agents', [{}, 'BREEZE_API_SLOTS=api-1\n'], async (l) => {
  const { code, out } = await l.run('roll');
  assert.equal(code, 1, out);
  assert.deepEqual(l.calls(), []);
});

withLab('runs from standard input, as the runbook sends it over ssh', [], async (l) => {
  const child = spawn('bash', ['-s', '--', 'roll'], { cwd: l.dir, env: { PATH: `${l.dir}:${process.env.PATH}`, FAKE_DIR: l.dir }, stdio: ['pipe', 'ignore', 'ignore'] });
  child.stdin.end(readFileSync(SCRIPT));
  assert.equal(await new Promise((resolve) => { child.on('exit', resolve); }), 0);
  assert.equal(l.calls().at(-1), 'up worker web portal');
});

const counts = (a, b, c) => ({ slots: Object.fromEntries([['api', a], ['api-2', b], ['api-3', c]].map(([k, n], i) => [k, { cid: `c${i}`, image: 'sha256:new', state: 'serving', sockets: n }])) });
const split = (l) => Object.values(l.state().slots).map((x) => x.sockets);

// The counts of the lab's three-process roll. Round robin hands 1/N of every
// close back to each process, so `count - min` is what makes them equal.
withLab('rebalance evens out three processes', [counts(0, 1250, 750)], async (l) => {
  const { code, out } = await l.run('rebalance');
  assert.equal(code, 0, out);
  assert.deepEqual(l.calls(), ['shed api-2 1250', 'shed api-3 750']);
  for (const n of split(l)) assert.ok(Math.abs(n - 667) <= 1, `split ${split(l)}`);
});

// Fault 2: the counts were read while agents were still on their way back.
withLab('rebalance waits until the counts stop moving', [{
  ...counts(15, 100, 0), arrivals: [{ svc: 'api-2', at: 1015, n: 300 }, { svc: 'api', at: 1035, n: 300 }, { svc: 'api-2', at: 1055, n: 1285 }],
}], async (l) => {
  const { code, out } = await l.run('rebalance');
  assert.equal(code, 0, out);
  assert.deepEqual(l.calls(), ['shed api 315', 'shed api-2 1685']);
  for (const n of split(l)) assert.ok(Math.abs(n - 667) <= 1, `split ${split(l)}`);
});

withLab('rebalance --fleet goes as soon as every agent is back', [{ ...counts(0, 900, 900), arrivals: [{ svc: 'api-2', at: 1015, n: 200 }] }], async (l) => {
  const { code, out } = await l.run('rebalance', '--fleet', '2000');
  assert.equal(code, 0, out);
  assert.equal(l.calls()[0], 'shed api-2 1100');
  const first = Number(readFileSync(`${l.dir}/calls`, 'utf8').split('\n').find((c) => c.includes('shed')).split(' ')[0]);
  assert.ok(first < 1030, `shed at ${first - 1000} s`);
});

withLab('rebalance sheds nothing when the counts never settle', [{
  speed: 6, ...counts(0, 500, 500), arrivals: Array.from({ length: 200 }, (_, i) => ({ svc: 'api-2', at: 1000 + i * 10, n: 100 })),
}], async (l) => {
  const { code, out } = await l.run('rebalance');
  assert.equal(code, 1, out);
  assert.deepEqual(l.calls(), []);
  assert.match(out, /STOP/);
});

withLab('rebalance sheds nothing while a process does not answer', [{ speed: 6 }], async (l) => {
  const s = l.state();
  s.slots['api-3'].mute = true;
  l.set(s);
  const { code, out } = await l.run('rebalance');
  assert.equal(code, 1, out);
  assert.deepEqual(l.calls(), []);
});

withLab('rebalance says how many agents are missing', [counts(0, 500, 500)], async (l) => {
  const { code, out } = await l.run('rebalance', '--fleet', '2000');
  assert.equal(code, 0, out);
  assert.match(out, /1000 of 2000 agents are not back/);
});

withLab('a shed that stops short stops the rebalance', [{ ...counts(0, 1250, 750), shedFails: true }], async (l) => {
  const { code, out } = await l.run('rebalance');
  assert.equal(code, 1, out);
  assert.equal(l.calls().filter((c) => c.startsWith('shed')).length, 1);
});

withLab('rebalance needs every slot to serve', [counts(0, 1000, 1000)], async (l) => {
  const s = l.state();
  s.slots['api-3'].state = 'drained';
  l.set(s);
  const { code, out } = await l.run('rebalance');
  assert.equal(code, 1, out);
  assert.deepEqual(l.calls(), []);
});

withLab('rebalance without a drain token says so at once', [{ noToken: true }], async (l) => {
  const { code, out } = await l.run('rebalance');
  assert.equal(code, 1, out);
  assert.equal(l.sleeps(10), 0);
  assert.match(out, /STOP: .*BREEZE_API_DRAIN_TOKEN/);
});

withLab('an interrupted rebalance stops its shed', [{ ...counts(0, 1000, 1000), blocks: true }], async (l) => {
  const run = l.start('rebalance');
  await until('the shed', () => l.state().slots['api-2'].shedding && /"sockets"/.test(run.out.split('== shed')[1] ?? ''));
  run.child.kill('SIGTERM');
  assert.notEqual(await run.exit, 0);
  assert.equal(l.state().slots['api-2'].shedding, false);
  assert.ok(l.calls().includes('cancel api-2'), run.out);
});

// A shedding process serves all the time, so `/health/serving` cannot show the cancel.
withLab('a shed whose cancel fails is not reported as cancelled', [{ ...counts(0, 1000, 1000), blocks: true, cancelFails: true }], async (l) => {
  const run = l.start('rebalance');
  await until('the shed', () => l.state().slots['api-2'].shedding && /"sockets"/.test(run.out.split('== shed')[1] ?? ''));
  run.child.kill('SIGTERM');
  await run.exit;
  assert.doesNotMatch(run.out, /serves again/);
  assert.match(run.out, /WARNING: api-2 did not take the cancel/);
});

// Each case is its own processes and directory, so they can run side by side.
describe('multi-api-roll.sh', { concurrency: 6 }, () => {
  for (const [name, body] of cases) it(name, { timeout: 120_000 }, body);
});
