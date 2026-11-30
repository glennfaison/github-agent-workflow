import { test } from "node:test";
import assert from "node:assert/strict";
import { checkContracts, extractContract, resultHead, headings, purity, entryParts, allowsOf } from "../scripts/contracts.mjs";

const ITEM = `kind: item
step: Triaging
target: { param: issue, type: issue }
params: [issue, runner, unattended]
requires: ["The issue is open."]
returns: ["#N done", "#N escalated: <reason>", "#N skipped: <reason>", "#N failed: <reason>"]
ensures: ["The lease is released."]
effects:
  reads: [the issue]
  writes:
    claimed: ["A label."]
never: ["Touch code."]
calls: []
idempotent: "A labelled issue is ineligible."
terminates: "One pass."`;

const GROUP = `kind: group
step: Triaging
params: [runner, unattended]
dispatches: do-it
requires: ["None."]
returns: ["nothing eligible"]
ensures: ["One log entry."]
effects:
  reads: [open issues]
  writes:
    shared: ["One run-log entry."]
never: ["Claim an issue."]
calls: []
idempotent: "Yes."
terminates: "One pass."`;

const INPUTS = "## Inputs\n\n| Input | Default | What |\n|---|---|---|\n| `issue` | *(required)* | x |\n| `runner` | `unknown` | y |\n| `unattended` | `true` | z |\n";
const PROCESS = "## Process\n\n1. Do it.\n";
const skill = (name, yaml, rest = "", inputKeys = ["issue", "runner", "unattended"]) => ({
  name, rel: `skills/pipeline/${name}`, bucket: "pipeline", userInvoked: false, inputKeys,
  body: `# ${name}\n\n## Contract\n\n\`\`\`yaml\n${yaml}\n\`\`\`\n\n${INPUTS}\n${PROCESS}\n${rest}`,
});
const run = (skills, extra = [], pending = new Set()) => {
  const all = [...skills, ...extra];
  return checkContracts(skills, new Map(all.map((s) => [s.name, s])), new Set(["tdd"]), { pending }).errors;
};
const item = (yaml = ITEM, rest = "", keys) => skill("do-it", yaml, rest, keys);

test("a well-formed item contract has no problems", () => {
  assert.deepEqual(run([item()]), []);
});

test("a group dispatching an item of the same step is fine", () => {
  assert.deepEqual(run([skill("do-them", GROUP, "", ["runner", "unattended"]), item()]), []);
});

test("a dispatched item that writes the run log must accept write_log", () => {
  const logging = ITEM.replace('claimed: ["A label."]', 'claimed: ["A label."]\n    shared: ["One run-log entry."]');
  const errs = run([skill("do-them", GROUP, "", ["runner", "unattended"]), item(logging)]);
  assert.ok(errs.some((e) => /no `write_log` param/.test(e)));
  const ok = logging.replace("[issue, runner, unattended]", "[issue, runner, unattended, write_log]");
  assert.deepEqual(run([skill("do-them", GROUP, "", ["runner", "unattended"]), item(ok, "", ["issue", "runner", "unattended", "write_log"])]), []);
});

test("a precondition may not call a helper that writes", () => {
  const bad = ITEM.replace('["The issue is open."]', '["After `clear_stale_lease N issue`, it is not leased."]');
  assert.ok(run([item(bad)]).some((e) => /mentions `clear_stale_lease`, which writes/.test(e)));
});

test("extractContract finds the yaml block and ignores later fences", () => {
  const found = extractContract(item().body);
  assert.match(found.yaml, /^kind: item/);
  assert.equal(extractContract("# x\n\n## Inputs\n"), null);
});

test("a missing contract is reported", () => {
  const s = { ...item(), body: "# x\n\n## Inputs\n" };
  assert.match(run([s])[0], /no `## Contract`/);
});

test("invalid YAML is reported, not thrown", () => {
  assert.match(run([item("kind: [item")])[0], /invalid YAML/);
});

test("params must equal the Inputs table", () => {
  const errs = run([item(ITEM.replace("[issue, runner, unattended]", "[issue, bogus, unattended]"))]);
  assert.ok(errs.some((e) => /missing `runner`/.test(e)));
  assert.ok(errs.some((e) => /has `bogus`/.test(e)));
});

test("an unknown key is reported", () => {
  assert.ok(run([item(ITEM + "\nmagic: 1")]).some((e) => /unknown key `magic`/.test(e)));
});

test("a required key is reported when missing", () => {
  assert.ok(run([item(ITEM.replace(/^never:.*$/m, ""))]).some((e) => /missing `never`/.test(e)));
});

test("an item result must be a `#N` line and include skipped and failed", () => {
  const errs = run([item(ITEM.replace(', "#N skipped: <reason>"', ""))]);
  assert.ok(errs.some((e) => /no `#N skipped/.test(e)));
  assert.ok(run([item(ITEM.replace('"#N done"', '"done"'))]).some((e) => /must look like/.test(e)));
});

test("a skill that cites escalate.md must be able to return escalated", () => {
  const noEscalated = ITEM.replace('"#N escalated: <reason>", ', "");
  const errs = run([item(noEscalated, "Follow `references/escalate.md`.\n")]);
  assert.ok(errs.some((e) => /can escalate/.test(e)));
});

test("a result the text returns must be in returns", () => {
  const errs = run([item(ITEM, "Return `#N exploded: oops`.\n")]);
  assert.ok(errs.some((e) => /`#N exploded: oops`, which is not in `returns`/.test(e)));
  assert.deepEqual(run([item(ITEM, "Return `#N done`, or `#N <outcome>`.\n")]), []);
});

test("a prose section the contract replaces is reported", () => {
  for (const h of ["Eligibility", "Outputs", "Result", "Never", "Context read", "Success criteria"]) {
    assert.ok(run([item(ITEM, `## ${h}\n\ntext\n`)]).some((e) => e.includes(`\`## ${h}\``)), h);
  }
});

test("a group skill cannot claim, and an item skill with a target must", () => {
  const claiming = GROUP.replace("    shared:", "    claimed: [\"x\"]\n    shared:");
  assert.ok(run([skill("do-them", claiming, "", ["runner", "unattended"]), item()]).some((e) => /only an item skill claims/.test(e)));
  const noClaim = ITEM.replace(/    claimed: \["A label."\]/, "    shared: [\"A log.\"]");
  assert.ok(run([item(noClaim)]).some((e) => /needs `effects.writes.claimed`/.test(e)));
});

test("a sweep skill needs no target or dispatch, but cannot claim", () => {
  const SWEEP = GROUP.replace("kind: group", "kind: sweep").replace("dispatches: do-it\n", "");
  assert.deepEqual(run([skill("tidy", SWEEP, "", ["runner", "unattended"])]), []);
  assert.ok(run([skill("tidy", SWEEP + "\ndispatches: do-it", "", ["runner", "unattended"])]).some((e) => /only a group skill dispatches/.test(e)));
  const claiming = SWEEP.replace("    shared:", "    claimed: [\"x\"]\n    shared:");
  assert.ok(run([skill("tidy", claiming, "", ["runner", "unattended"])]).some((e) => /only an item skill claims/.test(e)));
});

test("an unknown write scope is reported", () => {
  assert.ok(run([item(ITEM.replace("claimed:", "everywhere:"))]).some((e) => /scope `everywhere`/.test(e)));
});

test("calls: an unknown or user-invoked skill is reported, and a skill the text calls must be listed", () => {
  assert.ok(run([item(ITEM.replace("calls: []", "calls: [ghost]"))]).some((e) => /calls `ghost`/.test(e)));
  const setup = { name: "setup", rel: "skills/meta/setup", userInvoked: true, body: "" };
  assert.ok(run([item(ITEM.replace("calls: []", "calls: [setup]"))], [setup]).some((e) => /user-invoked/.test(e)));
  assert.deepEqual(run([item(ITEM.replace("calls: []", "calls: [tdd]"), "Call the Skill tool with `tdd`.\n")]), []);
  assert.ok(run([item(ITEM, "Call the Skill tool with `tdd`.\n")]).some((e) => /does not list it/.test(e)));
  assert.deepEqual(run([item(ITEM, "Call the Skill tool with `agent-workflow-protocol`.\n")]), []);
});

test("a group must dispatch an item skill of its own step", () => {
  const other = skill("do-it", ITEM.replace("step: Triaging", "step: Reviewing"));
  assert.ok(run([skill("do-them", GROUP, "", ["runner", "unattended"]), other]).some((e) => /belongs to Reviewing/.test(e)));
  assert.ok(run([skill("do-them", GROUP.replace("do-it", "nope"), "", ["runner", "unattended"])]).some((e) => /not a skill in this package/.test(e)));
});

test("resultHead and headings", () => {
  assert.equal(resultHead("#N PR #P opened"), "PR");
  assert.equal(resultHead("#N skipped: <reason>"), "skipped");
  assert.equal(resultHead("filed #N"), null);
  assert.deepEqual(headings("## A\n### b\n## `C`\n"), ["A", "C"]);
});

test("every skill uses exactly the Contract, Inputs, Process level-two headings", () => {
  const misplaced = item().body.replace("## Inputs", "## Extra\n\nMore detail.\n\n## Inputs");
  assert.ok(run([{ ...item(), body: misplaced }]).some((e) => /top-level sections must be exactly/.test(e)));

  const duplicateInputs = item().body.replace("## Inputs", "## Inputs\n\nDuplicate.\n\n## Inputs");
  assert.ok(run([{ ...item(), body: duplicateInputs }]).some((e) => /more than one `## Inputs`/.test(e)));

  const duplicate = item().body.replace("## Process", "## Process\n\nAgain.\n\n## Process");
  assert.ok(run([{ ...item(), body: duplicate }]).some((e) => /more than one `## Process`/.test(e)));

  const extraSection = item().body + "\n## Extra\n\nMore detail.\n";
  assert.ok(run([{ ...item(), body: extraSection }]).some((e) => /top-level sections must be exactly/.test(e)));
  assert.deepEqual(run([item(ITEM, "### Extra\n\nMore detail.\n")]), []);
});

// ---- utility and reference skills (ADR 0013) -----------------------------------------------------

const UTIL = `kind: utility
params: [pr]
used_by: [do-it]
requires: ["The PR exists."]
returns: ["A verdict: PASS, CAUTION or BLOCK.", "Sections: Compatibility, Reversibility, Verdict."]
ensures: ["Nothing was written."]
effects:
  reads: [the PR diff]
  writes: {}
never: ["Merge the PR."]
calls: []
idempotent: "It only reads."
terminates: "One pass."`;
const CALLER = ITEM.replace("calls: []", "calls: [check-it]");
const util = (yaml = UTIL, keys = ["pr"], extra = {}) => ({ ...skill("check-it", yaml, "", keys), ...extra });
const REFERENCE = "kind: reference";
const ref = (yaml = REFERENCE) => skill("the-guide", yaml, "", []);

test("a well-formed utility skill, called by an item skill that lists it, has no problems", () => {
  assert.deepEqual(run([item(CALLER), util()]), []);
});

test("a utility skill needs no step, but a step it has must be one of the five", () => {
  assert.deepEqual(run([item(CALLER), util(UTIL + "\nstep: Reviewing")]), []);
  assert.ok(run([item(CALLER), util(UTIL + "\nstep: Nowhere")]).some((e) => /step must be one of/.test(e)));
  assert.ok(run([item(ITEM.replace("step: Triaging\n", ""))]).some((e) => /missing `step`/.test(e)), "an item skill still needs a step");
});

test("a utility skill must have every other key of an item skill, and used_by", () => {
  for (const k of ["params", "requires", "returns", "ensures", "effects", "never", "calls", "idempotent", "terminates", "used_by"]) {
    const without = UTIL.split("\n").filter((l) => !l.startsWith(`${k}:`)).join("\n");
    const errs = run([item(CALLER), util(k === "effects" ? without.replace(/^  .*$/gm, "") : without)]);
    assert.ok(errs.some((e) => e.includes(`missing \`${k}\``)), k);
  }
});

test("only a utility skill has used_by", () => {
  assert.ok(run([item(ITEM + "\nused_by: [x]")]).some((e) => /only a utility skill has `used_by`/.test(e)));
});

test("a utility skill returns a document, not `#N` lines", () => {
  const errs = run([item(CALLER), util(UTIL.replace('"A verdict: PASS, CAUTION or BLOCK."', '"#N done"'))]);
  assert.ok(errs.some((e) => /is an item result/.test(e)));
});

test("a utility skill takes a pr or an issue without having to claim it", () => {
  const withTarget = UTIL + "\ntarget: { param: pr, type: pull request }";
  assert.deepEqual(run([item(CALLER), util(withTarget)]), []);
  const claiming = UTIL.replace("writes: {}", 'writes:\n    claimed: ["A label."]');
  assert.ok(run([item(CALLER), util(claiming)]).some((e) => /only an item skill claims/.test(e)));
});

test("a utility skill that writes nothing is pure, and `effects.writes` may be empty", () => {
  assert.deepEqual(run([item(CALLER), util()]), []);
  assert.ok(run([item(CALLER), util(UTIL.replace("writes: {}", "writes: []"))]).some((e) => /`effects.writes` must be a mapping/.test(e)));
});

test("purity: pure, claimed, writes elsewhere, and reference", () => {
  assert.equal(purity({ kind: "utility", effects: { writes: {} } }), "pure");
  assert.equal(purity({ kind: "item", effects: { writes: { claimed: ["x"] } } }), "claimed");
  assert.equal(purity({ kind: "item", effects: { writes: { claimed: ["x"], shared: ["y"] } } }), "writes elsewhere");
  for (const scope of ["repository", "other", "shared"]) assert.equal(purity({ kind: "sweep", effects: { writes: { [scope]: ["x"] } } }), "writes elsewhere", scope);
  assert.equal(purity({ kind: "reference" }), "reference");
  assert.equal(purity({ kind: "item" }), null);
  assert.equal(purity(undefined), null);
});

test("purity reads the contracts that checkContracts returns", () => {
  const { contracts } = checkContracts([item(CALLER), util()], new Map([["do-it", item(CALLER)], ["check-it", util()]]), new Set());
  assert.equal(purity(contracts.get("check-it")), "pure");
  assert.equal(purity(contracts.get("do-it")), "claimed");
});

test("a reference skill says `kind: reference` and nothing else", () => {
  assert.deepEqual(run([ref()]), []);
  const errs = run([ref(REFERENCE + "\nreturns: [\"x\"]\neffects: { reads: [x], writes: {} }")]);
  assert.ok(errs.some((e) => /only `kind`, not `returns`/.test(e)));
  assert.ok(errs.some((e) => /only `kind`, not `effects`/.test(e)));
});

test("a reference skill needs no params, results or scenarios, whatever its Inputs table lists", () => {
  assert.deepEqual(run([skill("the-guide", REFERENCE, "", ["issue", "runner"])]), []);
  const noInputs = skill("the-guide", REFERENCE, "## Process\n\nRead it.\n", []);
  noInputs.body = noInputs.body.replace(INPUTS, "");
  assert.ok(run([noInputs]).some((e) => /must have exactly one `## Inputs`/.test(e)));

  const invokedReference = { ...skill("runner-prompts", REFERENCE, "", []), userInvoked: true };
  assert.deepEqual(run([invokedReference]), []);
  invokedReference.body = invokedReference.body.replace(PROCESS, "");
  assert.ok(run([invokedReference]).some((e) => /top-level sections must be exactly/.test(e)));
});

test("a reference skill may not carry the prose sections a contract replaces either", () => {
  const errs = run([skill("the-guide", REFERENCE, "## Never\n\ntext\n", [])]);
  assert.ok(errs.some((e) => /has a `## Never` section/.test(e)));
});

test("a heading inside a code fence is not a section", () => {
  assert.deepEqual(headings("## A\n```\n## Never\n```\n## B\n"), ["A", "B"]);
  assert.deepEqual(run([skill("the-guide", REFERENCE, "```md\n## Never\n```\n", [])]), []);
});

test("the contract is the first section, in every kind of skill", () => {
  const late = (name, yaml, kind) => ({
    name, rel: `skills/pipeline/${name}`, bucket: "pipeline", userInvoked: false, inputKeys: kind === "reference" ? [] : ["issue", "runner", "unattended"],
    body: `# ${name}\n\n## Overview\n\nText.\n\n## Contract\n\n\`\`\`yaml\n${yaml}\n\`\`\`\n\n${INPUTS}\n${PROCESS}`,
  });
  assert.ok(run([late("do-it", ITEM, "item")]).some((e) => /must be the first section, but `## Overview` comes first/.test(e)));
  assert.ok(run([late("the-guide", REFERENCE, "reference")]).some((e) => /must be the first section/.test(e)));
});

test("a skill that runs has a `## Process` section, named exactly that", () => {
  const renamed = (s) => ({ ...s, body: s.body.replace("## Process", "## Workflow") });
  const errs = run([renamed(item())]);
  assert.ok(errs.some((e) => /top-level sections must be exactly/.test(e)));
  assert.deepEqual(run([skill("the-guide", REFERENCE, "", [])]), [], "reference skills use the same section skeleton");
});

test("every pipeline skill lists runner and unattended, and a utility skill need not", () => {
  const without = (k) => ITEM.replace(`params: [issue, runner, unattended]`, `params: [${["issue", "runner", "unattended"].filter((x) => x !== k).join(", ")}]`);
  for (const k of ["runner", "unattended"]) {
    const keys = ["issue", "runner", "unattended"].filter((x) => x !== k);
    const errs = run([item(without(k), "", keys)]);
    assert.ok(errs.some((e) => e.includes("lists `" + k + "`")), `missing ${k} is reported`);
  }
  const groupWithout = GROUP.replace("params: [runner, unattended]", "params: [runner]");
  assert.ok(run([skill("do-them", groupWithout, "", ["runner"]), item()]).some((e) => /lists `unattended`/.test(e)));
  // a utility skill is not a pipeline skill: it takes neither input and is not reported
  assert.deepEqual(run([item(CALLER), util()]), []);
  assert.ok(!run([item(CALLER), util()]).some((e) => /lists `(runner|unattended)`/.test(e)));
});

test("a skill without a contract is reported, unless it is pending", () => {
  const bare = { name: "bare", rel: "skills/utility/bare", bucket: "utility", userInvoked: false, inputKeys: [], body: "# bare\n" };
  assert.ok(run([bare]).some((e) => /no `## Contract`/.test(e)));
  assert.deepEqual(run([bare], [], new Set(["bare"])), []);
});

test("a pending skill that has a contract must leave the pending list", () => {
  assert.ok(run([item(CALLER), util()], [], new Set(["check-it"])).some((e) => /must leave the pending list/.test(e)));
});

test("a skill that calls a skill without a contract is reported, unless it is pending", () => {
  const bare = { name: "check-it", rel: "skills/utility/check-it", bucket: "utility", userInvoked: false, inputKeys: [], body: "# check-it\n" };
  assert.ok(run([item(CALLER), bare]).some((e) => /calls `check-it`, which has no `## Contract`/.test(e)));
  assert.deepEqual(run([item(CALLER)], [bare], new Set(["check-it"])), []);
});

test("calling a skill from elsewhere needs no contract here", () => {
  assert.deepEqual(run([item(ITEM.replace("calls: []", "calls: [tdd]"), "Call the Skill tool with `tdd`.\n")]), []);
});

test("a utility skill's used_by must list the skills that call it", () => {
  const errs = run([item(CALLER), util(UTIL.replace("used_by: [do-it]", "used_by: [other]"))], [{ name: "other", rel: "skills/pipeline/other", userInvoked: false, body: "" }]);
  assert.ok(errs.some((e) => /calls `check-it`, but its `used_by` does not list `do-it`/.test(e)));
});

test("everything in used_by must exist, have a contract and call the skill", () => {
  const unknown = run([item(CALLER), util(UTIL.replace("[do-it]", "[do-it, ghost]"))]);
  assert.ok(unknown.some((e) => /used_by `ghost`, which is not a skill in this package/.test(e)));
  const silent = run([item(), util()]);
  assert.ok(silent.some((e) => /used_by `do-it`, but `do-it` does not list `check-it` in `calls`/.test(e)));
  const bare = { name: "bare", rel: "skills/utility/bare", bucket: "utility", userInvoked: false, inputKeys: [], body: "# bare\n" };
  assert.ok(run([item(CALLER), util(UTIL.replace("[do-it]", "[do-it, bare]"))], [bare]).some((e) => /used_by `bare`, which has no `## Contract`/.test(e)));
  assert.deepEqual(run([item(CALLER), util(UTIL.replace("[do-it]", "[do-it, bare]"))], [bare], new Set(["bare"])), []);
  const guide = ref();
  assert.ok(run([item(CALLER), util(UTIL.replace("[do-it]", "[do-it, the-guide]")), guide]).some((e) => /used_by `the-guide`, which is reference material/.test(e)));
});

test("a utility skill that no one calls says so, unless a person runs it", () => {
  assert.ok(run([item(), util(UTIL.replace("[do-it]", "[]"))]).some((e) => /`used_by` is empty/.test(e)));
  const noted = skill("check-it", UTIL.replace("[do-it]", "[]"), "This skill is run by hand: nothing calls it.", ["pr"]);
  assert.deepEqual(run([item(), noted]), [], "a model-invocable skill that is run by hand says so, and needs no caller");
  const inContract = skill("check-it", UTIL.replace("[do-it]", "[]").replace("never:", "# run by hand\nnever:"), "", ["pr"]);
  assert.ok(run([item(), inContract]).some((e) => /`used_by` is empty/.test(e)), "the note belongs in the text, not in a comment inside the contract");
  const byHand = util(UTIL.replace("[do-it]", "[]"), ["pr"], { userInvoked: true });
  assert.deepEqual(run([byHand]), []);
  const wrong = util(UTIL, ["pr"], { userInvoked: true });
  assert.ok(run([item(CALLER), wrong]).some((e) => /user-invoked, so no skill can call it/.test(e)));
});

test("a utility skill that calls another utility skill closes the loop too", () => {
  const outer = util(UTIL.replace("calls: []", "calls: [inner]"));
  const inner = { ...skill("inner", UTIL.replace("[do-it]", "[check-it]"), "", ["pr"]) };
  assert.deepEqual(run([item(CALLER), outer, inner]), []);
  const unlisted = { ...skill("inner", UTIL.replace("[do-it]", "[do-it]"), "", ["pr"]) };
  assert.ok(run([item(CALLER), outer, unlisted]).some((e) => /calls `inner`, but its `used_by` does not list `check-it`/.test(e)));
});

// ---- structured `allow` entries ----------------------------------------------------------------------------------------
const claimedWith = (block) => ITEM.replace('claimed: ["A label."]', `claimed:\n${block}`);
const allowErrors = (block) => run([item(claimedWith(block))]);

test("a sentence may carry an `allow`: one mapping, or a list of them", () => {
  assert.deepEqual(allowErrors(`      - text: "Swap the state label."\n        allow:\n          - { op: label_remove, label: agent:needs-work }\n          - { op: label_add, label: agent:ready-for-review }`), []);
  assert.deepEqual(allowErrors(`      - text: "A comment."\n        allow: { op: comment, marker: agent:handoff }`), []);
  assert.deepEqual(allowErrors(`      - text: "A comment with no marker."\n        allow: { op: comment, marker: null }`), []);
});

test("a glob is a valid label or marker", () => {
  assert.deepEqual(allowErrors(`      - text: "Any agent label."\n        allow: { op: label_add, label: "agent:*" }`), []);
});

test("an `allow` needs a known op, and rejects a key it does not have", () => {
  assert.ok(allowErrors(`      - text: "x"\n        allow: { op: explode }`).some((e) => /`allow.op` must be one of/.test(e)));
  assert.ok(allowErrors(`      - text: "x"\n        allow: { op: unmodelled }`).some((e) => /`allow.op` must be one of/.test(e)));
  assert.ok(allowErrors(`      - text: "x"\n        allow: { op: push, branch: main }`).some((e) => /unknown key `branch`/.test(e)));
  assert.ok(allowErrors(`      - text: "x"\n        allow: [one, two]`).some((e) => /must be a mapping with an `op`/.test(e)));
});

test("a label op needs a label, and a comment op needs a marker", () => {
  assert.ok(allowErrors(`      - text: "x"\n        allow: { op: label_add }`).some((e) => /`label_add` needs a `label`/.test(e)));
  assert.ok(allowErrors(`      - text: "x"\n        allow: { op: comment }`).some((e) => /`comment` needs a `marker`/.test(e)));
  assert.ok(allowErrors(`      - text: "x"\n        allow: { op: comment_edit, marker: "" }`).some((e) => /`comment_edit` needs a `marker`/.test(e)));
});

test("a label or marker on an op that has none is rejected", () => {
  assert.ok(allowErrors(`      - text: "x"\n        allow: { op: close, label: agent:x }`).some((e) => /`label` applies only to label_add and label_remove/.test(e)));
  assert.ok(allowErrors(`      - text: "x"\n        allow: { op: label_add, label: a, marker: b }`).some((e) => /`marker` applies only to comment and comment_edit/.test(e)));
});

test("an `allow` for an op that can never land in its scope is rejected", () => {
  assert.ok(allowErrors(`      - text: "x"\n        allow: { op: push }`).some((e) => /`push` can never land in `claimed`/.test(e)));
  const repo = ITEM.replace("claimed:", "claimed:").replace('claimed: ["A label."]', 'claimed: ["A label."]\n    repository:\n      - text: "x"\n        allow: { op: label_add, label: a }');
  assert.ok(run([item(repo)]).some((e) => /`label_add` can never land in `repository`/.test(e)));
});

test("a scope is either all sentences or all `allow`: a bare sentence beside an `allow` is rejected", () => {
  const mixed = allowErrors(`      - text: "Structured."\n        allow: { op: label_add, label: a }\n      - "Prose only."`);
  assert.ok(mixed.some((e) => /mixes entries with and without `allow`/.test(e)));
});

test("an empty `allow`, an unknown entry key and an entry without text are rejected", () => {
  assert.ok(allowErrors(`      - text: "x"\n        allow: []`).some((e) => /\.allow must not be empty/.test(e)));
  assert.ok(allowErrors(`      - text: "x"\n        why: y\n        allow: { op: push }`).some((e) => /unknown key `why`/.test(e)));
  assert.ok(allowErrors(`      - allow: { op: label_add, label: a }`).some((e) => /must be a sentence, or a mapping with a `text`/.test(e)));
});

test("entryParts and allowsOf read both forms", () => {
  assert.deepEqual(entryParts("A sentence."), { text: "A sentence.", allow: undefined });
  assert.deepEqual(entryParts({ text: "T", allow: { op: "push" } }), { text: "T", allow: [{ op: "push" }] });
  assert.deepEqual(allowsOf(["prose", { text: "T", allow: [{ op: "push" }, { op: "merge" }] }]), [{ op: "push" }, { op: "merge" }]);
  assert.deepEqual(allowsOf(["only", "prose"]), []);
});

// ---- `labels` on create_issue and create_pr ----------------------------------------------------------------------------
const otherWith = (block) => ITEM.replace('claimed: ["A label."]', `claimed: ["A label."]\n    other:\n${block}`);

test("a create op needs `labels`: a list of names or globs, and `[]` means none", () => {
  assert.deepEqual(run([item(otherWith(`      - text: "New issues with no labels."\n        allow: { op: create_issue, labels: [] }`))]), []);
  assert.deepEqual(run([item(otherWith(`      - text: "A labelled issue."\n        allow: { op: create_issue, labels: [bug, "agent:*"] }`))]), []);
  assert.ok(run([item(otherWith(`      - text: "x"\n        allow: { op: create_issue }`))]).some((e) => /`create_issue` needs `labels`/.test(e)));
  assert.ok(run([item(otherWith(`      - text: "x"\n        allow: { op: create_issue, labels: bug }`))]).some((e) => /`create_issue` needs `labels`/.test(e)));
  assert.ok(run([item(otherWith(`      - text: "x"\n        allow: { op: create_issue, labels: [""] }`))]).some((e) => /`create_issue` needs `labels`/.test(e)));
});

test("`labels` on an op that creates nothing is rejected", () => {
  assert.ok(allowErrors(`      - text: "x"\n        allow: { op: label_add, label: a, labels: [a] }`).some((e) => /`labels` applies only to create_issue and create_pr/.test(e)));
  assert.ok(allowErrors(`      - text: "x"\n        allow: { op: comment, marker: null, labels: [] }`).some((e) => /`labels` applies only to/.test(e)));
});
