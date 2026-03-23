import os from "node:os";
import path from "node:path";

export const STATUS_VALUES = ["finished", "question", "error", "permission", "misc"] as const;
export type NotifyStatus = (typeof STATUS_VALUES)[number];

export type NotifyMethod = "terminal" | "command";

export type IdleNotifyConfig = {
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

export const DEFAULT_CONFIG: Required<
	Pick<IdleNotifyConfig, "enabled" | "title" | "notifyOn" | "includePreview" | "previewMaxLength" | "minIntervalMs">
> = {
	enabled: true,
	title: "Pi",
	notifyOn: [...STATUS_VALUES],
	includePreview: false,
	previewMaxLength: 160,
	minIntervalMs: 0,
};

export function normalizeConfig(config: IdleNotifyConfig): IdleNotifyConfig {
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

export function mergeConfig(base: IdleNotifyConfig, override?: IdleNotifyConfig | null): IdleNotifyConfig {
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

export function applyTemplate(args: string[], variables: Record<string, string | undefined>): string[] {
	return args.map((arg) =>
		arg
			.replace(/\{title\}/g, variables.title ?? "")
			.replace(/\{body\}/g, variables.body ?? "")
			.replace(/\{status\}/g, variables.status ?? "")
			.replace(/\{soundPath\}/g, variables.soundPath ?? "")
	);
}

export function classifyStatus(messages: any[]): NotifyStatus {
	const assistant = [...messages].reverse().find((message) => message?.role === "assistant");
	const stopReason = assistant?.stopReason ?? "";
	const toolError = messages.some((message) => message?.role === "toolResult" && message?.isError);

	if (stopReason === "error" || toolError) return "error";

	if (stopReason === "tool_use" || stopReason === "end_turn") {
		const hasPendingToolCalls = assistant?.content?.some?.((block: any) => block?.type === "tool_use");
		if (hasPendingToolCalls && stopReason === "tool_use") return "permission";
	}

	const assistantText = extractText(assistant);
	if (assistantText) {
		const trimmed = assistantText.trimEnd();
		if (trimmed.endsWith("?")) return "question";
	}

	return "finished";
}

export function extractText(message: any): string {
	if (!message?.content) return "";
	if (typeof message.content === "string") return message.content;
	if (!Array.isArray(message.content)) return "";
	return message.content
		.filter((block: any) => block?.type === "text" && typeof block.text === "string")
		.map((block: any) => block.text)
		.join("\n")
		.trim();
}

export function buildPreview(messages: any[], maxLength: number): string {
	const assistant = [...messages].reverse().find((message) => message?.role === "assistant");
	const text = extractText(assistant).replace(/\s+/g, " ").trim();
	if (!text) return "";
	if (text.length <= maxLength) return text;
	return `${text.slice(0, Math.max(0, maxLength - 1))}…`;
}

export function buildNotification(config: IdleNotifyConfig, status: NotifyStatus, preview: string) {
	const title = config.title ?? DEFAULT_CONFIG.title;
	const label = status === "misc" ? "ready" : status;
	const bodyBase = `Ready for input (${label})`;
	const body = config.includePreview && preview ? `${bodyBase}\n${preview}` : bodyBase;
	return { title, body };
}

export function hasSoundConfigured(config: IdleNotifyConfig): boolean {
	return Boolean(config.soundPath || (config.soundByStatus && Object.keys(config.soundByStatus).length > 0));
}

export function resolveSoundPath(config: IdleNotifyConfig, status: NotifyStatus, cwd: string): string | null {
	const override = config.soundByStatus?.[status];
	const soundPath = override ?? config.soundPath;
	if (!soundPath) return null;
	if (soundPath.startsWith("~")) return path.join(os.homedir(), soundPath.slice(1));
	if (path.isAbsolute(soundPath)) return soundPath;
	return path.resolve(cwd, soundPath);
}

export function defaultArgsForPlayer(player: string): string[] {
	const base = path.basename(player).toLowerCase();
	if (base.includes("mpv")) return ["--no-video", "--quiet", "{soundPath}"];
	if (base.includes("ffplay")) return ["-nodisp", "-autoexit", "-hide_banner", "-loglevel", "error", "{soundPath}"];
	if (base.includes("cvlc")) return ["--play-and-exit", "--quiet", "{soundPath}"];
	if (base.includes("mpg123")) return ["-q", "{soundPath}"];
	if (base.includes("afplay")) return ["{soundPath}"];
	if (base === "play") return ["-q", "{soundPath}"];
	return ["{soundPath}"];
}

export function escapeAppleScript(input: string): string {
	return input.replace(/\\/g, "\\\\").replace(/\"/g, "\\\"");
}

export function escapePowerShell(input: string): string {
	return input.replace(/'/g, "''");
}
