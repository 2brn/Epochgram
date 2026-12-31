import type { App } from "obsidian";

type PendingOpen = { ready: Promise<void>; resolve: () => void; holds: number };
const pendingOpens = new WeakMap<App, Map<string, PendingOpen>>();

export function pendingTimelineNoteOpen(app: App, path: string): Promise<void> | undefined {
	return pendingOpens.get(app)?.get(path)?.ready;
}

export function holdTimelineNoteOpen(app: App, path: string): (waitForPaint?: boolean) => void {
	const pending = pendingOpens.get(app) ?? new Map<string, PendingOpen>();
	pendingOpens.set(app, pending);
	let open = pending.get(path);
	if (!open) {
		let resolve!: () => void;
		const ready = new Promise<void>(done => { resolve = done; });
		open = { ready, resolve, holds: 0 };
		pending.set(path, open);
	}
	const entry = open;
	entry.holds++;
	let releasing = false;
	let finished = false;
	const finish = () => {
		if (finished) return;
		finished = true;
		if (--entry.holds !== 0) return;
		pending.delete(path);
		entry.resolve();
	};
	return (waitForPaint = true) => {
		if (releasing) return;
		releasing = true;
		if (!waitForPaint || typeof window.requestAnimationFrame !== "function") {
			finish();
			return;
		}
		const fallback = window.setTimeout(finish, 100);
		window.requestAnimationFrame(() => {
			window.requestAnimationFrame(() => {
				window.clearTimeout(fallback);
				finish();
			});
		});
	};
}
