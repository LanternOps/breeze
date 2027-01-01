/**
 * The policy editor names the approved or denied titles that a policy holds
 * beside its rules. It does not edit them, and the server refuses a change of
 * mode while a policy has them, so the form does not offer one.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n, loadLocale } from "@/lib/i18n";

vi.mock("../../stores/auth", () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));

import PolicyForm, { type PolicyFormValues } from "./PolicyForm";

const APPROVED = "policy-approved-rules-note";
const DENIED = "policy-denied-rules-note";
const FIXED = "policy-mode-fixed-note";
const titles = (count: number) => Array.from({ length: count }, (_, i) => ({ name: `Title ${i}` }));

function renderForm(
  mode: PolicyFormValues["mode"],
  keptRules: { approved?: unknown[]; denied?: unknown[] } | undefined,
  software: Array<{ name: string }> = [{ name: "Zoom" }],
) {
  const onSubmit = vi.fn();
  render(
    <PolicyForm
      policyId="pol-1"
      keptRules={keptRules}
      defaultValues={{ name: "Standard tools", mode, software }}
      onSubmit={onSubmit}
    />,
  );
  return onSubmit;
}
const option = (name: string) => screen.getByRole("option", { name }) as HTMLOptionElement;
const submit = () => fireEvent.click(screen.getByText("Save Policy", { selector: 'button[type="submit"]' }));

describe("PolicyForm: approved and denied titles that it does not edit", () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    ["blocklist" as const, { approved: titles(2) }],
    ["allowlist" as const, { denied: titles(1) }],
  ])("a policy with only approvals or only denials can be saved: %s", async (mode, kept) => {
    const onSubmit = renderForm(mode, kept, []);
    submit();
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]![0].software).toEqual([]);
  });

  it("its last software rule can be taken out", async () => {
    const onSubmit = renderForm("blocklist", { approved: titles(1) });
    expect(screen.getByTitle("Remove rule")).toBeEnabled();
    fireEvent.click(screen.getByTitle("Remove rule"));
    submit();
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
  });

  it.each([[undefined], [{}], [{ approved: [], denied: [] }]])(
    "without any (%j) a software rule is needed, no line shows and every mode is offered",
    async (kept) => {
      const onSubmit = renderForm("blocklist", kept, []);
      submit();
      expect(await screen.findByText("At least one software rule is required")).toBeInTheDocument();
      expect(onSubmit).not.toHaveBeenCalled();
      for (const id of [APPROVED, DENIED, FIXED]) expect(screen.queryByTestId(id)).not.toBeInTheDocument();
      for (const name of ["Blocklist", "Allowlist", "Audit Only"]) expect(option(name)).toBeEnabled();
    },
  );

  it("the form names the numbers of both", () => {
    // Both at once only after an older server changed the mode of a policy.
    renderForm("blocklist", { approved: titles(3), denied: titles(1) });
    expect(screen.getByTestId(APPROVED)).toHaveTextContent(
      /^This policy also has 3 approved titles\. They stay as they are when you save\.$/,
    );
    expect(screen.getByTestId(DENIED)).toHaveTextContent(
      /^This policy also has 1 denied title\. It stays as it is when you save\.$/,
    );
  });

  it.each([
    ["blocklist" as const, { approved: titles(1) }, "Blocklist", ["Allowlist", "Audit Only"]],
    ["allowlist" as const, { denied: titles(1) }, "Allowlist", ["Blocklist", "Audit Only"]],
  ])("a change of mode with an array explains why it is not possible here: %s", (mode, kept, own, others) => {
    renderForm(mode, kept);
    expect(option(own)).toBeEnabled();
    for (const name of others) expect(option(name)).toBeDisabled();
    expect(screen.getByTestId(FIXED)).toHaveTextContent(
      /^This policy has approved or denied titles, so its mode cannot be changed here\. For another mode, create a new policy\.$/,
    );
    expect(screen.getByLabelText("Mode")).toHaveAccessibleDescription(/mode cannot be changed here/);
  });

  describe("Auto-uninstall on an allowlist that allows unknown software, without devices.execute", () => {
    const renderOpen = (keptRules: { denied?: unknown[] }, canArmRemoval = false) =>
      render(
        <PolicyForm
          policyId="pol-1"
          canArmRemoval={canArmRemoval}
          keptRules={keptRules}
          defaultValues={{ mode: "allowlist", allowUnknown: true, enforceMode: true, software: [{ name: "Zoom" }] }}
        />,
      );
    const autoUninstall = () => screen.getByTestId("policy-auto-uninstall");
    const reason = () => screen.queryByTestId("policy-auto-uninstall-reason");

    it("needs the permission with a denied title, which is uninstalled there too", () => {
      renderOpen({ denied: titles(1) });
      expect(autoUninstall()).toBeDisabled();
      expect(reason()).toHaveTextContent("devices.execute");
    });

    it("is offered without denied titles, and to a person with the permission", () => {
      const { unmount } = renderOpen({ denied: [] });
      expect(autoUninstall()).toBeEnabled();
      expect(reason()).not.toBeInTheDocument();
      unmount();
      renderOpen({ denied: titles(1) }, true);
      expect(autoUninstall()).toBeEnabled();
    });
  });
});

describe("PolicyForm: what is missing, in another language", () => {
  beforeEach(async () => {
    await loadLocale("de-DE");
    await i18n.changeLanguage("de-DE");
  });
  afterEach(async () => { await i18n.changeLanguage("en"); });

  it("asks for a name and a rule", async () => {
    render(<PolicyForm submitLabel="OK" defaultValues={{ name: "", mode: "blocklist", software: [] }} onSubmit={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    expect(await screen.findByText("Der Name der Richtlinie ist erforderlich")).toBeInTheDocument();
    expect(screen.getByText("Mindestens eine Softwareregel ist erforderlich")).toBeInTheDocument();
  });
});
