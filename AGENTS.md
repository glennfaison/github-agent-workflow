# AGENTS.md

Conventions for working on this package. It holds agent skills. It is not an application.

## Finding a skill

**Read `pipeline-guide` first.** It is the table of contents of this package: every skill, what it is for, and when to use it. It is the only skill this file points to, and the only place that lists the others, so do not copy that list here or anywhere else.

To open it, run `/pipeline-guide`. If your harness does not recognise slash commands, call the Skill tool with the name `pipeline-guide`. Any other skill is reached the same way, by name.

## Layout

```
skills/<bucket>/<skill>/SKILL.md     exactly three levels deep
```

- **`meta`**: cross-cutting skills that are not pipeline steps: the guide, the shared protocol, and the user-invoked setup and prompt skills.
- **`pipeline`**: the five pipeline steps, one group skill and one item skill each.
- **`utility`**: skills the pipeline calls that do not depend on GitHub plumbing.
- Buckets named `in-progress` and `deprecated` are never shipped or linked.

## Rules

- **Add or move a skill, and touch these places:** the bucket `README.md`, the root `README.md`, the guide's table, and the skill's `agents/openai.yaml`. Then run `npm run sync`, which regenerates `.claude-plugin/plugin.json` and the runner prompts. `npm run validate` checks all of it.
- **Every skill has a `## Contract`** (`kind: item | group | sweep | utility | reference`) and exactly one `## Inputs`. Runnable skills begin with `## Contract`, `## Inputs`, `## Process`, in that order; skill-specific sections follow `## Process`. Section names are unique at level two. A skill a pipeline skill calls must have a contract, and a utility skill lists its callers in `used_by`. A skill with no contract yet is named in `CONTRACT_PENDING` in `scripts/validate-skills.mjs`: remove it from there when you add one, never add to that list. See **Contracts** in `agent-workflow-protocol`.
- **`name` must equal the directory name.** Harnesses discover skills by directory, so a mismatch hides the skill.
- **A skill's `description` must never contain an unquoted `: ` or ` #`.** It is invalid YAML and harnesses skip the skill. Reword it.
- **Skills reach each other through the Skill tool, never through paths or links.** "Call the Skill tool with `name`". A skill's own files (`references/`, `scripts/`) are read relative to its `SKILL.md`. Where a skill lives depends on how the package was installed, and installers flatten the buckets.
- **A user-invoked skill (`disable-model-invocation: true`, with `allow_implicit_invocation: false` in `agents/openai.yaml`) can never be called by another skill.** The guide marks which skills are user-invoked. Group skills dispatch to item skills, so every skill the pipeline calls must be model-invoked.
- **Nothing repository-specific in `skills/`, `scripts/` or `tests/`.** Per-repo values are inputs a runner passes, not shipped defaults. The validator fails on references to a particular repository.
- **A section a skill cites must exist.** If a skill says "see **X** in the protocol", the protocol has a heading X. The validator checks it.
- **Shared files live in the skill that owns them.** Everything the skills share is in the protocol skill.
- **One implementation per behaviour.** Dates, run ids, comment shapes and marker parsing live in the protocol's `scripts/helpers.mjs`. `lib.sh` calls it. `tests/fixtures/markers.json` is run against both.

## Contracts

The heading schema is checked across every skill file: level-two headings are unique, every skill has one `## Inputs`, and runnable skills start with `## Contract`, `## Inputs`, `## Process`. Optional skill-specific sections follow `## Process`. Reference skills may organize their informational sections after `## Contract`.

**Every skill opens with a `## Contract`**: a YAML block that says what the skill is as a function (preconditions, the closed set of results, postconditions, side effects by scope, forbidden effects). **Process** says how. Change a result line, a precondition or an effect in the contract first. `agent-workflow-protocol` defines the keys (**Contracts**), `docs/adr/0010-skills-as-functions-with-contracts.md` explains why, and `npm run validate` checks that a contract matches the rest of its skill: `params` equal the Inputs table, every result the text returns is in `returns`, and there are no `Eligibility`, `Outputs`, `Result` or `Never` sections left over. Anything not listed under `effects.writes` is forbidden.

**Every result a skill can return has a scenario** under `tests/scenarios/<skill>/`: a world, the inputs, the expected result line and the net effects. `scripts/scenario.mjs` checks each against the skill's contract (scopes, invariants, eligibility oracles), and `npm run scenarios:coverage` lists results with none. A new result line without a scenario fails `npm test`. See `docs/adr/0012-scenarios.md`.

**Every `gh` command a skill uses is listed in `tests/sim/surface.mjs`.** The `gh` simulator (`tests/sim/bin/gh`) answers `gh` from a world file, and a test greps `skills/` and `scripts/` for `gh` calls. A new one fails `npm test` until it is listed as `supported` (and the simulator answers it) or `out-of-scope`. Use only `--json` fields that `gh` has. `tests/lib.test.sh` runs against the same simulator, so there is one mock of `gh`. See `docs/adr/0014-gh-simulator.md`.

**A model can be run through a skill, and the outcome checked.** `npm run eval -- <skill>/<scenario> --model <model>` seeds the simulator from a scenario's `world`, lets a model work the skill, and judges what it left behind with the same checker: a **violation** of the contract, a **deviation** from the scenario's golden (the golden may be wrong), or a pass. It is opt-in: it needs `ANTHROPIC_API_KEY`, it costs money (`--max-runs` and `--max-tokens` cap it, 500000 tokens by default), and it is never part of `npm test` or CI. Transcripts go in `.eval/`, which git ignores. See `docs/adr/0016-model-evals.md`.

## Inputs and defaults

**Every skill has an `## Inputs` section.** It names the inputs the skill accepts, in two interchangeable forms: **key-value pairs** (`key=value` on a line of its own) and **free text** (whatever the prompt says). It also names the skill's **implicit dependencies**: the tools, skills and repository state it needs that are not inputs. Every pipeline skill lists `runner` and `unattended`, and every skill that reads markers lists `trusted_authors`.

**There is no config file.** Batch sizes, lease TTLs, limits and repository settings are inputs, each with a default stated in the skill that uses it. The protocol's **Defaults** table holds the shared defaults and names the skills that use each; `scripts/lib.sh` implements them for the shell. Set a value per run with a key-value pair, or by exporting it before sourcing the library. The validator checks that the three agree.

**The runner prompts are generated.** Change an input in a skill's Inputs table, then run `npm run sync`. It rewrites the user-invoked prompts skill's `references/prompts.md` from those tables, and CI fails if it is stale (ADR 0005).

Boilerplate every skill shares lives once in the protocol. Do not copy it back into a skill.

## Docs

- `README.md`: what the package is, install, inputs. Embeds `docs/lifecycle.svg`.
- `docs/RUNNERS.md`: what a scheduler needs.
- `docs/adr/`: design decisions.
- `skills/*/README.md`: one line per skill.

## Dependencies

`external-skills.json` lists skills this package needs from elsewhere, pinned; `.claude-plugin/plugin.json` declares the plugin dependency.

## Checks

What the checks need on the machine: Node.js, `npm ci` run once (it installs dependencies and the git hooks), `jq` and `git` on `PATH` (`tests/lib.test.sh` drives a stub `gh` written in shell that uses `jq`, and exits with one line naming a missing tool), and installed hooks. `npm test` starts with `hooks:check`, which says how to install them; `HUSKY=0` skips it.

```bash
npm run lint                  # syntax of .mjs, .sh, .json, .yml and skill front matter (scripts/lint-files.mjs)
npm run validate
npm test                      # starts with hooks:check
npm run sync:check
npm run check-plugin-version
npm run check                 # lint, validate, check-plugin-version and test: everything CI runs
npm run eval -- <skill>/<scenario> --model <model>   # not a check: runs a model, costs money (ANTHROPIC_API_KEY)
```

## Git hooks

`npm install` runs the `prepare` script, which installs [husky](https://typicode.github.io/husky/) and points `core.hooksPath` at `.husky/_`. The hooks live in `.husky/`.

- **`pre-commit`**: `lint-staged` runs `scripts/lint-files.mjs` on the staged files, then `npm run validate` checks the package-wide rules (this includes the generated-files check, `sync:check`).
- **`pre-push`**: `npm run check`.

CI runs the same checks, so `git commit --no-verify` only defers a failure. A hook does not run when `core.hooksPath` points elsewhere, when `npm install` was never run, or when `HUSKY=0` is set. `npm test` starts with `npm run hooks:check`, which fails and says how to fix it; `npm run prepare` reinstalls.

Add a check in `scripts/lint-files.mjs` (per file) or `scripts/validate-skills.mjs` (package-wide), with a test. The hooks and CI both call those scripts, so there is nowhere else to wire it in.

## Releasing

Add a changeset (`npm run changeset`) for user-visible changes.
