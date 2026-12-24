import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@/lib/i18n";

// The auth store and authScope are real: a directly opened page has no token at
// first paint. No read answers, so nothing but the token redraws the components.
const fetchMock = vi.hoisted(() => vi.fn((..._args: unknown[]) => new Promise(() => {})));
vi.mock("../../stores/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../stores/auth")>()),
  fetchWithAuth: fetchMock,
}));

import { useAuthStore } from "../../stores/auth";
import { useOrgStore } from "../../stores/orgStore";
import BackupProvidersIntegration from "./BackupProvidersIntegration";
import EdrProvidersIntegration from "./EdrProvidersIntegration";
import M365CustomerGraphReadCard from "./M365CustomerGraphReadCard";
import Pax8Integration from "./Pax8Integration";
import UnifiIntegration from "./UnifiIntegration";

function tokenArrives(claims: Record<string, unknown>) {
  act(() => useAuthStore.setState({
    tokens: { accessToken: `h.${btoa(JSON.stringify(claims))}.s`, expiresInSeconds: 900 },
  }));
}
const ORG = { scope: "organization", orgId: "org-1" };

describe("integrations opened before the access token is there", () => {
  beforeEach(() => {
    fetchMock.mockClear();
    useAuthStore.setState({ tokens: null });
    useOrgStore.setState({ currentOrgId: null, organizations: [] });
  });
  afterEach(() => useAuthStore.setState({ tokens: null }));

  it.each([
    ["EDR", EdrProvidersIntegration, "edr-providers-org-scope"],
    ["backup", BackupProvidersIntegration, "backup-providers-org-scope"],
    ["Pax8", Pax8Integration, "pax8-org-scope"],
    ["UniFi", UnifiIntegration, "unifi-org-scope"],
  ])("says that the %s integration is for partner accounts to an organization user", (_name, Panel, testId) => {
    render(<Panel />);
    expect(screen.queryByTestId(testId)).toBeNull();
    tokenArrives(ORG);
    expect(screen.getByTestId(testId)).toBeInTheDocument();
  });

  it("reads the Microsoft 365 connection of an organization user's own organization", async () => {
    render(<M365CustomerGraphReadCard />);
    expect(fetchMock).not.toHaveBeenCalledWith("/m365/connections?orgId=org-1");
    tokenArrives(ORG);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/m365/connections?orgId=org-1"));
  });
});
