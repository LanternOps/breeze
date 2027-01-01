import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, render, screen, fireEvent, waitFor } from "@testing-library/react";
import AccountingCustomerImport from "./AccountingCustomerImport";

const fetchWithAuthMock = vi.fn();
vi.mock("../../stores/auth", () => ({
  fetchWithAuth: (...a: unknown[]) => fetchWithAuthMock(...a),
  registerOrgIdProvider: vi.fn(),
}));
const session = vi.hoisted(() => ({ grants: [] as string[], org: true }));
vi.mock("@/lib/permissions", () => ({
  usePermissions: () => ({ can: (resource: string, action: string) => session.grants.includes(`${resource}:${action}`) }),
}));
vi.mock("@/hooks/useOpensRecords", () => ({ useOpensRecords: () => ({ org: session.org, site: true }) }));

// runAction surfaces success/error toasts via showToast from ../shared/Toast.
const showToastMock = vi.fn();
vi.mock("../shared/Toast", () => ({
  showToast: (...a: unknown[]) => showToastMock(...a),
}));

function jsonResponse(body: unknown, status = 200) {
  return Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  session.grants = ["accounting:read", "organizations:write", "sites:write"];
  session.org = true;
});

describe("AccountingCustomerImport", () => {
  it("loads customers and disables already-imported rows", async () => {
    fetchWithAuthMock.mockReturnValueOnce(
      jsonResponse({
        data: [
          {
            id: "1",
            displayName: "Acme",
            email: "a@acme.test",
            alreadyImported: false,
            organizationId: null,
          },
          {
            id: "2",
            displayName: "Imported Inc",
            alreadyImported: true,
            organizationId: "org-2",
          },
        ],
      }),
    );

    render(<AccountingCustomerImport provider="quickbooks" />);
    fireEvent.click(screen.getByTestId("quickbooks-import-load"));

    await waitFor(() =>
      expect(screen.getByTestId("quickbooks-import-row-1")).toBeInTheDocument(),
    );
    expect(screen.getByTestId("quickbooks-import-select-1")).not.toBeDisabled();
    expect(screen.getByTestId("quickbooks-import-select-2")).toBeDisabled();
  });

  const shown = () => screen.getAllByTestId(/^quickbooks-import-row-/).map((row) => row.getAttribute("data-testid")!.replace("quickbooks-import-row-", ""));
  const show = async (data: unknown[]) => {
    fetchWithAuthMock.mockReturnValueOnce(jsonResponse({ data }));
    const view = render(<AccountingCustomerImport provider="quickbooks" />);
    fireEvent.click(screen.getByTestId("quickbooks-import-load"));
    await screen.findByTestId("quickbooks-import-table");
    return view;
  };

  it("sorts by name, email and what is imported already", async () => {
    await show([
      { id: "b", displayName: "Bravo", email: "a@x.test", alreadyImported: true, organizationId: "org-2" },
      { id: "a", displayName: "Alpha", alreadyImported: false, organizationId: null },
      { id: "c", displayName: "Charlie", email: "b@x.test", alreadyImported: false, organizationId: null },
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Sort by Name" }));
    expect(shown()).toEqual(["a", "b", "c"]);
    fireEvent.click(screen.getByTestId("quickbooks-customers-sort-email"));
    expect(shown()).toEqual(["b", "c", "a"]);
    fireEvent.click(screen.getByTestId("quickbooks-customers-sort-status"));
    expect(shown().at(-1)).toBe("b");
  });

  it("keeps a tick over a sort and a change of page, says where it is, and imports it", async () => {
    await show(Array.from({ length: 60 }, (_, i) => ({ id: `c${i}`, displayName: `Customer ${String(i).padStart(2, "0")}`, alreadyImported: false, organizationId: null })));
    fireEvent.click(screen.getByTestId("quickbooks-import-select-c3"));
    expect(screen.queryByTestId("quickbooks-import-selected-elsewhere")).toBeNull();
    fireEvent.click(screen.getByTestId("quickbooks-customers-pager-next"));
    expect(shown()).toHaveLength(10);
    expect(screen.getByTestId("quickbooks-import-selected-elsewhere")).toHaveTextContent("Selected on other pages: 1");
    fireEvent.click(screen.getByTestId("quickbooks-customers-sort-name"));
    expect(screen.getByTestId("quickbooks-import-select-c3")).toBeChecked();
    fetchWithAuthMock.mockReturnValue(jsonResponse({ data: { imported: [{ customerId: "c3" }], skipped: [], errors: [] } }));
    fireEvent.click(screen.getByTestId("quickbooks-import-submit"));
    await waitFor(() => expect(fetchWithAuthMock.mock.calls.length).toBeGreaterThan(1));
    expect(JSON.parse((fetchWithAuthMock.mock.calls[1]![1] as RequestInit).body as string)).toEqual({ customerIds: ["c3"] });
  });

  /** Answers each request by hand, in any order. */
  const deferred = () => {
    const calls: Array<{ url: string; body?: string; answer: (body: unknown, status?: number) => Promise<void> }> = [];
    fetchWithAuthMock.mockImplementation((url: string, init?: RequestInit) => new Promise((resolve) => {
      calls.push({ url, body: init?.body as string | undefined, answer: async (body, status) => { const res = await jsonResponse(body, status); await act(async () => { resolve(res); }); } });
    }));
    return calls;
  };
  const open = (id: string, over: Record<string, unknown> = {}) => ({ id, displayName: id, alreadyImported: false, organizationId: null, ...over });

  it("a refresh that runs while an import runs does not put its older list over the newer one", async () => {
    await show([open("a"), open("b")]);
    fireEvent.click(screen.getByTestId("quickbooks-import-select-a"));
    const calls = deferred();
    fireEvent.click(screen.getByTestId("quickbooks-import-submit"));
    fireEvent.click(screen.getByTestId("quickbooks-import-load"));
    expect(calls.map((c) => c.url.endsWith("/import"))).toEqual([true, false]);
    await calls[0]!.answer({ data: { imported: [{ customerId: "a" }], skipped: [], errors: [] } });
    await waitFor(() => expect(calls).toHaveLength(3));
    await calls[2]!.answer({ data: [open("a", { alreadyImported: true }), open("b")] });
    expect(await screen.findByTestId("quickbooks-import-badge-a")).toBeInTheDocument();
    await calls[1]!.answer({ data: [open("a"), open("b")] });
    expect(screen.getByTestId("quickbooks-import-badge-a")).toBeInTheDocument();
    expect(screen.getByTestId("quickbooks-import-load")).toBeEnabled();
  });

  it("the older refresh ending first does not end the loading of the newer one", async () => {
    await show([open("a")]);
    fireEvent.click(screen.getByTestId("quickbooks-import-select-a"));
    const calls = deferred();
    fireEvent.click(screen.getByTestId("quickbooks-import-submit"));
    fireEvent.click(screen.getByTestId("quickbooks-import-load"));
    await calls[0]!.answer({ data: { imported: [{ customerId: "a" }], skipped: [], errors: [] } });
    await waitFor(() => expect(calls).toHaveLength(3));
    await calls[1]!.answer({ data: [] });
    expect(screen.queryByTestId("quickbooks-import-empty")).toBeNull();
    expect(screen.getByTestId("quickbooks-import-load")).toBeDisabled();
  });

  it("a customer ticked while the list is read, and gone or imported in the answer, is neither counted nor sent", async () => {
    await show([open("a"), open("b"), open("c")]);
    const calls = deferred();
    fireEvent.click(screen.getByTestId("quickbooks-import-load"));
    for (const id of ["a", "b", "c"]) fireEvent.click(screen.getByTestId(`quickbooks-import-select-${id}`));
    await calls[0]!.answer({ data: [open("b", { alreadyImported: true }), open("c")] });
    await waitFor(() => expect(screen.queryByTestId("quickbooks-import-row-a")).toBeNull());
    expect(screen.queryByTestId("quickbooks-import-selected-elsewhere")).toBeNull();
    expect(screen.getByTestId("quickbooks-import-submit")).toHaveTextContent(/\b1\b/);
    fireEvent.click(screen.getByTestId("quickbooks-import-submit"));
    expect(JSON.parse(calls[1]!.body!)).toEqual({ customerIds: ["c"] });
  });

  it("an imported customer opens its organization, and is text for a reader who may not open it", async () => {
    const rows = [{ id: "2", displayName: "Imported Inc", alreadyImported: true, organizationId: "org-2" }];
    const { unmount } = await show(rows);
    expect(screen.getByRole("link", { name: "Imported Inc" })).toHaveAttribute("href", "/organizations/org-2");
    unmount();
    session.org = false;
    await show(rows);
    expect(screen.getByText("Imported Inc")).toBeInTheDocument();
    expect(screen.queryByRole("link")).toBeNull();
  });

  it.each(["organizations:write", "sites:write"])("offers no import without %s, and still lists the customers", async (missing) => {
    session.grants = session.grants.filter((grant) => grant !== missing);
    await show([{ id: "1", displayName: "Acme", alreadyImported: false, organizationId: null }]);
    expect(screen.getByText("Acme")).toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByTestId("quickbooks-import-submit")).toBeNull();
  });

  it("imports selected customers and surfaces the summary via runAction", async () => {
    fetchWithAuthMock
      .mockReturnValueOnce(
        jsonResponse({
          data: [
            {
              id: "1",
              displayName: "Acme",
              alreadyImported: false,
              organizationId: null,
            },
          ],
        }),
      )
      .mockReturnValueOnce(
        jsonResponse({
          data: {
            imported: [
              { customerId: "1", organizationId: "org-1", siteId: "s1" },
            ],
            skipped: [],
            errors: [],
          },
        }),
      )
      .mockReturnValueOnce(
        jsonResponse({
          data: [
            {
              id: "1",
              displayName: "Acme",
              alreadyImported: true,
              organizationId: "org-1",
            },
          ],
        }),
      );

    render(<AccountingCustomerImport provider="quickbooks" />);
    fireEvent.click(screen.getByTestId("quickbooks-import-load"));
    await waitFor(() =>
      expect(
        screen.getByTestId("quickbooks-import-select-1"),
      ).toBeInTheDocument(),
    );

    fireEvent.click(screen.getByTestId("quickbooks-import-select-1"));
    fireEvent.click(screen.getByTestId("quickbooks-import-submit"));

    await waitFor(() =>
      expect(showToastMock).toHaveBeenCalledWith(
        expect.objectContaining({ type: "success" }),
      ),
    );
    // POST body carried the selected id.
    const postCall = fetchWithAuthMock.mock.calls[1]!;
    expect(postCall[0]).toBe("/accounting/quickbooks/customers/import");
    expect(JSON.parse((postCall[1] as RequestInit).body as string)).toEqual({
      customerIds: ["1"],
    });
  });

  it("shows an error toast when loading fails", async () => {
    fetchWithAuthMock.mockReturnValueOnce(
      jsonResponse({ error: "not connected" }, 404),
    );
    render(<AccountingCustomerImport provider="quickbooks" />);
    fireEvent.click(screen.getByTestId("quickbooks-import-load"));
    await waitFor(() =>
      expect(showToastMock).toHaveBeenCalledWith(
        expect.objectContaining({ type: "error" }),
      ),
    );
  });

  it("shows an ERROR toast and lists failures when every selected customer fails", async () => {
    fetchWithAuthMock
      .mockReturnValueOnce(
        jsonResponse({
          data: [
            {
              id: "1",
              displayName: "Acme",
              alreadyImported: false,
              organizationId: null,
            },
          ],
        }),
      )
      .mockReturnValueOnce(
        jsonResponse({
          data: {
            imported: [],
            skipped: [],
            errors: [{ customerId: "1", displayName: "Acme", error: "boom" }],
          },
        }),
      )
      .mockReturnValueOnce(
        jsonResponse({
          data: [
            {
              id: "1",
              displayName: "Acme",
              alreadyImported: false,
              organizationId: null,
            },
          ],
        }),
      );

    render(<AccountingCustomerImport provider="quickbooks" />);
    fireEvent.click(screen.getByTestId("quickbooks-import-load"));
    await waitFor(() =>
      expect(
        screen.getByTestId("quickbooks-import-select-1"),
      ).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByTestId("quickbooks-import-select-1"));
    fireEvent.click(screen.getByTestId("quickbooks-import-submit"));

    // A total failure must NOT be a green success toast.
    await waitFor(() =>
      expect(showToastMock).toHaveBeenCalledWith(
        expect.objectContaining({ type: "error" }),
      ),
    );
    expect(showToastMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "success" }),
    );
    // The failed customer + reason are surfaced, not just a count.
    await waitFor(() =>
      expect(
        screen.getByTestId("quickbooks-import-failure-1"),
      ).toHaveTextContent("boom"),
    );
  });

  it("shows a WARNING toast on partial failure", async () => {
    fetchWithAuthMock
      .mockReturnValueOnce(
        jsonResponse({
          data: [
            {
              id: "1",
              displayName: "A",
              alreadyImported: false,
              organizationId: null,
            },
            {
              id: "2",
              displayName: "B",
              alreadyImported: false,
              organizationId: null,
            },
          ],
        }),
      )
      .mockReturnValueOnce(
        jsonResponse({
          data: {
            imported: [{ customerId: "1" }],
            skipped: [],
            errors: [{ customerId: "2", displayName: "B", error: "boom" }],
          },
        }),
      )
      .mockReturnValueOnce(jsonResponse({ data: [] }));

    render(<AccountingCustomerImport provider="quickbooks" />);
    fireEvent.click(screen.getByTestId("quickbooks-import-load"));
    await waitFor(() =>
      expect(
        screen.getByTestId("quickbooks-import-select-all"),
      ).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByTestId("quickbooks-import-select-all"));
    fireEvent.click(screen.getByTestId("quickbooks-import-submit"));

    await waitFor(() =>
      expect(showToastMock).toHaveBeenCalledWith(
        expect.objectContaining({ type: "warning" }),
      ),
    );
  });

  it("select-all toggles only importable rows, never the already-imported ones", async () => {
    fetchWithAuthMock.mockReturnValueOnce(
      jsonResponse({
        data: [
          {
            id: "1",
            displayName: "Importable",
            alreadyImported: false,
            organizationId: null,
          },
          {
            id: "2",
            displayName: "Done",
            alreadyImported: true,
            organizationId: "org-2",
          },
        ],
      }),
    );

    render(<AccountingCustomerImport provider="quickbooks" />);
    fireEvent.click(screen.getByTestId("quickbooks-import-load"));
    await waitFor(() =>
      expect(
        screen.getByTestId("quickbooks-import-select-all"),
      ).toBeInTheDocument(),
    );

    fireEvent.click(screen.getByTestId("quickbooks-import-select-all"));
    expect(screen.getByTestId("quickbooks-import-select-1")).toBeChecked();
    expect(screen.getByTestId("quickbooks-import-select-2")).not.toBeChecked();
    expect(screen.getByTestId("quickbooks-import-select-2")).toBeDisabled();

    fireEvent.click(screen.getByTestId("quickbooks-import-select-all"));
    expect(screen.getByTestId("quickbooks-import-select-1")).not.toBeChecked();
  });

  describe("Xero W03", () => {
    const rows = [
      { id: "c1", displayName: "Acme", alreadyImported: false, organizationId: null },
      { id: "c2", displayName: "Paper Supplies Ltd", alreadyImported: false, organizationId: null, supplierOnly: true },
      { id: "c3", displayName: "Old Client", alreadyImported: false, organizationId: null, active: false },
    ];

    it("hides supplier-only contacts behind a toggle that states how many are hidden", async () => {
      fetchWithAuthMock.mockReturnValueOnce(jsonResponse({ data: rows }));
      render(<AccountingCustomerImport provider="xero" />);
      fireEvent.click(screen.getByTestId("xero-import-load"));
      await waitFor(() =>
        expect(screen.getByTestId("xero-import-row-c1")).toBeInTheDocument(),
      );

      expect(screen.queryByText("Paper Supplies Ltd")).toBeNull();
      const toggle = screen.getByTestId("xero-import-show-all");
      expect(toggle.closest("label")).toHaveTextContent("1");

      fireEvent.click(toggle);
      expect(screen.getByText("Paper Supplies Ltd")).toBeInTheDocument();
    });

    it("select-all only selects visible rows", async () => {
      fetchWithAuthMock
        .mockReturnValueOnce(jsonResponse({ data: rows }))
        .mockReturnValueOnce(
          jsonResponse({
            data: { imported: [], skipped: [], errors: [] },
          }),
        )
        .mockReturnValueOnce(jsonResponse({ data: rows }));

      render(<AccountingCustomerImport provider="xero" />);
      fireEvent.click(screen.getByTestId("xero-import-load"));
      await waitFor(() =>
        expect(screen.getByTestId("xero-import-select-all")).toBeInTheDocument(),
      );

      fireEvent.click(screen.getByTestId("xero-import-select-all"));
      fireEvent.click(screen.getByTestId("xero-import-submit"));

      await waitFor(() => expect(fetchWithAuthMock.mock.calls.length).toBeGreaterThanOrEqual(2));
      const postCall = fetchWithAuthMock.mock.calls[1]!;
      expect(JSON.parse((postCall[1] as RequestInit).body as string)).toEqual({
        customerIds: ["c1", "c3"],
      });
    });

    it("badges archived contacts", async () => {
      fetchWithAuthMock.mockReturnValueOnce(jsonResponse({ data: rows }));
      render(<AccountingCustomerImport provider="xero" />);
      fireEvent.click(screen.getByTestId("xero-import-load"));
      await waitFor(() =>
        expect(screen.getByTestId("xero-import-row-c3")).toBeInTheDocument(),
      );

      expect(screen.getByTestId("xero-import-archived-c3")).toHaveTextContent("Archived");
    });

    it("shows no toggle when nothing is hidden (QuickBooks rows never carry supplierOnly)", async () => {
      const qbRows = [
        { id: "q1", displayName: "Acme", alreadyImported: false, organizationId: null },
      ];
      fetchWithAuthMock.mockReturnValueOnce(jsonResponse({ data: qbRows }));
      render(<AccountingCustomerImport provider="quickbooks" />);
      fireEvent.click(screen.getByTestId("quickbooks-import-load"));
      await waitFor(() =>
        expect(screen.getByTestId("quickbooks-import-row-q1")).toBeInTheDocument(),
      );

      expect(screen.queryByTestId("quickbooks-import-show-all")).toBeNull();
    });
  });
});
