/**
 * What makes a technician's words a standing instruction rather than a remark
 * about the action on the table. The claims below are what an over-eager
 * model could return for the message; the check reads the message, so a
 * wrong claim alone never makes a rule.
 */
import { describe, expect, it } from 'vitest';
import { mayHoldStandingInstruction, restsOnStandingWords, type ClaimedInstruction } from './instructionReach';

const FRIDAY = '2027-02-05T17:00:00Z';

function claim(quote: string, over: Partial<ClaimedInstruction> = {}): ClaimedInstruction {
  return { quote, text: quote, targets: [], subject: null, condition: null, until: null, ...over };
}
const device = (...names: string[]) => names.map((name) => ({ name, resolved: true }));
const unknown = (...names: string[]) => names.map((name) => ({ name, resolved: false }));

describe('mayHoldStandingInstruction: is the message worth a model call', () => {
  it.each([
    "don't un the script",
    "don't run the script",
    'dont run the script',
    "don't run it",
    'DON’T RUN IT',
    "no, don't do that",
    "actually don't",
    'stop',
    'Stop!',
    'please stop',
    'stop it',
    'stop the script',
    'leave it',
    'leave it alone',
    'leave that alone please',
    "don't run it yet, thanks",
    "don't touch anything",
    'do not send that email',
    "i don't want you to do that, just asking.",
    'never mind',
    "nevermind, don't run it",
    "stop, don't run that one",
    "don't run it, Sam already did it on PC-01",
    "hold on, he's on a call, don't reboot yet",
    "just look, don't run anything",
    "please don't make any changes",
  ])('no: %s', (message) => {
    expect(mayHoldStandingInstruction(message)).toBe(false);
  });

  it.each([
    'leave HL-DC-01 alone',
    "don't reboot the server until Friday",
    'never patch the lab machines',
    "don't touch the domain controller until Friday",
    'dont touch atlas',
    "don't run the script on atlas",
    'avoid HL-DC-01',
    'do not run anything on HL-DC-01',
    "don't let atlas reboot",
    "on HL-DC-01 don't run scripts",
    "atlas: don't reboot",
    "HL-DC-01 is rebuilding, don't touch it",
    'stop rebooting HL-DC-01',
    "until Friday, don't run it",
    "don't, under any circumstances, reboot it",
    "don't bring that up anymore",
    'From now on, ping me first',
    "don't reboot the DC",
    "please don't reboot those servers",
    "That's the file server, don't reboot it",
    "don't shut it down",
    "Don't run it. And never patch the lab machines.",
  ])('yes: %s', (message) => {
    expect(mayHoldStandingInstruction(message)).toBe(true);
  });
});

describe('restsOnStandingWords: may this extracted instruction be saved', () => {
  it.each<[string, string, ClaimedInstruction]>([
    ['the live case, typo repaired by the model', "don't un the script", claim("don't run the script")],
    ['the live case, quoted as typed', "don't un the script", claim("don't un the script", { subject: 'the script' })],
    ['a made-up end date does not help', "don't run the script", claim("don't run the script")],
    ['a named script is still the thing on the table', "don't run the cleanup script", claim("don't run the cleanup script", { subject: 'the cleanup script' })],
    ['a script file name is not a device', "don't run fix-winbio.ps1", claim("don't run fix-winbio.ps1", { subject: 'fix-winbio.ps1', targets: unknown('fix-winbio.ps1') })],
    ['how to do this turn', "don't use a specialist and look directly here", claim("don't use a specialist", { subject: 'a specialist' })],
    ['an unnamed device', "don't reboot the server", claim("don't reboot the server", { subject: 'the server', targets: unknown('the server') })],
    ['"the server" when a device happens to be called that', "don't reboot the server", claim("don't reboot the server", { targets: device('server') })],
    ['a pointed-at device', "don't reboot this laptop", claim("don't reboot this laptop", { subject: 'this laptop' })],
    ['the servers just listed', "don't reboot the servers", claim("don't reboot the servers", { subject: 'servers' })],
    ['devices nobody can name', "don't reboot those", claim("don't reboot those", { targets: unknown('those') })],
    ['devices only some of which are known', "don't reboot those", claim("don't reboot those", { targets: [...device('PC-01'), ...unknown('atlas')] })],
    ['a service, whatever device it runs on', "don't restart the spooler", claim("don't restart the spooler", { targets: device('PC-01') })],
    ['the script, whatever device it runs on', "don't run it", claim("don't run it", { targets: device('PC-01') })],
    ['a dropped end date on a known device', "don't reboot it tonight", claim("don't reboot it", { targets: device('PC-01') })],
    ['an open wait on the thing at hand', "don't run it until I say so", claim("don't run it until I say so", { condition: 'until I say so' })],
    ['a name in the reason, not the rule', "don't run the script, Sam already did it on PC-01", claim("don't run the script", { targets: device('PC-01') })],
    ['a name first, but the action is another thing', "PC-01 is fine, don't run it", claim("don't run it", { targets: device('PC-01') })],
    ['a name on the next line', "don't run it\nPC-01 is fine now", claim("don't run it", { targets: device('PC-01') })],
    ['a name in another request', "check PC-01 for errors, don't run any scripts", claim("don't run any scripts", { targets: device('PC-01') })],
    ['more of the same', "don't run any more scripts", claim("don't run any more scripts")],
    ['a habit described beside it', "it always does that, don't run it", claim("don't run it")],
    ['the same, quoted whole', "it always does that, don't run it", claim("it always does that, don't run it", { text: "don't run it" })],
    ['one step first', 'make sure to snapshot first', claim('make sure to snapshot first')],
    ['words the person never typed', 'never patch the lab machines', claim("don't reboot HL-DC-01", { targets: device('HL-DC-01') })],
    ['a limit the rule does not carry', "don't reboot the server while the raid rebuilds", claim("don't reboot the server", { text: "don't reboot the server" })],
    ['a bare refusal of updates', "don't install the updates", claim("don't install the updates", { subject: 'the updates' })],
  ])('no: %s', (_label, message, claimed) => {
    expect(restsOnStandingWords(message, claimed)).toBe(false);
  });

  it.each<[string, string, ClaimedInstruction]>([
    ['a named device', 'leave HL-DC-01 alone', claim('leave HL-DC-01 alone', { targets: device('HL-DC-01') })],
    ['a named device Breeze does not know', 'dont touch atlas', claim('dont touch atlas', { targets: unknown('atlas') })],
    ['a device whose name is a plain word', "don't reboot SERVER", claim("don't reboot SERVER", { targets: device('SERVER') })],
    ['an unknown name with "this week"', "don't reboot atlas this week", claim("don't reboot atlas this week", { targets: unknown('atlas') })],
    ['an end date', "don't reboot the server until Friday", claim("don't reboot the server until Friday", { until: FRIDAY })],
    ['an end date the model left in the words only', "don't reboot the server until Friday", claim("don't reboot the server until Friday")],
    ['an end date on the thing at hand', "don't run it until Friday", claim("don't run it until Friday", { until: FRIDAY })],
    ['an end date said first', "until Friday, don't reboot the server", claim("don't reboot the server", { until: FRIDAY })],
    ['an end date said after', "don't touch the server, at least until Friday", claim("don't touch the server", { until: FRIDAY })],
    ['never', 'never patch the lab machines', claim('never patch the lab machines', { subject: 'the lab machines' })],
    ['never, over devices the reply names', 'never reboot those', claim('never reboot those', { targets: device('PC-01', 'PC-02') })],
    ['always', 'always ask before restarting services on SRV-DB', claim('always ask before restarting services on SRV-DB')],
    ['from now on', 'From now on, ping me first', claim('From now on, ping me first')],
    ['from now on, before a refusal', "from now on, don't run scripts", claim("don't run scripts")],
    ['anymore', "don't bring that up anymore", claim("don't bring that up anymore")],
    ['a group', "don't patch the lab machines", claim("don't patch the lab machines", { subject: 'the lab machines' })],
    ['a role', "don't touch the domain controller", claim("don't touch the domain controller", { subject: 'the domain controller' })],
    ['a role in short', "don't reboot the DC", claim("don't reboot the DC", { subject: 'the DC' })],
    ['a role Breeze cannot look up', "don't touch the firewall", claim("don't touch the firewall", { targets: unknown('the firewall') })],
    ['known devices the reply names', "please don't reboot those servers", claim("don't reboot those servers", { targets: device('PC-01', 'PC-02') })],
    ['known devices, pointed at', "don't reboot those", claim("don't reboot those", { targets: device('PC-01', 'PC-02') })],
    ['an open wait on a known device', "don't reboot it until I say so", claim("don't reboot it until I say so", { targets: device('HL-DC-01'), condition: 'until I say so' })],
    ['while, on a known device', "don't reboot it while the backup is running", claim("don't reboot it while the backup is running", { targets: device('HL-DC-01'), condition: 'while the backup is running' })],
    ['a device described first', "That's the file server, don't reboot it", claim("don't reboot it", { targets: device('NW-FS-01') })],
    ['a kind of device', "don't patch servers", claim("don't patch servers", { subject: 'servers' })],
    ['a kind of update', "don't install BIOS updates", claim("don't install BIOS updates", { subject: 'BIOS updates' })],
    ['a customer', "don't reboot anything at acme", claim("don't reboot anything at acme", { subject: 'acme' })],
    ['while', "don't touch anything while they are closed", claim("don't touch anything while they are closed", { condition: 'while they are closed' })],
    ['asking first', "don't run scripts without asking me", claim("don't run scripts without asking me", { condition: 'without asking first' })],
    ['a script on a named device', "don't run the script on HL-DC-01", claim("don't run the script on HL-DC-01", { targets: device('HL-DC-01') })],
    ['a device named first', "HL-DC-01 is rebuilding, don't touch it", claim("don't touch it", { targets: device('HL-DC-01') })],
    ['a list under the rule', 'leave these alone:\n- HL-DC-01\n- HL-DC-02', claim('leave these alone: - HL-DC-01', { targets: device('HL-DC-01', 'HL-DC-02') })],
    ['curly quotes and spacing', 'don’t  reboot   HL-DC-01', claim("don't reboot HL-DC-01", { targets: device('HL-DC-01') })],
    ['beside a remark', "Don't run it. And never patch the lab machines.", claim('never patch the lab machines')],
    ['a remark and a rule quoted together', "don't run the script and never patch the lab machines", claim("don't run the script and never patch the lab machines", { text: 'never patch the lab machines' })],
    ['a rule without a trigger word', "no reboots on HL-DC-01, and don't run it", claim('no reboots on HL-DC-01', { targets: device('HL-DC-01') })],
  ])('yes: %s', (_label, message, claimed) => {
    expect(restsOnStandingWords(message, claimed)).toBe(true);
  });

  it('a remark and a rule quoted together: the remark is still dropped', () => {
    const message = "don't run the script and never patch the lab machines";
    expect(restsOnStandingWords(message, claim(message, { text: "don't run the script" }))).toBe(false);
  });
});
