import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Platform } from "obsidian";
import { makeReviewPlugin } from "./helpers/review-plugin";
import { persistenceMethods } from "../src/plugin/persistence";
import { recordEditorActivity } from "../src/plugin/editor-idle";
import { runRebuild } from "../src/plugin/maintenance-rebuild";
import { pollingMethods } from "../src/plugin/polling";
import { searchMethods } from "../src/plugin/search";
import { scheduleTimelineSearchRebuild } from "../src/plugin/search-rebuild-scheduler";
import { hydrateTimelineSearchIndexFromLoadedState } from "../src/plugin/timeline-search-hydration";
import { TimelineSearchIndex } from "../src/search/timeline-search-index";
const matches = (p: any, text: string) => p.timelineSearchIndex.searchFileIds({ includeText: text, exactPhrases: [], excludedPhrases: [], excludeTokens: [] });
const originalDesktop = Platform.isDesktop;
const originalMobile = Platform.isMobile;
beforeEach(() => vi.useFakeTimers());
afterEach(() => { Platform.isDesktop = originalDesktop; Platform.isMobile = originalMobile; vi.clearAllTimers(); vi.restoreAllMocks(); vi.useRealTimers(); });
async function setup() {
	const p = await makeReviewPlugin({ "note.md": "Intro words filling the summary and more words before the body-only uniqueneedle" });
	Object.assign(p, persistenceMethods, pollingMethods, searchMethods);
	const cleanups: Array<() => void> = []; p.register = (fn: () => void) => cleanups.push(fn);
	p.stored.set(p.indexFilePath, JSON.stringify(p.indexer.toJSON()));
	return { p, cleanups };
}
describe("search recovery after startup and sync", () => {
	it.each([true, false])("reuses a valid search cache without a startup rebuild (desktop=%s)", async desktop => {
		Platform.isDesktop = desktop; Platform.isMobile = !desktop;
		const { p } = await setup(); const old = new TimelineSearchIndex();
		const rebuild = vi.spyOn(p, "rebuildTimelineSearchIndex");
		old.upsert({ id: "note.md", kind: "file", path: "note.md", basename: "note", directory: "", meta: "", content: "staleonly" });
		const serialized = old.serialize(); p.stored.set(`${p.pluginDirPath}/search.json`, typeof serialized === "string" ? serialized : JSON.stringify(serialized));
		expect(await p.initializeIndex()).toBe(true);
		expect(matches(p, "staleonly").has("note.md")).toBe(true);
		await vi.advanceTimersByTimeAsync(2501);
		expect(rebuild).not.toHaveBeenCalled();
		expect(matches(p, "staleonly").has("note.md")).toBe(true);
	});
	it.each([[true, "missing"], [true, "invalid"], [false, "missing"], [false, "invalid"]] as const)("schedules fallback only on desktop (desktop=%s, cache=%s)", async (desktop, cache) => {
		Platform.isDesktop = desktop; Platform.isMobile = !desktop;
		const { p } = await setup();
		if (cache === "invalid") p.stored.set(`${p.pluginDirPath}/search.json`, "not valid JSON");
		const rebuild = vi.spyOn(p, "rebuildTimelineSearchIndex");
		expect(await p.initializeIndex()).toBe(true);
		await vi.advanceTimersByTimeAsync(2501);
		expect(rebuild).toHaveBeenCalledTimes(desktop ? 1 : 0);
		if (desktop) expect(matches(p, "uniqueneedle").has("note.md")).toBe(true);
	});
	it("keeps body-only matches available during a review-only external reload", async () => {
		const { p } = await setup();
		expect(matches(p, "uniqueneedle").has("note.md")).toBe(true);
		await p.reloadIndexFromDisk();
		expect(matches(p, "uniqueneedle").has("note.md")).toBe(true);
		await vi.advanceTimersByTimeAsync(2501);
		expect(matches(p, "uniqueneedle").has("note.md")).toBe(true);
	});
	it("holds a scheduled full-text refresh until the editor is idle", async () => {
		const { p } = await setup();
		const rebuild = vi.spyOn(p, "rebuildTimelineSearchIndex");
		scheduleTimelineSearchRebuild(p);
		await vi.advanceTimersByTimeAsync(2400);
		recordEditorActivity(p);
		await vi.advanceTimersByTimeAsync(101);
		expect(rebuild).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(3000);
		expect(rebuild).toHaveBeenCalledOnce();
	});
	it("cancels a queued search rebuild before rebuilding only the timeline index", async () => {
		const { p } = await setup();
		const search = vi.spyOn(p, "rebuildTimelineSearchIndex");
		scheduleTimelineSearchRebuild(p);
		await runRebuild(p, { index: true, search: false });
		await vi.advanceTimersByTimeAsync(3000);
		expect(search).not.toHaveBeenCalled();
	});
	it("does not publish an in-flight background scan after an index-only rebuild", async () => {
		const { p } = await setup();
		const existing = p.timelineSearchIndex;
		let finishRead!: (text: string) => void;
		p.app.vault.read.mockImplementationOnce(() => new Promise<string>(resolve => { finishRead = resolve; }));
		scheduleTimelineSearchRebuild(p);
		await vi.advanceTimersByTimeAsync(2501);
		await runRebuild(p, { index: true, search: false });
		finishRead("Obsolete text");
		await vi.advanceTimersByTimeAsync(3000);
		expect(p.timelineSearchIndex).toBe(existing);
		expect(p.stored.has(`${p.pluginDirPath}/search.json`)).toBe(false);
	});
	it("ignores a late change notification for the index it just saved", async () => {
		const { p } = await setup();
		p.loadData = vi.fn(async () => null);
		await p.persistIndex();
		const reload = vi.spyOn(p, "reloadIndexFromDisk");
		const rebuild = vi.spyOn(p, "rebuildTimelineSearchIndex");

		await p.pollExternalIndexChanges({ forceIndex: true });
		await vi.advanceTimersByTimeAsync(3000);

		expect(reload).not.toHaveBeenCalled();
		expect(rebuild).not.toHaveBeenCalled();
	});
	it("defers a forced Sync refresh while typing without losing the request", async () => {
		const { p } = await setup();
		p.app.vault.adapter.stat.mockResolvedValue({ mtime: 1, size: 500 });
		await p.persistIndex();
		p.app.vault.adapter.read.mockClear();
		p.lastIndexContentCheckAt = Date.now();
		p.loadData = vi.fn(async () => null);
		const remote = JSON.parse(p.stored.get(p.indexFilePath));
		remote.files["note.md"].cdate.reviewState = "hidden";
		remote.files["note.md"].cdate.reviewStateUpdatedAt = Date.now() + 1;
		p.stored.set(p.indexFilePath, JSON.stringify(remote));

		recordEditorActivity(p);
		await p.pollExternalIndexChanges({ forceIndex: true });
		expect(p.app.vault.adapter.read).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(3000);
		expect(p.indexer.getFileReviewState("note.md")).toBe("hidden");
	});
	it("retries a deferred Sync refresh that wakes during an index write", async () => {
		const { p } = await setup();
		const reload = vi.spyOn(p, "reloadIndexFromDisk").mockResolvedValue(undefined);
		p.loadData = vi.fn(async () => null);
		recordEditorActivity(p);
		await p.pollExternalIndexChanges({ forceIndex: true });
		p.__epochIndexWriteQueue = Promise.resolve();
		await vi.advanceTimersByTimeAsync(2600);
		expect(reload).not.toHaveBeenCalled();

		delete p.__epochIndexWriteQueue;
		await vi.advanceTimersByTimeAsync(1000);
		expect(reload).toHaveBeenCalledOnce();
	});
	it("rechecks an external notification received during an index write", async () => {
		const { p } = await setup();
		p.loadData = vi.fn(async () => null);
		await p.persistIndex();
		const original = p.indexer.toJSON();
		p.indexer.setFileReviewState("note.md", "hidden");
		p.stored.set(p.indexFilePath, JSON.stringify(p.indexer.toJSON()));
		await p.indexer.load(original);
		p.__epochIndexWriteQueue = Promise.resolve();
		await p.pollExternalIndexChanges({ forceIndex: true });
		delete p.__epochIndexWriteQueue;
		await vi.advanceTimersByTimeAsync(1000);
		expect(p.indexer.getFileReviewState("note.md")).toBe("hidden");
	});
	it("does not reload twice for duplicate notifications during a poll", async () => {
		const { p } = await setup();
		let finishReload!: () => void;
		const readIndex = p.reloadIndexFromDisk.bind(p);
		const reload = vi.spyOn(p, "reloadIndexFromDisk").mockImplementationOnce(async () => {
			await new Promise<void>(resolve => { finishReload = resolve; });
			await readIndex();
		});
		p.loadData = vi.fn(async () => null);
		const poll = p.pollExternalIndexChanges({ forceIndex: true });
		await vi.advanceTimersByTimeAsync(0);
		expect(reload).toHaveBeenCalledOnce();

		await p.pollExternalIndexChanges({ forceIndex: true });
		finishReload();
		await poll;
		await vi.advanceTimersByTimeAsync(1000);
		expect(reload).toHaveBeenCalledOnce();
	});
	it("queues another refresh when Sync arrives during an in-flight rebuild", async () => {
		const { p } = await setup(); let finish!: () => void;
		p.rebuildTimelineSearchIndex = vi.fn(async () => {}).mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
		scheduleTimelineSearchRebuild(p); await vi.advanceTimersByTimeAsync(2501);
		scheduleTimelineSearchRebuild(p); await vi.advanceTimersByTimeAsync(2501);
		expect(p.rebuildTimelineSearchIndex).toHaveBeenCalledOnce(); finish();
		for (let i = 0; i < 10; i++) await Promise.resolve();
		await vi.advanceTimersByTimeAsync(2501); expect(p.rebuildTimelineSearchIndex).toHaveBeenCalledTimes(2);
	});
	it("waits for an independently started manual rebuild", async () => {
		const { p } = await setup(); p.rebuildTimelineSearchIndex = vi.fn(async () => {}); p.timelineSearchRebuildStartedAt = Date.now();
		scheduleTimelineSearchRebuild(p); await vi.advanceTimersByTimeAsync(2501); expect(p.rebuildTimelineSearchIndex).not.toHaveBeenCalled();
		delete p.timelineSearchRebuildStartedAt; await vi.advanceTimersByTimeAsync(2501); expect(p.rebuildTimelineSearchIndex).toHaveBeenCalledOnce();
	});
	it("does not commit background search rebuilt after plugin unload", async () => {
		const { p, cleanups } = await setup(); const original = p.timelineSearchIndex; let finish!: (value: string) => void;
		p.app.vault.read.mockImplementationOnce(() => new Promise<string>(resolve => { finish = resolve; }));
		scheduleTimelineSearchRebuild(p); await vi.advanceTimersByTimeAsync(2501);
		p.__epochUnloaded = true; cleanups.forEach(fn => fn()); finish("Post-unload content");
		for (let i = 0; i < 20; i++) await Promise.resolve();
		expect(p.timelineSearchIndex).toBe(original); expect(p.refreshEpochViews).not.toHaveBeenCalled();
	});
	it("cancels deferred search work on unload", async () => {
		const { p, cleanups } = await setup(); p.rebuildTimelineSearchIndex = vi.fn(async () => {});
		scheduleTimelineSearchRebuild(p); cleanups.forEach(fn => fn());
		await vi.advanceTimersByTimeAsync(2501);
		expect(p.rebuildTimelineSearchIndex).not.toHaveBeenCalled();
	});
	it("handles rejected refreshes without an unhandled rejection", async () => {
		const { p } = await setup(); const error = vi.spyOn(console, "error").mockImplementation(() => {});
		p.rebuildTimelineSearchIndex = vi.fn(async () => { throw new Error("read failure"); });
		scheduleTimelineSearchRebuild(p); await vi.advanceTimersByTimeAsync(2501);
		expect(error).toHaveBeenCalled(); expect(p.__epochSearchRefreshTimer).toBeUndefined();
	});
	it.each(["today", "date", "dock"])("retains %s pin search metadata in fallback hydration", async pin => {
		const p = await makeReviewPlugin({ "note.md": `---\npin: ${pin}\n---\nBody` });
		hydrateTimelineSearchIndexFromLoadedState(p);
		expect(matches(p, "pinned").has("note.md")).toBe(true);
	});
});
