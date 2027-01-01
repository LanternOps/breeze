#!/usr/bin/env node
// Reads the minimum macOS version a thin 64-bit little-endian Mach-O declares.
// CLI: node macho-min-os.mjs <file>...  ->  {"<basename>":"<minos>|null"}
//      node macho-min-os.mjs --target  ->  validated MACOSX_DEPLOYMENT_TARGET
//      node macho-min-os.mjs --check <file>...  ->  reject unknown or above-floor minimum macOS versions
import { readFileSync, realpathSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const MH_MAGIC_64 = 0xfeedfacf;
const LC_VERSION_MIN_MACOSX = 0x24;
const LC_BUILD_VERSION = 0x32;
const HEADER_SIZE = 32;

function formatVersion(v) {
  const major = v >>> 16;
  const minor = (v >>> 8) & 0xff;
  const patch = v & 0xff;
  return patch === 0 ? `${major}.${minor}` : `${major}.${minor}.${patch}`;
}

export function readMachOMinOs(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < HEADER_SIZE) return null;
  if (buf.readUInt32LE(0) !== MH_MAGIC_64) return null;
  const ncmds = buf.readUInt32LE(16);
  let off = HEADER_SIZE;
  let fallback = null;
  for (let i = 0; i < ncmds; i++) {
    if (off + 8 > buf.length) return null;
    const cmd = buf.readUInt32LE(off);
    const cmdsize = buf.readUInt32LE(off + 4);
    if (cmdsize < 8 || off + cmdsize > buf.length) return null;
    if (cmd === LC_BUILD_VERSION) {
      if (cmdsize < 24 || buf.readUInt32LE(off + 8) !== 1) return null; // PLATFORM_MACOS
      return formatVersion(buf.readUInt32LE(off + 12));
    }
    if (cmd === LC_VERSION_MIN_MACOSX && fallback === null) {
      if (cmdsize < 16) return null;
      fallback = formatVersion(buf.readUInt32LE(off + 8));
    }
    off += cmdsize;
  }
  return fallback;
}

function declaredFloor() {
  const floors = new URL('../../agent/platform-floors.json', import.meta.url);
  const { macos } = JSON.parse(readFileSync(floors, 'utf8'));
  if (typeof macos !== 'string' || !/^\d{1,3}(\.\d{1,3}){0,2}$/u.test(macos)) {
    throw new Error('agent/platform-floors.json macos floor missing or malformed');
  }
  return macos;
}

// Versions have up to three numeric components. Omitted components are zero.
function versionNumber(version) {
  const [major, minor = 0, patch = 0] = version.split('.').map(Number);
  return major * 1_000_000 + minor * 1_000 + patch;
}

function main(args) {
  if (args[0] === '--target') {
    console.log(declaredFloor());
    return;
  }
  const floor = args[0] === '--check' ? declaredFloor() : null;
  const files = floor ? args.slice(1) : args;
  if (floor && !files.length) throw new Error('--check requires at least one macOS binary');
  const out = {};
  for (const f of files) {
    const minos = readMachOMinOs(readFileSync(f));
    if (floor && (!minos || versionNumber(minos) > versionNumber(floor))) {
      console.error(`${f}: Mach-O minos ${minos ?? 'unknown'} is incompatible with macOS floor ${floor}`);
      process.exitCode = 1;
    }
    out[basename(f)] = minos;
  }
  process.stdout.write(`${JSON.stringify(out)}\n`);
}

// Node resolves the module path but can leave a symlink in argv[1] on macOS.
// A literal comparison would silently skip both --target and --check.
if (process.argv[1] && process.argv[1] !== '-' &&
    realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  main(process.argv.slice(2));
}
