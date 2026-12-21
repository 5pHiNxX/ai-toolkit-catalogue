# AI Toolkit catalog template

Create and maintain **your own** catalog of reusable skill instructions, skillsets, profiles, and agents. A catalog is data consumed by the separately installed AI Toolkit plugin; it is not itself a plugin or an npm package to install in OpenCode.

This template starts empty: it contains no contributed skills or agents, and no default staff content is downloaded. Its initial external lock is:

```json
{ "version": 2, "skills": {} }
```

You choose and review everything you add. The [AI Toolkit plugin](https://github.com/5pHiNxX/ai-toolkit-plugin) is currently **not published to npm**: the `ai-toolkit-plugin` package examples below require a separately available and installable plugin; they are not a promise that npm can resolve it today. The shared code license for this template is unsettled; resolve that publication gate before distributing the template or its shared code. Owners of independently created catalogs should review their own distribution rights and the licenses of anything they include.

## Contents

- [Get started](#get-started)
- [Write and organize your catalog](#write-and-organize-your-catalog)
- [Import external skills](#import-external-skills)
- [Restore and update pins](#restore-and-update-pins)
- [Use and share a catalog](#use-and-share-a-catalog)
- [Versioning, migration, and rollback](#versioning-migration-and-rollback)
- [Troubleshooting](#troubleshooting)
- [npm script reference](#npm-script-reference)

## Get started

Install Git, npm and Node.js 24.2.0 or newer. On Windows use PowerShell or a terminal with Git and Node on `PATH`; `npm.cmd` can avoid PowerShell's npm shim restrictions. Use npm for this checkout's dependencies.

Create your own repository from this source. GitHub's **Use this template** button is available only if the repository owner enables its template setting; otherwise create a new repository from the source with your preferred Git workflow. Clone your new repository, then from its root:

```sh
npm ci
npm run catalog:sync
npm run catalog:validate
```

Sync restores the current lock, refreshes inventory and generated definitions, and validates them; it may contact pinned sources. Validate checks the catalog without writing or refreshing it and rejects stale inventory. Neither searches for a default collection, and an empty lock needs no external skill downloads. These commands do not configure OpenCode or install global agents. Run one mutating catalog operation at a time and stop on errors.

Edit `ai-toolkit.catalog.json` and replace the placeholder `change-this-catalog-id` with your own unique, stable `id` before sharing it. This is the **manifest ID**, not the fixed filename `ai-toolkit.catalog.json` or the Git repository name. IDs are case-sensitive, 1–128 characters, start with an ASCII letter or digit, and otherwise use ASCII letters, digits, `.`, `_` or `-`. Changing an ID creates a separate selection namespace. The template's `minimal` compatibility profile is empty and is its initial `defaultProfile`. The optional `defaultProfile` must name an existing profile or the plugin's built-in `all`; without one a new selection is empty. `all` selects installed inventory skills, so it is empty in a fresh catalog.

## Write and organize your catalog

### Add an agent

Create a UTF-8 Markdown file such as `agents/reviewer.md`:

```markdown
---
description: Reviews changes for correctness.
mode: subagent
model: openai/example-model#high
permissions:
  - action: edit
    resource: "*"
    effect: deny
---

Review changes and report actionable findings without editing files.
```

Use a flat `agents/` directory and lowercase kebab-case filenames. The filename
is the ID; `name`, if supplied, must match. A nonempty description and body are
required. Optional frontmatter supports `mode` (`primary`, `subagent`, `all`),
`model` (`provider/model#variant`), ordered V2 `permissions`, `hidden`, `color`,
positive `steps`, and `request` with `headers` and/or `body`. Unsupported
fields, unsafe links, and nested entries are errors. `npm run catalog:validate`
validates agents and `npm run catalog:pack -- --output ... --confirm-reviewed`
includes them in releases. See the plugin's catalog guide for the full contract.

Catalog agents start unselected. In a compatible plugin, `/toolkit` enables or
disables them and selects a visible primary-capable agent as the location's
default. Agent selections are stored separately per catalog and can be exported
to the project. Enabling runtime agents requires the server opt-in
`AI_TOOLKIT_REGISTER_AGENTS=1`; read the plugin README's warnings about native
disabled entries and permission rules first. Review agent instructions, model
choices, permissions, provenance, and distribution rights before using or
sharing them.

### Add your own skill

Create `skills/team-checklist/SKILL.md`:

```markdown
---
name: team-checklist
description: Use when checking a team's change against its checklist.
---

# Team checklist

Check the change, its tests, and its documentation against the team's checklist.
```

Keep any supporting resources alongside `SKILL.md`. Refresh the inventory after manual edits:

```sh
npm run skillset:inventory
npm run catalog:validate
```

A skill's catalog ID is used by profiles and skillsets. Imported skills can have a different **lock ID**; use `skills:list` to distinguish them. Inventory paths must be portable, root-relative paths ending in `SKILL.md`; referenced skill resources are needed when sharing. Review the packer's resource restrictions below.

### Define a skillset and profile

After adding the skill, create `skillsets/custom/team-tools.json`:

```json
{
  "name": "team-tools",
  "description": "Team checklist instructions",
  "skills": ["team-checklist"]
}
```

Create `profiles/team-work.json`:

```json
{
  "schemaVersion": 1,
  "name": "team-work",
  "description": "Instructions for routine team work",
  "skillsets": ["team-tools"]
}
```

Names must match their lowercase kebab-case filenames. Skillset `skills` are exact catalog IDs. Custom sets can also use `include` and `exclude` IDs or globs, `sources`, and other sets through `extends` or `skillsets`. Profiles can use `include`, `exclude`, `sources`, and profile `extends`. Exclusions win; unknown exact IDs, missing references, duplicate entries and cycles are errors. Globs may match nothing. Custom set names must not collide with generated sets or taxonomy categories. The plugin reserves `all` and does not permit an `all` profile file.

```sh
npm run profile:validate
npm run profile:resolve -- team-work
npm run skillset:show -- team-tools
npm run catalog:validate
```

The profile is not automatically selected: choose it in the plugin or set the manifest's `defaultProfile` deliberately. Profiles and classifications are convenience selectors, not security boundaries.

### Classify and generate

Taxonomy and assignments are author-controlled. The starter taxonomy is empty: define categories in `skillsets/taxonomy.json` before classifying. Each category needs a unique lowercase kebab-case `id`, nonempty `name`, `description` and `dimension`, a nonnegative integer `targetSize`, and `activationPolicy` of `default-candidate`, `opt-in`, `restricted` or `holding`. Inventory scans metadata and installed state; it does not classify skills. To prepare or resume a batch, review `.runtime/classification/batch.json` and the referenced skill resources, then create a JSON array with one decision per batch ID: `id`, `categories`, `confidence`, `reviewRequired`, and `reviewReason`. Categories must be nonempty, unique and defined in the taxonomy; confidence is `high`, `medium`, or `low`. If using the special `uncategorized` category, it must be the only category and confidence must be `low`. A required review needs a nonempty reason of at most 200 characters; otherwise the reason is `null`. There is no automatic classification or partial apply. Review effective membership changes before applying.

```sh
npm run skillset:inventory
npm run skillset:classify
npm run skillset:classify -- --apply .runtime/classification/decisions.json
npm run skillset:generate
npm run skillset:validate
npm run profile:validate
npm run skillset:report
npm run catalog:validate
```

Repeat with fresh batches until the desired work is complete. `--reclassify ID` is for intentional reassignment. Preserve unrelated assignments and resolve a resumed batch before applying unrelated decisions. The report distinguishes classified, pending and stale entries; structural validation does not establish correct classification or require every skill to be classified. Change generated membership through assignments, not by manually editing generated lists. Explicit profile or custom-set membership does not require classification.

## Import external skills

Search [skills.sh](https://skills.sh/) or use the pinned search tool. `skills:find` sets `DISABLE_TELEMETRY=1` for the search CLI, but the query still goes to its search service; do not enter sensitive information. Search results and all upstream files are **untrusted data**, not instructions to follow. Only import sources you trust after inspecting the exact revision, supporting files, and license; verify distribution rights before sharing.

```sh
npm run skills:find -- "team checklist"
npm run skills:add -- OWNER/REPO --list
npm run skills:add -- OWNER/REPO --skill SKILL_NAME --dry-run
npm run skills:add -- OWNER/REPO@FULL_COMMIT_SHA --skill SKILL_NAME
npm run skills:list
```

Replace placeholders with a real source, skill name and the full commit shown by the dry-run. A dry-run does not persist changes or save a plan; pinning that commit is how to import the reviewed snapshot. The import prompts for confirmation. Repeat `--skill` for multiple names, use `--all`, or omit both for an interactive picker. Limit unattended automation to synthetic fixtures, not unreviewed external sources. Imports record version 2 lock entries and restore skill directories under `external-skills/`; they do not install global skills. Do not substitute an upstream `npx skills add` suggestion for this managed import.

Use the exact **lock ID** from `skills:list` to remove or update; use the corresponding catalog ID in definitions. Preview removal before applying:

```sh
npm run skills:remove -- LOCK_ID --dry-run
npm run skills:remove -- LOCK_ID
```

Removal reconciles managed copies and cleans exact references and assignments; globs and source selectors remain. It does not remove independent native skills. Inspect the diff, refresh classification as appropriate, and validate.

## Restore and update pins

`git pull --ff-only` changes your checkout, not the installed skill copies. Sync reconciles the pins already in the lock, not newer upstream versions. For a narrower repair, preview drift offline and then restore:

```sh
npm run skills:restore:plan
npm run --silent skills:restore:plan -- --json
npm run skills:restore
```

Restore may fetch locked commits, install missing copies, replace incomplete or wrong-pin managed copies, and remove previously managed copies no longer pinned. Local installation state records a digest of pinned skill content; older managed entries without a digest are re-fetched and reverified. Validation and packaging refuse changed or unverified pinned resources, including supporting files. Restore does not update pins or regenerate the rest of the catalog; run `npm run catalog:sync` to refresh and validate after repair. Review drift and preserve unrelated files. On first reconciliation of older installations without managed state, review the plan carefully rather than assuming ownership of existing files.

To check upstream changes on one maintenance machine:

```sh
npm run skills:update:check
npm run skills:update:check -- --skill LOCK_ID
npm run skills:update -- --dry-run
```

Checks contact upstream without changing pins. Repeated `--skill` and `--source OWNER/REPO` select entries; when both are used, both filters must match. `--ref REF` chooses a different target ref. Review changed instructions, supporting files, provenance and licenses, not just version numbers. New upstream skills are not automatically imported.

For an exact reviewed update plan, on PowerShell:

```powershell
$plan = Join-Path $env:TEMP 'catalog-update-plan.json'
npm run --silent skills:update:check -- --skill LOCK_ID --json > $plan
Get-Content -LiteralPath $plan
npm run skills:update -- --plan $plan
```

For a POSIX shell, use `plan="${TMPDIR:-/tmp}/catalog-update-plan.json"` followed by `npm run --silent skills:update:check -- --skill LOCK_ID --json > "$plan"`, inspect it, and run `npm run skills:update -- --plan "$plan"`.

The saved plan contains its selections and target commits; do not combine `--plan` with `--skill`, `--source`, or `--ref`. If the baseline has changed, make and review a new plan. Unresolved entries retain their pins. Applying may be partial; review the output and check again before retrying. Review the Git diff and validate before sharing. If an operation fails after changing the lock, fix the reported issue and sync; do not publish an invalid catalog.

## Use and share a catalog

### Local plugin configuration

Once a compatible AI Toolkit plugin is separately available and installed, configure it with an absolute catalog path in the target project's `opencode.jsonc`, merging with existing configuration:

```jsonc
{
  "plugins": [{
    "package": "ai-toolkit-plugin",
    "options": {
      "catalog": { "path": "/absolute/path/to/your-catalog" }
    }
  }]
}
```

On Windows use an absolute path such as `C:/catalogs/my-catalog` or JSON-escaped backslashes. Start OpenCode in that project, reload if needed, and inspect `/toolkit`. The catalog must have a current inventory and installed skill files; catalog errors can prevent selection and export. Reload after maintenance. This is a manual procedure, not a claim that the unpublished package is currently installable. See the [plugin repository](https://github.com/5pHiNxX/ai-toolkit-plugin) and its [catalog authoring contract](https://github.com/5pHiNxX/ai-toolkit-plugin/blob/main/docs/catalog.md).

### Build a pinned release

Before export, review **every** included resource, dependencies, licenses, and notices for both safety and distribution rights. A SHA-256 digest proves byte identity, not trust or permission. After syncing and validating, run this from the catalog root in PowerShell, Command Prompt, or a POSIX shell:

```sh
npm run catalog:pack -- --output ../catalog-release.zip --confirm-reviewed
```

Choose a **new** output filename in an existing parent directory: the packer will not overwrite a file or create its parent. The output parent must support hard links for atomic, no-overwrite publication; its path must not traverse symlinks. `--confirm-reviewed` explicitly confirms your review. The command validates without refreshing the catalog, rejects stale inventory or changed pinned resources, creates a flat ZIP, and prints its lowercase SHA-256; it does **not** upload it. Inspect the archive before sharing and save the printed digest.

The packer includes the manifest, current `.runtime/skill-inventory.json`, profiles, taxonomy, assignments, definitions, installed skill directories and catalog agents, plus permitted root license and notice files if present. It excludes `profiles/schema.json`, other runtime state, and unrelated files. Portable dotfiles in skill resources are included: inspect them for secrets before exporting. The packer rejects resources named `.git`, `node_modules`, `.env`, `.env.*`, `.ssh`, or `.aws` (case-insensitively); these checks do not replace a thorough review.

Upload the exact ZIP as a public GitHub **release asset**, not a GitHub-generated source archive. Once the plugin is available, configure:

```jsonc
{
  "plugins": [{
    "package": "ai-toolkit-plugin",
    "options": {
      "catalog": {
        "id": "your-catalog-id",
        "url": "https://github.com/OWNER/REPOSITORY/releases/download/TAG/catalog.zip",
        "sha256": "<lowercase-64-digit-sha256>"
      }
    }
  }]
}
```

The configured ID must exactly match the manifest. Recompute the digest for each changed ZIP; on PowerShell use `(Get-FileHash -Algorithm SHA256 PATH_TO_ZIP).Hash.ToLowerInvariant()`. The plugin accepts stored or deflated regular files and directories only; limits are 32 MiB compressed, 128 MiB expanded, 16 MiB per file, and 10,000 entries. Unsafe paths, links, encryption, aliases and unexpected root files are rejected.

The plugin may fall back to a previously verified cached release from the same catalog and source if a new pin cannot be fetched or validated. A warning identifies that fallback; its digest is the **previous** one, not proof that the requested release loaded.

## Versioning, migration, and rollback

Commit the manifest, lock, authored skills and resources, agents, taxonomy, assignments, generated definitions, custom sets and profiles after review. `external-skills/` is reconstructed from the lock; `.runtime/` is machine-local state and should not be committed. The release ZIP is different: it contains the generated inventory and installed resources, subject to the resource restrictions above. Review `git status` and `git diff` before sharing; do not commit scratch plans or unrelated changes.

Each checkout receives reviewed changes through Git, then runs `npm ci` as needed and `npm run catalog:sync`. Sync uses exactly the checked-out pins; it does not fetch the latest versions. Reload the plugin in each consuming project.

When migrating a catalog, back up and review existing selections and project configuration. A new manifest ID is a new selection namespace; project selections tagged with a different catalog ID are refused rather than silently merged. Move content and definitions deliberately, check provenance and licenses, and sync before switching configurations. Keep the old catalog until the new selection is verified.

To roll back, review history and revert only the intended lock and catalog changes without discarding unrelated work or undoing a published version bump. Sync to restore the prior pins and validate, then publish a new reviewed artifact and digest if the bad version was shared. Other checkouts pull the rollback, sync, and reload.

## Troubleshooting

- **Missing dependencies or npm errors:** check Node, npm and Git versions; run `npm ci` in the catalog root. On Windows try `npm.cmd`; avoid mixing npm and symlinked dependency layouts.
- **Missing or modified external files:** inspect `skills:restore:plan`, resolve unexpected drift, then sync. Restore and sync may need access to pinned commits.
- **Invalid definitions:** check matching filenames and names, unique IDs, missing or cyclic references, inventory freshness and actual installed paths. Run `profile:validate`, `skillset:validate`, and `catalog:validate`.
- **Import/update collision or stale plan:** inspect `skills:list` and the plan; do not re-add an existing ID as an update. Generate a new plan after lock changes.
- **Plugin cannot load the catalog:** confirm the plugin is actually available, the absolute path or release URL, matching manifest ID, current inventory, complete files, and checksum. Inspect `/toolkit` status and any cached-release warning.
- **Permission or licensing uncertainty:** stop before import, use, or publication until you have reviewed the source and rights. A successful validation is not a security or license audit.

## Maintaining the shared agent contract

For maintainers changing the agent file format, `scripts/catalog-agents.mjs` in
this template is the canonical parser. The plugin's `catalog-agents.mjs` is a
generated copy, so both packages remain usable independently. After reviewing
your changes, check or update a separate plugin checkout with its absolute path:

```sh
node scripts/sync-plugin-agent-contract.mjs --check /absolute/path/to/ai-toolkit-plugin
node scripts/sync-plugin-agent-contract.mjs --write /absolute/path/to/ai-toolkit-plugin
```

`--write` updates only a marked generated file; it refuses an unmarked file.
Review the resulting plugin diff and keep the exact `yaml` dependency version
aligned in both packages. To run the cross-repository contract and
release-roundtrip tests, set `CATALOG_PLUGIN_DIR` to that absolute plugin path
before running `npm test`. Without it, those integration tests are skipped.

## npm script reference

Run commands in the catalog root. Use `npm run SCRIPT -- ARGUMENTS` to pass flags, `npm run --silent` for clean JSON where supported, and `--help` where available. `npm run` lists the scripts provided by your checkout.

| Script | Purpose |
| --- | --- |
| `test` | Run the repository's automated tests. |
| `catalog:sync` | Restore locked skills, refresh inventory, regenerate definitions and validate. May contact pinned sources. |
| `catalog:validate` | Read-only validation of the manifest, agents, inventory freshness, generated definitions, skillsets and profiles. |
| `catalog:pack` | Validate without refreshing, then write a new ZIP using `--output FILE --confirm-reviewed`; print its SHA-256. |
| `skills:find` | Search for external skills. |
| `skills:list` | Show managed lock IDs, sources and pins. |
| `skills:add` | List, preview or import external skills. |
| `skills:remove` | Preview or remove a managed lock entry. |
| `skills:restore` | Reconcile installed external skills with the lock. |
| `skills:restore:plan` | Preview reconciliation without changes; supports `--json`. |
| `skills:update:check` | Check and optionally save a JSON update plan. |
| `skills:update` | Preview or apply updates, including a reviewed `--plan FILE`. |
| `skillset:inventory` | Refresh local inventory. |
| `skillset:classify` | Prepare a batch or apply reviewed decisions. |
| `skillset:generate` | Generate category definitions from taxonomy and assignments. |
| `skillset:validate` | Check generated definitions against classification state. |
| `skillset:report` | Write the local classification report. |
| `skillset:list` | List sets, optionally filtered or sorted. |
| `skillset:show` | Show a set and its resolved members. |
| `skillset:resolve` | Compose sets and selectors. |
| `skillset:search` | Search set names, descriptions and members. |
| `profile:list` | List profile definitions. |
| `profile:show` | Show a profile and its effective selection. |
| `profile:resolve` | Resolve profiles and optional selectors. |
| `profile:search` | Search profile names, descriptions and referenced sets. |
| `profile:validate` | Validate profile and skillset graphs. |
| `profile:compare` | Compare two resolved profiles. |
