import { describe, it, expect } from "vitest";
import os from "node:os";
import path from "node:path";

import {
	normalizeConfig,
	mergeConfig,
	applyTemplate,
	classifyStatus,
	extractText,
	buildPreview,
	buildNotification,
	hasSoundConfigured,
	resolveSoundPath,
	defaultArgsForPlayer,
	escapeAppleScript,
	escapePowerShell,
	DEFAULT_CONFIG,
	STATUS_VALUES,
} from "./helpers.js";

// --- normalizeConfig ---

describe("normalizeConfig", () => {
	it("applies defaults to empty config", () => {
		const result = normalizeConfig({});
		expect(result.enabled).toBe(true);
		expect(result.title).toBe("Pi");
		expect(result.notifyOn).toEqual([...STATUS_VALUES]);
		expect(result.includePreview).toBe(false);
		expect(result.previewMaxLength).toBe(160);
		expect(result.minIntervalMs).toBe(0);
	});

	it("preserves user overrides", () => {
		const result = normalizeConfig({
			enabled: false,
			title: "Custom",
			minIntervalMs: 5000,
		});
		expect(result.enabled).toBe(false);
		expect(result.title).toBe("Custom");
		expect(result.minIntervalMs).toBe(5000);
	});

	it("filters invalid notifyOn values", () => {
		const result = normalizeConfig({
			notifyOn: ["finished", "bogus" as any, "error"],
		});
		expect(result.notifyOn).toEqual(["finished", "error"]);
	});

	it("falls back to all statuses when notifyOn is empty after filtering", () => {
		const result = normalizeConfig({
			notifyOn: ["bogus" as any],
		});
		expect(result.notifyOn).toEqual([...STATUS_VALUES]);
	});

	it("resets negative previewMaxLength to default", () => {
		const result = normalizeConfig({ previewMaxLength: -10 });
		expect(result.previewMaxLength).toBe(160);
	});

	it("resets zero previewMaxLength to default", () => {
		const result = normalizeConfig({ previewMaxLength: 0 });
		expect(result.previewMaxLength).toBe(160);
	});

	it("resets negative minIntervalMs to default", () => {
		const result = normalizeConfig({ minIntervalMs: -1 });
		expect(result.minIntervalMs).toBe(0);
	});

	it("preserves soundByStatus", () => {
		const result = normalizeConfig({
			soundByStatus: { error: "/sounds/err.wav" },
		});
		expect(result.soundByStatus).toEqual({ error: "/sounds/err.wav" });
	});
});

// --- mergeConfig ---

describe("mergeConfig", () => {
	it("returns copy of base when override is null", () => {
		const base = { enabled: true, title: "Base" };
		const result = mergeConfig(base, null);
		expect(result).toEqual(base);
		expect(result).not.toBe(base);
	});

	it("returns copy of base when override is undefined", () => {
		const base = { enabled: true };
		const result = mergeConfig(base, undefined);
		expect(result).toEqual(base);
	});

	it("override replaces base values", () => {
		const result = mergeConfig(
			{ enabled: true, title: "Base" },
			{ title: "Override" },
		);
		expect(result.title).toBe("Override");
		expect(result.enabled).toBe(true);
	});

	it("merges soundByStatus from both", () => {
		const result = mergeConfig(
			{ soundByStatus: { error: "/a.wav" } },
			{ soundByStatus: { question: "/b.wav" } },
		);
		expect(result.soundByStatus).toEqual({
			error: "/a.wav",
			question: "/b.wav",
		});
	});

	it("override soundByStatus replaces same keys", () => {
		const result = mergeConfig(
			{ soundByStatus: { error: "/a.wav" } },
			{ soundByStatus: { error: "/b.wav" } },
		);
		expect(result.soundByStatus).toEqual({ error: "/b.wav" });
	});

	it("override notifyOn replaces base notifyOn", () => {
		const result = mergeConfig(
			{ notifyOn: ["finished", "error"] },
			{ notifyOn: ["question"] },
		);
		expect(result.notifyOn).toEqual(["question"]);
	});

	it("base notifyOn kept when override has none", () => {
		const result = mergeConfig(
			{ notifyOn: ["finished"] },
			{ title: "X" },
		);
		expect(result.notifyOn).toEqual(["finished"]);
	});
});

// --- applyTemplate ---

describe("applyTemplate", () => {
	it("replaces all known placeholders", () => {
		const result = applyTemplate(
			["{title}", "{body}", "{status}", "{soundPath}"],
			{ title: "T", body: "B", status: "error", soundPath: "/s.wav" },
		);
		expect(result).toEqual(["T", "B", "error", "/s.wav"]);
	});

	it("replaces multiple occurrences in one arg", () => {
		const result = applyTemplate(
			["{title} - {title}"],
			{ title: "Pi" },
		);
		expect(result).toEqual(["Pi - Pi"]);
	});

	it("replaces missing variables with empty string", () => {
		const result = applyTemplate(["{title}", "{body}"], {});
		expect(result).toEqual(["", ""]);
	});

	it("leaves non-placeholder text untouched", () => {
		const result = applyTemplate(["--no-video", "--quiet"], {});
		expect(result).toEqual(["--no-video", "--quiet"]);
	});
});

// --- classifyStatus ---

describe("classifyStatus", () => {
	it("returns error when stopReason is error", () => {
		const messages = [
			{ role: "assistant", stopReason: "error", content: "Something broke" },
		];
		expect(classifyStatus(messages)).toBe("error");
	});

	it("returns error when any toolResult has isError", () => {
		const messages = [
			{ role: "assistant", content: "Let me try that" },
			{ role: "toolResult", isError: true },
		];
		expect(classifyStatus(messages)).toBe("error");
	});

	it("returns permission when stopReason is tool_use with pending tool calls", () => {
		const messages = [
			{
				role: "assistant",
				stopReason: "tool_use",
				content: [
					{ type: "text", text: "I need to run this command" },
					{ type: "tool_use", id: "t1", name: "bash", input: {} },
				],
			},
		];
		expect(classifyStatus(messages)).toBe("permission");
	});

	it("returns question when text ends with ?", () => {
		const messages = [
			{ role: "assistant", stopReason: "end_turn", content: "Should I proceed?" },
		];
		expect(classifyStatus(messages)).toBe("question");
	});

	it("returns question when text ends with ? and trailing whitespace", () => {
		const messages = [
			{ role: "assistant", stopReason: "end_turn", content: "What do you think?  \n" },
		];
		expect(classifyStatus(messages)).toBe("question");
	});

	it("returns finished for normal completion", () => {
		const messages = [
			{ role: "assistant", stopReason: "end_turn", content: "All done." },
		];
		expect(classifyStatus(messages)).toBe("finished");
	});

	it("returns finished for empty messages", () => {
		expect(classifyStatus([])).toBe("finished");
	});

	it("does not false-positive on 'done' or 'confirm' in text", () => {
		// These words previously caused misclassification with substring matching
		const messages = [
			{ role: "assistant", stopReason: "end_turn", content: "I've undone the changes and can confirm it works." },
		];
		expect(classifyStatus(messages)).toBe("finished");
	});

	it("uses last assistant message, not first", () => {
		const messages = [
			{ role: "assistant", stopReason: "end_turn", content: "Is that right?" },
			{ role: "user", content: "yes" },
			{ role: "assistant", stopReason: "end_turn", content: "Done." },
		];
		expect(classifyStatus(messages)).toBe("finished");
	});

	it("handles content as array of text blocks", () => {
		const messages = [
			{
				role: "assistant",
				stopReason: "end_turn",
				content: [
					{ type: "text", text: "Here's the result." },
					{ type: "text", text: "Any questions?" },
				],
			},
		];
		expect(classifyStatus(messages)).toBe("question");
	});
});

// --- extractText ---

describe("extractText", () => {
	it("returns empty for null/undefined", () => {
		expect(extractText(null)).toBe("");
		expect(extractText(undefined)).toBe("");
	});

	it("returns empty when no content", () => {
		expect(extractText({ role: "assistant" })).toBe("");
	});

	it("handles string content", () => {
		expect(extractText({ content: "hello" })).toBe("hello");
	});

	it("handles array content with text blocks", () => {
		const msg = {
			content: [
				{ type: "text", text: "line 1" },
				{ type: "tool_use", id: "t1" },
				{ type: "text", text: "line 2" },
			],
		};
		expect(extractText(msg)).toBe("line 1\nline 2");
	});

	it("returns string content as-is (no trimming)", () => {
		expect(extractText({ content: "  hello  " })).toBe("  hello  ");
	});

	it("trims whitespace from joined array content", () => {
		const msg = { content: [{ type: "text", text: "  hello  " }] };
		expect(extractText(msg)).toBe("hello");
	});

	it("returns empty for non-array non-string content", () => {
		expect(extractText({ content: 42 })).toBe("");
	});
});

// --- buildPreview ---

describe("buildPreview", () => {
	it("returns empty when no assistant message", () => {
		expect(buildPreview([], 100)).toBe("");
	});

	it("returns full text when under limit", () => {
		const messages = [{ role: "assistant", content: "Short text" }];
		expect(buildPreview(messages, 100)).toBe("Short text");
	});

	it("truncates with ellipsis when over limit", () => {
		const messages = [{ role: "assistant", content: "This is a longer message" }];
		const result = buildPreview(messages, 10);
		expect(result).toBe("This is a…");
		expect(result.length).toBe(10);
	});

	it("collapses whitespace", () => {
		const messages = [{ role: "assistant", content: "  hello   world  " }];
		expect(buildPreview(messages, 100)).toBe("hello world");
	});
});

// --- buildNotification ---

describe("buildNotification", () => {
	it("builds with default title", () => {
		const result = buildNotification({}, "finished", "");
		expect(result.title).toBe("Pi");
		expect(result.body).toBe("Ready for input (finished)");
	});

	it("uses custom title", () => {
		const result = buildNotification({ title: "MyApp" }, "error", "");
		expect(result.title).toBe("MyApp");
	});

	it("labels misc as 'ready'", () => {
		const result = buildNotification({}, "misc", "");
		expect(result.body).toBe("Ready for input (ready)");
	});

	it("includes preview when configured", () => {
		const result = buildNotification(
			{ includePreview: true },
			"finished",
			"some preview text",
		);
		expect(result.body).toBe("Ready for input (finished)\nsome preview text");
	});

	it("omits preview when not configured", () => {
		const result = buildNotification(
			{ includePreview: false },
			"finished",
			"some preview text",
		);
		expect(result.body).toBe("Ready for input (finished)");
	});

	it("omits preview when empty", () => {
		const result = buildNotification(
			{ includePreview: true },
			"finished",
			"",
		);
		expect(result.body).toBe("Ready for input (finished)");
	});
});

// --- hasSoundConfigured ---

describe("hasSoundConfigured", () => {
	it("returns false with no sound config", () => {
		expect(hasSoundConfigured({})).toBe(false);
	});

	it("returns true with soundPath", () => {
		expect(hasSoundConfigured({ soundPath: "/a.wav" })).toBe(true);
	});

	it("returns true with soundByStatus entries", () => {
		expect(hasSoundConfigured({ soundByStatus: { error: "/e.wav" } })).toBe(true);
	});

	it("returns false with empty soundByStatus", () => {
		expect(hasSoundConfigured({ soundByStatus: {} })).toBe(false);
	});
});

// --- resolveSoundPath ---

describe("resolveSoundPath", () => {
	it("returns null when no sound configured", () => {
		expect(resolveSoundPath({}, "finished", "/tmp")).toBeNull();
	});

	it("returns soundPath for unmatched status", () => {
		const result = resolveSoundPath({ soundPath: "/default.wav" }, "finished", "/tmp");
		expect(result).toBe("/default.wav");
	});

	it("returns status override when available", () => {
		const result = resolveSoundPath(
			{ soundPath: "/default.wav", soundByStatus: { error: "/err.wav" } },
			"error",
			"/tmp",
		);
		expect(result).toBe("/err.wav");
	});

	it("expands ~ to home directory", () => {
		const result = resolveSoundPath({ soundPath: "~/music/ding.wav" }, "finished", "/tmp");
		expect(result).toBe(path.join(os.homedir(), "music/ding.wav"));
	});

	it("resolves relative path against cwd", () => {
		const result = resolveSoundPath({ soundPath: "sounds/ding.wav" }, "finished", "/project");
		expect(result).toBe(path.resolve("/project", "sounds/ding.wav"));
	});

	it("returns absolute path as-is", () => {
		const result = resolveSoundPath({ soundPath: "/abs/path.wav" }, "finished", "/tmp");
		expect(result).toBe("/abs/path.wav");
	});
});

// --- defaultArgsForPlayer ---

describe("defaultArgsForPlayer", () => {
	it("returns mpv args", () => {
		expect(defaultArgsForPlayer("/usr/bin/mpv")).toEqual(["--no-video", "--quiet", "{soundPath}"]);
	});

	it("returns ffplay args", () => {
		expect(defaultArgsForPlayer("/usr/bin/ffplay")).toEqual([
			"-nodisp", "-autoexit", "-hide_banner", "-loglevel", "error", "{soundPath}",
		]);
	});

	it("returns afplay args", () => {
		expect(defaultArgsForPlayer("/usr/bin/afplay")).toEqual(["{soundPath}"]);
	});

	it("returns generic args for unknown player", () => {
		expect(defaultArgsForPlayer("/usr/bin/unknown-player")).toEqual(["{soundPath}"]);
	});

	it("matches player name case-insensitively", () => {
		expect(defaultArgsForPlayer("/usr/bin/MPV")).toEqual(["--no-video", "--quiet", "{soundPath}"]);
	});
});

// --- escapeAppleScript ---

describe("escapeAppleScript", () => {
	it("escapes backslashes", () => {
		expect(escapeAppleScript("a\\b")).toBe("a\\\\b");
	});

	it("escapes double quotes", () => {
		expect(escapeAppleScript('say "hi"')).toBe('say \\"hi\\"');
	});

	it("handles both together", () => {
		expect(escapeAppleScript('a\\"b')).toBe('a\\\\\\"b');
	});

	it("passes through safe strings unchanged", () => {
		expect(escapeAppleScript("hello world")).toBe("hello world");
	});
});

// --- escapePowerShell ---

describe("escapePowerShell", () => {
	it("doubles single quotes", () => {
		expect(escapePowerShell("it's")).toBe("it''s");
	});

	it("handles multiple quotes", () => {
		expect(escapePowerShell("'a' 'b'")).toBe("''a'' ''b''");
	});

	it("passes through safe strings unchanged", () => {
		expect(escapePowerShell("hello world")).toBe("hello world");
	});
});
