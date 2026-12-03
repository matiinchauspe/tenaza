/**
 * Set before any test file, and inherited by the CLI subprocesses, so no test
 * can notify, open a browser, move a window or run the real `claude` by
 * forgetting to opt in.
 */
process.env.TENAZA_NOTIFY_RECORDER = "1";
process.env.TENAZA_OPEN_RECORDER = "1";
process.env.TENAZA_FOCUS_RECORDER = "1";
process.env.TENAZA_CLAUDE_RECORDER = "1";
