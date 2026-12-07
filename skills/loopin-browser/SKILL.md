---
name: loopin-browser
description: Loopin — open and drive pages in the user's own browser through loopin. Use when the user says loopin, "open <url> in loopin", or wants you working in their real, signed-in browser where they can watch. Desktop app (Loopin.app) by default; the loopin Chrome extension when they ask for Chrome or the extension.
---

# loopin-browser

Before any loopin task, run:

```bash
loopin skill
```

and follow its output: the guide for the installed loopin version, covering Loopin.app and the Chrome extension.

The guide ends with a line starting `[loopin:skill] end of guide`. If that line is missing, the output was truncated: save it to a file and read the file in parts, for example `loopin skill > "$TMPDIR/loopin-skill.md"`.

## When `loopin` is not found

1. Try `~/.local/bin/loopin skill`: Loopin.app installs the command there, and `~/.local/bin` may be missing from this shell's `PATH`.
2. Otherwise ask the user to open Loopin.app and choose **Loopin → Install Command-Line Tool & Agent Skills…**. If Loopin.app isn't installed, it is built from the loopin repository with `pnpm bundle:mac` (`apps/mac/build/Loopin.app`).
