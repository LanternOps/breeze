import type cytoscape from 'cytoscape';

const SEED_GAP = 80;
const CLEARANCE = 120;

/**
 * Gives every node without a saved position a place of its own. A `preset`
 * layout leaves such nodes on one point, so a map nobody arranged by hand showed
 * a single dot. Nodes that were placed stay where they are; the others go below
 * them. The start is a fixed grid, not a random one: the same map looks the same
 * at every visit.
 */
export function arrangeUnplaced(cy: cytoscape.Core, placed: ReadonlySet<string>): void {
  const devices = cy.nodes().filter((n) => !n.isParent());
  const loose = devices.filter((n) => !placed.has(n.id()));
  if (loose.empty()) return;

  const columns = Math.ceil(Math.sqrt(loose.length));
  loose.forEach((node, i) => {
    node.position({ x: (i % columns) * SEED_GAP, y: Math.floor(i / columns) * SEED_GAP });
  });

  // A subnet box takes part only when all it holds is loose: moving a box moves what is in it.
  const boxes = cy.nodes().filter((n) => n.isParent() && n.children().filter((c) => placed.has(c.id())).empty());
  const moving = loose.union(boxes);
  const links = cy.edges().filter((e) => loose.contains(e.source()) && loose.contains(e.target()));
  moving
    .union(links)
    .layout({
      name: 'fcose',
      animate: false,
      randomize: false,
      fit: false,
      // The name under a node needs room of its own, also between nodes without a link.
      nodeDimensionsIncludeLabels: true,
      tilingPaddingVertical: 24,
      tilingPaddingHorizontal: 24,
    } as cytoscape.LayoutOptions)
    .run();

  const fixed = devices.not(loose);
  if (fixed.empty()) return;
  const above = fixed.boundingBox();
  const own = loose.boundingBox();
  const dx = above.x1 - own.x1;
  const dy = above.y2 + CLEARANCE - own.y1;
  loose.forEach((node) => {
    const { x, y } = node.position();
    node.position({ x: x + dx, y: y + dy });
  });
}
