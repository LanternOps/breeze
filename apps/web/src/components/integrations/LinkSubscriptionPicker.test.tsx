import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

const listContracts = vi.fn();
const getContract = vi.fn();
const addContractLine = vi.fn();
const fetchWithAuth = vi.fn();
const { showToast } = vi.hoisted(() => ({ showToast: vi.fn() }));

vi.mock("../../lib/api/contracts", async (orig) => ({
  ...(await orig<typeof import("../../lib/api/contracts")>()),
  listContracts: (...a: unknown[]) => listContracts(...a),
  getContract: (...a: unknown[]) => getContract(...a),
  addContractLine: (...a: unknown[]) => addContractLine(...a),
}));
vi.mock("../../stores/auth", () => ({
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: null }),
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
}));
vi.mock("../shared/Toast", () => ({
  showToast: (...a: unknown[]) => showToast(...a),
}));

import LinkSubscriptionPicker from "./LinkSubscriptionPicker";

const ok = (data: unknown) =>
  new Response(JSON.stringify({ data }), { status: 200 });
const sub = {
  id: "sub-1",
  orgId: "org-1",
  productName: "Microsoft 365 E3",
  quantity: 5,
  unitPrice: null,
};

beforeEach(() => {
  listContracts.mockReset();
  getContract.mockReset();
  addContractLine.mockReset();
  fetchWithAuth.mockReset();
  showToast.mockReset();
  listContracts.mockResolvedValue(
    ok([{ id: "c1", orgId: "org-1", name: "Acme Monthly", status: "active" }]),
  );
  getContract.mockResolvedValue(
    ok({
      contract: { id: "c1" },
      lines: [
        {
          id: "line-existing",
          orgId: "org-1",
          lineType: "manual",
          description: "Seats",
          unitPrice: "30.00",
          manualQuantity: "3",
        },
      ],
    }),
  );
  addContractLine.mockResolvedValue(ok({ id: "line-new" }));
  fetchWithAuth.mockResolvedValue(ok({ id: "link-1" }));
});

describe("LinkSubscriptionPicker", () => {
  it("explains that observation tracking detects drift without overwriting billing", async () => {
    render(
      <LinkSubscriptionPicker
        integrationId="int-1"
        subscription={sub}
        onDone={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    expect(
      screen.getByText(
        "Track Pax8 reported quantity for drift (never overwrite Breeze billing)",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("Link subscription")).toBeInTheDocument();
    expect(screen.queryByText(/keep quantity in sync/i)).toBeNull();
  });

  it("links to an existing manual line", async () => {
    render(
      <LinkSubscriptionPicker
        integrationId="int-1"
        subscription={sub}
        onDone={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    await waitFor(() => screen.getByTestId("pax8-link-contract"));
    fireEvent.change(screen.getByTestId("pax8-link-contract"), {
      target: { value: "c1" },
    });
    await waitFor(() => screen.getByTestId("pax8-link-line"));
    fireEvent.change(screen.getByTestId("pax8-link-line"), {
      target: { value: "line-existing" },
    });
    fireEvent.click(screen.getByTestId("pax8-link-submit"));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalled());
    const [url, opts] = fetchWithAuth.mock.calls[0];
    expect(url).toBe("/pax8/subscriptions/link");
    expect(opts.method).toBe("POST");
    expect(JSON.parse(opts.body)).toMatchObject({
      integrationId: "int-1",
      subscriptionSnapshotId: "sub-1",
      contractLineId: "line-existing",
      syncEnabled: true,
    });
    expect(addContractLine).not.toHaveBeenCalled();
  });

  it("creates a new manual line then links to it", async () => {
    render(
      <LinkSubscriptionPicker
        integrationId="int-1"
        subscription={sub}
        onDone={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    await waitFor(() => screen.getByTestId("pax8-link-contract"));
    fireEvent.change(screen.getByTestId("pax8-link-contract"), {
      target: { value: "c1" },
    });
    await waitFor(() => screen.getByTestId("pax8-link-line"));
    fireEvent.change(screen.getByTestId("pax8-link-line"), {
      target: { value: "__new__" },
    });
    fireEvent.change(screen.getByTestId("pax8-link-new-price"), {
      target: { value: "36.00" },
    });
    const billingQuantity = screen.getByRole("textbox", {
      name: "Breeze billing quantity",
    });
    expect(billingQuantity).toHaveValue("");
    expect(billingQuantity).not.toHaveValue("5");
    expect(billingQuantity).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByText("Enter a Breeze billing quantity.")).toBeInTheDocument();
    fireEvent.change(billingQuantity, { target: { value: "7.25" } });
    fireEvent.click(screen.getByTestId("pax8-link-submit"));
    await waitFor(() => expect(addContractLine).toHaveBeenCalled());
    const [cid, lineBody] = addContractLine.mock.calls[0];
    expect(cid).toBe("c1");
    expect(lineBody).toMatchObject({
      lineType: "manual",
      unitPrice: "36.00",
      manualQuantity: "7.25",
      taxable: false,
    });
    const linkBody = JSON.parse(fetchWithAuth.mock.calls[0][1].body);
    expect(linkBody.contractLineId).toBe("line-new");
  });

  it("never defaults billing from the Pax8-reported quantity", async () => {
    render(
      <LinkSubscriptionPicker
        integrationId="int-1"
        subscription={{ ...sub, quantity: 987 }}
        onDone={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    await waitFor(() => screen.getByTestId("pax8-link-contract"));
    fireEvent.change(screen.getByTestId("pax8-link-contract"), {
      target: { value: "c1" },
    });
    await waitFor(() => screen.getByTestId("pax8-link-line"));
    fireEvent.change(screen.getByTestId("pax8-link-line"), {
      target: { value: "__new__" },
    });
    fireEvent.change(screen.getByTestId("pax8-link-new-price"), {
      target: { value: "36.00" },
    });

    expect(screen.getByTestId("pax8-link-new-quantity")).toHaveValue("");
    expect(screen.getByTestId("pax8-link-submit")).toBeDisabled();
    expect(addContractLine).not.toHaveBeenCalled();
  });

  it("rejects blank, negative, and invalid billing quantities but accepts explicit zero", async () => {
    render(
      <LinkSubscriptionPicker
        integrationId="int-1"
        subscription={sub}
        onDone={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    await waitFor(() => screen.getByTestId("pax8-link-contract"));
    fireEvent.change(screen.getByTestId("pax8-link-contract"), {
      target: { value: "c1" },
    });
    await waitFor(() => screen.getByTestId("pax8-link-line"));
    fireEvent.change(screen.getByTestId("pax8-link-line"), {
      target: { value: "__new__" },
    });
    fireEvent.change(screen.getByTestId("pax8-link-new-price"), {
      target: { value: "36.00" },
    });
    const quantity = screen.getByTestId("pax8-link-new-quantity");

    for (const bad of ["", "-1", "abc", "1.234"]) {
      fireEvent.change(quantity, { target: { value: bad } });
      expect(quantity).toHaveAttribute("aria-invalid", "true");
      expect(screen.getByTestId("pax8-link-submit")).toBeDisabled();
    }
    fireEvent.change(quantity, { target: { value: "0" } });
    expect(quantity).toHaveAttribute("aria-invalid", "false");
    expect(screen.getByTestId("pax8-link-submit")).toBeEnabled();
    fireEvent.click(screen.getByTestId("pax8-link-submit"));

    await waitFor(() => expect(addContractLine).toHaveBeenCalled());
    expect(addContractLine.mock.calls[0][1].manualQuantity).toBe("0");
  });

  it("keeps submit disabled for an invalid new-line price", async () => {
    render(
      <LinkSubscriptionPicker
        integrationId="int-1"
        subscription={sub}
        onDone={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    await waitFor(() => screen.getByTestId("pax8-link-contract"));
    fireEvent.change(screen.getByTestId("pax8-link-contract"), {
      target: { value: "c1" },
    });
    await waitFor(() => screen.getByTestId("pax8-link-line"));
    fireEvent.change(screen.getByTestId("pax8-link-line"), {
      target: { value: "__new__" },
    });
    fireEvent.change(screen.getByTestId("pax8-link-new-quantity"), {
      target: { value: "1" },
    });
    // Garbage and over-precise values must not satisfy MONEY_RE.
    for (const bad of ["abc", "36.999", ""]) {
      fireEvent.change(screen.getByTestId("pax8-link-new-price"), {
        target: { value: bad },
      });
      expect(
        (screen.getByTestId("pax8-link-submit") as HTMLButtonElement).disabled,
      ).toBe(true);
    }
    // A valid 2-decimal value enables submit.
    fireEvent.change(screen.getByTestId("pax8-link-new-price"), {
      target: { value: "36.00" },
    });
    expect(
      (screen.getByTestId("pax8-link-submit") as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("prefills the new-line price from the Pax8 subscription sell price", async () => {
    render(
      <LinkSubscriptionPicker
        integrationId="int-1"
        subscription={{ ...sub, unitPrice: "42.5" }}
        onDone={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    await waitFor(() => screen.getByTestId("pax8-link-contract"));
    fireEvent.change(screen.getByTestId("pax8-link-contract"), {
      target: { value: "c1" },
    });
    await waitFor(() => screen.getByTestId("pax8-link-line"));
    fireEvent.change(screen.getByTestId("pax8-link-line"), {
      target: { value: "__new__" },
    });
    // The price may be seeded, but billing quantity must still be explicit.
    expect(
      (screen.getByTestId("pax8-link-new-price") as HTMLInputElement).value,
    ).toBe("42.50");
    expect(screen.getByTestId("pax8-link-submit")).toBeDisabled();
    fireEvent.change(screen.getByTestId("pax8-link-new-quantity"), {
      target: { value: "4" },
    });
    expect(screen.getByTestId("pax8-link-submit")).toBeEnabled();
    fireEvent.click(screen.getByTestId("pax8-link-submit"));
    await waitFor(() => expect(addContractLine).toHaveBeenCalled());
    expect(addContractLine.mock.calls[0][1]).toMatchObject({
      unitPrice: "42.50",
    });
  });

  it("leaves the new-line price blank for a zero sell price and keeps submit disabled", async () => {
    render(
      <LinkSubscriptionPicker
        integrationId="int-1"
        subscription={{ ...sub, unitPrice: "0.00" }}
        onDone={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    await waitFor(() => screen.getByTestId("pax8-link-contract"));
    fireEvent.change(screen.getByTestId("pax8-link-contract"), {
      target: { value: "c1" },
    });
    await waitFor(() => screen.getByTestId("pax8-link-line"));
    fireEvent.change(screen.getByTestId("pax8-link-line"), {
      target: { value: "__new__" },
    });
    // A zero (or negative) Pax8 price is not a real sell price — blank it so the
    // partner must enter one, rather than seeding a $0.00 line.
    expect(
      (screen.getByTestId("pax8-link-new-price") as HTMLInputElement).value,
    ).toBe("");
    expect(
      (screen.getByTestId("pax8-link-submit") as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("leaves the new-line price blank when the subscription has no sell price", async () => {
    render(
      <LinkSubscriptionPicker
        integrationId="int-1"
        subscription={{ ...sub, unitPrice: null }}
        onDone={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    await waitFor(() => screen.getByTestId("pax8-link-contract"));
    fireEvent.change(screen.getByTestId("pax8-link-contract"), {
      target: { value: "c1" },
    });
    await waitFor(() => screen.getByTestId("pax8-link-line"));
    fireEvent.change(screen.getByTestId("pax8-link-line"), {
      target: { value: "__new__" },
    });
    expect(
      (screen.getByTestId("pax8-link-new-price") as HTMLInputElement).value,
    ).toBe("");
    expect(
      (screen.getByTestId("pax8-link-submit") as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("surfaces an inline error when the contract list fails to load", async () => {
    listContracts.mockResolvedValue(
      new Response('{"error":"nope"}', { status: 500 }),
    );
    render(
      <LinkSubscriptionPicker
        integrationId="int-1"
        subscription={sub}
        onDone={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    await waitFor(() => screen.getByTestId("pax8-link-error"));
    // The dropdown must not silently look like "no contracts".
    expect(addContractLine).not.toHaveBeenCalled();
  });

  it("surfaces the localized MFA setup hint when linking is denied", async () => {
    fetchWithAuth.mockResolvedValue(
      new Response(JSON.stringify({ error: "MFA required" }), { status: 403 }),
    );
    render(
      <LinkSubscriptionPicker
        integrationId="int-1"
        subscription={sub}
        onDone={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    await waitFor(() => screen.getByTestId("pax8-link-contract"));
    fireEvent.change(screen.getByTestId("pax8-link-contract"), {
      target: { value: "c1" },
    });
    await waitFor(() => screen.getByTestId("pax8-link-line"));
    fireEvent.change(screen.getByTestId("pax8-link-line"), {
      target: { value: "line-existing" },
    });
    fireEvent.click(screen.getByTestId("pax8-link-submit"));

    await waitFor(() => {
      expect(showToast).toHaveBeenCalledWith({
        type: "error",
        message:
          "This change requires MFA. Set up or verify MFA in your profile, then retry.",
      });
    });
  });
});

it("pressing Link again after a failed link retries only the link: one contract line in all", async () => {
  const onDone = vi.fn();
  fetchWithAuth.mockResolvedValueOnce(new Response(JSON.stringify({ error: "no" }), { status: 500 }));
  render(<LinkSubscriptionPicker integrationId="int-1" subscription={sub} onDone={onDone} onCancel={vi.fn()} />);
  fireEvent.change(await screen.findByRole("combobox"), { target: { value: "" } });
  await screen.findByRole("option", { name: "Acme Monthly" });
  fireEvent.change(screen.getByTestId("pax8-link-contract"), { target: { value: "c1" } });
  fireEvent.change(await screen.findByTestId("pax8-link-line"), { target: { value: "__new__" } });
  fireEvent.change(screen.getByTestId("pax8-link-new-price"), { target: { value: "36.00" } });
  fireEvent.change(screen.getByTestId("pax8-link-new-quantity"), { target: { value: "7" } });
  fireEvent.click(screen.getByTestId("pax8-link-submit"));

  // The line exists now and is what the picker points at.
  expect(await screen.findByTestId("pax8-link-line-created")).toBeInTheDocument();
  expect(screen.getByTestId("pax8-link-line")).toHaveValue("line-new");
  await waitFor(() => expect(screen.getByTestId("pax8-link-submit")).toBeEnabled());
  fireEvent.click(screen.getByTestId("pax8-link-submit"));

  await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
  expect(addContractLine).toHaveBeenCalledTimes(1);
  expect(fetchWithAuth.mock.calls.map(([, init]) => JSON.parse(init.body).contractLineId)).toEqual(["line-new", "line-new"]);
});

describe("LinkSubscriptionPicker, when a read fails", () => {
  const notJson = () => new Response("<!doctype html>", { status: 200 });
  beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => {}); });

  it.each([
    ["is not JSON", () => Promise.resolve(notJson())],
    ["is a refusal", () => Promise.resolve(new Response("{}", { status: 500 }))],
    ["holds no list", () => Promise.resolve(new Response("{}", { status: 200 }))],
    ["never comes", () => Promise.reject(new TypeError("Failed to fetch"))],
  ])("says so and reads the contracts again when the answer %s", async (_what, answer) => {
    listContracts.mockImplementationOnce(answer);
    render(<LinkSubscriptionPicker integrationId="int-1" subscription={sub} onDone={vi.fn()} onCancel={vi.fn()} />);
    fireEvent.click(await screen.findByTestId("pax8-link-error-retry"));
    expect(await screen.findByRole("option", { name: "Acme Monthly" })).toBeInTheDocument();
    expect(screen.queryByTestId("pax8-link-error")).toBeNull();
  });

  it.each([["no data", "{}"], ["no lines", '{"data":{"id":"c1"}}']])("a contract that comes with %s does not invite a new line", async (_what, body) => {
    getContract.mockResolvedValueOnce(new Response(body, { status: 200 }));
    render(<LinkSubscriptionPicker integrationId="int-1" subscription={sub} onDone={vi.fn()} onCancel={vi.fn()} />);
    await screen.findByRole("option", { name: "Acme Monthly" });
    fireEvent.change(screen.getByTestId("pax8-link-contract"), { target: { value: "c1" } });
    expect(await screen.findByTestId("pax8-link-error-retry")).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /new manual line/i })).toBeNull();
  });

  it("says nothing when the session ended", async () => {
    listContracts.mockResolvedValue(new Response("{}", { status: 401 }));
    render(<LinkSubscriptionPicker integrationId="int-1" subscription={sub} onDone={vi.fn()} onCancel={vi.fn()} />);
    await waitFor(() => expect(console.error).toHaveBeenCalled());
    expect(screen.queryByTestId("pax8-link-error")).toBeNull();
  });

  it("says so and reads the lines again, and keeps the chosen contract", async () => {
    getContract.mockResolvedValueOnce(notJson());
    render(<LinkSubscriptionPicker integrationId="int-1" subscription={sub} onDone={vi.fn()} onCancel={vi.fn()} />);
    await screen.findByRole("option", { name: "Acme Monthly" });
    fireEvent.change(screen.getByTestId("pax8-link-contract"), { target: { value: "c1" } });
    const retry = await screen.findByTestId("pax8-link-error-retry");
    // An empty list that could not be read must not invite a second line.
    expect(screen.queryByRole("option", { name: /new manual line/i })).toBeNull();
    fireEvent.click(retry);
    expect(await screen.findByRole("option", { name: "Seats" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /new manual line/i })).toBeInTheDocument();
    expect(screen.getByTestId("pax8-link-contract")).toHaveValue("c1");
    expect(screen.queryByTestId("pax8-link-error")).toBeNull();
  });
});
