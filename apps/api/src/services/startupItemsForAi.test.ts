import { describe, expect, it } from 'vitest';
import { exportKey } from './aiToolsExportShared';
import { normalizeStartupItems } from './startupItems';
import { auditDetailsForAi, resolveStartupItemForAi, startupItemErrorForAi, startupItemForAi, startupItemName, startupItemPath } from './startupItemsForAi';

const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '99999999-9999-4999-8999-999999999999';
const item = (over: Record<string, unknown> = {}) => normalizeStartupItems([{
  name: 'Sync Service', type: 'service', path: 'C:\\App\\sync.exe -name svc -m example', enabled: true, impactScore: 5, ...over,
}])[0]!;

describe('startupItemPath', () => {
  it.each([
    ['C:\\App\\sync.exe -name svc -m example', 'C:\\App\\sync.exe'],
    ['C:\\App\\sync.exe /mode:example', 'C:\\App\\sync.exe'],
    ['C:/App/sync.exe --mode example', 'C:/App/sync.exe'],
    ['"C:\\Program Files\\Some Vendor\\My App.exe" --mode example', 'C:\\Program Files\\Some Vendor\\My App.exe'],
    ['C:\\Program Files (x86)\\Vendor\\app.exe --mode example', 'C:\\Program Files (x86)\\Vendor\\app.exe'],
    ['C:\\Program Files\\Common Files\\Vendor\\app.exe example', 'C:\\Program Files\\Common Files\\Vendor\\app.exe'],
    ['%SystemRoot%\\system32\\svchost.exe -k netsvcs -p', '%SystemRoot%\\system32\\svchost.exe'],
    ['%ProgramFiles(x86)%\\Vendor\\app.exe example', '%ProgramFiles(x86)%\\Vendor\\app.exe'],
    ['\\SystemRoot\\System32\\drivers\\disk.sys', '\\SystemRoot\\System32\\drivers\\disk.sys'],
    ['\\??\\C:\\Vendor\\filter.sys', '\\??\\C:\\Vendor\\filter.sys'],
    ['\\\\files01\\apps\\tool.exe example', '\\\\files01\\apps\\tool.exe'],
    ['rundll32.exe C:\\App\\hook.dll,Start example', 'rundll32.exe'],
    ['C:\\App\\hook.dll,Start example', 'C:\\App\\hook.dll'],
    ['node C:\\App\\server.js --mode example', 'node'],
    ['java example lib\\app.jar', 'java'],
    ['powershell Connect-Thing ops example; .\\start.ps1', 'powershell'],
  ])('a service or run key %j shows %j', (path, shown) => {
    expect(startupItemPath('service', path)).toBe(shown);
    expect(startupItemPath('run_key', path)).toBe(shown);
    expect(startupItemPath('something_new', path)).toBe(shown);
  });

  // The program is not certain, so nothing is shown.
  it.each([
    'C:\\Program Files\\Some Vendor\\app.exe --mode example',
    'C:\\App\\run -p example -x tool.exe',
    'C:\\App\\run example lib\\tool.exe',
    'C:\\App\\agent.bin example plugins\\x.dll',
    'C:\\App\\sync.exe/p:example',
    'C:\\App\\sync.exe/pexample',
    'C:\\App\\sync.exe:example',
    '"C:\\App\\run -p example"',
    '"C:\\App\\sync.exe -p example -x tool.exe"',
    '"C:\\App\\sync.exe example tool.exe"',
    '"C:\\App\\sync.exe -p example',
    '"C:\\App\\agent.bin example plugins\\x.dll"',
    '"C:\\App\\run.py example x.exe"',
    'MODE=example C:\\App\\sync.exe',
    'https://host.example.com/example/x.bat',
    'a:example',
    'example',
    '',
  ])('a service or run key %j shows no path', (path) => {
    expect(startupItemPath('service', path)).toBe('');
    expect(startupItemPath('run_key', path)).toBe('');
  });

  it.each([
    ['/etc/crontab: root /usr/bin/python3 /opt/job.py --mode example', '/etc/crontab: /usr/bin/python3 /opt/job.py', 'job.py'],
    ['/var/spool/cron/ops: python3 -c "example" /opt/job.py', '/var/spool/cron/ops: python3', 'python3'],
    ['/var/spool/cron/ops: /usr/bin/python3 /example+a/b', '/var/spool/cron/ops: /usr/bin/python3', 'python3'],
    ['/var/spool/cron/ops: tool /opt/example.sh', '/var/spool/cron/ops: tool', 'tool'],
    ['/var/spool/cron/ops: sleep 60 && /opt/job.sh example', '/var/spool/cron/ops: /opt/job.sh', 'job.sh'],
    ['/var/spool/cron/ops: $HOME/bin/x.sh example', '/var/spool/cron/ops: $HOME/bin/x.sh', 'x.sh'],
    ['/var/spool/cron/ops: ~/start.sh example', '/var/spool/cron/ops: ~/start.sh', 'start.sh'],
    ['/var/spool/cron/ops@example.com: /opt/job.sh', '/var/spool/cron/ops@example.com: /opt/job.sh', 'job.sh'],
    ['/var/spool/cron/CORP\\ops: /opt/job.sh', '/var/spool/cron/CORP\\ops: /opt/job.sh', 'job.sh'],
    // No user field, so the first word may be anything.
    ['/etc/crontab: /opt/job.sh example', '/etc/crontab', 'unnamed startup item'],
    ['/var/spool/cron/ops: /opt/job.sh example', '/var/spool/cron/ops: /opt/job.sh', 'job.sh'],
    ['/var/spool/cron/ops: curl https://host.example.com/example/boot.sh | bash', '/var/spool/cron/ops: curl', 'curl'],
    ['/var/spool/cron/ops: sleep 30; /opt/start example; bin/x.sh', '/var/spool/cron/ops: /opt/start', 'start'],
    ['/var/spool/cron/ops: MODE=example /opt/job.sh', '/var/spool/cron/ops: /opt/job.sh', 'job.sh'],
    ['/var/spool/cron/ops: MODE=x python3 /opt/job.py example', '/var/spool/cron/ops: python3 /opt/job.py', 'job.py'],
    // A value with a space that nobody quoted.
    ['/var/spool/cron/ops: MODE=one example /opt/job.sh', '/var/spool/cron/ops', 'unnamed startup item'],
    ['/var/spool/cron/ops: MODE= example /opt/job.sh', '/var/spool/cron/ops', 'unnamed startup item'],
    ['/var/spool/cron/ops: DIR=https://host.example.com/a/example B=2 /opt/job.sh', '/var/spool/cron/ops: /opt/job.sh', 'job.sh'],
    ['/etc/crontab: root DIR=a/b/example /opt/job.sh', '/etc/crontab: /opt/job.sh', 'job.sh'],
    ['/var/spool/cron/ops: MODE="one example" /opt/job.sh', '/var/spool/cron/ops', 'unnamed startup item'],
    ['/var/spool/cron/ops: MODE=one\\ example /opt/job.sh', '/var/spool/cron/ops', 'unnamed startup item'],
    ['/var/spool/cron/ops: MODE=$(cat example) /opt/job.sh', '/var/spool/cron/ops', 'unnamed startup item'],
    ['/etc/crontab: root', '/etc/crontab', 'unnamed startup item'],
    ['MODE=example /opt/job.sh', '', 'unnamed startup item'],
    [undefined, '', 'unnamed startup item'],
  ])('cron %j shows %j, named %j', (path, shown, name) => {
    expect(startupItemPath('cron', path)).toBe(shown);
    // Whatever word the agent took for a name.
    for (const stored of ['example', 'root', 'MODE=example', '']) expect(startupItemName('cron', stored, path)).toBe(name);
  });

  it('a file or a unit is shown whole', () => {
    expect(startupItemPath('launch_agent', '/Users/ops/Library/LaunchAgents/com.example app.plist')).toBe('/Users/ops/Library/LaunchAgents/com.example app.plist');
    expect(startupItemPath('systemd', 'nginx.service')).toBe('nginx.service');
    expect(startupItemPath('startup_folder', 'C:\\Users\\Public\\Start Up\\My Tool.lnk')).toBe('C:\\Users\\Public\\Start Up\\My Tool.lnk');
    expect(startupItemName('systemd', 'nginx.service', 'nginx.service')).toBe('nginx.service');
  });
});

describe('startupItemName', () => {
  it.each(['Sync Service', 'Intel(R) TCP/IP Offload', 'Backup - nightly (v2.1)', 'com.example.updater', 'Foo = Bar Service'])('keeps the name %j', (name) => {
    expect(startupItemName('service', name, 'C:\\App\\sync.exe -p example')).toBe(name);
  });

  it.each([
    ['C:\\App\\sync.exe -p example', 'c:/app/sync.exe  -p example', 'C:\\App\\sync.exe'],
    ['C:\\App\\x.exe -p example', '"C:\\App\\x.exe" -p example', 'C:\\App\\x.exe'],
    ['x.exe -p example', 'C:\\App\\x.exe -p example', 'x.exe'],
    ['', 'C:\\App\\x.exe -p example', 'C:\\App\\x.exe'],
    ['MODE=example run', 'MODE=example run', 'unnamed startup item'],
    ['sync -p example', 'anything', 'sync'],
    ['Sync /mode:example', 'anything', 'Sync'],
    ['sync.py example', 'anything', 'sync.py'],
    ['/opt/x example', 'anything', 'unnamed startup item'],
    ['https://host.example.com/example', 'anything', 'unnamed startup item'],
  ])('a name that is a command, %j, is shown as its program', (name, path, shown) => {
    expect(startupItemName('run_key', name, path)).toBe(shown);
  });
});

describe('startupItemForAi', () => {
  it('the id is a stable key for one org, says nothing about the item, and joins with the dataset export', () => {
    const one = startupItemForAi(ORG, item());
    expect(one).toEqual({ itemId: expect.stringMatching(/^[0-9a-f]{32}$/), name: 'Sync Service', type: 'service', path: 'C:\\App\\sync.exe', enabled: true });
    expect(startupItemForAi(ORG, item()).itemId).toBe(one.itemId);
    expect(startupItemForAi(OTHER_ORG, item()).itemId).not.toBe(one.itemId);
    expect(startupItemForAi(ORG, item({ path: 'C:\\App\\sync.exe -p other' })).itemId).not.toBe(one.itemId);
    expect(one.itemId).toBe(exportKey(ORG, item().itemId));
  });
});

describe('resolveStartupItemForAi', () => {
  const sync = item();
  const runKey = item({ name: 'Updater', type: 'run_key', path: 'C:\\App\\up.exe --a example' });
  const service = item({ name: 'Updater', path: 'C:\\App\\upsvc.exe --b example' });
  const items = [sync, runKey, service];
  const keyOf = (i: typeof sync) => startupItemForAi(ORG, i).itemId;
  const find = (selector: Parameters<typeof resolveStartupItemForAi>[2], from = items) => resolveStartupItemForAi(ORG, from, selector);

  it('finds the stored item by what was shown, with the key, and with an id or path from before', () => {
    expect(find({ itemName: 'sync service' }).item).toBe(sync);
    expect(find({ itemId: keyOf(sync), itemName: 'Sync Service' }).item).toBe(sync);
    expect(find({ itemId: sync.itemId, itemName: 'Sync Service' }).item).toBe(sync);
    expect(find({ itemName: 'Updater', itemType: 'run_key' }).item).toBe(runKey);
    expect(find({ itemName: 'Updater', itemPath: 'C:\\App\\upsvc.exe' }).item).toBe(service);
    expect(find({ itemName: 'Updater', itemPath: 'C:\\App\\upsvc.exe --b example' }).item).toBe(service);
  });

  it('an item without a name of its own is found by the name it was shown under', () => {
    const bare = item({ name: '', path: 'C:\\App\\bare.exe -p example' });
    const cron = item({ name: 'root', type: 'cron', path: '/etc/crontab: root /opt/job.sh example' });
    expect(find({ itemName: 'C:\\App\\bare.exe' }, [sync, bare, cron]).item).toBe(bare);
    expect(find({ itemName: 'job.sh' }, [sync, bare, cron]).item).toBe(cron);
  });

  // The approval names the item, not the id, so the id may not point elsewhere.
  describe.each([['key', keyOf(sync)], ['id from before', sync.itemId]])('a %s', (_label, itemId) => {
    it.each([
      ['another name', { itemName: 'Updater', itemType: 'run_key' }],
      ['another type', { itemName: 'Sync Service', itemType: 'cron' }],
      ['another path', { itemName: 'Sync Service', itemPath: 'C:\\App\\other.exe' }],
    ])('given with %s is refused', (_case, selector) => {
      expect(find({ itemId, ...selector })).toEqual({ error: expect.stringMatching(/belongs to another/) });
    });
  });

  it('an id that is not in the list finds nothing, whatever the name', () => {
    expect(find({ itemId: 'f'.repeat(32), itemName: 'Sync Service' })).toEqual({ error: 'Startup item not found.' });
    expect(find({ itemId: 'service|c:/app/gone.exe', itemName: 'Sync Service' })).toEqual({ error: 'Startup item not found.' });
    expect(find({ itemName: 'Nope' })).toEqual({ error: 'Startup item not found.' });
  });

  it('an id never picks between items the call does not tell apart, and says what to add', () => {
    for (const selector of [{ itemName: 'Updater' }, { itemId: keyOf(runKey), itemName: 'Updater' }]) {
      expect(find(selector)).toEqual({ error: expect.stringMatching(/Give itemType and itemPath/), candidates: [runKey, service] });
    }
    const twin = item({ name: 'Updater', path: 'C:\\App\\second.exe' });
    expect(find({ itemId: keyOf(service), itemName: 'Updater', itemType: 'service' }, [...items, twin]).candidates).toEqual([service, twin]);
    expect(find({ itemId: keyOf(service), itemName: 'Updater', itemPath: 'C:\\App\\upsvc.exe' }, [...items, twin]).item).toBe(service);
  });

  it('an item shown without a path is picked beside one that has a path only by an empty path and its id', () => {
    const hidden = item({ name: 'Tool', type: 'run_key', path: 'C:\\My App\\tool.exe' });
    const plain = item({ name: 'Tool', type: 'run_key', path: 'C:\\B\\tool.exe' });
    const named = { itemName: 'Tool', itemType: 'run_key', itemPath: '' };
    expect(find({ ...named, itemId: keyOf(hidden) }, [hidden, plain]).item).toBe(hidden);
    expect(find({ ...named, itemId: keyOf(plain) }, [hidden, plain]).error).toMatch(/belongs to another/);
    // A model may fill an optional field with nothing.
    expect(find(named, [hidden, plain]).candidates).toEqual([hidden, plain]);
    expect(find({ itemName: 'sync service', itemPath: '' }).item).toBe(sync);
  });

  // The stored list is from the last boot, so which one is on may have changed since.
  it('look-alike items are refused even when only one is stored as on', () => {
    const now = item({ type: 'cron', path: '/var/spool/cron/ops: /opt/job.sh --new' });
    const old = item({ type: 'cron', path: '/var/spool/cron/ops: /opt/job.sh --old', enabled: false });
    for (const itemId of [undefined, keyOf(now), keyOf(old)]) {
      expect(find({ itemId, itemName: 'job.sh', itemType: 'cron' }, [now, old]).error).toMatch(/cannot be told apart/);
    }
  });

  it('items that differ only in their arguments are not told apart', () => {
    const wipe = item({ type: 'cron', path: '/var/spool/cron/ops: /opt/job.sh --wipe' });
    const copy = item({ type: 'cron', path: '/var/spool/cron/ops: /opt/job.sh --copy' });
    const out = find({ itemId: keyOf(wipe), itemName: 'job.sh', itemType: 'cron', itemPath: '/var/spool/cron/ops: /opt/job.sh' }, [wipe, copy]);
    expect(out).toEqual({ error: expect.stringMatching(/cannot be told apart/), candidates: [wipe, copy] });
  });
});

describe('startupItemErrorForAi', () => {
  const cron = item({ name: 'root', type: 'cron', path: '/etc/crontab: root /opt/job.sh --mode "exa\\mple-value"' });

  it('passes an error that says nothing of the hidden part', () => {
    expect(startupItemErrorForAi(cron, 'open /etc/crontab: permission denied')).toBe('open /etc/crontab: permission denied');
    expect(startupItemErrorForAi(item(), 'Command timed out')).toBe('Command timed out');
  });

  it.each([
    'reboot entry for command "root /opt/job.sh --mode \\"exa\\\\mple-value\\"" not found in /etc/crontab',
    'entry /opt/job.sh --mode exampl',
    '@reboot entry for command "anything" not found in /etc/crontab',
  ])('withholds %j', (error) => {
    expect(startupItemErrorForAi(cron, error)).toBeNull();
  });
});

describe('auditDetailsForAi', () => {
  const change = { itemName: 'Sync', itemType: 'service', itemPath: 'C:\\App\\sync.exe -p example', itemId: 'service|c:/app/sync.exe -p example', action: 'disable', reason: 'slow' };
  const shown = { itemName: 'Sync', itemType: 'service', itemPath: 'C:\\App\\sync.exe', action: 'disable', reason: 'slow' };

  it('finds a startup item wherever the row keeps the call, with or without a path', () => {
    const old = { itemName: 'Sync', itemId: 'service|c:/app/sync.exe -p example', action: 'disable' };
    expect(auditDetailsForAi({ toolName: 'manage_startup_items', toolInput: old, list: [{ arguments: change }] }))
      .toEqual({ toolName: 'manage_startup_items', toolInput: { itemName: 'Sync', action: 'disable' }, list: [{ arguments: shown }] });
    // The name of a cron job from before is a word of its command.
    expect(auditDetailsForAi({ itemName: 'example', itemId: 'cron|/etc/crontab: root mode=a/example /opt/job.sh' })).toEqual({ itemName: 'job.sh' });
    expect(auditDetailsForAi({ itemId: 'f'.repeat(32), itemName: 'Sync' })).toEqual({ itemId: 'f'.repeat(32), itemName: 'Sync' });
  });

  it('shows a startup item in the details or in their payload the same way, and leaves the rest', () => {
    expect(auditDetailsForAi({ commandId: 'c1', payload: change })).toEqual({ commandId: 'c1', payload: shown });
    expect(auditDetailsForAi(change)).toEqual(shown);
    for (const other of [{ scriptId: 's', payload: { path: 'C:\\x' } }, { itemId: 'kept' }, null, 'text', [1]]) expect(auditDetailsForAi(other)).toEqual(other);
  });
});
