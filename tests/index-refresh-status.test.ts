import { afterEach, describe, expect, it, vi } from "vitest";
import { makeReviewPlugin } from "./helpers/review-plugin";
import { mountStatusBar } from "./helpers/status-bar";
import { beginIndexRefresh, clearEpochProgress, consumeCancelRequested, setEpochProgress } from "../src/plugin/progress";
import { persistenceMethods } from "../src/plugin/persistence";
import { pollingMethods } from "../src/plugin/polling";

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>(done => { resolve = done; });
	return { promise, resolve };
}

afterEach(() => { vi.restoreAllMocks(); });

describe("index refresh status", () => {
	it("is passive and yields to cancellable index, search, and review progress", async () => {
		const plugin = await makeReviewPlugin();
		const bar = mountStatusBar(plugin);
		expect(bar.el.hidden).toBe(true);
		const finish = beginIndexRefresh(plugin);
		const finishAnother = beginIndexRefresh(plugin);
		expect(bar.el.hidden).toBe(false);
		expect(bar.attrs.get("aria-label")).toBe("Refreshing index...");
		expect(bar.attrs.get("data-cancellable")).toBe("false");
		bar.click();
		expect(consumeCancelRequested(plugin, "index")).toBe(false);
		setEpochProgress(plugin, "review", "Review… 1/4");
		setEpochProgress(plugin, "search", "Search… 2/4");
		setEpochProgress(plugin, "index", "Indexing… 3/4");
		expect(bar.attrs.get("aria-label")).toBe("Indexing… 3/4 (click to cancel)");
		expect(bar.attrs.get("data-cancellable")).toBe("true");
		bar.click();
		expect(consumeCancelRequested(plugin, "index")).toBe(true);
		expect(bar.el.textContent).toBe("Search… 2/4");
		clearEpochProgress(plugin, "search");
		expect(bar.el.textContent).toBe("Review… 1/4");
		clearEpochProgress(plugin, "review");
		finish(); finish();
		expect(bar.el.textContent).toBe("Refreshing index...");
		finishAnother();
		expect(bar.el.hidden).toBe(true);
		expect(bar.add).toHaveBeenCalledOnce();
	});

	it("covers a silent rebuild but not its cache write", async () => {
		const plugin = await makeReviewPlugin();
		const bar = mountStatusBar(plugin);
		const scanStarted = deferred<void>(), scan = deferred<string>(), saveStarted = deferred<void>(), save = deferred<void>();
		plugin.app.vault.read.mockImplementationOnce(() => { scanStarted.resolve(); return scan.promise; });
		plugin.persist.mockImplementationOnce(() => { saveStarted.resolve(); return save.promise; });

		const rebuilding = plugin.refreshIndexSmartWithProgress({ suppressNotices: true, rebuildSearch: false });
		await scanStarted.promise;
		expect(bar.el.textContent).toBe("Refreshing index...");
		scan.resolve("Updated body");
		await saveStarted.promise;
		expect(plugin.indexer.getFileIndexData("note.md").cdate.summary).toBe("Updated body");
		expect(bar.el.hidden).toBe(true);
		save.resolve();
		await rebuilding;
	});

	it("shows status for a startup disk load", async () => {
		const plugin = await makeReviewPlugin();
		Object.assign(plugin, persistenceMethods);
		const bar = mountStatusBar(plugin);
		const read = deferred<ReturnType<typeof plugin.indexer.toJSON>>();
		plugin.loadIndexFromDisk = () => read.promise;
		const loading = plugin.initializeIndex();
		expect(bar.el.textContent).toBe("Refreshing index...");
		read.resolve(plugin.indexer.toJSON());
		await expect(loading).resolves.toBe(true);
		expect(bar.el.hidden).toBe(true);
	});

	it("shows status for actual disk reloads, not unchanged polls", async () => {
		const plugin = await makeReviewPlugin();
		Object.assign(plugin, persistenceMethods, pollingMethods);
		plugin.loadData = async () => null;
		const bar = mountStatusBar(plugin);
		await plugin.persistIndex();
		bar.el.setAttribute.mockClear();
		await plugin.pollExternalIndexChanges({ forceIndex: true });
		expect(bar.el.hidden).toBe(true);
		expect(bar.el.setAttribute).not.toHaveBeenCalled();

		const current = plugin.indexer.toJSON();
		plugin.indexer.setFileReviewState("note.md", "hidden");
		const remote = plugin.indexer.toJSON();
		await plugin.indexer.load(current);
		const read = deferred<typeof remote>();
		plugin.loadIndexFromDisk = () => read.promise;
		const reloading = plugin.reloadIndexFromDisk();
		expect(bar.el.textContent).toBe("Refreshing index...");
		read.resolve(remote);
		await reloading;
		expect(plugin.indexer.getFileReviewState("note.md")).toBe("hidden");
		expect(bar.el.hidden).toBe(true);
	});
});
