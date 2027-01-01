// Minimal thin Mach-O executable with a single load command.
const LC_BUILD_VERSION = 0x32;

function header(sizeofcmds, arch) {
  const h = Buffer.alloc(32);
  h.writeUInt32LE(0xfeedfacf, 0); // MH_MAGIC_64
  h.writeUInt32LE(arch === 'amd64' ? 0x01000007 : 0x0100000c, 4); // cputype
  h.writeUInt32LE(2, 12); // MH_EXECUTE
  h.writeUInt32LE(1, 16); // ncmds
  h.writeUInt32LE(sizeofcmds, 20);
  return h;
}

export function buildVersionCmd(minos) {
  const c = Buffer.alloc(24);
  c.writeUInt32LE(LC_BUILD_VERSION, 0);
  c.writeUInt32LE(24, 4);
  c.writeUInt32LE(1, 8); // PLATFORM_MACOS
  c.writeUInt32LE(minos, 12);
  c.writeUInt32LE(0x000f0000, 16); // sdk
  return c;
}

export function macho(cmd, arch) {
  return Buffer.concat([header(cmd.length, arch), cmd]);
}
