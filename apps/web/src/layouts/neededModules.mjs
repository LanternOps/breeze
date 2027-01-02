// Which modules a part of the browser build needs, by the names that are imported. A file that only hands on what
// stands in others, such as the index of a package, brings what is asked for and not everything it lists.
const ALL = '*';
const text = (node) => node.name ?? node.value;

/** What is used of `import * as local`: `local.one`, `local.two`; everything when it is handed on as a whole. */
function members(code, local) {
  const name = local.replaceAll('$', '\\$');
  const uses = [...code.matchAll(new RegExp(`(?<![\\w$.])${name}(?![\\w$])(?:\\.([\\w$]+))?`, 'g'))].map((use) => use[1]);
  return uses.includes(undefined) ? [ALL] : uses;
}

function readNames({ code, importedIds }, parse) {
  const { body } = parse(code);
  const specs = [...new Set(body.filter((node) => node.source).map((node) => node.source.value))];
  // The builder lists the imported modules in the order of the source, each once, and behind them its own helpers.
  const sameOrder = importedIds.length >= specs.length && importedIds.slice(specs.length).every((id) => id.startsWith('\0'));
  if (!sameOrder) return { known: false };
  const idOf = (node) => importedIds[specs.indexOf(node.source.value)];
  const ownCode = body.filter((node) => node.type !== 'ImportDeclaration').map((node) => code.slice(node.start, node.end)).join('\n');
  const locals = new Map(), own = new Set(), handedOn = new Map(), stars = [], needs = [];
  for (const node of body) {
    if (node.type === 'ImportDeclaration') {
      const id = idOf(node), names = [];
      for (const one of node.specifiers) {
        if (one.type === 'ImportNamespaceSpecifier') {
          names.push(...members(ownCode, one.local.name));
          locals.set(one.local.name, { id, name: ALL });
        } else {
          const name = one.type === 'ImportSpecifier' ? text(one.imported) : 'default';
          names.push(name);
          locals.set(one.local.name, { id, name });
        }
      }
      needs.push({ id, names });
    } else if (node.type === 'ExportAllDeclaration') {
      if (node.exported) handedOn.set(text(node.exported), { id: idOf(node), name: ALL });
      else stars.push(idOf(node));
    } else if (node.type === 'ExportDefaultDeclaration') own.add('default');
  }
  for (const node of body.filter(({ type }) => type === 'ExportNamedDeclaration')) {
    for (const one of node.specifiers) {
      const from = node.source ? { id: idOf(node), name: text(one.local) } : locals.get(text(one.local));
      if (from) handedOn.set(text(one.exported), from);
      else own.add(text(one.exported));
    }
    if (node.declaration?.id) own.add(node.declaration.id.name);
    for (const one of node.declaration?.declarations ?? []) {
      // `export const { a } = …` is not read, so the module counts as a whole.
      if (one.id.type !== 'Identifier') return { known: false };
      own.add(one.id.name);
    }
  }
  return { known: true, own, handedOn, stars, needs };
}

/**
 * @param infoOf what the builder knows about a module (`getModuleInfo`)
 * @param parse the builder's parser
 * @returns a function that gives all modules that `start` needs.
 */
export function moduleWalker(infoOf, parse) {
  const read = new Map();
  const namesOf = (id) => {
    if (!read.has(id)) read.set(id, readNames(infoOf(id), parse));
    return read.get(id);
  };
  const canBeRead = (id) => Boolean(infoOf(id)?.code);
  const reaches = (id, name, seen = new Set()) => {
    if (seen.has(id) || !canBeRead(id)) return !seen.has(id);
    seen.add(id);
    const names = namesOf(id);
    return !names.known || names.own.has(name) || names.handedOn.has(name) || names.stars.some((next) => reaches(next, name, seen));
  };

  return (start) => {
    const needed = new Set(), asked = new Set(), queue = [];
    const ask = (id, name) => {
      if (asked.has(`${id}\n${name}`)) return;
      asked.add(`${id}\n${name}`);
      queue.push([id, name]);
    };
    /** The module itself, with what it imports for its own use. */
    const take = (id) => {
      if (needed.has(id)) return;
      needed.add(id);
      const names = namesOf(id);
      if (!names.known) for (const next of infoOf(id).importedIds) ask(next, ALL);
      else for (const need of names.needs) for (const name of need.names.length > 0 ? need.names : ['']) ask(need.id, name);
    };
    for (const id of start) ask(id, ALL);
    for (const [id, name] of queue) {
      if (!canBeRead(id)) continue;
      const names = namesOf(id);
      // What changes something when it is imported is needed with everything it names, asked for or not.
      const changesSomething = infoOf(id).moduleSideEffects !== false;
      if (!names.known || changesSomething || name === ALL) take(id);
      if (!names.known) continue;
      if (changesSomething) {
        for (const from of names.handedOn.values()) ask(from.id, '');
        for (const star of names.stars) ask(star, '');
      }
      if (name === ALL) {
        for (const from of names.handedOn.values()) ask(from.id, from.name);
        for (const star of names.stars) ask(star, ALL);
      } else if (name !== '') {
        const from = names.handedOn.get(name);
        const star = from || names.own.has(name) ? undefined : names.stars.find((next) => reaches(next, name));
        if (from) ask(from.id, from.name);
        else if (star) ask(star, name);
        else take(id);
      }
    }
    return needed;
  };
}
