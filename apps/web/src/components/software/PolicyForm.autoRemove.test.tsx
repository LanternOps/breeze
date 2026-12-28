import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../stores/auth", () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));

import PolicyForm from "./PolicyForm";

const rule = (extra: Record<string, unknown> = {}) => ({
  name: "Zoom",
  vendor: "",
  minVersion: "",
  maxVersion: "",
  reason: "",
  catalogId: "",
  ...extra,
});

function fillName() {
  fireEvent.change(
    screen.getByPlaceholderText("e.g. Block Unauthorized Software"),
    { target: { value: "Apps" } },
  );
}

describe("PolicyForm Uninstall when found (autoRemove)", () => {
  it("an Uninstall when found toggle on each blocklist rule", () => {
    render(
      <PolicyForm
        canArmRemoval
        defaultValues={{
          mode: "blocklist",
          software: [rule(), rule({ name: "Slack" })],
        }}
      />,
    );
    expect(screen.getByTestId("policy-rule-auto-remove-0")).toBeInTheDocument();
    expect(screen.getByTestId("policy-rule-auto-remove-1")).toBeInTheDocument();
    expect(screen.getAllByText("Uninstall when found")).toHaveLength(2);
  });

  it("absent on allowlist and audit rules", () => {
    const { unmount } = render(
      <PolicyForm
        canArmRemoval
        defaultValues={{ mode: "allowlist", software: [rule()] }}
      />,
    );
    expect(
      screen.queryByTestId("policy-rule-auto-remove-0"),
    ).not.toBeInTheDocument();
    unmount();
    render(
      <PolicyForm
        canArmRemoval
        defaultValues={{ mode: "audit", software: [rule()] }}
      />,
    );
    expect(
      screen.queryByTestId("policy-rule-auto-remove-0"),
    ).not.toBeInTheDocument();
  });

  it("round-trips autoRemove on save", async () => {
    const onSubmit = vi.fn();
    render(
      <PolicyForm
        canArmRemoval
        onSubmit={onSubmit}
        defaultValues={{
          mode: "blocklist",
          software: [rule({ autoRemove: true })],
        }}
      />,
    );
    fillName();
    expect(screen.getByTestId("policy-rule-auto-remove-0")).toBeChecked();
    fireEvent.click(screen.getByText("Save Policy"));
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit.mock.calls[0][0].software[0].autoRemove).toBe(true);

    fireEvent.click(screen.getByTestId("policy-rule-auto-remove-0"));
    fireEvent.click(screen.getByText("Save Policy"));
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2));
    expect(onSubmit.mock.calls[1][0].software[0].autoRemove).toBeFalsy();
  });

  it("disabled with a visible reason without devices.execute", () => {
    render(
      <PolicyForm
        canArmRemoval={false}
        defaultValues={{ mode: "blocklist", software: [rule()] }}
      />,
    );
    expect(screen.getByTestId("policy-rule-auto-remove-0")).toBeDisabled();
    expect(
      screen.getByTestId("policy-rule-auto-remove-reason-0"),
    ).toHaveTextContent("devices.execute");
  });

  it("a person without execute can turn an existing flag off", () => {
    render(
      <PolicyForm
        canArmRemoval={false}
        defaultValues={{
          mode: "blocklist",
          software: [rule({ autoRemove: true })],
        }}
      />,
    );
    expect(screen.getByTestId("policy-rule-auto-remove-0")).toBeEnabled();
    // Editing an armed rule's match fields re-arms it on the server, so the
    // reason shows here too.
    expect(
      screen.getByTestId("policy-rule-auto-remove-reason-0"),
    ).toHaveTextContent("devices.execute");
  });

  it("enabled with devices.execute", () => {
    render(
      <PolicyForm
        canArmRemoval
        defaultValues={{ mode: "blocklist", software: [rule()] }}
      />,
    );
    expect(screen.getByTestId("policy-rule-auto-remove-0")).toBeEnabled();
    expect(
      screen.queryByTestId("policy-rule-auto-remove-reason-0"),
    ).not.toBeInTheDocument();
  });
});

describe("PolicyForm Auto-uninstall for the whole list", () => {
  const renderForm = (
    canArmRemoval: boolean,
    defaults: Record<string, unknown> = {},
  ) =>
    render(
      <PolicyForm
        canArmRemoval={canArmRemoval}
        defaultValues={{
          mode: "blocklist",
          enforceMode: true,
          software: [rule()],
          ...defaults,
        }}
      />,
    );
  const option = () => screen.getByTestId("policy-auto-uninstall");
  const reason = () => screen.queryByTestId("policy-auto-uninstall-reason");

  it("disabled with a visible reason without devices.execute", () => {
    renderForm(false);
    expect(option()).toBeDisabled();
    expect(option()).toHaveAttribute(
      "aria-describedby",
      "policy-auto-uninstall-reason",
    );
    expect(reason()).toHaveTextContent("devices.execute");
  });

  it("a person without execute can turn the stored option off, not on again", () => {
    renderForm(false, { autoUninstall: true });
    expect(option()).toBeEnabled();
    expect(option()).toBeChecked();
    // Adding a rule to such a list needs the permission too.
    expect(reason()).toHaveTextContent("devices.execute");
    fireEvent.click(option());
    expect(option()).not.toBeChecked();
    expect(option()).toBeDisabled();
  });

  it("enabled without a reason with devices.execute", () => {
    renderForm(true);
    expect(option()).toBeEnabled();
    expect(reason()).not.toBeInTheDocument();
  });

  it("needs the permission for an allowlist, which uninstalls what is not listed", () => {
    renderForm(false, { mode: "allowlist" });
    expect(option()).toBeDisabled();
    expect(reason()).toHaveTextContent("devices.execute");
  });

  it("follows Allow unknown and the mode, which decide whether anything is uninstalled", () => {
    renderForm(false, {
      mode: "allowlist",
      allowUnknown: true,
      autoUninstall: true,
    });
    expect(reason()).not.toBeInTheDocument();
    fireEvent.click(document.querySelector('[name="allowUnknown"]')!);
    expect(reason()).toHaveTextContent("devices.execute");
    // It can still be turned off.
    expect(option()).toBeEnabled();
    fireEvent.change(document.querySelector('[name="mode"]')!, {
      target: { value: "audit" },
    });
    expect(reason()).not.toBeInTheDocument();
  });

  it.each([{ mode: "audit" }, { mode: "allowlist", allowUnknown: true }])(
    "enabled where nothing is removed: %j",
    (defaults) => {
      renderForm(false, defaults);
      expect(option()).toBeEnabled();
      expect(reason()).not.toBeInTheDocument();
    },
  );
});
