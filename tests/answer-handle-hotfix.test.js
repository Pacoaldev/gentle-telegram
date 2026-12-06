// Tests for tools/answer-handle-hotfix.mjs.
// Only pure helpers and temp fixtures — never the real installed bundles,
// and nothing is ever written outside a temp directory.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
	PATCHES,
	applyBundle,
	classifyBundleTexts,
	classifyFileText,
	patchText,
	revertBundle,
} from "../tools/answer-handle-hotfix.mjs";

const [CHOICE_PATCH, QUESTION_PATCH] = PATCHES;
const tab = (n) => "\t".repeat(n);
const wrap = (...lines) => ["export {};", "async function execute(ctx, params) {", ...lines, "}"].join("\n");

// A clean file: the non-TUI branch with no answer-handle publication.
const CLEAN_CHOICE = wrap(
	tab(3) + 'if (ctx.mode !== "tui") {',
	tab(4) + "if (!isInteractiveRpcHost(ctx.mode, process.env)) {",
	tab(5) + 'throw new Error("ask_user_choice is unavailable outside the interactive TUI");',
	tab(4) + "}",
	CHOICE_PATCH.search,
	tab(4) + "captureAnswer(rpcSelection);",
	tab(4) + "return choiceToolResult(params, rpcSelection);",
	tab(3) + "}",
);

const CLEAN_QUESTION = wrap(
	tab(3) + "const captureAnswers = captureQuestionnaireAnswers(ctx, _toolCallId, params, _signal);",
	QUESTION_PATCH.search,
);

// A file already fixed upstream: no marker, but the non-TUI branch publishes.
const UPSTREAM_CHOICE = wrap(
	tab(3) + 'if (ctx.mode !== "tui") {',
	tab(4) + "if (!isInteractiveRpcHost(ctx.mode, process.env)) return unavailableResult();",
	tab(4) + "publishChoiceAnswerHandle(_toolCallId, params, finish, () => completed);",
	tab(3) + "}",
);

const UPSTREAM_QUESTION = wrap(
	tab(3) + 'if (ctx.mode !== "tui") {',
	tab(4) + "if (!isInteractiveRpcHost(ctx.mode, process.env)) return unavailableResult();",
	tab(4) + "publishQuestionnaireAnswerHandle(_toolCallId, params.questions, complete, () => completed);",
	tab(3) + "}",
);

// The patched forms, produced by the patch itself so both stay in sync.
const PATCHED_CHOICE = patchText(CLEAN_CHOICE, CHOICE_PATCH).text;
const PATCHED_QUESTION = patchText(CLEAN_QUESTION, QUESTION_PATCH).text;

function makeBundle(choiceText, questionText) {
	const dir = mkdtempSync(path.join(tmpdir(), "answer-handle-"));
	// `node --check` strips TypeScript only for files inside an ESM package.
	writeFileSync(path.join(dir, "package.json"), '{"type":"module"}\n', "utf8");
	writeFileSync(path.join(dir, CHOICE_PATCH.file), choiceText, "utf8");
	writeFileSync(path.join(dir, QUESTION_PATCH.file), questionText, "utf8");
	return dir;
}

test("classifyFileText: marker, upstream publication and clean are told apart", () => {
	assert.equal(classifyFileText(PATCHED_CHOICE), "patched");
	assert.equal(classifyFileText(CLEAN_CHOICE), "clean");
	assert.equal(classifyFileText(UPSTREAM_CHOICE), "upstream-fixed");
	assert.equal(classifyFileText(PATCHED_QUESTION), "patched");
	assert.equal(classifyFileText(CLEAN_QUESTION), "clean");
	assert.equal(classifyFileText(UPSTREAM_QUESTION), "upstream-fixed");
});

test("classifyFileText: an absent file is missing, and the publish import alone is not upstream-fixed", () => {
	assert.equal(classifyFileText(null), "missing");
	const importOnly = 'import { publishChoiceAnswerHandle } from "../lib/desktop-feed-answers.ts";\n' + CLEAN_CHOICE;
	assert.equal(classifyFileText(importOnly), "clean");
});

test("classifyBundleTexts: bundles combine their two files consistently", () => {
	assert.equal(classifyBundleTexts(PATCHED_CHOICE, PATCHED_QUESTION), "patched");
	assert.equal(classifyBundleTexts(CLEAN_CHOICE, CLEAN_QUESTION), "clean");
	assert.equal(classifyBundleTexts(UPSTREAM_CHOICE, UPSTREAM_QUESTION), "upstream-fixed");
	assert.equal(classifyBundleTexts(CLEAN_CHOICE, UPSTREAM_QUESTION), "upstream-fixed");
	assert.equal(classifyBundleTexts(PATCHED_CHOICE, null), "missing");
	assert.equal(classifyBundleTexts(null, null), "missing");
});

test("patchText: clean text gains the marker, patched text is left alone, unknown text does not match", () => {
	const applied = patchText(CLEAN_CHOICE, CHOICE_PATCH);
	assert.equal(applied.status, "applied");
	assert.equal(applied.text, PATCHED_CHOICE);
	assert.equal(applied.text.includes("desktopPick"), true);

	const again = patchText(PATCHED_CHOICE, CHOICE_PATCH);
	assert.equal(again.status, "patched");
	assert.equal(again.text, PATCHED_CHOICE);

	const nomatch = patchText("const unrelated = true;\n", CHOICE_PATCH);
	assert.equal(nomatch.status, "nomatch");
	assert.equal(nomatch.text, "const unrelated = true;\n");
});

test("applyBundle: a clean bundle is patched, backs up both originals and reports changed paths", () => {
	const dir = makeBundle(CLEAN_CHOICE, CLEAN_QUESTION);
	try {
		const result = applyBundle(dir);
		assert.equal(result.skipped, false);
		assert.equal(result.state, "patched");
		assert.deepEqual(result.changed, [
			path.join(dir, CHOICE_PATCH.file),
			path.join(dir, QUESTION_PATCH.file),
		]);
		assert.equal(readFileSync(path.join(dir, CHOICE_PATCH.file), "utf8"), PATCHED_CHOICE);
		assert.equal(readFileSync(path.join(dir, QUESTION_PATCH.file), "utf8"), PATCHED_QUESTION);
		assert.equal(readFileSync(path.join(dir, ".answer-handle-backup", CHOICE_PATCH.file), "utf8"), CLEAN_CHOICE);
		assert.equal(readFileSync(path.join(dir, ".answer-handle-backup", QUESTION_PATCH.file), "utf8"), CLEAN_QUESTION);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("applyBundle is idempotent: a patched bundle is skipped without changes", () => {
	const dir = makeBundle(PATCHED_CHOICE, PATCHED_QUESTION);
	try {
		const result = applyBundle(dir);
		assert.equal(result.skipped, true);
		assert.equal(result.state, "patched");
		assert.deepEqual(result.changed, []);
		assert.equal(existsSync(path.join(dir, ".answer-handle-backup")), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("applyBundle skips an upstream-fixed bundle and leaves it untouched", () => {
	const dir = makeBundle(UPSTREAM_CHOICE, UPSTREAM_QUESTION);
	try {
		const result = applyBundle(dir);
		assert.equal(result.skipped, true);
		assert.equal(result.state, "upstream-fixed");
		assert.deepEqual(result.changed, []);
		assert.equal(existsSync(path.join(dir, ".answer-handle-backup")), false);
		assert.equal(readFileSync(path.join(dir, CHOICE_PATCH.file), "utf8"), UPSTREAM_CHOICE);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("apply then revert round trip restores the original bytes exactly and is idempotent", () => {
	const dir = makeBundle(CLEAN_CHOICE, CLEAN_QUESTION);
	try {
		const before = {
			choice: readFileSync(path.join(dir, CHOICE_PATCH.file)),
			question: readFileSync(path.join(dir, QUESTION_PATCH.file)),
		};

		const applied = applyBundle(dir);
		assert.equal(applied.state, "patched");
		assert.equal(classifyBundleTexts(
			readFileSync(path.join(dir, CHOICE_PATCH.file), "utf8"),
			readFileSync(path.join(dir, QUESTION_PATCH.file), "utf8"),
		), "patched");

		const reverted = revertBundle(dir);
		assert.deepEqual(reverted.changed, [
			path.join(dir, CHOICE_PATCH.file),
			path.join(dir, QUESTION_PATCH.file),
		]);
		assert.deepEqual(readFileSync(path.join(dir, CHOICE_PATCH.file)), before.choice);
		assert.deepEqual(readFileSync(path.join(dir, QUESTION_PATCH.file)), before.question);

		const revertedAgain = revertBundle(dir);
		assert.deepEqual(revertedAgain.changed, []);
		assert.deepEqual(readFileSync(path.join(dir, CHOICE_PATCH.file)), before.choice);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// The tool shells out to `node --check` on Windows, where a console app spawned without
// `windowsHide: true` flashes a visible console window. Pin the option on the spawnSync
// call by reading the source (same invariant as tests/no-console-window.test.js).
test("answer-handle-hotfix.mjs: the node --check spawn hides its console window on Windows", () => {
	const source = readFileSync(new URL("../tools/answer-handle-hotfix.mjs", import.meta.url), "utf8");
	const call = source.match(/spawnSync\([\s\S]*?\{\s*([\s\S]*?)\}\s*\)/);
	assert.ok(call, "expected a spawnSync(...) call with an options object in the source");
	assert.match(call[1], /windowsHide\s*:\s*true/, `spawnSync options must set windowsHide: true, got: {${call[1]}}`);
});

test("revertBundle without a backup changes nothing", () => {
	const dir = makeBundle(PATCHED_CHOICE, PATCHED_QUESTION);
	try {
		const result = revertBundle(dir);
		assert.deepEqual(result.changed, []);
		assert.equal(readFileSync(path.join(dir, CHOICE_PATCH.file), "utf8"), PATCHED_CHOICE);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
