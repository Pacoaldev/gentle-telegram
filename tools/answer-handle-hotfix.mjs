#!/usr/bin/env node
// Reapply tool for the local "answer handle" hotfix.
//
// Upstream ships the desktop answer handle publication only inside the
// `ctx.mode === "tui"` branch of `ask-user-choice.ts` / `ask-user-question.ts`.
// In an interactive RPC host the non-TUI branch goes through `askThroughDialogs`
// and never publishes a handle, so a desktop `answer_question { via: "session" }`
// returns `answer_in_terminal`. The local hotfix publishes the handle in the
// non-TUI branch and races it against the dialog loop.
//
// A Gentle Shell update reinstalls the bundle and wipes the hotfix, so this
// script re-applies it. It never touches any other file, never deletes backups
// and never installs anything.

import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CHOICE_FILE = "ask-user-choice.ts";
const QUESTION_FILE = "ask-user-question.ts";
const BACKUP_DIR = ".answer-handle-backup";
const MARKER = "desktopPick";
const PUBLISH_HANDLE_RE = /publish[A-Za-z]*AnswerHandle/;

const tab = (n) => "\t".repeat(n);

// Exact unpatched ("clean") text and its patched replacement, one patch per file.
// Derived from the installed bundle's `.answer-handle-backup/` originals.
export const PATCHES = [
	{
		file: CHOICE_FILE,
		search: [
			tab(4) + "let rpcSelection: ChoiceResult | undefined;",
			tab(4) + "try {",
			tab(5) + "pi.events.emit(ASK_USER_CHOICE_BLOCKED_EVENT, { active: true });",
			tab(5) + "rpcSelection = await askThroughDialogs(ctx, params);",
			tab(4) + "}",
			tab(4) + "finally {",
			tab(5) + "pi.events.emit(ASK_USER_CHOICE_BLOCKED_EVENT, { active: false });",
			tab(4) + "}",
		].join("\n"),
		replace: [
			tab(4) + "let rpcSelection: ChoiceResult | undefined;",
			tab(4) + "// Local port: the dialog host publishes a settable answer, so the desktop",
			tab(4) + '// inbox\'s answer_question { via: "session" } can answer this list too.',
			tab(4) + "let finished = false;",
			tab(4) + "let resolveDesktop: ((result: ChoiceResult | undefined) => void) | undefined;",
			tab(4) + "const desktopPick = new Promise<ChoiceResult | undefined>((resolve) => { resolveDesktop = resolve; });",
			tab(4) + "publishChoiceAnswerHandle(_toolCallId, params, (result) => {",
			tab(5) + "if (finished) return;",
			tab(5) + "resolveDesktop?.(result as ChoiceResult);",
			tab(4) + "}, () => finished);",
			tab(4) + "try {",
			tab(5) + "pi.events.emit(ASK_USER_CHOICE_BLOCKED_EVENT, { active: true });",
			tab(5) + "rpcSelection = await Promise.race([askThroughDialogs(ctx, params).catch(() => undefined), desktopPick]);",
			tab(4) + "}",
			tab(4) + "finally {",
			tab(5) + "finished = true;",
			tab(5) + "pi.events.emit(ASK_USER_CHOICE_BLOCKED_EVENT, { active: false });",
			tab(4) + "}",
		].join("\n"),
	},
	{
		file: QUESTION_FILE,
		search: [
			tab(3) + 'if (ctx.mode !== "tui") {',
			tab(4) + "if (!isInteractiveRpcHost(ctx.mode, process.env)) return unavailableResult();",
			tab(4) + "try {",
			tab(5) + "pi.events.emit(ASK_USER_QUESTION_BLOCKED_EVENT, { active: true });",
			tab(5) + "const result = await askThroughDialogs(ctx, params);",
			tab(5) + "if (!result.details.cancelled) captureAnswers(result.details.answers);",
			tab(5) + "return result;",
			tab(4) + "}",
			tab(4) + "finally {",
			tab(5) + "pi.events.emit(ASK_USER_QUESTION_BLOCKED_EVENT, { active: false });",
			tab(4) + "}",
			tab(3) + "}",
		].join("\n"),
		replace: [
			tab(3) + 'if (ctx.mode !== "tui") {',
			tab(4) + "if (!isInteractiveRpcHost(ctx.mode, process.env)) return unavailableResult();",
			tab(4) + "// Local port: the dialog host publishes a settable answer, so the desktop",
			tab(4) + '// inbox\'s answer_question { via: "session" } can answer this questionnaire too.',
			tab(4) + "let finished = false;",
			tab(4) + "let resolveDesktop: ((result: QuestionnaireToolResult) => void) | undefined;",
			tab(4) + "const desktopPick = new Promise<QuestionnaireToolResult>((resolve) => { resolveDesktop = resolve; });",
			tab(4) + "publishQuestionnaireAnswerHandle(_toolCallId, params.questions, (answer) => {",
			tab(5) + "if (finished) return;",
			tab(5) + "resolveDesktop?.({",
			tab(6) + 'content: [{ type: "text", text: answersText(answer.answers) }],',
			tab(6) + "details: { answers: answer.answers },",
			tab(5) + "});",
			tab(4) + "}, () => finished);",
			tab(4) + "try {",
			tab(5) + "pi.events.emit(ASK_USER_QUESTION_BLOCKED_EVENT, { active: true });",
			tab(5) + "const result = await Promise.race([askThroughDialogs(ctx, params).catch(() => undefined), desktopPick]) as QuestionnaireToolResult;",
			tab(5) + "if (!result.details.cancelled) captureAnswers(result.details.answers);",
			tab(5) + "return result;",
			tab(4) + "}",
			tab(4) + "finally {",
			tab(5) + "finished = true;",
			tab(5) + "pi.events.emit(ASK_USER_QUESTION_BLOCKED_EVENT, { active: false });",
			tab(4) + "}",
			tab(3) + "}",
		].join("\n"),
	},
];

// ---- pure helpers ----------------------------------------------------------

// Brace-match and return the body of the first `if (ctx.mode !== "tui") {` block.
// Returns null when the branch is absent. Braces inside string/comment text are
// not expected here (the branch has none in any known version).
export function extractNonTuiBlock(text) {
	if (typeof text !== "string") return null;
	const anchor = text.indexOf('if (ctx.mode !== "tui")');
	if (anchor === -1) return null;
	const start = text.indexOf("{", anchor);
	if (start === -1) return null;
	let depth = 0;
	for (let i = start; i < text.length; i++) {
		if (text[i] === "{") depth++;
		else if (text[i] === "}") {
			depth--;
			if (depth === 0) return text.slice(start, i + 1);
		}
	}
	return null;
}

// Classify one file's text: patched | upstream-fixed | clean | missing.
export function classifyFileText(text) {
	if (typeof text !== "string") return "missing";
	if (text.includes(MARKER)) return "patched";
	const block = extractNonTuiBlock(text);
	if (block && PUBLISH_HANDLE_RE.test(block)) return "upstream-fixed";
	return "clean";
}

// Classify a bundle from its two files' texts (null == absent file).
export function classifyBundleTexts(choiceText, questionText) {
	const choice = classifyFileText(choiceText);
	const question = classifyFileText(questionText);
	if (choice === "missing" || question === "missing") return "missing";
	if (choice === "patched" && question === "patched") return "patched";
	if (choice === "upstream-fixed" || question === "upstream-fixed") return "upstream-fixed";
	return "clean";
}

// Apply one patch to text. Returns { status, text }: status is "patched" when the
// marker is already present, "applied" when the replacement landed, "nomatch"
// when neither holds (unexpected version).
export function patchText(text, patch) {
	if (text.includes(MARKER)) return { status: "patched", text };
	if (!text.includes(patch.search)) return { status: "nomatch", text };
	return { status: "applied", text: text.replace(patch.search, patch.replace) };
}

export function readBundle(bundleDir) {
	const choicePath = path.join(bundleDir, CHOICE_FILE);
	const questionPath = path.join(bundleDir, QUESTION_FILE);
	return {
		choicePath,
		questionPath,
		choiceText: existsSync(choicePath) ? readFileSync(choicePath, "utf8") : null,
		questionText: existsSync(questionPath) ? readFileSync(questionPath, "utf8") : null,
	};
}

function backupPath(bundleDir, fileName) {
	return path.join(bundleDir, BACKUP_DIR, fileName);
}

function nodeCheck(filePath) {
	const result = spawnSync(process.execPath, ["--check", filePath], { encoding: "utf8", windowsHide: true });
	return {
		ok: result.status === 0,
		output: `${result.stdout ?? ""}${result.stderr ?? ""}`.trim(),
	};
}

// ---- bundle discovery ------------------------------------------------------

function listDirs(dir) {
	try {
		return readdirSync(dir, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => path.join(dir, entry.name));
	} catch {
		return [];
	}
}

// All installed bundle `extensions` dirs, newest-agnostic, plus `--bundle` extras.
export function discoverBundleDirs(extraBundles = []) {
	const localAppData =
		process.env.LOCALAPPDATA ?? path.join(homedir(), "AppData", "Local");
	const found = [];
	const versionsRoot = path.join(localAppData, "gentle-shell", "versions");
	for (const versionDir of listDirs(versionsRoot)) {
		const pnpmDir = path.join(versionDir, "node_modules", ".pnpm");
		for (const entry of listDirs(pnpmDir)) {
			if (!path.basename(entry).startsWith("gentle-pi@")) continue;
			const extensionsDir = path.join(entry, "node_modules", "gentle-pi", "extensions");
			if (existsSync(extensionsDir)) found.push(extensionsDir);
		}
	}
	for (const extra of extraBundles) {
		const resolved = path.resolve(extra);
		if (!found.includes(resolved)) found.push(resolved);
	}
	return found;
}

// ---- commands --------------------------------------------------------------

function statusOf(bundleDir) {
	const { choiceText, questionText } = readBundle(bundleDir);
	return classifyBundleTexts(choiceText, questionText);
}

function cmdStatus(bundles) {
	if (bundles.length === 0) {
		console.log("no bundles found");
		return 0;
	}
	for (const dir of bundles) console.log(`${statusOf(dir)}  ${dir}`);
	return 0;
}

// Apply the hotfix to a single clean bundle. Never overwrites an existing backup.
// On a failed node --check it restores every patched file from its backup.
export function applyBundle(bundleDir) {
	const bundle = readBundle(bundleDir);
	const state = classifyBundleTexts(bundle.choiceText, bundle.questionText);
	const changed = [];
	if (state !== "clean") {
		return { state, changed, skipped: true };
	}

	const staged = [];
	for (const patch of PATCHES) {
		const filePath = path.join(bundleDir, patch.file);
		let original = bundle[patch.file === CHOICE_FILE ? "choiceText" : "questionText"];
		if (original === null) return { state: "missing", changed, skipped: true };
		const { status, text } = patchText(original, patch);
		if (status === "patched") continue; // idempotent: already patched
		if (status === "nomatch") {
			return { state: "nomatch", changed, skipped: true, file: filePath };
		}
		const bPath = backupPath(bundleDir, patch.file);
		mkdirSync(path.dirname(bPath), { recursive: true });
		if (!existsSync(bPath)) writeFileSync(bPath, original, "utf8"); // never overwrite
		writeFileSync(filePath, text, "utf8");
		changed.push(filePath);
		staged.push({ filePath, bPath });
	}

	for (const { filePath } of staged) {
		const check = nodeCheck(filePath);
		if (!check.ok) {
			for (const s of staged) {
				writeFileSync(s.filePath, readFileSync(s.bPath, "utf8"), "utf8");
			}
			return { state: "check-failed", changed: [], skipped: false, output: check.output };
		}
	}

	return { state: statusOf(bundleDir), changed, skipped: false };
}

function cmdApply(bundles) {
	let ok = true;
	for (const dir of bundles) {
		const result = applyBundle(dir);
		if (result.skipped) {
			console.log(`skip (${result.state})  ${dir}`);
			if (result.state === "nomatch") ok = false;
			continue;
		}
		if (result.changed.length === 0) {
			console.log(`already patched  ${dir}`);
		} else {
			for (const filePath of result.changed) console.log(`patched  ${filePath}`);
		}
		if (result.state !== "patched") {
			ok = false;
			if (result.output) console.error(result.output);
		}
	}
	return ok ? 0 : 1;
}

// Restore both files from `.answer-handle-backup/` when present. Idempotent.
export function revertBundle(bundleDir) {
	const changed = [];
	for (const patch of PATCHES) {
		const filePath = path.join(bundleDir, patch.file);
		const bPath = backupPath(bundleDir, patch.file);
		if (!existsSync(bPath)) continue;
		const backup = readFileSync(bPath, "utf8");
		const current = existsSync(filePath) ? readFileSync(filePath, "utf8") : null;
		if (current === backup) continue;
		writeFileSync(filePath, backup, "utf8");
		changed.push(filePath);
	}
	return { changed };
}

function cmdRevert(bundles) {
	for (const dir of bundles) {
		const result = revertBundle(dir);
		if (result.changed.length === 0) {
			console.log(`no change  ${dir}`);
		} else {
			for (const filePath of result.changed) console.log(`reverted  ${filePath}`);
		}
	}
	return 0;
}

// Verify a bundle: node --check both files, report classification per file.
export function verifyBundle(bundleDir) {
	const bundle = readBundle(bundleDir);
	const report = [];
	for (const [file, text] of [
		[CHOICE_FILE, bundle.choiceText],
		[QUESTION_FILE, bundle.questionText],
	]) {
		const filePath = path.join(bundleDir, file);
		if (text === null) {
			report.push({ file, check: false, state: "missing" });
			continue;
		}
		const check = nodeCheck(filePath);
		report.push({ file, check: check.ok, state: classifyFileText(text), output: check.output });
	}
	return report;
}

function cmdVerify(bundles) {
	let ok = true;
	for (const dir of bundles) {
		for (const entry of verifyBundle(dir)) {
			console.log(`${entry.check ? "check-ok " : "check-FAIL"} ${entry.state}  ${path.join(dir, entry.file)}`);
			if (!entry.check) ok = false;
			if (entry.output) console.error(entry.output);
		}
	}
	return ok ? 0 : 1;
}

// ---- CLI -------------------------------------------------------------------

function parseArgs(argv) {
	const subcommands = ["status", "apply", "revert", "verify"];
	let command = "status";
	const bundles = [];
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--bundle") {
			bundles.push(argv[++i]);
		} else if (arg.startsWith("--bundle=")) {
			bundles.push(arg.slice("--bundle=".length));
		} else if (subcommands.includes(arg)) {
			command = arg;
		} else {
			throw new Error(`unknown argument: ${arg}`);
		}
	}
	return { command, bundles };
}

function main(argv) {
	let parsed;
	try {
		parsed = parseArgs(argv);
	} catch (error) {
		console.error(String(error.message ?? error));
		return 2;
	}
	const missingBundleArg = parsed.bundles.some((b) => !b);
	if (missingBundleArg) {
		console.error("--bundle requires a directory");
		return 2;
	}
	const bundles = discoverBundleDirs(parsed.bundles);
	switch (parsed.command) {
		case "status":
			return cmdStatus(bundles);
		case "apply":
			return cmdApply(bundles);
		case "revert":
			return cmdRevert(bundles);
		case "verify":
			return cmdVerify(bundles);
		default:
			return 2;
	}
}

const invokedDirectly =
	process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
	process.exit(main(process.argv.slice(2)));
}
