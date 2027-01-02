import type { Locator, Page } from '@playwright/test';

export interface ChosenOrganization {
  id: string;
  /** As the field shows it: the city of one that shares its name stands behind it in brackets. */
  name: string;
}

/** How long the list of organizations may take. */
const LIST_TIMEOUT = 20_000;

/**
 * The organizations on offer in an `OrgChoice`: the options of the browser's own `<select>` up to ten, and
 * from the eleventh on the entries of a list that is opened here. The one becomes the other when the list
 * arrives late, so this waits for it. An entry without an id ("All organizations") is none,
 * nor is the MSP, whose value is no id ("__msp__").
 */
async function offered(page: Page, testId: string): Promise<{ long: boolean; options: Locator }> {
  const own = page.locator(`select[data-testid="${testId}"]:not([aria-busy="true"]) option:not([value=""], [value^="__"])`);
  const trigger = page.getByTestId(`${testId}-trigger`);
  await own.or(trigger).first().waitFor({ state: 'attached', timeout: LIST_TIMEOUT });
  if ((await trigger.count()) === 0) return { long: false, options: own };
  await trigger.click();
  const options = page.locator(`[data-testid^="${testId}-option-"]:not([data-testid="${testId}-option-"], [data-testid^="${testId}-option-__"])`);
  await options.first().waitFor();
  return { long: true, options };
}

const read = (option: Locator, testId: string): Promise<ChosenOrganization> =>
  option.evaluate((el, prefix) => ({
    id: el instanceof HTMLOptionElement ? el.value : el.getAttribute('data-testid')!.slice(prefix.length),
    name: (el.textContent ?? '').trim(),
  }), `${testId}-option-`);

/** Reads the first organization on offer and leaves the field as it is. */
export async function firstOrganization(page: Page, testId: string): Promise<ChosenOrganization> {
  const { long, options } = await offered(page, testId);
  const found = await read(options.first(), testId);
  if (long) await page.getByTestId(`${testId}-search`).press('Escape');
  return found;
}

/**
 * Chooses an organization in the field with this test id, in either form, and returns it. Without `wanted` it
 * is the first one. The long list shows 50 at a time: a `name` is typed into its search,
 * which looks for each word and knows no brackets.
 */
export async function chooseOrganization(page: Page, testId: string, wanted?: { id: string; name?: string }): Promise<ChosenOrganization> {
  const { long, options } = await offered(page, testId);
  if (long && wanted?.name) await page.getByTestId(`${testId}-search`).fill(wanted.name.replace(/[()]/g, ' '));
  const option = !wanted ? options.first()
    : long ? page.getByTestId(`${testId}-option-${wanted.id}`)
      : page.locator(`select[data-testid="${testId}"] option[value="${wanted.id}"]`);
  const found = await read(option, testId);
  if (long) await option.click();
  else await page.getByTestId(testId).selectOption(found.id);
  return found;
}
