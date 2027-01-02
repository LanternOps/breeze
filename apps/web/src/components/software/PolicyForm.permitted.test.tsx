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

describe("PolicyForm permitted-only rules (#7947)", () => {
  it("an allowlist rule shows the checkbox", () => {
    render(
      <PolicyForm defaultValues={{ mode: "allowlist", software: [rule()] }} />,
    );
    expect(screen.getByTestId("policy-rule-permitted-0")).toBeInTheDocument();
    expect(screen.getByText("Permitted, not required")).toBeInTheDocument();
  });

  it("blocklist and audit rules do not", () => {
    const { unmount } = render(
      <PolicyForm defaultValues={{ mode: "blocklist", software: [rule()] }} />,
    );
    expect(
      screen.queryByTestId("policy-rule-permitted-0"),
    ).not.toBeInTheDocument();
    unmount();
    render(
      <PolicyForm defaultValues={{ mode: "audit", software: [rule()] }} />,
    );
    expect(
      screen.queryByTestId("policy-rule-permitted-0"),
    ).not.toBeInTheDocument();
  });

  it("a loaded rule with permittedOnly saves it back", async () => {
    const onSubmit = vi.fn();
    render(
      <PolicyForm
        onSubmit={onSubmit}
        defaultValues={{
          mode: "allowlist",
          software: [rule({ permittedOnly: true })],
        }}
      />,
    );
    fillName();
    expect(screen.getByTestId("policy-rule-permitted-0")).toBeChecked();
    fireEvent.click(screen.getByText("Save Policy"));
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit.mock.calls[0][0].software[0].permittedOnly).toBe(true);
  });

  it("a loaded rule with literalName saves it back", async () => {
    const onSubmit = vi.fn();
    render(
      <PolicyForm
        onSubmit={onSubmit}
        defaultValues={{
          mode: "allowlist",
          software: [rule({ literalName: true })],
        }}
      />,
    );
    fillName();
    fireEvent.click(screen.getByText("Save Policy"));
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit.mock.calls[0][0].software[0].literalName).toBe(true);
  });

  it("switching the mode to blocklist clears the checkbox and says why", async () => {
    const onSubmit = vi.fn();
    render(
      <PolicyForm
        onSubmit={onSubmit}
        defaultValues={{
          mode: "allowlist",
          software: [rule({ permittedOnly: true })],
        }}
      />,
    );
    fillName();
    expect(
      screen.queryByTestId("policy-permitted-cleared-note"),
    ).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Mode"), {
      target: { value: "blocklist" },
    });
    expect(screen.getByTestId("policy-permitted-cleared-note")).toHaveTextContent(
      "applies only to allowlist rules",
    );
    fireEvent.click(screen.getByText("Save Policy"));
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit.mock.calls[0][0].software[0].permittedOnly).toBeFalsy();
  });

  it("does not show the cleared note when nothing was ticked", () => {
    render(
      <PolicyForm defaultValues={{ mode: "allowlist", software: [rule()] }} />,
    );
    fireEvent.change(screen.getByLabelText("Mode"), {
      target: { value: "blocklist" },
    });
    expect(
      screen.queryByTestId("policy-permitted-cleared-note"),
    ).not.toBeInTheDocument();
  });
});
