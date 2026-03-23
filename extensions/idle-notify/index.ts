import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const STATUS_VALUES = ["finished", "question", "error", "permission", "misc"] as const;
type NotifyStatus = (typeof STATUS_VALUES)[number];

type NotifyMethod = "terminal" | "command";

type IdleNotifyConfig = {
	enabled?: boolean;
	title?: string;
	appName?: string;
	notifyMethod?: NotifyMethod;
	notifyCommand?: string;
	notifyArgs?: string[];
	soundPath?: string;
	soundByStatus?: Partial<Record<NotifyStatus, string>>;
	soundPlayer?: string;
	soundPlayerArgs?: string[];
	notifyOn?: NotifyStatus[];
	includePreview?: boolean;
	previewMaxLength?: number;
	minIntervalMs?: number;
};

type TerminalNotifier = {
	type: "terminal";
	send: (title: string, body: string) => void;
};

type CommandNotifier = {
	type: "command";
	command: string;
	buildArgs: (title: string, body: string, status: NotifyStatus) => string[];
};

type ResolvedNotifier = TerminalNotifier | CommandNotifier;

type ResolvedPlayer = {
	command: string;
	buildArgs: (soundPath: string) => string[];
};

type ExtensionState = {
	config: IdleNotifyConfig;
	notifier: ResolvedNotifier | null;
	player: ResolvedPlayer | null;
	lastNotifyAt: number;
};

const DEFAULT_CONFIG: Required<
	Pick<IdleNotifyConfig, "enabled" | "title" | "notifyOn" | "includePreview" | "previewMaxLength" | "minIntervalMs">
> = {
	enabled: true,
	title: "Pi",
	notifyOn: [...STATUS_VALUES],
	includePreview: false,
	previewMaxLength: 160,
	minIntervalMs: 0,
};

const DEFAULT_SOUND_PLAYERS = ["mpv", "ffplay", "paplay", "aplay", "mpg123", "play", "cvlc", "afplay"];

export default function idleNotifyExtension(pi: ExtensionAPI) {
	let state: ExtensionState | null = null;

	const refreshState = (cwd: string) => {
		const config = normalizeConfig(loadConfig(cwd));
		const notifier = resolveNotifier(config);
		const player = resolvePlayer(config);
		state = {
			config,
			notifier,
			player,
			lastNotifyAt: 0,
		};
	};

	const onSessionEvent = async (_event: any, ctx: any) => {
		refreshState(ctx.cwd);
		if (!state) return;
		maybeWarnUser(state, ctx.hasUI, ctx);
	};

	pi.on("session_start", onSessionEvent);
	pi.on("session_switch", onSessionEvent);
	pi.on("session_fork", onSessionEvent);
	pi.on("session_tree", onSessionEvent);

	pi.on("agent_end", async (event, ctx) => {
		if (!state) refreshState(ctx.cwd);
		if (!state) return;
		const config = state.config;
		if (!config.enabled) return;
		if (ctx.hasPendingMessages?.()) return;

		const now = Date.now();
		if (config.minIntervalMs && now - state.lastNotifyAt < config.minIntervalMs) return;

		const status = classifyStatus(event.messages ?? []);
		if (config.notifyOn && !config.notifyOn.includes(status)) return;

		const preview = config.includePreview ? buildPreview(event.messages ?? [], config.previewMaxLength) : "";
		const { title, body } = buildNotification(config, status, preview);

		await Promise.all([
			sendNotification(pi, state.notifier, title, body, status),
			playSound(pi, state.player, config, status, ctx.cwd),
		]);

		state.lastNotifyAt = now;
	});
}

function maybeWarnUser(state: ExtensionState, hasUI: boolean, ctx: { ui?: any }) {
	if (!hasUI || !ctx.ui) return;
	if (state.config.enabled && !state.notifier) {
		ctx.ui.notify("idle-notify: No notifier available (terminal escape sequences failed and no desktop notifier found).", "warning");
	}
	if (hasSoundConfigured(state.config) && !state.player) {
		ctx.ui.notify("idle-notify: Sound configured but no player found (install mpv/ffplay or set idleNotify.soundPlayer).", "warning");
	}
}

function hasSoundConfigured(config: IdleNotifyConfig): boolean {
	return Boolean(config.soundPath || (config.soundByStatus && Object.keys(config.soundByStatus).length > 0));
}

function normalizeConfig(config: IdleNotifyConfig): IdleNotifyConfig {
	const normalized: IdleNotifyConfig = {
		...DEFAULT_CONFIG,
		...config,
		soundByStatus: {
			...(config.soundByStatus ?? {}),
		},
	};

	if (config.notifyOn && Array.isArray(config.notifyOn)) {
		normalized.notifyOn = config.notifyOn.filter((status) => STATUS_VALUES.includes(status));
	}

	if (!normalized.notifyOn || normalized.notifyOn.length === 0) {
		normalized.notifyOn = [...STATUS_VALUES];
	}

	if (typeof normalized.previewMaxLength !== "number" || normalized.previewMaxLength <= 0) {
		normalized.previewMaxLength = DEFAULT_CONFIG.previewMaxLength;
	}

	if (typeof normalized.minIntervalMs !== "number" || normalized.minIntervalMs < 0) {
		normalized.minIntervalMs = DEFAULT_CONFIG.minIntervalMs;
	}

	return normalized;
}

function loadConfig(cwd: string): IdleNotifyConfig {
	const configDir = resolveConfigDir();
	const globalSettings = readJson(path.join(configDir, "settings.json"));
	const projectSettings = readJson(path.join(cwd, ".pi", "settings.json"));
	const globalConfig = globalSettings?.idleNotify ?? null;
	const projectConfig = projectSettings?.idleNotify ?? null;

	let merged = mergeConfig(DEFAULT_CONFIG, globalConfig);
	merged = mergeConfig(merged, projectConfig);
	return merged;
}

function mergeConfig(base: IdleNotifyConfig, override?: IdleNotifyConfig | null): IdleNotifyConfig {
	if (!override) return { ...base };
	return {
		...base,
		...override,
		notifyOn: override.notifyOn ?? base.notifyOn,
		notifyArgs: override.notifyArgs ?? base.notifyArgs,
		soundByStatus: { ...(base.soundByStatus ?? {}), ...(override.soundByStatus ?? {}) },
		soundPlayerArgs: override.soundPlayerArgs ?? base.soundPlayerArgs,
	};
}

function resolveConfigDir(): string {
	return process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent");
}

function readJson(filePath: string): any | null {
	try {
		if (!fs.existsSync(filePath)) return null;
		const raw = fs.readFileSync(filePath, "utf8");
		return JSON.parse(raw);
	} catch (err) {
		// File exists but failed to parse — worth knowing about
		if (fs.existsSync(filePath)) {
			const msg = err instanceof Error ? err.message : String(err);
			console.error(`idle-notify: Failed to parse ${filePath}: ${msg}`);
		}
		return null;
	}
}

// --- Terminal escape sequence notifications (zero-dependency) ---

function resolveTerminalNotifier(): TerminalNotifier | null {
	// Windows Terminal under WSL — no terminal escape support, skip
	if (process.env.WT_SESSION) return null;

	// Kitty uses OSC 99
	if (process.env.KITTY_WINDOW_ID) {
		return {
			type: "terminal",
			send: (title, body) => {
				process.stdout.write(`\x1b]99;i=1:d=0;${title}\x1b\\`);
				process.stdout.write(`\x1b]99;i=1:p=body;${body}\x1b\\`);
			},
		};
	}

	// OSC 777 — Ghostty, iTerm2, WezTerm, rxvt-unicode
	return {
		type: "terminal",
		send: (title, body) => {
			process.stdout.write(`\x1b]777;notify;${title};${body}\x07`);
		},
	};
}

// --- External command notifications (fallback) ---

function resolveCommandNotifier(config: IdleNotifyConfig): CommandNotifier | null {
	if (config.notifyCommand) {
		const command = resolveCommand(config.notifyCommand);
		if (!command) return null;
		return {
			type: "command",
			command,
			buildArgs: (title, body, status) =>
				applyTemplate(config.notifyArgs ?? ["{title}", "{body}"], { title, body, status }),
		};
	}

	if (process.platform === "linux") {
		const command = findExecutable("notify-send");
		if (!command) return null;
		return {
			type: "command",
			command,
			buildArgs: (title, body, status) => {
				const urgency = status === "error" ? "critical" : status === "question" || status === "permission" ? "normal" : "low";
				return ["-a", config.appName ?? "pi", "--urgency", urgency, title, body];
			},
		};
	}

	if (process.platform === "darwin") {
		const command = findExecutable("osascript");
		if (!command) return null;
		return {
			type: "command",
			command,
			buildArgs: (title, body) => {
				const safeTitle = escapeAppleScript(title);
				const safeBody = escapeAppleScript(body);
				return ["-e", `display notification \"${safeBody}\" with title \"${safeTitle}\"`];
			},
		};
	}

	if (process.platform === "win32") {
		const command = findExecutable("powershell.exe") ?? findExecutable("powershell");
		if (!command) return null;
		return {
			type: "command",
			command,
			buildArgs: (title, body) => ["-NoProfile", "-Command", windowsToastScript(title, body)],
		};
	}

	return null;
}

function resolveNotifier(config: IdleNotifyConfig): ResolvedNotifier | null {
	// Explicit user preference
	if (config.notifyMethod === "command" || config.notifyCommand) {
		return resolveCommandNotifier(config);
	}
	if (config.notifyMethod === "terminal") {
		return resolveTerminalNotifier();
	}

	// Default: terminal escape sequences first, external command as fallback
	return resolveTerminalNotifier() ?? resolveCommandNotifier(config);
}

function resolvePlayer(config: IdleNotifyConfig): ResolvedPlayer | null {
	if (config.soundPlayer) {
		const command = resolveCommand(config.soundPlayer);
		if (!command) return null;
		return {
			command,
			buildArgs: (soundPath) => buildSoundArgs(config.soundPlayerArgs, soundPath, command),
		};
	}

	for (const candidate of DEFAULT_SOUND_PLAYERS) {
		const command = findExecutable(candidate);
		if (!command) continue;
		return {
			command,
			buildArgs: (soundPath) => buildSoundArgs(undefined, soundPath, command),
		};
	}

	return null;
}

function resolveCommand(command: string): string | null {
	if (path.isAbsolute(command)) return fs.existsSync(command) ? command : null;
	const found = findExecutable(command);
	return found ?? null;
}

function buildSoundArgs(args: string[] | undefined, soundPath: string, player: string): string[] {
	const templateArgs = args ?? defaultArgsForPlayer(player);
	const replaced = applyTemplate(templateArgs, { soundPath });
	if (replaced.some((arg) => arg.includes(soundPath))) return replaced;
	return [...replaced, soundPath];
}

function defaultArgsForPlayer(player: string): string[] {
	const base = path.basename(player).toLowerCase();
	if (base.includes("mpv")) return ["--no-video", "--quiet", "{soundPath}"];
	if (base.includes("ffplay")) return ["-nodisp", "-autoexit", "-hide_banner", "-loglevel", "error", "{soundPath}"];
	if (base.includes("cvlc")) return ["--play-and-exit", "--quiet", "{soundPath}"];
	if (base.includes("mpg123")) return ["-q", "{soundPath}"];
	if (base.includes("afplay")) return ["{soundPath}"];
	if (base === "play") return ["-q", "{soundPath}"];
	return ["{soundPath}"];
}

function findExecutable(name: string): string | null {
	if (!name) return null;
	if (name.includes(path.sep) || name.includes("/")) {
		return fs.existsSync(name) ? name : null;
	}

	const pathEntries = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
	const extensions = process.platform === "win32"
		? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";")
		: [""];

	for (const entry of pathEntries) {
		for (const ext of extensions) {
			const fullPath = path.join(entry, `${name}${ext}`);
			if (fs.existsSync(fullPath)) return fullPath;
		}
	}

	return null;
}

function escapeAppleScript(input: string): string {
	return input.replace(/\\/g, "\\\\").replace(/\"/g, "\\\"");
}

function windowsToastScript(title: string, body: string): string {
	const type = "Windows.UI.Notifications";
	const mgr = `[${type}.ToastNotificationManager, ${type}, ContentType = WindowsRuntime]`;
	const template = `[${type}.ToastTemplateType]::ToastText02`;
	const toast = `[${type}.ToastNotification]::new($xml)`;
	return [
		`${mgr} > $null`,
		`$xml = [${type}.ToastNotificationManager]::GetTemplateContent(${template})`,
		`$xml.GetElementsByTagName('text')[0].AppendChild($xml.CreateTextNode('${escapePowerShell(title)}')) > $null`,
		`$xml.GetElementsByTagName('text')[1].AppendChild($xml.CreateTextNode('${escapePowerShell(body)}')) > $null`,
		`[${type}.ToastNotificationManager]::CreateToastNotifier('${escapePowerShell(title)}').Show(${toast})`,
	].join("; ");
}

function escapePowerShell(input: string): string {
	return input.replace(/'/g, "''");
}

function applyTemplate(args: string[], variables: Record<string, string | undefined>): string[] {
	return args.map((arg) =>
		arg
			.replace(/\{title\}/g, variables.title ?? "")
			.replace(/\{body\}/g, variables.body ?? "")
			.replace(/\{status\}/g, variables.status ?? "")
			.replace(/\{soundPath\}/g, variables.soundPath ?? "")
	);
}

// --- Status classification ---
// Uses structural signals (stopReason, tool errors, trailing punctuation) rather than
// fragile substring matching against the assistant's natural language text.

function classifyStatus(messages: any[]): NotifyStatus {
	const assistant = [...messages].reverse().find((message) => message?.role === "assistant");
	const stopReason = assistant?.stopReason ?? "";
	const toolError = messages.some((message) => message?.role === "toolResult" && message?.isError);

	if (stopReason === "error" || toolError) return "error";

	// Check if the agent stopped because it wanted to call tools but couldn't (permission-like)
	if (stopReason === "tool_use" || stopReason === "end_turn") {
		const hasPendingToolCalls = assistant?.content?.some?.((block: any) => block?.type === "tool_use");
		if (hasPendingToolCalls && stopReason === "tool_use") return "permission";
	}

	// Use trailing sentence structure for question detection — more reliable than
	// scanning the full text for common English phrases that appear in normal prose.
	const assistantText = extractText(assistant);
	if (assistantText) {
		const trimmed = assistantText.trimEnd();
		if (trimmed.endsWith("?")) return "question";
	}

	return "finished";
}

function extractText(message: any): string {
	if (!message?.content) return "";
	if (typeof message.content === "string") return message.content;
	if (!Array.isArray(message.content)) return "";
	return message.content
		.filter((block: any) => block?.type === "text" && typeof block.text === "string")
		.map((block: any) => block.text)
		.join("\n")
		.trim();
}

function buildPreview(messages: any[], maxLength: number): string {
	const assistant = [...messages].reverse().find((message) => message?.role === "assistant");
	const text = extractText(assistant).replace(/\s+/g, " ").trim();
	if (!text) return "";
	if (text.length <= maxLength) return text;
	return `${text.slice(0, Math.max(0, maxLength - 1))}…`;
}

function buildNotification(config: IdleNotifyConfig, status: NotifyStatus, preview: string) {
	const title = config.title ?? DEFAULT_CONFIG.title;
	const label = status === "misc" ? "ready" : status;
	const bodyBase = `Ready for input (${label})`;
	const body = config.includePreview && preview ? `${bodyBase}\n${preview}` : bodyBase;
	return { title, body };
}

async function sendNotification(pi: ExtensionAPI, notifier: ResolvedNotifier | null, title: string, body: string, status: NotifyStatus) {
	if (!notifier) return;
	try {
		if (notifier.type === "terminal") {
			notifier.send(title, body);
		} else {
			await pi.exec(notifier.command, notifier.buildArgs(title, body, status));
		}
	} catch {
		return;
	}
}

async function playSound(
	pi: ExtensionAPI,
	player: ResolvedPlayer | null,
	config: IdleNotifyConfig,
	status: NotifyStatus,
	cwd: string
) {
	const soundPath = resolveSoundPath(config, status, cwd);
	if (!soundPath || !player) return;
	if (!fs.existsSync(soundPath)) return;

	try {
		await pi.exec(player.command, player.buildArgs(soundPath));
	} catch {
		return;
	}
}

function resolveSoundPath(config: IdleNotifyConfig, status: NotifyStatus, cwd: string): string | null {
	const override = config.soundByStatus?.[status];
	const soundPath = override ?? config.soundPath;
	if (!soundPath) return null;
	if (soundPath.startsWith("~")) return path.join(os.homedir(), soundPath.slice(1));
	if (path.isAbsolute(soundPath)) return soundPath;
	return path.resolve(cwd, soundPath);
}
