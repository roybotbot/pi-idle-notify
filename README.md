# pi-idle-notify

An extension for the [pi coding agent](https://github.com/badlogic/pi-mono).

Desktop notifications (plus optional sounds) when Pi finishes a response and is idle. vibecoded on pi with GPT 5.2 Codex in ~15 minutes. Should theoretically work cross-platform, tested on Linux.

I don't know how much I plan on updating this, so probably not much. Caveat emptor.

## Features

- **Desktop notifications** when the agent finishes and is waiting for your next input.
- **Status classification**: `finished`, `question`, `error`, `permission`, `misc`.
- **Sound playback** with configurable player and per-status sound overrides.
- **Terminal-native notifications** by default using OSC 777 (Ghostty, iTerm2, WezTerm) and OSC 99 (Kitty) — zero dependencies.
- **External command fallback**: `notify-send` (Linux), `osascript` (macOS), PowerShell toast (Windows), or custom commands.
- **Configurable** via standard Pi settings (`~/.pi/agent/settings.json` or `.pi/settings.json`).

## Install

### As a pi package (recommended)

```bash
pi install git:github.com/wschwab/pi-idle-notify
```

### As a local extension

Copy the extension to:

```
~/.pi/agent/extensions/idle-notify/index.ts
```

Then run `/reload` in pi.

## Usage

Once installed, the extension listens for `agent_end` and sends a notification when Pi is idle.

To test quickly:
1. Run `/reload`
2. Send a short prompt
3. When the model finishes, you should get a desktop notification (and sound if configured)

## Configuration

Add settings to `~/.pi/agent/settings.json` (global) or `.pi/settings.json` (project):

```json
{
  "idleNotify": {
    "enabled": true,
    "title": "Pi",
    "appName": "pi",
    "notifyMethod": "terminal",
    "soundPath": "~/Music/notify.mp3",
    "soundByStatus": {
      "error": "~/Music/error.wav",
      "question": "~/Music/question.opus"
    },
    "soundPlayer": "mpv",
    "soundPlayerArgs": ["--no-video", "--quiet", "{soundPath}"],
    "notifyCommand": "notify-send",
    "notifyArgs": ["-a", "pi", "--urgency", "normal", "{title}", "{body}"],
    "notifyOn": ["finished", "question", "error", "permission", "misc"],
    "includePreview": false,
    "previewMaxLength": 160,
    "minIntervalMs": 0
  }
}
```

### Settings reference

- `enabled`: Toggle the extension on/off.
- `title`: Notification title.
- `appName`: App name passed to `notify-send` on Linux.
- `notifyMethod`: `"terminal"` (OSC escape sequences, default) or `"command"` (external program). When unset, tries terminal first, then falls back to command.
- `notifyCommand` / `notifyArgs`: Override the notification command (implies `notifyMethod: "command"`).
- `soundPath`: Default sound for all statuses.
- `soundByStatus`: Override sound per status (`finished`, `question`, `error`, `permission`, `misc`).
- `soundPlayer` / `soundPlayerArgs`: Override audio player and arguments.
- `notifyOn`: Filter which statuses should notify.
- `includePreview`: Include a short preview of the last assistant message.
- `previewMaxLength`: Max preview length (chars).
- `minIntervalMs`: Debounce repeated notifications.

## Terminal support

Notifications use terminal escape sequences by default (no external tools needed):

| Terminal | Protocol | Status |
|----------|----------|--------|
| Ghostty | OSC 777 | ✅ |
| iTerm2 | OSC 777 | ✅ |
| WezTerm | OSC 777 | ✅ |
| Kitty | OSC 99 | ✅ |
| rxvt-unicode | OSC 777 | ✅ |
| Windows Terminal (WSL) | PowerShell toast | ✅ (falls back to command) |

If your terminal doesn't support OSC notifications, set `notifyMethod: "command"` or `notifyCommand` to use an external program.

## Linux notes

- For command-mode notifications, install `notify-send` (usually from `libnotify`).
- For sound, `mpv` or `ffplay` provide the broadest codec support (mp3/opus/wav/etc.).

## License

MIT
