import "@/lib/i18n";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** The fields of the Google and Microsoft 365 cards stay open while a save runs, and the read after it fills them. */

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock("../../stores/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../stores/auth")>()),
  fetchWithAuth,
  registerOrgIdProvider: vi.fn(),
}));
vi.mock("@/lib/authScope", async (importOriginal) => {
  const claims = { scope: "partner", orgId: null, partnerId: "p-1" };
  return {
    ...(await importOriginal<typeof import("@/lib/authScope")>()),
    useJwtClaims: () => ({ status: "resolved", claims }),
    getJwtClaims: () => claims,
  };
});
vi.mock("../shared/Toast", () => ({ showToast: vi.fn() }));

import { PageWithGuard, asksBeforeLeaving } from "../settings/unsavedFormsFixture";
import { useAuthStore } from "../../stores/auth";
import { useOrgStore } from "../../stores/orgStore";
import GoogleWorkspaceIntegration from "./GoogleWorkspaceIntegration";
import M365Integration from "./M365Integration";
import { answerFrom, json, typedServer } from "./typedFixture";

let server: ReturnType<typeof typedServer>;

beforeEach(() => {
  useAuthStore.setState({ user: { id: "u-1", canManagePartnerWide: true, permissions: [{ resource: "*", action: "*" }] } as never });
  useOrgStore.setState({ currentOrgId: "org-a", allOrgs: false, organizations: [{ id: "org-a", name: "Acme" }] as never });
  server = typedServer();
  answerFrom(fetchWithAuth, () => server);
});
afterEach(() => {
  cleanup();
  useAuthStore.setState({ user: null });
  vi.restoreAllMocks();
});

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const TENANT = "22222222-2222-4222-8222-222222222222";

/** `first` and `second` are filled from the server; `kept` is how the server answers what was typed into `first`. */
const CARDS = [
  {
    card: "Google Workspace", Card: GoogleWorkspaceIntegration, route: "/google/connection",
    first: { key: "customerDomain", typed: "Second.example.com", kept: "second.example.com" },
    second: { typed: "root@example.com", later: "later@example.com" }, show: "Show key",
  },
  {
    card: "Microsoft 365", Card: M365Integration, route: "/m365/connection",
    first: { key: "tenantId", typed: ` ${TENANT}`, kept: TENANT },
    second: { typed: "app-2", later: "app-3" }, show: "Show secret",
  },
];

describe.each(CARDS)("$card", ({ Card, route, first, second, show }) => {
  const field = (index: number) => document.querySelectorAll<HTMLInputElement>("fieldset input, fieldset textarea")[index]!;
  const type = (index: number, value: string) => fireEvent.change(field(index), { target: { value } });

  /** Types into every field and presses Save. The answer waits for the returned function. */
  const startSave = async () => {
    render(<PageWithGuard><Card /></PageWithGuard>);
    await settle();
    type(0, first.typed);
    type(1, second.typed);
    type(2, "typed-secret");
    const save = server[`POST ${route}`]!;
    let answer = () => {};
    const waits = new Promise<void>((resolve) => { answer = resolve; });
    server[`POST ${route}`] = async (init) => {
      await waits;
      return save({ ...init, body: JSON.stringify({ ...JSON.parse(String(init?.body)), [first.key]: first.kept }) });
    };
    press("Update connection");
    await settle();
    return async () => { answer(); await settle(); };
  };

  it("keeps what is typed while the save runs, and fills the rest from the server", async () => {
    const answer = await startSave();
    type(1, second.later);
    type(2, "another-secret");
    press(show);
    await answer();
    expect(field(0)).toHaveValue(first.kept);
    expect(field(1)).toHaveValue(second.later);
    expect(field(2)).toHaveValue("another-secret");
    expect(screen.queryByRole("button", { name: show })).toBeNull();
    expect(asksBeforeLeaving()).toBe(true);
  });

  it("keeps what is typed while the read after it runs", async () => {
    const answer = await startSave();
    const read = server[`GET ${route}`]!;
    let arrive = () => {};
    const waits = new Promise<void>((resolve) => { arrive = resolve; });
    server[`GET ${route}`] = async () => { await waits; return read(); };
    await answer();
    expect(field(2)).toHaveValue("");
    type(1, second.later);
    type(2, "another-secret");
    arrive();
    await settle();
    expect(field(0)).toHaveValue(first.kept);
    expect(field(1)).toHaveValue(second.later);
    expect(field(2)).toHaveValue("another-secret");
  });

  it("keeps it over a read that fails and is asked for again", async () => {
    const answer = await startSave();
    const read = server[`GET ${route}`]!;
    server[`GET ${route}`] = () => json({ error: "busy" }, 500);
    type(1, second.later);
    await answer();
    server[`GET ${route}`] = read;
    press(/Retry|Try again/);
    await settle();
    expect(field(0)).toHaveValue(first.kept);
    expect(field(1)).toHaveValue(second.later);
  });

  it("with nothing typed meanwhile the form is as the server has it, and holds nothing", async () => {
    const answer = await startSave();
    await answer();
    expect(field(0)).toHaveValue(first.kept);
    expect(field(1)).toHaveValue(second.typed);
    expect(field(2)).toHaveValue("");
    expect(asksBeforeLeaving()).toBe(false);
  });
});
