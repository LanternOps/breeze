import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import SiteMappingCard from "./SiteMappingCard";
import { mapKey } from "./unifiTypes";
import type { SiteGroup, UnifiHostOption, UnifiSiteSuggestion } from "./unifiTypes";

const groups: SiteGroup[] = [
  { id: "o1", name: "Acme", isInternal: false, sites: [{ id: "o1-a", name: "Acme HQ", orgId: "o1" }] },
  { id: "o2", name: "Zeta", isInternal: false, sites: [{ id: "o2-a", name: "Zeta Office", orgId: "o2" }] },
];

const hosts: UnifiHostOption[] = [
  {
    id: "h1",
    name: "ACME-HOST",
    model: "UniFi Express 7",
    sites: [
      { id: "s1", name: "Branch A" },
      { id: "s2", name: "Branch B" },
    ],
  },
];

const matchSuggestion: UnifiSiteSuggestion = {
  status: "match",
  orgId: "o1",
  orgName: "Acme",
  tier: "code",
  matchKey: "biesc",
};

function Harness({
  suggestions = new Map<string, UnifiSiteSuggestion>(),
  hostsSummary = null,
  onAcceptSuggestion,
  onAcceptSuggestions,
}: {
  suggestions?: ReadonlyMap<string, UnifiSiteSuggestion>;
  hostsSummary?: { unmapped: number; suggested: number } | null;
  onAcceptSuggestion?: (key: string, orgId: string) => void;
  onAcceptSuggestions?: (keys: string[]) => void;
}) {
  const [selection, setSelection] = useState<Record<string, string>>({});
  return (
    <SiteMappingCard
      variant="cloud"
      hosts={hosts}
      hostsLoading={false}
      hostsError={null}
      hostsComplete
      hostKeys={[]}
      siteSuggestions={suggestions}
      onAcceptSuggestion={onAcceptSuggestion}
      onAcceptSuggestions={onAcceptSuggestions}
      hostsSummary={hostsSummary}
      selection={selection}
      setSelection={setSelection}
      sitesByOrg={groups}
      savingMappings={false}
      onRefresh={() => {}}
      onSave={() => {}}
      mappingsState="ready"
      onRetryMappings={() => {}}
    />
  );
}

const selects = () =>
  Array.from(screen.getAllByTestId("unifi-mapping-select")) as HTMLSelectElement[];

describe("SiteMappingCard cloud variant", () => {
  it("hides the summary line when the API gives no summary", () => {
    render(<Harness />);
    expect(screen.queryByTestId("unifi-mapping-summary")).toBeNull();
  });

  it("shows the summary line with the API's counts", () => {
    render(<Harness hostsSummary={{ unmapped: 2, suggested: 1 }} />);
    expect(screen.getByTestId("unifi-mapping-summary")).toHaveTextContent(
      "2 unmapped · 1 suggested",
    );
  });

  it("hides the review button when nothing matched", () => {
    render(<Harness />);
    expect(screen.queryByTestId("unifi-mapping-review-suggestions")).toBeNull();
  });

  it("shows the review button with the count of plain matches only", () => {
    render(
      <Harness
        suggestions={new Map<string, UnifiSiteSuggestion>([
          [mapKey("h1", "s1"), matchSuggestion],
          [
            mapKey("h1", "s2"),
            {
              status: "ambiguous",
              candidates: [
                { orgId: "o1", orgName: "Acme" },
                { orgId: "o2", orgName: "Zeta" },
              ],
              tier: "normalized",
              matchKey: "branch",
            },
          ],
        ])}
      />,
    );
    // Only the match row is reviewable; the ambiguous row is blocked, not counted.
    expect(screen.getByTestId("unifi-mapping-review-suggestions")).toHaveTextContent(
      "Review 1 suggested match",
    );
  });

  it("bulk-confirms the checked rows through onAcceptSuggestions", () => {
    const onAcceptSuggestions = vi.fn();
    render(
      <Harness
        suggestions={new Map([[mapKey("h1", "s1"), matchSuggestion]])}
        onAcceptSuggestions={onAcceptSuggestions}
      />,
    );
    fireEvent.click(screen.getByTestId("unifi-mapping-review-suggestions"));
    const confirm = screen.getByTestId("unifi-mapping-review-confirm");
    fireEvent.click(confirm);
    expect(onAcceptSuggestions).toHaveBeenCalledWith([mapKey("h1", "s1")]);
  });

  it("shows the host name in the review chip when the host name produced the match", () => {
    render(
      <Harness
        suggestions={new Map([
          [mapKey("h1", "s1"), { ...matchSuggestion, matchedOn: "host" as const }],
        ])}
      />,
    );
    fireEvent.click(screen.getByTestId("unifi-mapping-review-suggestions"));
    // The chip shows the host name "ACME-HOST", not the generic site name "Branch A".
    const modal = screen.getByTestId("unifi-mapping-review-modal");
    expect(modal).toHaveTextContent("ACME-HOST");
    expect(modal).not.toHaveTextContent("Branch A");
  });

  it("shows the site name in the review chip when the site name produced the match", () => {
    render(
      <Harness
        suggestions={new Map([
          [mapKey("h1", "s1"), { ...matchSuggestion, matchedOn: "site" as const }],
        ])}
      />,
    );
    fireEvent.click(screen.getByTestId("unifi-mapping-review-suggestions"));
    expect(screen.getByTestId("unifi-mapping-review-modal")).toHaveTextContent("Branch A");
  });

  it("restricts an unmapped ambiguous row's dropdown to its candidates", () => {
    render(
      <Harness
        suggestions={new Map([
          [
            mapKey("h1", "s2"),
            {
              status: "ambiguous",
              candidates: [{ orgId: "o2", orgName: "Zeta" }],
              tier: "normalized",
              matchKey: "branch",
            },
          ],
        ])}
      />,
    );
    // Row 1 (s1) has no suggestion: full list. Row 2 (s2) is ambiguous: only Zeta.
    const [first, second] = selects();
    expect(
      Array.from(first.querySelectorAll("optgroup")).map((g) => g.label),
    ).toEqual(["Acme", "Zeta"]);
    expect(
      Array.from(second.querySelectorAll("optgroup")).map((g) => g.label),
    ).toEqual(["Zeta"]);
  });

  it("restores the full dropdown once the person picks a site", () => {
    render(
      <Harness
        suggestions={new Map([
          [
            mapKey("h1", "s2"),
            {
              status: "ambiguous",
              candidates: [{ orgId: "o2", orgName: "Zeta" }],
              tier: "normalized",
              matchKey: "branch",
            },
          ],
        ])}
      />,
    );
    const [, second] = selects();
    // The restricted dropdown only offers the candidate's site; picking it
    // must restore the full list for the next edit.
    fireEvent.change(second, { target: { value: "o2-a" } });
    expect(
      Array.from(second.querySelectorAll("optgroup")).map((g) => g.label),
    ).toEqual(["Acme", "Zeta"]);
  });

  it("renders the contested chip instead of dropping the signal", () => {
    render(
      <Harness
        suggestions={new Map([
          [
            mapKey("h1", "s1"),
            {
              status: "contested",
              orgId: "o1",
              orgName: "Acme",
              tier: "exact",
              matchKey: "branch a",
              contestedWith: [{ unifiHostId: "h2", unifiSiteId: "s9", unifiSiteName: "Other Site", unifiHostName: "Other Host" }],
            },
          ],
        ])}
      />,
    );
    expect(screen.getByTestId("unifi-mapping-suggestion-contested")).toHaveTextContent(
      "Also matches Other Site",
    );
  });

  it("accepts a single suggestion through onAcceptSuggestion", () => {
    const onAcceptSuggestion = vi.fn();
    render(
      <Harness
        suggestions={new Map([[mapKey("h1", "s1"), matchSuggestion]])}
        onAcceptSuggestion={onAcceptSuggestion}
      />,
    );
    fireEvent.click(screen.getByTestId("unifi-mapping-suggestion-chip-accept"));
    expect(onAcceptSuggestion).toHaveBeenCalledWith(mapKey("h1", "s1"), "o1");
  });
});