/**
 * The second list of the policy editor: the approved titles of a blocklist, the
 * denied titles of an allowlist.
 */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../stores/auth", () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));

import PolicyForm, { type PolicyFormValues } from "./PolicyForm";

type Props = Partial<React.ComponentProps<typeof PolicyForm>>;
const SINCE = "2026-12-01T12:00:00.000Z";
const titles = (count: number) => Array.from({ length: count }, (_, i) => ({ name: `Title ${i}`, vendor: `Vendor ${i}` }));

function renderForm(defaults: Partial<PolicyFormValues>, props: Props = {}) {
  const onSubmit = vi.fn();
  const form = (more: Props = {}) => (
    <PolicyForm
      policyId="pol-1"
      canArmRemoval
      defaultValues={{ name: "Standard tools", software: [{ name: "Zoom" }], ...defaults }}
      onSubmit={onSubmit}
      {...props}
      {...more}
    />
  );
  const view = render(form());
  return { onSubmit, rerender: (more: Props) => view.rerender(form(more)) };
}
const list = (name: "approved" | "denied") => screen.queryByTestId(`policy-${name}-rules`);
const rows = (name: "approved" | "denied") => within(list(name)!).queryAllByTestId(/-row-\d+$/);
const nameOf = (name: "approved" | "denied", index: number) =>
  within(screen.getByTestId(`policy-${name}-row-${index}`)).getByPlaceholderText<HTMLInputElement>("Software name *");
const removeOf = (name: "approved" | "denied", index: number) => screen.getByTestId(`policy-${name}-remove-${index}`);
const setMode = (mode: string) => fireEvent.change(screen.getByLabelText("Mode"), { target: { value: mode } });
const submit = () => fireEvent.click(screen.getByText("Save Policy", { selector: 'button[type="submit"]' }));

describe("PolicyForm: approved and denied titles", () => {
  beforeEach(() => vi.clearAllMocks());

  it('a blocklist shows "Approved", an allowlist "Denied", an audit policy neither', () => {
    renderForm({ mode: "blocklist" });
    expect(within(list("approved")!).getByRole("heading")).toHaveTextContent("Approved titles");
    expect(list("denied")).toBeNull();
    setMode("allowlist");
    expect(within(list("denied")!).getByRole("heading")).toHaveTextContent("Denied titles");
    expect(list("approved")).toBeNull();
    setMode("audit");
    expect(list("approved")).toBeNull();
    expect(list("denied")).toBeNull();
  });

  it.each([["blocklist", "approved"], ["allowlist", "denied"]] as const)(
    "rows can be added, changed and taken out: %s",
    async (mode, name) => {
      const { onSubmit } = renderForm({ mode, [name]: [{ name: "Slack" }, { name: "Notion" }] });
      fireEvent.click(screen.getByTestId(`policy-${name}-add`));
      expect(nameOf(name, 2)).toHaveFocus();
      fireEvent.change(nameOf(name, 2), { target: { value: "Figma" } });
      fireEvent.change(nameOf(name, 0), { target: { value: "Slack *" } });
      fireEvent.click(removeOf(name, 1));
      submit();
      await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
      expect(onSubmit.mock.calls[0]![0][name].map((rule: { name: string }) => rule.name)).toEqual(["Slack *", "Figma"]);
    },
  );

  it("a removed row gives the focus to the next one, the last to the one before, the only one to Add", () => {
    renderForm({ mode: "allowlist", denied: titles(3) });
    fireEvent.click(removeOf("denied", 1));
    expect(nameOf("denied", 1)).toHaveValue("Title 2");
    expect(removeOf("denied", 1)).toHaveFocus();
    fireEvent.click(removeOf("denied", 1));
    expect(removeOf("denied", 0)).toHaveFocus();
    fireEvent.click(removeOf("denied", 0));
    expect(screen.getByTestId("policy-denied-add")).toHaveFocus();
    expect(list("denied")).toHaveTextContent("No denied titles yet.");
  });

  it("a removed software rule gives the focus to the next one", () => {
    renderForm({ mode: "blocklist", software: [{ name: "A" }, { name: "B" }, { name: "C" }] });
    fireEvent.click(screen.getAllByTitle("Remove rule")[0]!);
    expect(screen.getAllByTitle("Remove rule")[0]).toHaveFocus();
    fireEvent.click(screen.getAllByTitle("Remove rule")[1]!);
    // The one that is left cannot be taken out, so its name has the focus.
    expect(screen.getAllByPlaceholderText("Software name *")[0]).toHaveFocus();
  });

  it("a row without a name says so at the row, gets the focus, and nothing is sent", async () => {
    const { onSubmit } = renderForm({ mode: "blocklist", approved: titles(1) });
    fireEvent.click(screen.getByTestId("policy-approved-add"));
    fireEvent.change(nameOf("approved", 1), { target: { value: "  " } });
    submit();
    const row = screen.getByTestId("policy-approved-row-1");
    expect(await within(row).findByText("Enter a software name.")).toBeInTheDocument();
    await waitFor(() => expect(nameOf("approved", 1)).toHaveFocus());
    expect(nameOf("approved", 1)).toHaveAttribute("aria-invalid", "true");
    expect(nameOf("approved", 1)).toHaveAccessibleDescription("Enter a software name.");
    expect(onSubmit).not.toHaveBeenCalled();
  });

  describe('"Uninstall when found"', () => {
    const option = (index = 0) => screen.queryByTestId(`policy-denied-auto-remove-${index}`);

    it("is offered on a denial, and not on an approval or an allow rule", () => {
      renderForm({ mode: "allowlist", denied: [{ name: "Torrent*" }] });
      expect(option()).toBeEnabled();
      expect(screen.queryByTestId("policy-rule-auto-remove-0")).toBeNull();
      expect(within(list("denied")!).queryByText("Permitted, not required")).toBeNull();
      setMode("blocklist");
      fireEvent.click(screen.getByTestId("policy-approved-add"));
      expect(within(list("approved")!).queryByText("Uninstall when found")).toBeNull();
    });

    it("needs the permission to be turned on, not to be turned off", () => {
      renderForm({ mode: "allowlist", denied: [{ name: "Torrent*" }, { name: "Games *", autoRemove: true }] }, { canArmRemoval: false });
      expect(option(0)).toBeDisabled();
      expect(option(0)).toHaveAccessibleDescription(/devices\.execute/);
      expect(option(1)).toBeEnabled();
      fireEvent.click(option(1)!);
      expect(option(1)).toBeDisabled();
    });
  });

  it("a first denial makes Auto-uninstall on an open allowlist need the permission", () => {
    renderForm({ mode: "allowlist", allowUnknown: true, enforceMode: true }, { canArmRemoval: false });
    expect(screen.getByTestId("policy-auto-uninstall")).toBeEnabled();
    fireEvent.click(screen.getByTestId("policy-denied-add"));
    expect(screen.getByTestId("policy-auto-uninstall")).toBeDisabled();
    expect(screen.getByTestId("policy-auto-uninstall-reason")).toHaveTextContent("devices.execute");
  });

  it('a strict list says that every unnamed title is a violation, and points to "Allow unknown software"', () => {
    renderForm({ mode: "allowlist" });
    const unknown = screen.getByLabelText(/Allow unknown software/);
    expect(screen.getByTestId("policy-strict-note")).toHaveTextContent(/every application that no rule names is a violation.*"Allow unknown software"/i);
    expect(unknown).toHaveAccessibleDescription(/is a violation/);
    fireEvent.click(unknown);
    expect(screen.queryByTestId("policy-strict-note")).toBeNull();
    fireEvent.click(unknown);
    setMode("blocklist");
    expect(screen.queryByTestId("policy-strict-note")).toBeNull();
  });

  describe("Denied since", () => {
    const stored = { name: "Torrent*", since: SINCE };
    it("shows the stored start of a denial, and not for a rule that now matches something else", () => {
      renderForm({ mode: "allowlist", denied: [{ name: "Torrent*", stored }, { name: "New" }] });
      const row = screen.getByTestId("policy-denied-row-0");
      expect(row).toHaveTextContent(/Denied since .*2026/);
      expect(screen.getByTestId("policy-denied-row-1")).not.toHaveTextContent("Denied since");
      fireEvent.change(within(row).getByPlaceholderText("Reason"), { target: { value: "Why" } });
      expect(row).toHaveTextContent("Denied since");
      fireEvent.change(nameOf("denied", 0), { target: { value: "Torrent" } });
      expect(row).not.toHaveTextContent("Denied since");
    });

    it("stays when only the letter case or the spaces around change, as the server keeps the entry", () => {
      renderForm({ mode: "allowlist", denied: [{ name: "Zoom", vendor: "Acme", stored: { name: "Zoom", vendor: "Acme", since: SINCE } }] });
      fireEvent.change(nameOf("denied", 0), { target: { value: " ZOOM " } });
      fireEvent.change(within(screen.getByTestId("policy-denied-row-0")).getByPlaceholderText("Vendor"), { target: { value: "ACME" } });
      expect(list("denied")).toHaveTextContent("Denied since");
      fireEvent.change(nameOf("denied", 0), { target: { value: "ZOOMS" } });
      expect(list("denied")).not.toHaveTextContent("Denied since");
    });

    it("shows it on a blocklist's own rules, and no more under another mode", () => {
      renderForm({ mode: "blocklist", software: [{ name: "Torrent*", stored }] });
      expect(screen.getByText(/^Denied since/)).toBeInTheDocument();
      setMode("audit");
      expect(screen.queryByText(/^Denied since/)).toBeNull();
    });
  });

  describe("a long list", () => {
    it("draws one page, finds a row, and sends all 300 in their order", async () => {
      const { onSubmit } = renderForm({ mode: "blocklist", approved: titles(300) });
      expect(rows("approved")).toHaveLength(25);
      fireEvent.change(screen.getByTestId("policy-approved-search"), { target: { value: "vendor 287" } });
      expect(rows("approved")).toHaveLength(1);
      // The row stays while its name changes, also when it matches no more.
      fireEvent.change(nameOf("approved", 287), { target: { value: "Changed" } });
      fireEvent.change(within(screen.getByTestId("policy-approved-row-287")).getByPlaceholderText("Vendor"), { target: { value: "" } });
      expect(rows("approved")).toHaveLength(1);
      fireEvent.change(screen.getByTestId("policy-approved-search"), { target: { value: "" } });
      fireEvent.click(screen.getByTestId("policy-approved-pager-last"));
      expect(nameOf("approved", 299)).toBeInTheDocument();
      submit();
      await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
      const sent = onSubmit.mock.calls[0]![0].approved as Array<{ name: string }>;
      expect(sent).toHaveLength(300);
      expect(sent.map((rule) => rule.name)).toEqual(titles(300).map((rule, i) => (i === 287 ? "Changed" : rule.name)));
    });

    it("a new row is drawn and gets the focus, also during a search", () => {
      renderForm({ mode: "blocklist", approved: titles(60) });
      fireEvent.change(screen.getByTestId("policy-approved-search"), { target: { value: "Title 5" } });
      fireEvent.click(screen.getByTestId("policy-approved-add"));
      expect(screen.getByTestId("policy-approved-search")).toHaveValue("");
      expect(nameOf("approved", 60)).toHaveFocus();
    });

    it("a search without a match says so, and Enter in the box saves nothing", async () => {
      const { onSubmit } = renderForm({ mode: "blocklist", approved: titles(30) });
      const box = screen.getByTestId("policy-approved-search");
      fireEvent.change(box, { target: { value: "nothing like it" } });
      expect(list("approved")).toHaveTextContent("No title matches this search.");
      // false: the default action, which would send the form, was prevented.
      expect(fireEvent.keyDown(box, { key: "Enter" })).toBe(false);
      expect(onSubmit).not.toHaveBeenCalled();
    });

    it("an invalid row on another page is brought into view", async () => {
      const denied = titles(60);
      denied[40]!.name = "";
      renderForm({ mode: "allowlist", denied });
      submit();
      await waitFor(() => expect(nameOf("denied", 40)).toHaveFocus());
    });

    it("can be read and searched where the form only shows the policy", () => {
      renderForm({ mode: "blocklist", approved: titles(60) }, { readOnly: true });
      expect(screen.getByTestId("policy-approved-search")).toBeEnabled();
      expect(screen.getByTestId("policy-approved-pager-next")).toBeEnabled();
      expect(nameOf("approved", 0)).toBeDisabled();
      expect(screen.queryByTestId("policy-approved-add")).toBeNull();
      expect(screen.queryByTestId("policy-approved-remove-0")).toBeNull();
      fireEvent.click(screen.getByTestId("policy-approved-pager-next"));
      expect(nameOf("approved", 25)).toHaveValue("Title 25");
      fireEvent.change(screen.getByTestId("policy-approved-search"), { target: { value: "title 59" } });
      expect(rows("approved")).toHaveLength(1);
      expect(nameOf("approved", 59)).toHaveValue("Title 59");
    });
  });

  describe("a refusal of the server", () => {
    it("stands at its row and gives it the focus; what was typed stays", async () => {
      const { rerender } = renderForm({ mode: "allowlist", denied: titles(60) });
      fireEvent.change(screen.getByLabelText("Policy Name"), { target: { value: "Typed" } });
      act(() => rerender({ ruleRefusal: { list: "denied", index: 40, message: "Requires it." } }));
      await waitFor(() => expect(nameOf("denied", 40)).toHaveFocus());
      const row = screen.getByTestId("policy-denied-row-40");
      expect(row).toHaveTextContent("Requires it.");
      expect(screen.getByLabelText("Policy Name")).toHaveValue("Typed");
      // Any change of the row answers it.
      fireEvent.change(within(row).getByPlaceholderText("Vendor"), { target: { value: "Other" } });
      await waitFor(() => expect(row).not.toHaveTextContent("Requires it."));
    });

    it("moves with its row when an earlier one is taken out", async () => {
      const { rerender } = renderForm({ mode: "allowlist", denied: titles(3) });
      act(() => rerender({ ruleRefusal: { list: "denied", index: 2, message: "Requires it." } }));
      await waitFor(() => expect(nameOf("denied", 2)).toHaveFocus());
      fireEvent.click(removeOf("denied", 0));
      expect(screen.getByTestId("policy-denied-row-1")).toHaveTextContent("Requires it.");
      expect(nameOf("denied", 1)).toHaveValue("Title 2");
      expect(screen.getByTestId("policy-denied-row-0")).not.toHaveTextContent("Requires it.");
    });

    it("does not take the focus again when the mode is changed later", async () => {
      const { rerender } = renderForm({ mode: "allowlist", denied: titles(3) });
      act(() => rerender({ ruleRefusal: { list: "denied", index: 1, message: "Requires it." } }));
      await waitFor(() => expect(nameOf("denied", 1)).toHaveFocus());
      screen.getByLabelText("Mode").focus();
      setMode("blocklist");
      setMode("allowlist");
      await act(async () => {});
      expect(screen.getByLabelText("Mode")).toHaveFocus();
    });
  });

  describe("another mode", () => {
    it("says what cannot be kept, asks before it is left out, and the earlier mode brings it back", async () => {
      const { onSubmit } = renderForm({ mode: "blocklist", approved: titles(2) });
      for (const name of ["Blocklist", "Allowlist", "Audit Only"]) expect(screen.getByRole("option", { name })).toBeEnabled();
      setMode("audit");
      expect(screen.getByTestId("policy-mode-drops-note")).toHaveTextContent("2 approved titles cannot be kept in this mode. Saving leaves them out.");
      submit();
      const dialog = await screen.findByTestId("policy-mode-drops-dialog");
      expect(dialog).toHaveTextContent("2 approved titles cannot be kept in this mode.");
      expect(onSubmit).not.toHaveBeenCalled();
      fireEvent.click(screen.getAllByText("Cancel", { selector: "button" }).at(-1)!);
      await waitFor(() => expect(screen.queryByTestId("policy-mode-drops-dialog")).toBeNull());
      expect(onSubmit).not.toHaveBeenCalled();

      setMode("blocklist");
      expect(rows("approved")).toHaveLength(2);
      expect(screen.queryByTestId("policy-mode-drops-note")).toBeNull();

      setMode("allowlist");
      submit();
      fireEvent.click(await screen.findByTestId("policy-mode-drops-confirm"));
      await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
      expect(onSubmit.mock.calls[0]![0].mode).toBe("allowlist");
    });

    it("titles typed under another mode are not said to stay once the stored mode is back", async () => {
      const { onSubmit } = renderForm({ mode: "blocklist" });
      setMode("allowlist");
      fireEvent.click(screen.getByTestId("policy-denied-add"));
      fireEvent.change(nameOf("denied", 0), { target: { value: "Torrent" } });
      setMode("blocklist");
      expect(screen.queryByTestId("policy-denied-rules-note")).toBeNull();
      expect(screen.getByTestId("policy-mode-drops-note")).toHaveTextContent("1 denied title cannot be kept in this mode.");
      submit();
      fireEvent.click(await screen.findByTestId("policy-mode-drops-confirm"));
      await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    });

    it("a stored title that was changed under another mode is asked about, though the number is the same", async () => {
      const { onSubmit } = renderForm({ mode: "blocklist", denied: [{ name: "A" }] });
      setMode("allowlist");
      fireEvent.change(nameOf("denied", 0), { target: { value: "B" } });
      setMode("blocklist");
      expect(screen.getByTestId("policy-mode-drops-note")).toHaveTextContent("1 denied title cannot be kept in this mode.");
      submit();
      expect(await screen.findByTestId("policy-mode-drops-dialog")).toBeInTheDocument();
      expect(onSubmit).not.toHaveBeenCalled();
    });

    it("a stored title that was only looked at under another mode is not asked about", async () => {
      const { onSubmit } = renderForm({ mode: "blocklist", denied: [{ name: "A", stored: { name: "A", since: SINCE } }, { name: "C" }] });
      setMode("allowlist");
      setMode("blocklist");
      expect(screen.queryByTestId("policy-mode-drops-note")).toBeNull();
      submit();
      await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    });

    it("titles typed under another mode do not stand in for the software rule", async () => {
      const { onSubmit } = renderForm({ mode: "blocklist", software: [], approved: titles(1) });
      setMode("allowlist");
      fireEvent.click(screen.getByTestId("policy-denied-add"));
      fireEvent.change(nameOf("denied", 0), { target: { value: "Torrent" } });
      setMode("blocklist");
      fireEvent.click(removeOf("approved", 0));
      submit();
      expect(await screen.findByText("At least one software rule is required")).toBeInTheDocument();
      expect(onSubmit).not.toHaveBeenCalled();
    });

    it('the earlier mode brings "Permitted, not required" back too', async () => {
      const { onSubmit } = renderForm({ mode: "allowlist", software: [{ name: "Zoom", permittedOnly: true }], denied: titles(1) });
      setMode("audit");
      expect(screen.getByTestId("policy-permitted-cleared-note")).toBeInTheDocument();
      setMode("allowlist");
      expect(screen.queryByTestId("policy-permitted-cleared-note")).toBeNull();
      expect(screen.getByTestId("policy-rule-permitted-0")).toBeChecked();
      submit();
      await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
      expect(onSubmit.mock.calls[0]![0].software[0].permittedOnly).toBe(true);
    });

    it("an unfinished row of the list that is left does not stop the save", async () => {
      const { onSubmit } = renderForm({ mode: "blocklist" });
      fireEvent.click(screen.getByTestId("policy-approved-add"));
      setMode("audit");
      submit();
      await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    });
  });

  describe("the rule that a policy needs", () => {
    it.each([["blocklist", "approved"], ["allowlist", "denied"]] as const)(
      "a policy with only approvals or only denials can be saved: %s",
      async (mode, name) => {
        const { onSubmit } = renderForm({ mode, software: [], [name]: titles(1) });
        submit();
        await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
      },
    );

    it("the last one of both lists cannot be saved away", async () => {
      const { onSubmit } = renderForm({ mode: "blocklist", software: [], approved: titles(1) });
      fireEvent.click(removeOf("approved", 0));
      submit();
      expect(await screen.findByText("At least one software rule is required")).toBeInTheDocument();
      expect(onSubmit).not.toHaveBeenCalled();
    });

    it("approvals do not count under a mode that cannot hold them", async () => {
      const { onSubmit } = renderForm({ mode: "blocklist", software: [], approved: titles(1) });
      setMode("audit");
      submit();
      expect(await screen.findByText("At least one software rule is required")).toBeInTheDocument();
      expect(onSubmit).not.toHaveBeenCalled();
    });
  });

  it("a policy without such titles offers every mode and has no note", () => {
    renderForm({ mode: "blocklist" });
    for (const name of ["Blocklist", "Allowlist", "Audit Only"]) expect(screen.getByRole("option", { name })).toBeEnabled();
    for (const note of ["policy-approved-rules-note", "policy-denied-rules-note", "policy-mode-drops-note"])
      expect(screen.queryByTestId(note)).toBeNull();
  });

  it("a list that an older server left under another mode is named, and not edited", async () => {
    const { onSubmit } = renderForm({ mode: "blocklist", software: [], approved: [], denied: titles(1) });
    expect(screen.getByTestId("policy-denied-rules-note")).toHaveTextContent(
      /^This policy also has 1 denied title\. It stays as it is when you save\.$/,
    );
    submit();
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
  });
});
