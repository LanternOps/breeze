import { BasePage } from './BasePage';

/** Alerts list and its filter bar. */
export class AlertsPage extends BasePage {
  subtitle = () => this.page.getByTestId('alerts-subtitle');
  /** Its `data-total` is how many alerts match. Drawn once the rows are those of the filter. */
  count = () => this.page.getByTestId('alert-list-count');
  row = (alertId: string) => this.page.getByTestId(`alert-row-${alertId}`);
  filterChip = (field: string) => this.page.getByTestId(`alert-filter-chip-${field}`);
  groupsButton = () => this.page.getByTestId('device-group-menu-button');
  applyGroup = (groupId: string) => this.page.getByTestId(`device-group-menu-apply-${groupId}`);
}
