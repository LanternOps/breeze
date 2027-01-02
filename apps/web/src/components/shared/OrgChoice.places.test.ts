import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Where people choose an organization every day: 200 of them in a `<select>` have no search.
 * A settings page that moves onto `OrgChoice` adds itself here.
 */
const PLACES = [
  'shared/NewRecordOrgField.tsx',
  'contracts/ContractEditor.tsx',
  'scripts/ScriptForm.tsx',
  'scripts/ScriptTarget.tsx',
  'configurationPolicies/ConfigPolicyList.tsx',
  'software/deploymentWizard/OrganizationStep.tsx',
  'agreements/SendAgreementDialog.tsx',
  'agreements/RecordSignedAgreementDialog.tsx',
  'agreements/TemplatesPage.tsx',
  'billing/BillablesExportCard.tsx',
  'peripherals/PeripheralPolicyForm.tsx',
  'remote/QuickSupportPage.tsx',
  'dnsSecurity/AddDnsIntegrationModal.tsx',
  'devices/time/FleetTimeSyncReport.tsx',
  'tickets/CreateTicketPage.tsx',
  'configurationPolicies/page/CopyPolicyDialog.tsx',
  'configurationPolicies/page/PolicyCreateHeader.tsx',
  'flows/FlowRunDialog.tsx',
  'devices/DeviceGroupFormDialog.tsx',
  'devices/ManualAssetModal.tsx',
  'security/edr/EdrFilterBar.tsx',
];

describe('an organization is chosen with OrgChoice', () => {
  it.each(PLACES)('%s', (file) => {
    const source = readFileSync(resolve(__dirname, '..', file), 'utf8');
    const part = source.match(/<OrgChoice[\s\S]*?\n\s*\/>/)?.[0];
    expect(part).toBeDefined();
    // It would take the place of the row that holds the name and the arrow.
    expect(part, 'a display class on the field').not.toMatch(/\bclassName="(?:[^"]* )?(?:block|flex|inline|grid)[ "]/);
    expect(source, 'organizations drawn as <option>').not.toMatch(/(?:orgs|organizations|orgOptions)\.map\(\s*\(?\w+\)?\s*=>\s*\(?\s*<option/i);
  });
});
