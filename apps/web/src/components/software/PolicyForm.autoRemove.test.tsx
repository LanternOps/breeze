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
