import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// #14295: WiX `light.exe` runs ICE69 on every MSI. A `[#FileId]` reference in a
// component's registry value, shortcut or INI entry must name a file in the same
// feature as that component, or the link fails (LGHT0204). The Viewer's
// breeze:// handler (#12217) referenced `[#Path]` from component RegistryEntries
// (feature MainProgram) while file Path sits in component Path (features
// ShortcutsFeature and Environment), and the Windows Viewer MSI stopped
// building. Only the Release workflow builds the MSI, so the tag build was the
// first to see it.
//
// The rule checked here is stricter than ICE69 and needs no feature model: a
// `[#FileId]` inside a <Component> names a <File> in that same <Component>. A
// same-feature, different-component reference passes ICE69 with a warning, so
// it is not allowed either. `[!FileId]` (the 8.3 short path) is not checked:
// ICE69 ignores it, and the stock Tauri template uses it across components.

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

// Every app whose tauri.conf.json points the WiX bundler at its own template.
function customWixTemplates() {
  const appsDir = join(REPO_ROOT, 'apps');
  const templates = [];
  for (const app of readdirSync(appsDir).sort()) {
    const conf = join(appsDir, app, 'src-tauri', 'tauri.conf.json');
    if (!existsSync(conf)) continue;
    const template = JSON.parse(readFileSync(conf, 'utf8')).bundle?.windows?.wix?.template;
    if (template) templates.push(join(appsDir, app, 'src-tauri', template));
  }
  return templates;
}

const lineAt = (source, index) => source.slice(0, index).split('\n').length;

// Returns one finding per `[#FileId]` inside a <Component> that does not name a
// <File> declared in that same <Component>.
function crossComponentFileRefs(wxs) {
  // Blank out comments but keep their newlines, so line numbers stay true.
  const source = wxs.replace(/<!--[\s\S]*?-->/g, (comment) => comment.replace(/[^\n]/g, ' '));
  const tokens = /<(\/?)Component\b([^>]*?)(\/?)>|<File\b([^>]*)>|\[#([^\]\s]+)\]/g;

  const fileOwner = new Map();
  const refs = [];
  let current = null;
  for (const match of source.matchAll(tokens)) {
    const [, closing, componentAttrs, selfClosing, fileAttrs, ref] = match;
    if (componentAttrs !== undefined) {
      if (closing) {
        current = null;
      } else {
        const id = /\bId="([^"]+)"/.exec(componentAttrs)?.[1] ?? `<anonymous line ${lineAt(source, match.index)}>`;
        current = selfClosing ? null : id;
      }
    } else if (fileAttrs !== undefined) {
      const id = /\bId="([^"]+)"/.exec(fileAttrs)?.[1];
      if (id) fileOwner.set(id, current);
    } else if (ref !== undefined && current !== null) {
      refs.push({ ref, component: current, line: lineAt(source, match.index) });
    }
  }

  return refs
    .filter(({ ref, component }) => fileOwner.get(ref) !== component)
    .map(({ ref, component, line }) => ({
      line,
      ref,
      component,
      fileComponent: fileOwner.has(ref) ? fileOwner.get(ref) : null,
    }));
}

test('checker: a [#file] reference in another component is reported', () => {
  const wxs = `
    <Component Id="RegistryEntries" Guid="*">
      <RegistryValue Type="string" Value="&quot;[#Path]&quot; &quot;%1&quot;" />
    </Component>
    <Component Id="Path" Guid="{{path_component_guid}}" Win64="$(var.Win64)">
      <File Id="Path" Source="{{main_binary_path}}" KeyPath="yes" Checksum="yes"/>
    </Component>`;
  assert.deepEqual(crossComponentFileRefs(wxs), [
    { line: 3, ref: 'Path', component: 'RegistryEntries', fileComponent: 'Path' },
  ]);
});

test('checker: a [#file] reference to a file the template never declares is reported', () => {
  const wxs = `<Component Id="A"><RegistryValue Value="[#Missing]" /></Component>`;
  assert.deepEqual(crossComponentFileRefs(wxs), [
    { line: 1, ref: 'Missing', component: 'A', fileComponent: null },
  ]);
});

test('checker: same-component [#file], [!file] across components, and refs outside components pass', () => {
  const wxs = `
    <!-- a comment may mention [#Path] freely -->
    <CustomAction Id="Launch" ExeCommand="[#Path]" />
    <Component Id="Path">
      <File Id="Path" Source="x" KeyPath="yes"/>
      <RegistryValue Type="string" Value="&quot;[#Path]&quot;,0" />
    </Component>
    <Component Id="ApplicationShortcut">
      <Shortcut Id="S" Target="[!Path]" />
    </Component>
    <ComponentRef Id="Path"/>`;
  assert.deepEqual(crossComponentFileRefs(wxs), []);
});

test('finds the custom Tauri WiX templates (viewer and helper)', () => {
  const found = customWixTemplates().map((path) => relative(REPO_ROOT, path));
  assert.ok(found.includes('apps/viewer/src-tauri/wix/main.wxs'), `found: ${found.join(', ')}`);
  assert.ok(found.includes('apps/helper/src-tauri/wix/main.wxs'), `found: ${found.join(', ')}`);
});

for (const template of customWixTemplates()) {
  const name = relative(REPO_ROOT, template);
  test(`${name}: every [#FileId] sits in the <Component> that declares that <File> (ICE69)`, () => {
    const findings = crossComponentFileRefs(readFileSync(template, 'utf8'));
    assert.deepEqual(
      findings,
      [],
      findings
        .map(({ line, ref, component, fileComponent }) =>
          `${name}:${line}: [#${ref}] in component ${component}, but file ${ref} is in ${fileComponent ?? 'no component of this template'}`)
        .join('\n'),
    );
  });
}
