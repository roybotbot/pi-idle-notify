import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
	STATUS_VALUES,
	DEFAULT_CONFIG,
	normalizeConfig,
	mergeConfig,
	applyTemplate,
	classifyStatus,
	buildPreview,
	buildNotification,
	hasSoundConfigured,
	resolveSoundPath,
	defaultArgsForPlayer,
	escapeAppleScript,
	escapePowerShell,
} from "./helpers.js";

import type { NotifyStatus, IdleNotifyConfig } from "./helpers.js";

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

function resolveConfigDir(): string {
	return process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent");
}

function readJson(filePath: string): any | null {
	try {
		if (!fs.existsSync(filePath)) return null;
		const raw = fs.readFileSync(filePath, "utf8");
		return JSON.parse(raw);
	} catch (err) {
		if (fs.existsSync(filePath)) {
			const msg = err instanceof Error ? err.message : String(err);
			console.error(`idle-notify: Failed to parse ${filePath}: ${msg}`);
		}
		return null;
	}
}

// --- Terminal escape sequence notifications (zero-dependency) ---

function resolveTerminalNotifier(): TerminalNotifier | null {
	if (process.env.WT_SESSION) return null;

	if (process.env.KITTY_WINDOW_ID) {
		return {
			type: "terminal",
			send: (title, body) => {
				process.stdout.write(`\x1b]99;i=1:d=0;${title}\x1b\\`);
				process.stdout.write(`\x1b]99;i=1:p=body;${body}\x1b\\`);
			},
		};
	}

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
	if (config.notifyMethod === "command" || config.notifyCommand) {
		return resolveCommandNotifier(config);
	}
	if (config.notifyMethod === "terminal") {
		return resolveTerminalNotifier();
	}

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
