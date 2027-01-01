/**
 * What the policy editor sends of the approved and denied titles, and what it
 * does with the server's answer.
 */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { showToast, orgState } = vi.hoisted(() => ({
  showToast: vi.fn(),
  orgState: { currentOrgId: "org-1", allOrgs: false, organizations: [{ id: "org-1", name: "Acme" }] },
}));
vi.mock("../../stores/auth", () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (sel?: (s: unknown) => unknown) => {
    const state = { user: { permissions: [{ resource: "devices", action: "*" }] } };
    return sel ? sel(state) : state;
  },
}));
vi.mock("../shared/Toast", () => ({ showToast }));
vi.mock("@/lib/authScope", async () => {
  const actual = await vi.importActual<typeof import("@/lib/authScope")>("@/lib/authScope");
  return { ...actual, getJwtClaims: () => ({ scope: "organization", partnerId: "p-1", orgId: "org-1" }) };
});
vi.mock("../../stores/orgStore", () => ({
  useOrgStore: Object.assign((sel?: (s: typeof orgState) => unknown) => (sel ? sel(orgState) : orgState), { getState: () => orgState }),
}));

import ComplianceDashboard from "./ComplianceDashboard";
import { fetchWithAuth } from "../../stores/auth";
import { findPolicy } from "./policyListTestkit";

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: "", json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const SINCE = "2026-12-01T08:00:00.000Z";
const CATALOG = "0b1f8a52-6f0a-4c1e-9d0e-1f2a3b4c5d6e";
type Rule = Record<string, unknown> & { name: string };
/** 300 rules with every field that the form does not show, or shows elsewhere. */
const many = (prefix: string): Rule[] =>
  Array.from({ length: 300 }, (_, i) => ({
    name: `${prefix} ${i}`,
    ...(i % 2 ? { vendor: `Vendor ${i}`, catalogId: CATALOG } : { literalName: true }),
    ...(i % 3 ? { reason: `Reason ${i}`, minVersion: "1.0" } : {}),
    note: { from: "a later version", i },
    since: SINCE,
  }));
const sendable = (rules: Rule[]) => rules.map(({ since: _since, ...rule }) => rule);

const base = {
  id: "pol-1", name: "Standard tools", description: "Kept", orgId: "org-1", isActive: true, enforceMode: false,
  remediationOptions: null, updatedAt: "2026-12-01T08:00:00.000Z",
};
const policy = (mode: string, rules: Record<string, unknown>) => ({ ...base, mode, rules });
type Stored = ReturnType<typeof policy>;

let answer: (body: Record<string, unknown>) => Response | Promise<Response>;
/** What the server holds now: another person can have changed it. */
let onServer: Stored;
async function openEditor(stored: Stored) {
  onServer = stored;
  fetchMock.mockImplementation((url: string, init?: RequestInit) => {
    if (init?.method === "PATCH" || init?.method === "POST")
      return Promise.resolve(answer(JSON.parse(init.body as string)));
    if (url === "/software-policies/pol-1") return Promise.resolve(json({ data: onServer }));
    if (url.startsWith("/software-policies/compliance/overview"))
      return Promise.resolve(json({ total: 0, compliant: 0, violations: 0, unknown: 0 }));
    if (url.startsWith("/software-policies?")) return Promise.resolve(json({ data: [stored] }));
    return Promise.resolve(json({ data: [] }));
  });
  render(<ComplianceDashboard />);
  fireEvent.click(await findPolicy("Standard tools"));
  await screen.findByText("Edit Software Policy");
}
const sentBodies = () =>
  fetchMock.mock.calls
    .filter((c) => ["PATCH", "POST"].includes((c[1] as RequestInit | undefined)?.method ?? ""))
    .map((c) => JSON.parse((c[1] as RequestInit).body as string) as { mode?: string; rules?: Record<string, Rule[]> });
const save = () => fireEvent.click(screen.getByText("Update Policy", { selector: 'button[type="submit"]' }));
async function saved() {
  const before = sentBodies().length;
  save();
  await waitFor(() => expect(sentBodies()).toHaveLength(before + 1));
  return sentBodies().at(-1)!;
}
const row = (list: string, index: number) => screen.getByTestId(`policy-${list}-row-${index}`);
const field = (list: string, index: number, placeholder: string) => within(row(list, index)).getByPlaceholderText(placeholder);
const type = (element: HTMLElement, value: string) => fireEvent.change(element, { target: { value } });
const setMode = (mode: string) => type(screen.getByLabelText("Mode"), mode);
function add(list: string, name: string) {
  fireEvent.click(screen.getByTestId(`policy-${list}-add`));
  type(document.activeElement as HTMLElement, name);
}

describe("ComplianceDashboard: approved and denied titles", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    answer = (body) => json({ data: { ...base, ...body } });
  });

  it.each([["blocklist", "approved"], ["allowlist", "denied"]])(
    "nothing is lost: one of 300 rows edited, the others go back as they were read (%s)",
    async (mode, list) => {
      const stored = many("Title");
      await openEditor(policy(mode, { software: many("Rule"), [list]: stored, executable: [{ name: "setup.exe" }] }));
      type(field(list, 3, "Reason"), "New reason");
      const body = await saved();
      expect(body.mode).toBe(mode);
      // The unedited software list is not sent.
      expect(Object.keys(body.rules!)).toEqual([list]);
      const expected = sendable(stored);
      expected[3]!.reason = "New reason";
      expect(body.rules![list]).toEqual(expected);
      expect(JSON.stringify(body)).not.toContain('"since"');
    },
  );

  it("the software rows keep what the form does not show, and the other list is not sent", async () => {
    const software = many("Rule");
    await openEditor(policy("blocklist", { software, approved: many("Title") }));
    type(screen.getAllByPlaceholderText("Reason")[0]!, "New reason");
    const body = await saved();
    expect(Object.keys(body.rules!)).toEqual(["software"]);
    const expected = sendable(software);
    expected[0]!.reason = "New reason";
    expect(body.rules!.software).toEqual(expected);
  });

  it("an unedited array is not sent, also after an edit that is taken back", async () => {
    await openEditor(policy("allowlist", { software: [{ name: "Zoom" }], denied: [{ name: "Torrent*", since: SINCE, autoRemove: true }] }));
    add("denied", "Games");
    fireEvent.click(screen.getByTestId("policy-denied-remove-1"));
    type(field("denied", 0, "Reason"), "x");
    type(field("denied", 0, "Reason"), "");
    type(screen.getByLabelText("Policy Name"), "Renamed");
    const body = await saved();
    expect(body).not.toHaveProperty("rules");
    expect(body).not.toHaveProperty("mode");
  });

  it("the last entry taken out sends an empty list", async () => {
    await openEditor(policy("blocklist", { software: [{ name: "Torrent" }], approved: [{ name: "Slack" }] }));
    fireEvent.click(screen.getByTestId("policy-approved-remove-0"));
    expect((await saved()).rules).toEqual({ approved: [] });
  });

  it("an empty field of the stored rule is left out, not sent as null", async () => {
    await openEditor(policy("allowlist", { software: [], denied: [{ name: "Torrent", vendor: null, catalogId: null }, { name: "B" }] }));
    type(field("denied", 1, "Reason"), "x");
    expect((await saved()).rules!.denied).toEqual([{ name: "Torrent" }, { name: "B", reason: "x" }]);
  });

  it('"Uninstall when found" on a denial is sent', async () => {
    await openEditor(policy("allowlist", { software: [{ name: "Zoom" }], denied: [{ name: "Torrent" }] }));
    fireEvent.click(screen.getByTestId("policy-denied-auto-remove-0"));
    expect((await saved()).rules).toEqual({ denied: [{ name: "Torrent", autoRemove: true }] });
  });

  describe("a change of mode asks for every list in one save", () => {
    const confirm = async () => {
      save();
      fireEvent.click(await screen.findByTestId("policy-mode-drops-confirm"));
      await waitFor(() => expect(sentBodies()).toHaveLength(1));
      return sentBodies()[0]!;
    };

    it("from blocklist to allowlist, with a first denial", async () => {
      await openEditor(policy("blocklist", { software: [{ name: "Zoom", since: SINCE, autoRemove: true }], approved: [{ name: "Slack" }] }));
      setMode("allowlist");
      add("denied", "Torrent");
      const body = await confirm();
      expect(body.mode).toBe("allowlist");
      expect(body.rules).toEqual({ software: [{ name: "Zoom" }], allowUnknown: false, approved: [], denied: [{ name: "Torrent" }] });
    });

    it("from allowlist to audit", async () => {
      await openEditor(policy("allowlist", { software: [{ name: "Zoom" }], denied: [{ name: "Torrent" }] }));
      setMode("audit");
      expect((await confirm()).rules).toEqual({ software: [{ name: "Zoom" }], denied: [] });
    });

    it("without such a list only the software rules go", async () => {
      await openEditor(policy("blocklist", { software: [{ name: "Zoom" }], approved: [] }));
      setMode("audit");
      expect((await saved()).rules).toEqual({ software: [{ name: "Zoom" }] });
    });

    it("a list that an older server left behind comes back under its own mode", async () => {
      await openEditor(policy("blocklist", { software: [{ name: "Zoom" }], denied: [{ name: "Torrent" }] }));
      setMode("allowlist");
      expect((await saved()).rules).toEqual({ software: [{ name: "Zoom" }], allowUnknown: false, denied: [{ name: "Torrent" }] });
    });
  });

  it("titles that an older server left under another mode go untouched when something else is edited", async () => {
    await openEditor(policy("blocklist", { software: [{ name: "Zoom" }], denied: [{ name: "Torrent" }] }));
    type(screen.getAllByPlaceholderText("Reason")[0]!, "x");
    const body = await saved();
    expect(body.mode).toBe("blocklist");
    expect(body.rules).toEqual({ software: [{ name: "Zoom", reason: "x" }] });
  });

  describe('"Save anyway" over a version of another mode', () => {
    const newer = (mode: string, rules: Record<string, unknown>) => ({ ...policy(mode, rules), updatedAt: "2026-12-02T08:00:00.000Z" });
    const saveAnyway = async () => {
      save();
      fireEvent.click(await screen.findByTestId("software-policy-save-anyway"));
      await waitFor(() => expect(sentBodies()).toHaveLength(1));
      return sentBodies()[0]!;
    };

    it("sends every list, so that none of the other version's rules changes its meaning", async () => {
      await openEditor(policy("blocklist", { software: [{ name: "Torrent" }] }));
      onServer = newer("allowlist", { software: [{ name: "Zoom" }, { name: "Chrome" }] });
      add("approved", "Slack");
      expect(await saveAnyway()).toMatchObject({ mode: "blocklist", rules: { software: [{ name: "Torrent" }], approved: [{ name: "Slack" }] } });
    });

    it("the other way round, and clears the list that this mode cannot hold", async () => {
      await openEditor(policy("allowlist", { software: [{ name: "Zoom" }], denied: [{ name: "Torrent" }] }));
      onServer = newer("blocklist", { software: [{ name: "Games" }], approved: [{ name: "Slack" }] });
      type(field("denied", 0, "Reason"), "x");
      const body = await saveAnyway();
      expect(body.mode).toBe("allowlist");
      expect(body.rules).toEqual({ software: [{ name: "Zoom" }], allowUnknown: false, approved: [], denied: [{ name: "Torrent", reason: "x" }] });
    });

    it('"Allow unknown software" alone sends every list too', async () => {
      await openEditor(policy("allowlist", { software: [{ name: "Zoom" }] }));
      onServer = newer("blocklist", { software: [{ name: "Games" }] });
      fireEvent.click(screen.getByLabelText(/Allow unknown software/));
      const body = await saveAnyway();
      expect(body.mode).toBe("allowlist");
      expect(body.rules).toEqual({ software: [{ name: "Zoom" }], allowUnknown: true });
    });

    describe("that has executable rules, which the editor never shows", () => {
      const executable = [{ name: "setup.exe" }];

      it("offers only to load the newer version, says why, and loads it", async () => {
        await openEditor(policy("blocklist", { software: [{ name: "Torrent" }] }));
        onServer = newer("allowlist", { software: [{ name: "Zoom" }], denied: [{ name: "Games" }], executable });
        type(screen.getByLabelText("Policy Name"), "Mine");
        save();
        const dialog = await screen.findByTestId("software-policy-changed-dialog");
        expect(dialog).toHaveTextContent(/executable rules, which this editor does not show, would mean the opposite/);
        expect(screen.queryByTestId("software-policy-save-anyway")).toBeNull();
        expect(screen.queryByText("Save anyway")).toBeNull();
        fireEvent.click(screen.getByTestId("software-policy-load-newer"));
        await waitFor(() => expect(screen.queryByTestId("software-policy-changed-dialog")).toBeNull());
        expect(screen.getByLabelText("Mode")).toHaveValue("allowlist");
        expect(screen.getByLabelText("Policy Name")).toHaveValue("Standard tools");
        expect(field("denied", 0, "Software name *")).toHaveValue("Games");
        expect(sentBodies()).toHaveLength(0);
        // The loaded version is what the next save starts from.
        type(field("denied", 0, "Reason"), "x");
        expect((await saved()).rules).toEqual({ denied: [{ name: "Games", reason: "x" }] });
      });

      it("keeps what was typed when the person goes back, and asks again", async () => {
        await openEditor(policy("blocklist", { software: [{ name: "Torrent" }] }));
        onServer = newer("allowlist", { software: [{ name: "Zoom" }], executable });
        type(screen.getByLabelText("Policy Name"), "Mine");
        save();
        fireEvent.click(await screen.findByText("Keep editing", { selector: "button" }));
        await waitFor(() => expect(screen.queryByTestId("software-policy-changed-dialog")).toBeNull());
        expect(screen.getByLabelText("Policy Name")).toHaveValue("Mine");
        save();
        expect(await screen.findByTestId("software-policy-load-newer")).toBeInTheDocument();
        expect(sentBodies()).toHaveLength(0);
      });

      it("under the same mode they keep their meaning, and the save can go on", async () => {
        await openEditor(policy("blocklist", { software: [{ name: "Torrent" }] }));
        onServer = newer("blocklist", { software: [{ name: "Zoom" }], executable });
        type(screen.getByLabelText("Policy Name"), "Mine");
        expect(await saveAnyway()).toMatchObject({ name: "Mine" });
      });
    });

    it("a new name leaves the other version's rules and mode alone", async () => {
      await openEditor(policy("blocklist", { software: [{ name: "Torrent" }] }));
      onServer = newer("allowlist", { software: [{ name: "Zoom" }], denied: [{ name: "Games" }] });
      type(screen.getByLabelText("Policy Name"), "Renamed");
      const body = await saveAnyway();
      expect(body).not.toHaveProperty("mode");
      expect(body).not.toHaveProperty("rules");
    });

    it("under the same mode, a list that was not edited here keeps the newer titles", async () => {
      await openEditor(policy("blocklist", { software: [{ name: "Torrent" }], approved: [{ name: "Slack" }] }));
      onServer = newer("blocklist", { software: [{ name: "Torrent" }], approved: [{ name: "Slack" }, { name: "Notion" }] });
      type(screen.getAllByPlaceholderText("Reason")[0]!, "x");
      expect(Object.keys((await saveAnyway()).rules!)).toEqual(["software"]);
    });
  });

  describe("the server's refusals stand at the row", () => {
    const REQUIRED = {
      code: "SOFTWARE_TITLE_REQUIRED",
      error: 'The rule "Torrent*" denies software that the rule "Torrent Pro" requires. Remove or narrow one of the two.',
    };
    const NOT_READY = { code: "SOFTWARE_LIST_ANSWERS_NOT_READY", error: "raw" };
    const stored = policy("allowlist", { software: [{ name: "Torrent Pro" }], denied: [{ name: "Games" }, { name: "Old" }] });

    it.each([
      ["required and denied", REQUIRED, /^The rule "Torrent\*" denies software that the rule "Torrent Pro" requires/],
      ["not ready", NOT_READY, /^Nothing was saved\. Some servers are still being updated\./],
      ["not storable", { code: "SOFTWARE_ANSWER_NOT_STORABLE", error: "raw" }, /^This version cannot store this answer yet/],
    ])("%s: at the new row, with the focus, and everything typed stays", async (_name, refusal, text) => {
      answer = () => json(refusal, 409);
      await openEditor(stored);
      type(screen.getByLabelText("Policy Name"), "Renamed");
      add("denied", "Torrent*");
      await saved();
      await waitFor(() => expect(field("denied", 2, "Software name *")).toHaveFocus());
      expect(field("denied", 2, "Software name *")).toHaveAccessibleDescription(text);
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: "error", message: expect.stringMatching(text) }));
      expect(screen.getByLabelText("Policy Name")).toHaveValue("Renamed");
      expect(field("denied", 2, "Software name *")).toHaveValue("Torrent*");

      // The next save answers it.
      answer = (body) => json({ data: { ...base, ...body } });
      save();
      await waitFor(() => expect(screen.queryByText("Edit Software Policy")).not.toBeInTheDocument());
    });

    describe("with the names of the title and the rule", () => {
      const named = (name: string, vendor: string | null, error = "Anything else.") =>
        ({ code: "SOFTWARE_TITLE_REQUIRED", error, titles: [{ name, vendor }], rule: { name: "Torrent & Co" } });
      const SAID = 'Nothing was saved. "Tool" cannot be denied, because the rule "Torrent & Co" requires it.';

      it.each([["a vendor", "Beta Inc", 2], ["no vendor", null, 0]] as const)(
        "finds the row by name and vendor, and says both names: %s",
        async (_name, vendor, index) => {
          // The text names the first one of that name, as an older page would take it.
          answer = () => json(named("Tool", vendor, 'The rule "Tool" denies software that the rule "Torrent & Co" requires.'), 409);
          await openEditor(policy("allowlist", {
            software: [{ name: "Torrent & Co" }],
            denied: [{ name: "Tool" }, { name: "Tool", vendor: "Alpha" }, { name: "Tool", vendor: "Beta Inc" }],
          }));
          type(screen.getAllByPlaceholderText("Reason")[0]!, "x");
          await saved();
          await waitFor(() => expect(field("denied", index, "Software name *")).toHaveFocus());
          expect(row("denied", index)).toHaveTextContent(SAID);
          expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining(SAID) }));
        },
      );

      it("compares them without letter case", async () => {
        answer = () => json(named("tool", "BETA inc"), 409);
        await openEditor(policy("allowlist", { software: [], denied: [{ name: "Tool", vendor: "Alpha" }, { name: "Tool", vendor: "Beta Inc" }] }));
        type(field("denied", 0, "Reason"), "x");
        await saved();
        await waitFor(() => expect(field("denied", 1, "Software name *")).toHaveFocus());
      });

      it("a title that the form does not hold stands at no row", async () => {
        answer = () => json(named("Tool", "Gamma", 'The rule "Tool" denies software that the rule "X" requires.'), 409);
        await openEditor(policy("allowlist", { software: [], denied: [{ name: "Tool", vendor: "Alpha" }] }));
        type(field("denied", 0, "Reason"), "x");
        await saved();
        await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining(SAID) })));
        expect(field("denied", 0, "Software name *")).not.toHaveAttribute("aria-invalid", "true");
      });
    });

    it("is not at a row where only the reason changed", async () => {
      answer = () => json(NOT_READY, 409);
      await openEditor(stored);
      type(field("denied", 0, "Reason"), "x");
      add("denied", "New");
      await saved();
      await waitFor(() => expect(field("denied", 2, "Software name *")).toHaveFocus());
      expect(field("denied", 0, "Software name *")).not.toHaveAttribute("aria-invalid", "true");
    });

    it("an allow rule that now requires a stored denial: at that denial", async () => {
      answer = () => json({ ...REQUIRED, error: REQUIRED.error.replace("Torrent*", "Old") }, 409);
      await openEditor(stored);
      type(screen.getAllByPlaceholderText("Software name *")[0]!, "Old");
      await saved();
      await waitFor(() => expect(field("denied", 1, "Software name *")).toHaveFocus());
    });

    it("a rule that the page cannot find is said in the message alone", async () => {
      answer = () => json({ ...REQUIRED, error: "Something else." }, 409);
      await openEditor(stored);
      type(screen.getAllByPlaceholderText("Software name *")[0]!, "Old");
      await saved();
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ message: "Something else." })));
      expect(screen.queryByText("Something else.")).not.toBeInTheDocument();
    });
  });

  describe("while a save is on its way", () => {
    const button = () => document.querySelector<HTMLButtonElement>('[role="dialog"] button[type="submit"]')!;
    const stored = policy("allowlist", { software: [{ name: "Zoom" }], denied: [{ name: "Games" }, { name: "Old" }] });
    /** Presses save and leaves the request open until the returned function answers it. */
    async function hold() {
      let settle!: (response: Response) => void;
      answer = () => new Promise<Response>((resolve) => { settle = resolve; });
      save();
      await waitFor(() => expect(sentBodies()).toHaveLength(1));
      return (response: Response) => settle(response);
    }

    it("nothing in the form changes, what was typed stays visible, and the values of the press are sent", async () => {
      const user = userEvent.setup();
      await openEditor(stored);
      add("denied", "New");
      type(screen.getByLabelText("Policy Name"), "Typed");
      const settle = await hold();

      for (const control of [
        screen.getByLabelText("Policy Name"), screen.getByLabelText("Mode"), screen.getByLabelText(/Allow unknown software/),
        field("denied", 2, "Software name *"), screen.getByTestId("policy-denied-add"), screen.getByTestId("policy-denied-remove-0"),
        screen.getAllByTitle("Remove rule")[0]!, screen.getByText("Add", { selector: "button" }),
      ]) expect(control).toBeDisabled();
      await user.type(field("denied", 2, "Software name *"), " later");
      await user.click(screen.getByTestId("policy-denied-remove-0"));
      await user.click(button());
      expect(screen.getByLabelText("Policy Name")).toHaveValue("Typed");
      expect(field("denied", 0, "Software name *")).toHaveValue("Games");
      expect(field("denied", 2, "Software name *")).toHaveValue("New");
      expect(screen.getByText("Cancel", { selector: "button" })).toBeEnabled();
      expect(sentBodies()).toHaveLength(1);
      expect(sentBodies()[0]).toMatchObject({ name: "Typed", rules: { denied: [{ name: "Games" }, { name: "Old" }, { name: "New" }] } });

      // After a refusal the form is as it was, and every value is still in it.
      settle(json({ code: "SOFTWARE_LIST_ANSWERS_NOT_READY", error: "raw" }, 409));
      await waitFor(() => expect(field("denied", 2, "Software name *")).toHaveFocus());
      expect(screen.getByLabelText("Mode")).toBeEnabled();
      answer = (body) => json({ data: { ...base, ...body } });
      const again = await saved();
      expect(again).toEqual(sentBodies()[0]);
    });

    it("a refusal without a row leaves the focus on the button, also for a save started in a field", async () => {
      await openEditor(stored);
      const name = screen.getByLabelText("Policy Name");
      type(name, "Typed");
      name.focus();
      const settle = await hold();
      expect(button()).toHaveFocus();
      settle(json({ error: "No." }, 500));
      await waitFor(() => expect(name).toBeEnabled());
      expect(button()).toHaveFocus();
      expect(button()).not.toHaveAttribute("aria-disabled", "true");
    });

    it("the read before the save counts too", async () => {
      await openEditor(stored);
      const answers = fetchMock.getMockImplementation()!;
      let settle!: (response: Response) => void;
      fetchMock.mockImplementation((url, init) =>
        url === "/software-policies/pol-1" && !init?.method ? new Promise<Response>((resolve) => { settle = resolve; }) : answers(url, init));
      type(screen.getByLabelText("Policy Name"), "Typed");
      save();
      await waitFor(() => expect(settle).toBeDefined());
      expect(screen.getByLabelText("Policy Name")).toBeDisabled();
      settle(json({ data: onServer }));
      await waitFor(() => expect(sentBodies()).toHaveLength(1));
    });
  });

  describe("a server that drops the list", () => {
    it("is said when it kept only a part, and the next save sends all of them", async () => {
      const part = policy("blocklist", { software: [{ name: "Zoom" }], approved: [{ name: "Slack" }] });
      answer = () => json({ data: part });
      await openEditor(policy("blocklist", { software: [{ name: "Zoom" }] }));
      add("approved", "Slack");
      add("approved", "Notion");
      await saved();
      await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: "warning", message: expect.stringMatching(/not all of its approved or denied titles/) }));
      onServer = part;
      answer = (body) => json({ data: { ...base, ...body } });
      expect((await saved()).rules).toEqual({ approved: [{ name: "Slack" }, { name: "Notion" }] });
    });

    it("is said when an edit of the other list lost a part of the stored titles", async () => {
      answer = () => json({ data: policy("blocklist", { software: [{ name: "Zoom", reason: "x" }], approved: [{ name: "Slack" }] }) });
      await openEditor(policy("blocklist", { software: [{ name: "Zoom" }], approved: [{ name: "Slack" }, { name: "Notion" }] }));
      type(screen.getAllByPlaceholderText("Reason")[0]!, "x");
      await saved();
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: "warning" })));
    });

    it("is not said when titles were taken out on purpose", async () => {
      await openEditor(policy("blocklist", { software: [{ name: "Zoom" }], approved: [{ name: "Slack" }, { name: "Notion" }] }));
      fireEvent.click(screen.getByTestId("policy-approved-remove-0"));
      await saved();
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: "success" })));
    });

    it("is said, and the form stays with what was typed", async () => {
      answer = () => json({ data: { ...base, mode: "blocklist", rules: { software: [{ name: "Zoom" }], allowUnknown: false } } });
      await openEditor(policy("blocklist", { software: [{ name: "Zoom" }] }));
      add("approved", "Slack");
      await saved();
      await waitFor(() =>
        expect(showToast).toHaveBeenCalledWith({ type: "warning", message: expect.stringMatching(/not all of its approved or denied titles/) }),
      );
      expect(showToast).toHaveBeenCalledTimes(1);
      expect(field("approved", 0, "Software name *")).toHaveValue("Slack");

      // The next save sends them again.
      onServer = policy("blocklist", { software: [{ name: "Zoom" }], allowUnknown: false });
      answer = (body) => json({ data: { ...base, ...body } });
      expect((await saved()).rules).toEqual({ approved: [{ name: "Slack" }] });
      await waitFor(() => expect(screen.queryByText("Edit Software Policy")).not.toBeInTheDocument());
    });

    it("is said for stored titles that an edit of the other list lost", async () => {
      answer = () => json({ data: { ...base, mode: "blocklist", rules: { software: [{ name: "Zoom", reason: "x" }] } } });
      await openEditor(policy("blocklist", { software: [{ name: "Zoom" }], approved: [{ name: "Slack" }] }));
      type(screen.getAllByPlaceholderText("Reason")[0]!, "x");
      await saved();
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: "warning" })));
      onServer = policy("blocklist", { software: [{ name: "Zoom", reason: "x" }] });
      answer = (body) => json({ data: { ...base, ...body } });
      expect((await saved()).rules).toEqual({ approved: [{ name: "Slack" }] });
    });

    it("a new policy stays open as the stored one, with its titles, and is not created twice", async () => {
      await openEditor(policy("blocklist", { software: [{ name: "Zoom" }] }));
      fireEvent.click(screen.getByText("Cancel", { selector: "button" }));
      fireEvent.click(screen.getByText("Create Policy", { selector: "button" }));
      type(await screen.findByLabelText("Policy Name"), "New");
      type(screen.getAllByPlaceholderText("Software name *")[0]!, "Zoom");
      add("approved", "Slack");
      const created = policy("blocklist", { software: [{ name: "Zoom" }] });
      answer = () => json({ data: created });
      fireEvent.click(screen.getByText("Create Policy", { selector: 'button[type="submit"]' }));
      expect(await screen.findByText("Edit Software Policy")).toBeInTheDocument();
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: "warning" }));
      expect(screen.getByLabelText("Policy Name")).toHaveValue("New");
      expect(field("approved", 0, "Software name *")).toHaveValue("Slack");
      onServer = created;
      answer = (body) => json({ data: { ...base, ...body } });
      expect((await saved()).rules).toEqual({ approved: [{ name: "Slack" }] });
      expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
      expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "PATCH")).toHaveLength(1);
    });
  });

  it("a new policy sends the titles of its mode", async () => {
    await openEditor(policy("blocklist", { software: [{ name: "Zoom" }] }));
    fireEvent.click(screen.getByText("Cancel", { selector: "button" }));
    fireEvent.click(screen.getByText("Create Policy", { selector: "button" }));
    type(await screen.findByLabelText("Policy Name"), "New");
    type(screen.getAllByPlaceholderText("Software name *")[0]!, "Zoom");
    add("approved", "Slack");
    fireEvent.click(screen.getByText("Create Policy", { selector: 'button[type="submit"]' }));
    await waitFor(() => expect(sentBodies()).toHaveLength(1));
    expect(sentBodies()[0]).toMatchObject({ mode: "blocklist", rules: { software: [{ name: "Zoom" }], approved: [{ name: "Slack" }] } });
    expect(sentBodies()[0]!.rules).not.toHaveProperty("denied");
  });
});
