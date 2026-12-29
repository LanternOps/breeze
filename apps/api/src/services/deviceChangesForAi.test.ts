import { describe, expect, it } from 'vitest';
import { deviceChangeForAi } from './deviceChangesForAi';

const task = (path: string, command: string, over: Record<string, unknown> = {}) => ({ path, status: 'Ready', schedule: '2026-01-01T03:00:00', command, ...over });
/** A value whose command had more to it than its program. */
const short = (value: Record<string, unknown>) => ({ ...value, commandShortened: true });
const change = (changeType: string, subject: string, afterValue: unknown, beforeValue: unknown = null) =>
  ({ id: 'c1', changeType, changeAction: 'added', subject, beforeValue, afterValue, details: null });

describe('deviceChangeForAi: scheduled tasks', () => {
  it.each([
    ['C:\\App\\sync.exe', 'C:\\App\\sync.exe'],
    ['"C:\\Some Vendor\\a.exe"', 'C:\\Some Vendor\\a.exe'],
    ['C:\\Some Vendor\\a.exe example', '[not shown]'],
    ['', ''],
  ])('a Windows task that runs %j shows %j and nothing more to know', (command, shown) => {
    expect(deviceChangeForAi(change('scheduled_task', 'Nightly sync', task('\\Vendor\\', command))))
      .toEqual(change('scheduled_task', 'Nightly sync', task('\\Vendor\\', shown)));
  });

  it.each([
    ['C:\\App\\sync.exe --mode example', 'C:\\App\\sync.exe'],
    ['C:\\Program Files\\Common Files\\Microsoft Shared\\ClickToRun\\OfficeC2RClient.exe /frequentupdate', 'C:\\Program Files\\Common Files\\Microsoft Shared\\ClickToRun\\OfficeC2RClient.exe'],
    ['%ProgramFiles%\\Windows Defender\\MpCmdRun.exe -IdleTask', '%ProgramFiles%\\Windows Defender\\MpCmdRun.exe'],
    ['C:\\ProgramData\\Microsoft\\Windows Defender\\Platform\\4.18\\MpCmdRun.exe Scan', 'C:\\ProgramData\\Microsoft\\Windows Defender\\Platform\\4.18\\MpCmdRun.exe'],
    ['C:\\Program Files\\Microsoft Office\\root\\Office16\\sdxhelper.exe /x', 'C:\\Program Files\\Microsoft Office\\root\\Office16\\sdxhelper.exe'],
    ['%windir%\\system32\\cmd.exe /c copy example', '%windir%\\system32\\cmd.exe'],
    ['powershell.exe -File C:\\x.ps1 -Mode example', 'powershell.exe'],
    ['C:\\App\\a.exe; C:\\App\\b.exe --mode example', 'C:\\App\\a.exe'],
    ['"C:\\Some Vendor\\a.exe" example', 'C:\\Some Vendor\\a.exe'],
  ])('a Windows task that runs %j shows %j and that there is more', (command, shown) => {
    expect(deviceChangeForAi(change('scheduled_task', 'Nightly sync', task('\\Vendor\\', command))))
      .toEqual(change('scheduled_task', 'Nightly sync', short(task('\\Vendor\\', shown))));
  });

  it.each([
    ['/etc/crontab:12', 'example', 'MODE=a/b/example /opt/job.sh --x example', '/opt/job.sh', 'job.sh'],
    ['user-crontab:3', 'python3', 'python3 /opt/job.py --mode example', 'python3 /opt/job.py', 'job.py'],
    ['/etc/cron.d/my backup:2', 'example', 'MODE=a/example /opt/x.sh', '/opt/x.sh', 'x.sh'],
    ['/etc/cron.d/a:b:2', 'example', 'MODE=a/example /opt/x.sh', '/opt/x.sh', 'x.sh'],
    ['/var/spool/cron/ops:4', 'example', 'MODE="b c"/example run', '[not shown]', 'cron job (/var/spool/cron/ops:4)'],
    // The first word of the shell line is not what the job runs.
    ['/etc/crontab:5', 'cd', 'cd / && run-parts --report /etc/cron.hourly', '[not shown]', 'cron job (/etc/crontab:5)'],
    ['/etc/crontab:6', 'test', 'test -x /usr/sbin/anacron || run-parts /etc/cron.daily', '[not shown]', 'cron job (/etc/crontab:6)'],
    ['/etc/crontab:7', '.', '. $HOME/.profile; /opt/x.sh', '[not shown]', 'cron job (/etc/crontab:7)'],
  ])('a cron job at %j named %j that runs %j shows %j, named %j', (path, subject, command, shown, name) => {
    const at = (value: string) => (value === shown && value !== '[not shown]' ? short : (v: Record<string, unknown>) => v)(task(path, value, { schedule: '*/5 0-6 1,15 * MON-FRI' }));
    expect(deviceChangeForAi(change('scheduled_task', subject, at(command)))).toEqual(change('scheduled_task', name, at(shown)));
  });

  it.each(['@reboot', '@daily', '0 3 * * *', '*/10 8-18 * jan,feb mon', '~ 3 * * *', '0 3 * * mon#1'])('keeps the schedule %j', (schedule) => {
    const value = task('/etc/crontab:1', '/opt/job.sh', { schedule });
    expect(deviceChangeForAi(change('scheduled_task', 'job.sh', value)).afterValue).toEqual(value);
  });

  // The agent reads any crontab line of six words as a job.
  // The agent sends a removed job without its schedule, so nothing shows that the line was a job.
  it.each([
    ['/opt/job.sh --x example', '/opt/job.sh', 'job.sh'],
    ['MODE=example python3 /opt/job.py example', 'python3 /opt/job.py', 'job.py'],
    ['example /opt/job.sh', '[not shown]', 'cron job (/etc/crontab:9)'],
    ['-De=example"', '[not shown]', 'cron job (/etc/crontab:9)'],
  ])('a removed job that ran %j shows %j, named %j', (command, shown, name) => {
    const { schedule: _schedule, ...before } = task('/etc/crontab:9', command);
    const out = deviceChangeForAi(change('scheduled_task', 'example', null, before));
    expect(out).toMatchObject({ subject: name, afterValue: null, beforeValue: { command: shown } });
    expect(out.beforeValue).not.toHaveProperty('schedule');
    expect(JSON.stringify(out)).not.toContain('example');
  });

  it('a settings line that was read as a job shows none of its words', () => {
    const out = deviceChangeForAi(change('scheduled_task', 'example-c"', task('/etc/crontab:2', '/opt/example-c"', { schedule: 'OPTS="-Da=example-a -Db=example-b -Dc -Dd -De' })));
    expect(JSON.stringify(out)).not.toContain('example');
    expect(out).toMatchObject({ subject: 'cron job (/etc/crontab:2)', afterValue: { schedule: '[not shown]', command: '[not shown]' } });
  });

  it('a systemd timer shows the unit it starts', () => {
    const value = task('backup.timer', 'backup@home.service');
    expect(deviceChangeForAi(change('scheduled_task', 'backup', value))).toEqual(change('scheduled_task', 'backup', value));
    expect(deviceChangeForAi(change('scheduled_task', 'backup', task('backup.timer', 'run example'))).afterValue).toMatchObject({ command: '[not shown]' });
  });

  it('says that the command changed when what is shown did not', () => {
    const out = deviceChangeForAi(change('scheduled_task', 'Sync', task('\\', 'C:\\a.exe --mode example-2'), task('\\', 'C:\\a.exe --mode example-1')));
    expect(out.beforeValue).toEqual(short(task('\\', 'C:\\a.exe')));
    expect(out.afterValue).toEqual({ ...short(task('\\', 'C:\\a.exe')), commandChanged: true });
    expect(deviceChangeForAi(change('scheduled_task', 'Sync', task('\\', 'C:\\b.exe x'), task('\\', 'C:\\a.exe y'))).afterValue).toEqual(short(task('\\', 'C:\\b.exe')));
    const line = (schedule: string) => task('/etc/crontab:2', 'x', { schedule });
    expect(deviceChangeForAi(change('scheduled_task', 'x', line('A="1 2 3 4 5'), line('A="1 2 3 4 6'))).afterValue).toMatchObject({ commandChanged: true });
  });
});

describe('deviceChangeForAi: startup items', () => {
  const start = (type: string, path: string) => ({ type, path, enabled: true });

  it.each([
    ['run_key', 'Updater', 'C:\\App\\up.exe', 'C:\\App\\up.exe', 'Updater'],
    ['run_key', 'Tool', 'C:\\Some Vendor\\a.exe example', '[not shown]', 'Tool'],
    ['startup_folder', 'My Tool.lnk', 'C:\\Users\\Public\\Start Up\\My Tool.lnk', 'C:\\Users\\Public\\Start Up\\My Tool.lnk', 'My Tool.lnk'],
    ['systemd', 'nginx', 'nginx.service', 'nginx.service', 'nginx'],
    // The value has the line and not the command, so a name that may be any word of it is not shown.
    ['cron', 'example', '/etc/crontab:7', '/etc/crontab:7', 'cron job (/etc/crontab:7)'],
    ['cron', 'example.sh', '/etc/cron.d/my backup:7', '/etc/cron.d/my backup:7', 'cron job (/etc/cron.d/my backup:7)'],
  ])('%s %j at %j shows %j, named %j', (type, subject, path, shown, name) => {
    expect(deviceChangeForAi(change('startup', subject, start(type, path)))).toEqual(change('startup', name, start(type, shown)));
    expect(deviceChangeForAi(change('startup', subject, null, start(type, path)))).toEqual(change('startup', name, null, start(type, shown)));
  });

  it.each(['Updater', 'C:\\App\\up.exe --mode example'])('a run key %j with arguments shows its program and that there is more', (subject) => {
    const out = deviceChangeForAi(change('startup', subject, start('run_key', 'C:\\App\\up.exe --mode example')));
    expect(out).toEqual(change('startup', subject.replace(' --mode example', ''), short(start('run_key', 'C:\\App\\up.exe'))));
  });

  it('says that the command changed when what is shown did not', () => {
    const out = deviceChangeForAi(change('startup', 'Updater', start('run_key', 'C:\\a.exe example-2'), start('run_key', 'C:\\a.exe example-1')));
    expect(out.afterValue).toEqual({ ...short(start('run_key', 'C:\\a.exe')), commandChanged: true });
  });
});

describe('deviceChangeForAi: everything else', () => {
  it.each(['software', 'service', 'network', 'user_account', 'hardware', 'os_version'])('%s is left as it is', (type) => {
    const row = { ...change(type, 'Any name', { path: 'C:\\x y', command: 'kept' }, { version: '1' }), details: ['kept'] };
    expect(deviceChangeForAi(row)).toBe(row);
  });

  it('a value of another shape is not shown for a task or a startup item', () => {
    for (const type of ['scheduled_task', 'startup']) {
      expect(deviceChangeForAi({ ...change(type, 'Sync', 'run example'), details: ['example'] })).toMatchObject({ afterValue: '[not shown]', details: '[not shown]' });
    }
  });
});
