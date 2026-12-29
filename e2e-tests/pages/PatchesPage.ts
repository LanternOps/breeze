import { BasePage } from './BasePage';

/** Patches → Compliance tab. */
export class PatchesPage extends BasePage {
  complianceTab = () => this.page.getByTestId('patch-tab-compliance');
  // The compliance tab is the shared device list (testId `patch-compliance-list`, #13852 W3a4).
  compliancePager = () => this.page.getByTestId('patch-compliance-list-pager-range');
  complianceRow = (deviceId: string) => this.page.getByTestId(`patch-compliance-list-table-row-agent:${deviceId}`);

  /** Third integer of "{from}–{to} of {total}" (en dash). */
  async pagerTotal(): Promise<number> {
    const text = (await this.compliancePager().textContent()) ?? '';
    const m = /(\d[\d,]*)\s*–\s*(\d[\d,]*)\s+of\s+(\d[\d,]*)/.exec(text);
    if (!m) throw new Error(`patch-compliance-list-pager-range text not parseable: "${text}"`);
    return parseInt(m[3]!.replace(/,/g, ''), 10);
  }
}
