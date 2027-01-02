# Import MIB files to build SNMP templates (#16109)

Status: plan only. Code waits until after 1.0. A prototype of the parser is kept on a branch for the first code PR.

## Goal

Upload a vendor MIB, search or browse its objects by name, and add the picked ones to an SNMP template with OID, name, type and description filled in.

Acceptance (from the issue):

- A MIB that depends on another MIB says which one is missing.
- A file that can't be read shows an error and saves nothing.
- Imported objects appear in the OID browser, only for the tenant that uploaded them.

## 1. Parser

**Decision: a small parser of our own, in TypeScript, run in a worker thread.**

The API is TypeScript, so the obvious library is `net-snmp` (MIT), which includes a MIB module store. It was tried (3.29.3) with generated files:

| Input | Result |
|---|---|
| Small valid module | Parsed |
| Import from a module that isn't loaded | Throws `Cannot read properties of undefined`; does not name the module |
| Two objects that parent each other | Throws `Cannot convert undefined or null to object` |
| Garbage, or an unterminated string | Returns zero objects without an error |
| 1,000 objects (47 KB) | 0.5 s |
| 4,000 objects (194 KB) | 5.5 s |
| 8,000 objects (390 KB) | 22 s |

Time grows much faster than file size, and two of the three acceptance points would need work around the library.

| Option | For | Against |
|---|---|---|
| Own parser (chosen) | Linear time, clear errors, limits built in, no new dependency | We maintain it; vendor MIBs often bend the standard |
| `net-snmp` module store | Already written, MIT | The results above |
| Go `gosmi` (MIT) or `gomib` (MIT) | Made for MIBs (not tried here) | Needs a Go binary or service beside the API |

The parser reads only what a template needs: `DEFINITIONS`, `IMPORTS`, `OBJECT IDENTIFIER`, `MODULE-IDENTITY`, `OBJECT-IDENTITY`, `OBJECT-TYPE` and `TEXTUAL-CONVENTION`. Other macros are skipped to their assignment. One pass tokenizes; a second resolves names with a visited set, so a cycle is reported instead of followed.

Behaviour that real vendor files need:

- A file that reuses a name keeps every object. Where the reused name is also a parent, the numbers under it can be ambiguous.
- An import that only names a macro (`OBJECT-TYPE`, `TEXTUAL-CONVENTION` and so on) does not require that module.

Limits:

| Limit | Value |
|---|---|
| File size | 16 MB |
| Objects per file | 50,000 |
| OID depth | 128 (the SNMP maximum) |
| Description length | 4,000 characters, then cut |
| Parse time | 5 s, then the worker is terminated |
| Worker memory | capped with `resourceLimits` |

The worker follows `services/scriptProposals/regexMatchTimeout.ts`. Uploads are rate limited, and the route needs its own rule in the body-limit gate.

### Trial against vendor MIBs

A prototype of the parser was run over the public MIB collections of LibreNMS and Netdisco (10,258 files, some of them not MIBs). 9,813 parsed and resolved; the other failures were not all examined.

- Aruba, HP/HPE, Juniper, Lenovo, Supermicro, Ubiquiti and Dell: every module parsed.
- Cisco and IBM: four files need `RFC1315-MIB`, which neither collection has.
- OIDs were compared with the C `net-snmp` tool `snmptranslate`, up to 400 objects per file for the vendors above: about 215,000 agree and 8 differ, all in one Dell file that reuses a table name. It gave no answer for 40 IBM objects.
- The largest file timed, 11.7 MB with 15,489 definitions, took about 0.3 s. One file of about 48 MB is over the size limit.
- 20,000 damaged copies of one HP file caused no crashes.
- EnGenius is in neither collection and was not tested.

The vendor files were used for testing only and are not part of the repository.

## 2. Storage

**Decision: keep the parsed objects, not the file.**

Many vendor MIBs may not be passed on, and keeping only what we use means there is no file to download or leak. The cost: a better parser later can't re-read old uploads, so people upload again.

Two tables, both owned by exactly one of an organization or a partner (`org_id` XOR `partner_id`):

- `snmp_mib_modules`: owner, module name, SHA-256 of the upload, imported module names, object count, uploader, time.
- `snmp_mib_objects`: module id, owner, OID, name, kind (scalar, column, table, node), syntax, access, status, description.

Rows rather than `jsonb`, so the OID browser can search in the database.

- One module name per owner. Uploading it again replaces it in one transaction.
- Deleting a module does not change templates: a template holds a copy of each picked object.
- A partner-wide module is readable by that partner's organizations and writable only through `canManagePartnerWidePolicies`.
- An organization's module is visible to that organization and the partner that manages it.
- Writes need the same permission and MFA as creating a template, and are audited.

Registration: one dual-axis RLS policy in the creating migration, `DUAL_AXIS_TENANT_TABLES`, the org cascade list, the org merge registry (with a rule for two orgs holding the same module name) and the tenant export policy.

`snmp_templates` stays organization-owned. Partner-wide templates are a separate change.

## 3. Dependencies

Imports resolve in this order: bundled modules, then modules of the same owner, then (for an organization) its partner's modules. Never another tenant's.

If any are missing, nothing is saved and the error lists **all** the missing module names. Several files can be uploaded together, and they are ordered by their imports.

Proposed bundle:

- Base: `SNMPv2-SMI`, `SNMPv2-TC`, `SNMPv2-CONF`, `SNMPv2-MIB`, `RFC1155-SMI`, `RFC1213-MIB`, `RFC-1212`, `RFC-1215`
- Network: `IF-MIB`, `IANAifType-MIB`, `SNMP-FRAMEWORK-MIB`, `INET-ADDRESS-MIB`, `IP-MIB`, `ENTITY-MIB`, `BRIDGE-MIB`
- Common devices: `HOST-RESOURCES-MIB`, `Printer-MIB`, `IANA-PRINTER-MIB`, `UPS-MIB`

Bundled modules ship as files in the repository, read by the same parser, with no tenant rows. Before adding each one, check and record its redistribution terms. A module whose terms don't allow it is left out.

## 4. API and web

- `POST /snmp/mibs` (one or more files, `ownerScope`), `GET /snmp/mibs`, `DELETE /snmp/mibs/:id`.
- `GET /snmp/oids/browse` also searches visible MIB objects, and can filter by module.
- The template editor gets an upload action and a module filter.
- Picking a scalar adds `<oid>.0` with mode `get`. Picking a table column adds the column OID with mode `walk`. Tables and plain nodes can be browsed but not added.

## 5. Order of work

1. Parser, limits and bundled modules, with tests.
2. Tables, RLS, registrations and routes.
3. OID browser and template editor.

## Tests

- Parser: valid modules, each missing import named, cycle, garbage, unterminated string, every limit, and a time check at 20,000 objects.
- Real Postgres: cross-organization and cross-partner reads and forged writes are refused; exactly one owner; cascade, merge and export contracts.
- Routes: a failed upload saves nothing; replace; delete leaves templates alone.

## Decisions from review

1. The parser is our own, not a Go library.
2. Only the parsed objects are kept, not the file. Uploading again after a parser fix is acceptable.
3. Partner-wide upload is in the first version.

## To fix in the first code PR

Found in review of the prototype:

- `WELL_KNOWN[first.name]` also finds built-in names such as `constructor`, so a file with that parent name ends in a `TypeError` instead of a `MibError`. Use a `Map`.
- The parts of an OID are not checked. A negative number or a hex value (`'FF'H`) gets through and gives an invalid OID.
