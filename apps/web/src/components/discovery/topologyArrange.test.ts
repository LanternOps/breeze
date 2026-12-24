import cytoscape from 'cytoscape';
import fcose from 'cytoscape-fcose';
import { beforeAll, describe, expect, it } from 'vitest';
import { arrangeUnplaced } from './topologyArrange';

// The real library, without a canvas: what the map draws when nothing was placed by hand.
beforeAll(() => { cytoscape.use(fcose); });

const HOSTS = Array.from({ length: 12 }, (_, i) => `h${i}`);
const graph = (placed: Record<string, { x: number; y: number }> = {}) =>
  cytoscape({
    headless: true,
    styleEnabled: true,
    elements: [
      { data: { id: 'group:a' } },
      ...HOSTS.map((id, i) => ({
        data: { id, ...(i < 6 ? { parent: 'group:a' } : {}) },
        ...(placed[id] ? { position: placed[id] } : {}),
      })),
      { data: { id: 'e1', source: 'h0', target: 'h1' } },
      { data: { id: 'e2', source: 'h1', target: 'h7' } },
    ],
    layout: { name: 'preset' },
  });
const spots = (cy: cytoscape.Core) => HOSTS.map((id) => { const p = cy.getElementById(id).position(); return { x: p.x, y: p.y }; });
const nearest = (points: Array<{ x: number; y: number }>) =>
  Math.min(...points.flatMap((p, i) => points.slice(i + 1).map((q) => Math.hypot(p.x - q.x, p.y - q.y))));

describe('arrangeUnplaced', () => {
  it('starts from every node on one point, and spreads them', () => {
    const cy = graph();
    expect(nearest(spots(cy))).toBe(0);
    arrangeUnplaced(cy, new Set());
    expect(spots(cy).every((p) => Number.isFinite(p.x) && Number.isFinite(p.y))).toBe(true);
    expect(nearest(spots(cy))).toBeGreaterThan(20);
  });

  it('draws the same map each time', () => {
    const [a, b] = [graph(), graph()];
    arrangeUnplaced(a, new Set());
    arrangeUnplaced(b, new Set());
    expect(spots(a)).toEqual(spots(b));
  });

  it('leaves what was placed by hand where it is, and puts the rest clear of it', () => {
    const placed = { h0: { x: 100, y: 50 }, h7: { x: 400, y: 300 } };
    const cy = graph(placed);
    arrangeUnplaced(cy, new Set(Object.keys(placed)));
    expect(cy.getElementById('h0').position()).toMatchObject(placed.h0);
    expect(cy.getElementById('h7').position()).toMatchObject(placed.h7);
    expect(nearest(spots(cy))).toBeGreaterThan(20);
    expect(Math.min(...HOSTS.filter((id) => !(id in placed)).map((id) => cy.getElementById(id).position().y))).toBeGreaterThan(300);
  });

  it('does nothing when everything is placed', () => {
    const placed = Object.fromEntries(HOSTS.map((id, i) => [id, { x: i * 50, y: 0 }]));
    const cy = graph(placed);
    arrangeUnplaced(cy, new Set(HOSTS));
    expect(spots(cy)).toEqual(HOSTS.map((id) => placed[id]));
  });
});
