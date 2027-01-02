import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, render, screen, fireEvent, waitFor } from "@testing-library/react";
import { i18n, loadLocale } from "@/lib/i18n";
import AccountingCustomerImport from "./AccountingCustomerImport";

const fetchWithAuthMock = vi.fn();
vi.mock("../../stores/auth", () => ({
  fetchWithAuth: (...a: unknown[]) => fetchWithAuthMock(...a),
  registerOrgIdProvider: vi.fn(),
  // Nobody, so the list saves no preferences among the requests counted here.
  useAuthStore: Object.assign((sel: (s: unknown) => unknown) => sel({ user: null }), { getState: () => ({ user: null }) }),
}));
// Each row is drawn twice, in the table and as a card; these tests read the table.
vi.mock("../shared/ResponsiveTable", async (orig) => ({
  ...(await orig<typeof import("../shared/ResponsiveTable")>()),
  ResponsiveTable: ({ table }: { table: unknown }) => table,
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
  window.location.hash = "#quickbooks";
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
      expect(screen.getByTestId("quickbooks-import-table-row-1")).toBeInTheDocument(),
    );
    expect(screen.getByTestId("quickbooks-import-table-select-1")).not.toBeDisabled();
    expect(screen.getByTestId("quickbooks-import-table-select-2")).toBeDisabled();
  });

  const shown = () => screen.getAllByTestId(/^quickbooks-import-table-row-/).map((row) => row.getAttribute("data-testid")!.replace("quickbooks-import-table-row-", ""));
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
    fireEvent.click(screen.getByTestId("quickbooks-import-table-sort-email"));
    expect(shown()).toEqual(["b", "c", "a"]);
    fireEvent.click(screen.getByTestId("quickbooks-import-table-sort-status"));
    expect(shown().at(-1)).toBe("b");
  });

  it("keeps a tick over a sort and a change of page, says where it is, and imports it", async () => {
    await show(Array.from({ length: 60 }, (_, i) => ({ id: `c${i}`, displayName: `Customer ${String(i).padStart(2, "0")}`, alreadyImported: false, organizationId: null })));
    fireEvent.click(screen.getByTestId("quickbooks-import-table-select-c3"));
    expect(screen.queryByTestId("quickbooks-import-bulk-note")).toBeNull();
    fireEvent.click(screen.getByTestId("quickbooks-import-pager-next"));
    expect(shown()).toHaveLength(10);
    expect(screen.getByTestId("quickbooks-import-bulk-note")).toHaveTextContent("Selected, not shown here: 1");
    fireEvent.click(screen.getByTestId("quickbooks-import-table-sort-name"));
    expect(screen.getByTestId("quickbooks-import-table-select-c3")).toBeChecked();
    fetchWithAuthMock.mockReturnValue(jsonResponse({ data: { imported: [{ customerId: "c3" }], skipped: [], errors: [] } }));
    fireEvent.click(screen.getByTestId("quickbooks-import-bulk-action-import"));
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
    fireEvent.click(screen.getByTestId("quickbooks-import-table-select-a"));
    const calls = deferred();
    fireEvent.click(screen.getByTestId("quickbooks-import-bulk-action-import"));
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
    fireEvent.click(screen.getByTestId("quickbooks-import-table-select-a"));
    const calls = deferred();
    fireEvent.click(screen.getByTestId("quickbooks-import-bulk-action-import"));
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
    for (const id of ["a", "b", "c"]) fireEvent.click(screen.getByTestId(`quickbooks-import-table-select-${id}`));
    await calls[0]!.answer({ data: [open("b", { alreadyImported: true }), open("c")] });
    await waitFor(() => expect(screen.queryByTestId("quickbooks-import-table-row-a")).toBeNull());
    expect(screen.queryByTestId("quickbooks-import-bulk-note")).toBeNull();
    expect(screen.getByTestId("quickbooks-import-bulk-count")).toHaveTextContent("1 selected");
    fireEvent.click(screen.getByTestId("quickbooks-import-bulk-action-import"));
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
    expect(screen.queryByTestId("quickbooks-import-bulk-action-import")).toBeNull();
  });

  describe("search, states and address", () => {
    const customers = (n: number) => Array.from({ length: n }, (_, i) => open(`c${i}`, { displayName: `Customer ${String(i).padStart(2, "0")}` }));
    const search = (text: string) => fireEvent.change(screen.getByTestId("quickbooks-customers-search"), { target: { value: text } });
    const bodyOf = (call: number) => JSON.parse((fetchWithAuthMock.mock.calls[call]![1] as RequestInit).body as string);

    it("finds a customer by name, company or email, and sends nothing for it", async () => {
      await show([open("a", { displayName: "Alpha" }), open("b", { displayName: "Bravo", companyName: "Hidden Works" }), open("c", { displayName: "Charlie", email: "me@works.test" })]);
      search("WORKS");
      expect(shown()).toEqual(["b", "c"]);
      search("alp");
      expect(shown()).toEqual(["a"]);
      expect(fetchWithAuthMock).toHaveBeenCalledTimes(1);
    });

    it("keeps what is ticked over a search, counts all of it on the button, and imports it", async () => {
      await show(customers(60));
      fireEvent.click(screen.getByTestId("quickbooks-import-table-select-c3"));
      search("Customer 5");
      expect(shown()).toHaveLength(10);
      expect(screen.getByTestId("quickbooks-import-bulk-note")).toHaveTextContent("Selected, not shown here: 1");
      fireEvent.click(screen.getByTestId("quickbooks-import-table-select-c55"));
      expect(screen.getByTestId("quickbooks-import-bulk-count")).toHaveTextContent("2 selected");
      search("");
      expect(screen.getByTestId("quickbooks-import-table-select-c3")).toBeChecked();
      fetchWithAuthMock.mockReturnValue(jsonResponse({ data: { imported: [], skipped: [], errors: [] } }));
      fireEvent.click(screen.getByTestId("quickbooks-import-bulk-action-import"));
      await waitFor(() => expect(fetchWithAuthMock.mock.calls.length).toBeGreaterThan(1));
      expect(bodyOf(1)).toEqual({ customerIds: ["c3", "c55"] });
    });

    it("Select all ticks the customers that were found, and leaves the other ticks alone", async () => {
      await show([open("a", { displayName: "Alpha" }), open("b", { displayName: "Bravo one" }), open("c", { displayName: "Bravo two" }), open("d", { displayName: "Bravo three", alreadyImported: true })]);
      const all = screen.getByTestId("quickbooks-import-table-select-page");
      fireEvent.click(screen.getByTestId("quickbooks-import-table-select-a"));
      search("bravo");
      expect(all).not.toBeChecked();
      fireEvent.click(all);
      expect(screen.getByTestId("quickbooks-import-bulk-count")).toHaveTextContent("3 selected");
      expect(all).toBeChecked();
      fireEvent.click(all);
      expect(screen.getByTestId("quickbooks-import-bulk-count")).toHaveTextContent("1 selected");
      search("");
      expect(screen.getByTestId("quickbooks-import-table-select-a")).toBeChecked();
    });

    it("says that nothing matches, and Clear filters brings all back", async () => {
      await show([open("a", { displayName: "Alpha" })]);
      search("nobody");
      expect(screen.getByText("No customers match")).toBeInTheDocument();
      expect(screen.queryByTestId("quickbooks-import-empty")).toBeNull();
      fireEvent.click(screen.getByTestId("quickbooks-import-state-clear-filters"));
      expect(shown()).toEqual(["a"]);
    });

    it("keeps search, order and page in the address beside the open tab, and opens them from there", async () => {
      const view = await show(customers(120));
      fireEvent.click(screen.getByTestId("quickbooks-import-table-sort-name"));
      fireEvent.click(screen.getByTestId("quickbooks-import-table-sort-name"));
      fireEvent.click(screen.getByTestId("quickbooks-import-pager-next"));
      expect(window.location.hash).toMatch(/^#quickbooks&/);
      const first = shown()[0];
      expect(first).toBe("c69");
      view.unmount();
      await show(customers(120));
      expect(shown()[0]).toBe(first);
      search("Customer 11");
      expect(window.location.hash).toContain("q=Customer%2011");
      expect(window.location.hash).not.toContain("page=");
    });

    it("opens a link from before, which named the order with a minus", async () => {
      window.location.hash = "#quickbooks&sort=-name&page=2";
      await show(customers(120));
      expect(shown()[0]).toBe("c69");
    });

    it("the action is called Import, and a customer that is imported already cannot be ticked", async () => {
      await show([open("a"), open("b", { alreadyImported: true })]);
      fireEvent.click(screen.getByTestId("quickbooks-import-table-select-page"));
      expect(screen.getByTestId("quickbooks-import-bulk-count")).toHaveTextContent("1 selected");
      expect(screen.getByRole("button", { name: "Import" })).toBeInTheDocument();
    });

    it("showing the suppliers too starts anew: nothing is ticked and the first page is open", async () => {
      await show([...customers(60), open("s", { displayName: "Supplier", supplierOnly: true })]);
      fireEvent.click(screen.getByTestId("quickbooks-import-table-select-c3"));
      fireEvent.click(screen.getByTestId("quickbooks-import-pager-next"));
      fireEvent.click(screen.getByTestId("quickbooks-import-show-all"));
      expect(shown()[0]).toBe("c0");
      expect(screen.queryByTestId("quickbooks-import-bulk")).toBeNull();
    });

    it("says that the customers could not be read, and reads them again", async () => {
      fetchWithAuthMock.mockReturnValueOnce(jsonResponse({ error: "The provider did not answer" }, 502));
      render(<AccountingCustomerImport provider="quickbooks" />);
      fireEvent.click(screen.getByTestId("quickbooks-import-load"));
      expect(await screen.findByTestId("quickbooks-import-error")).toHaveTextContent("The provider did not answer");
      expect(screen.queryByTestId("quickbooks-import-empty")).toBeNull();
      fetchWithAuthMock.mockReturnValueOnce(jsonResponse({ data: [open("a")] }));
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      expect(await screen.findByTestId("quickbooks-import-table-row-a")).toBeInTheDocument();
      expect(screen.queryByTestId("quickbooks-import-error")).toBeNull();
    });

    it("keeps the customers and the ticks when a refresh fails, and says so", async () => {
      await show([open("a"), open("b")]);
      fireEvent.click(screen.getByTestId("quickbooks-import-table-select-a"));
      fetchWithAuthMock.mockReturnValueOnce(jsonResponse({ error: "down" }, 500));
      fireEvent.click(screen.getByTestId("quickbooks-import-load"));
      expect(await screen.findByTestId("quickbooks-import-refresh-failed")).toHaveTextContent("What is shown may be out of date.");
      expect(shown()).toEqual(["a", "b"]);
      expect(screen.getByTestId("quickbooks-import-table-select-a")).toBeChecked();
    });

    it("shows that the first read is on its way", async () => {
      const calls = deferred();
      render(<AccountingCustomerImport provider="quickbooks" />);
      fireEvent.click(screen.getByTestId("quickbooks-import-load"));
      expect(await screen.findByTestId("quickbooks-import-loading")).toBeInTheDocument();
      await calls[0]!.answer({ data: [] });
      expect(screen.queryByTestId("quickbooks-import-loading")).toBeNull();
      expect(screen.getByTestId("quickbooks-import-empty")).toBeInTheDocument();
    });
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
        screen.getByTestId("quickbooks-import-table-select-1"),
      ).toBeInTheDocument(),
    );

    fireEvent.click(screen.getByTestId("quickbooks-import-table-select-1"));
    fireEvent.click(screen.getByTestId("quickbooks-import-bulk-action-import"));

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

  it("offers no Retry for a read that would fail again, and says why it failed", async () => {
    fetchWithAuthMock.mockReturnValueOnce(
      jsonResponse({ error: "not connected" }, 404),
    );
    render(<AccountingCustomerImport provider="quickbooks" />);
    fireEvent.click(screen.getByTestId("quickbooks-import-load"));
    expect(await screen.findByTestId("quickbooks-import-error")).toHaveTextContent("not connected");
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(screen.getByTestId("quickbooks-import-load")).toBeEnabled();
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
        screen.getByTestId("quickbooks-import-table-select-1"),
      ).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByTestId("quickbooks-import-table-select-1"));
    fireEvent.click(screen.getByTestId("quickbooks-import-bulk-action-import"));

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
        screen.getByTestId("quickbooks-import-table-select-page"),
      ).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByTestId("quickbooks-import-table-select-page"));
    fireEvent.click(screen.getByTestId("quickbooks-import-bulk-action-import"));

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
        screen.getByTestId("quickbooks-import-table-select-page"),
      ).toBeInTheDocument(),
    );

    fireEvent.click(screen.getByTestId("quickbooks-import-table-select-page"));
    expect(screen.getByTestId("quickbooks-import-table-select-1")).toBeChecked();
    expect(screen.getByTestId("quickbooks-import-table-select-2")).not.toBeChecked();
    expect(screen.getByTestId("quickbooks-import-table-select-2")).toBeDisabled();

    fireEvent.click(screen.getByTestId("quickbooks-import-table-select-page"));
    expect(screen.getByTestId("quickbooks-import-table-select-1")).not.toBeChecked();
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
        expect(screen.getByTestId("xero-import-table-row-c1")).toBeInTheDocument(),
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
        expect(screen.getByTestId("xero-import-table-select-page")).toBeInTheDocument(),
      );

      fireEvent.click(screen.getByTestId("xero-import-table-select-page"));
      fireEvent.click(screen.getByTestId("xero-import-bulk-action-import"));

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
        expect(screen.getByTestId("xero-import-table-row-c3")).toBeInTheDocument(),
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
        expect(screen.getByTestId("quickbooks-import-table-row-q1")).toBeInTheDocument(),
      );

      expect(screen.queryByTestId("quickbooks-import-show-all")).toBeNull();
    });
  });
});

describe("what an import of customers brought, in words", () => {
  const ids = ["1", "2", "3"];
  const error = (customerId: string) => ({ customerId, displayName: customerId, error: "boom" });
  const importAll = async (data: { imported: unknown[]; skipped: unknown[]; errors: unknown[] }) => {
    const customers = ids.map((id) => ({ id, displayName: `Customer ${id}`, alreadyImported: false, organizationId: null }));
    fetchWithAuthMock
      .mockReturnValueOnce(jsonResponse({ data: customers }))
      .mockReturnValueOnce(jsonResponse({ data }))
      .mockReturnValue(jsonResponse({ data: [] }));
    render(<AccountingCustomerImport provider="quickbooks" />);
    fireEvent.click(screen.getByTestId("quickbooks-import-load"));
    fireEvent.click(await screen.findByTestId("quickbooks-import-table-select-page"));
    fireEvent.click(screen.getByTestId("quickbooks-import-bulk-action-import"));
    await waitFor(() => expect(showToastMock).toHaveBeenCalled());
    return showToastMock.mock.calls[0]![0] as { type: string; message: string };
  };

  const some = { imported: [{ customerId: "1" }], skipped: [{ customerId: "2" }], errors: [error("3")] };
  const none = { imported: [], skipped: [], errors: ids.map(error) };

  it("says it in English as before", async () => {
    expect(await importAll(some)).toEqual({ type: "warning", message: "1 imported, 1 skipped, 1 failed." });
  });

  it.each([
    ["es-419", some, "1 importado, 1 omitido, 1 con error."],
    ["es-419", none, "La importación falló: 0 importados, 3 con error."],
    ["de-DE", none, "Import fehlgeschlagen: 0 importiert, 3 fehlgeschlagen."],
  ] as const)("says it in %s", async (locale, data, message) => {
    await loadLocale(locale);
    await i18n.changeLanguage(locale);
    try {
      expect((await importAll({ imported: [...data.imported], skipped: [...data.skipped], errors: [...data.errors] })).message).toBe(message);
    } finally {
      await act(async () => { await i18n.changeLanguage("en"); });
    }
  });
});
