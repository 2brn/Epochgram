import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Platform, TFolder } from "obsidian";
import { makeReviewPlugin } from "./helpers/review-plugin";
import { mountStatusBar } from "./helpers/status-bar";
import { fileEventMethods } from "../src/plugin/file-events";
import { inheritedMarkMethods } from "../src/plugin/inherited-marks";
import { persistenceMethods } from "../src/plugin/persistence";
import { markTimelineSearchIndexDirty, scheduleTimelineSearchCacheSave } from "../src/plugin/timeline-search-cache";

beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.clearAllTimers(); vi.restoreAllMocks(); vi.useRealTimers(); });
async function setup(initial = { "note.md": "Body" }) {
	const p = await makeReviewPlugin(initial), events = new Map<string, (...args: any[]) => void>(), cleanups: Array<() => void> = [];
	for (const name of ["vault", "workspace", "metadataCache"]) {
		p.app[name].on = (event: string, fn: (...args: any[]) => void) => { events.set(`${name}:${event}`, fn); return {}; };
		p.app[name].offref = vi.fn();
	}
	Object.assign(p, { vaultEventRefs: [], workspaceEventRefs: [], metadataEventRefs: [], registerEvent: vi.fn(), register: (fn: () => void) => cleanups.push(fn), getManagedFileType: () => null });
	fileEventMethods.registerFileEvents.call(p);
	const status = mountStatusBar(p);
	return { p, events, cleanups, status };
}
describe("branch file event regression coverage", () => {
	it.each(["editor only", "with autosave"])("waits for a typing pause before touching the index (%s)", async mode => {
		const { p, events, status } = await setup();
		Object.assign(p, persistenceMethods);
		const [file] = p.files;
		let buffer = p.contents[file.path];
		const getValue = vi.fn(() => buffer);
		p.app.workspace.getActiveViewOfType.mockReturnValue({ file, editor: { getValue } });

		for (let edit = 1; edit <= 13; edit++) {
			buffer = `Live draft ${edit}`;
			events.get("workspace:editor-change")!({}, { file });
			if (mode === "with autosave" && edit % 4 === 0) {
				p.contents[file.path] = buffer;
				file.stat.mtime++;
				events.get("vault:modify")!(file);
				events.get("metadataCache:changed")!(file);
			}
			await vi.advanceTimersByTimeAsync(200);
		}

		expect({
			editorReads: getValue.mock.calls.length,
			cacheWrites: p.app.vault.adapter.write.mock.calls.length,
			viewRefreshes: p.refreshEpochViews.mock.calls.length
		}).toEqual({ editorReads: 0, cacheWrites: 0, viewRefreshes: 0 });
		expect(status.el.textContent).toBe("Refreshing index...");
		expect(status.el.setAttribute.mock.calls.filter(([key]) => key === "aria-label")).toEqual([
			["aria-label", ""], ["aria-label", "Refreshing index..."]
		]);

		await vi.advanceTimersByTimeAsync(3000);
		expect(getValue).toHaveBeenCalledOnce();
		expect(p.refreshEpochViews).toHaveBeenCalledOnce();
		expect(status.el.hidden).toBe(true);
		expect(JSON.parse(p.stored.get(p.indexFilePath)).files[file.path].cdate.summary).toBe(buffer);
	});
	it("does not save during a brief hesitation between typing bursts", async () => {
		const { p, events } = await setup();
		const [file] = p.files;
		events.get("workspace:editor-change")!({}, { file });
		await vi.advanceTimersByTimeAsync(1500);
		expect(p.persist).not.toHaveBeenCalled();

		events.get("workspace:editor-change")!({}, { file });
		await vi.advanceTimersByTimeAsync(3000);
		expect(p.persist).toHaveBeenCalledOnce();
	});
	it("checks for new keystrokes after waiting for the index", async () => {
		const { p, events } = await setup();
		const [file] = p.files;
		const getValue = vi.fn(() => "Live draft");
		p.app.workspace.getActiveViewOfType.mockReturnValue({ file, editor: { getValue } });
		let finishLoading!: () => void;
		const loading = new Promise<void>(resolve => { finishLoading = resolve; });
		p.ensureIndexLoaded = vi.fn(() => loading);

		events.get("workspace:editor-change")!({}, { file });
		await vi.advanceTimersByTimeAsync(2600);
		expect(p.ensureIndexLoaded).toHaveBeenCalledOnce();
		events.get("workspace:editor-change")!({}, { file });
		finishLoading();
		await vi.advanceTimersByTimeAsync(0);
		expect(getValue).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(3000);
		expect(getValue).toHaveBeenCalledOnce();
		expect(p.persist).toHaveBeenCalledOnce();
	});
	it("defers a save when typing resumes during a read, but commits the completed edit on unload", async () => {
		const { p, events, cleanups } = await setup();
		const [file] = p.files;
		let finishRead!: (content: string) => void;
		p.app.vault.read.mockImplementationOnce(() => new Promise<string>(resolve => { finishRead = resolve; }));

		events.get("metadataCache:changed")!(file);
		await vi.advanceTimersByTimeAsync(901);
		events.get("workspace:editor-change")!({}, { file });
		finishRead("Completed read");
		await vi.advanceTimersByTimeAsync(0);
		expect(p.indexer.getFileIndexData(file.path).cdate.summary).toBe("Completed read");
		expect(p.persist).not.toHaveBeenCalled();

		cleanups.forEach(cleanup => cleanup());
		await vi.advanceTimersByTimeAsync(2000);
		expect(p.persist).toHaveBeenCalledOnce();
		expect(p.refreshEpochViews).not.toHaveBeenCalled();
	});
	it("redraws before an in-flight save and defers the next batch until typing stops", async () => {
		const { p, events, status } = await setup();
		const [file] = p.files;
		let finishSave!: () => void;
		p.persist.mockImplementationOnce(() => new Promise<void>(resolve => { finishSave = resolve; }));

		events.get("workspace:editor-change")!({}, { file });
		expect(status.el.hidden).toBe(false);
		await vi.advanceTimersByTimeAsync(2600);
		expect(p.persist).toHaveBeenCalledOnce();
		expect(p.refreshEpochViews).toHaveBeenCalledOnce();
		expect(status.el.hidden).toBe(true);
		events.get("workspace:editor-change")!({}, { file });
		finishSave();
		await vi.advanceTimersByTimeAsync(0);
		expect(p.refreshEpochViews).toHaveBeenCalledOnce();
		expect(status.el.textContent).toBe("Refreshing index...");

		await vi.advanceTimersByTimeAsync(3000);
		expect(p.persist).toHaveBeenCalledTimes(2);
		expect(p.refreshEpochViews).toHaveBeenCalledTimes(2);
		expect(status.el.hidden).toBe(true);
	});
	it("keeps the existing redraw timing and does not add a status bar item on mobile", async () => {
		const desktop = Platform.isDesktop;
		Platform.isDesktop = false;
		try {
			const { p, events, status } = await setup();
			let finishSave!: () => void;
			p.persist.mockImplementationOnce(() => new Promise<void>(resolve => { finishSave = resolve; }));
			events.get("metadataCache:changed")!(p.files[0]);
			await vi.advanceTimersByTimeAsync(901);
			expect(p.persist).toHaveBeenCalledOnce();
			expect(p.refreshEpochViews).not.toHaveBeenCalled();
			expect(status.add).not.toHaveBeenCalled();
			finishSave();
			await vi.advanceTimersByTimeAsync(0);
			expect(p.refreshEpochViews).toHaveBeenCalledOnce();
		} finally { Platform.isDesktop = desktop; }
	});
	it("delays a scheduled search-cache write and mark refresh when typing resumes", async () => {
		const { p, events } = await setup();
		Object.assign(p, inheritedMarkMethods);
		const recompute = vi.spyOn(p, "recomputeInheritedMarksNow").mockResolvedValue(undefined);
		const serialize = vi.spyOn(p.timelineSearchIndex, "serialize");
		markTimelineSearchIndexDirty(p);
		scheduleTimelineSearchCacheSave(p, 250);
		p.scheduleInheritedMarkRecompute("index");

		await vi.advanceTimersByTimeAsync(200);
		events.get("workspace:editor-change")!({}, { file: p.files[0] });
		await vi.advanceTimersByTimeAsync(100);
		expect(serialize).not.toHaveBeenCalled();
		expect(recompute).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(3000);
		expect(serialize).toHaveBeenCalledOnce();
		expect(recompute).toHaveBeenCalled();
	});
	it("checks for typing again before an already queued search-cache write", async () => {
		const { p, events } = await setup();
		const serialize = vi.spyOn(p.timelineSearchIndex, "serialize");
		let finishPreviousWrite!: () => void;
		const previousWrite = new Promise<void>(resolve => { finishPreviousWrite = resolve; });
		p.__timelineSearchCacheWritePromise = previousWrite;
		markTimelineSearchIndexDirty(p);
		scheduleTimelineSearchCacheSave(p, 250);

		await vi.advanceTimersByTimeAsync(251);
		expect(p.__timelineSearchCacheWritePromise).not.toBe(previousWrite);
		events.get("workspace:editor-change")!({}, { file: p.files[0] });
		finishPreviousWrite();
		await vi.advanceTimersByTimeAsync(0);
		expect(serialize).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(3000);
		expect(serialize).toHaveBeenCalledOnce();
	});
	it("lets an explicit mark change take priority over background mark work", async () => {
		const { p, events } = await setup();
		Object.assign(p, inheritedMarkMethods);
		const recompute = vi.spyOn(p, "recomputeInheritedMarksNow").mockResolvedValue(undefined);

		events.get("workspace:editor-change")!({}, { file: p.files[0] });
		p.scheduleInheritedMarkRecompute("index");
		p.scheduleInheritedMarkRecompute("mark-change");
		await vi.advanceTimersByTimeAsync(251);

		expect(recompute).toHaveBeenCalledExactlyOnceWith("mark-change");
	});
	it("indexes previously excluded descendants renamed into an included folder", async () => {
		const { p, events } = await setup({ "excluded/note.md": "Body" });
		p.indexer.removeFile("excluded/note.md");
		p.files[0].path = "included/note.md"; p.contents["included/note.md"] = "Moved body";
		p.shouldIndexFile = (file: any) => !file.path.startsWith("excluded/");
		events.get("vault:rename")!(new TFolder("included"), "excluded");
		await vi.advanceTimersByTimeAsync(901);
		expect(p.indexer.isFileKnown("included/note.md")).toBe(true);
		expect(p.persist).toHaveBeenCalledOnce();
	});
	it("preserves review decisions when renaming already-indexed descendants", async () => {
		const { p, events, status } = await setup({ "old/note.md": "Body" });
		p.indexer.setFileReviewState("old/note.md", "hidden");
		p.files[0].path = "new/note.md"; p.contents["new/note.md"] = "Body";
		events.get("vault:rename")!(new TFolder("new"), "old");
		expect(status.el.textContent).toBe("Refreshing index...");
		await vi.advanceTimersByTimeAsync(901);
		expect(p.indexer.isFileKnown("old/note.md")).toBe(false);
		expect(p.indexer.getFileReviewState("new/note.md")).toBe("hidden");
		expect(p.refreshEpochViews).toHaveBeenCalledOnce();
		expect(status.el.hidden).toBe(true);
	});
	it("retries a transient file read failure instead of dropping the event", async () => {
		const { p, events } = await setup(); vi.spyOn(console, "error").mockImplementation(() => {});
		p.app.vault.read.mockRejectedValueOnce(new Error("temporary read failure"));
		p.contents["note.md"] = "Recovered edit"; events.get("metadataCache:changed")!(p.files[0]);
		await vi.advanceTimersByTimeAsync(901); expect(p.persist).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(901);
		expect(p.indexer.getFileIndexData("note.md").cdate.summary).toContain("Recovered edit"); expect(p.persist).toHaveBeenCalledOnce();
	});
	it("retries a failed cache write without showing status or redrawing again", async () => {
		const { p, events, status } = await setup(); vi.spyOn(console, "error").mockImplementation(() => {});
		p.persist.mockRejectedValueOnce(new Error("temporary write failure"));
		p.contents["note.md"] = "Changed body";
		events.get("metadataCache:changed")!(p.files[0]);
		await vi.advanceTimersByTimeAsync(901);
		expect(p.persist).toHaveBeenCalledOnce();
		expect(p.refreshEpochViews).toHaveBeenCalledOnce();
		expect(status.el.hidden).toBe(true);
		status.el.setAttribute.mockClear();
		await vi.advanceTimersByTimeAsync(1801);
		expect(p.persist).toHaveBeenCalledTimes(2);
		expect(p.refreshEpochViews).toHaveBeenCalledOnce();
		expect(status.el.setAttribute).not.toHaveBeenCalled();
		expect(p.indexer.getFileIndexData("note.md").cdate.summary).toContain("Changed body");
	});
	it("keeps status visible across batches without redrawing a no-op", async () => {
		const initial = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`note-${i}.md`, "Body"]));
		const { p, events, status } = await setup(initial);
		for (const file of p.files.slice(0, 50)) events.get("metadataCache:changed")!(file);
		events.get("vault:modify")!(p.files[50]); // Unchanged stats.
		await vi.advanceTimersByTimeAsync(901);
		expect(p.refreshEpochViews).toHaveBeenCalledOnce();
		expect(status.el.textContent).toBe("Refreshing index...");
		await vi.advanceTimersByTimeAsync(901);
		expect(p.refreshEpochViews).toHaveBeenCalledOnce();
		expect(status.el.hidden).toBe(true);
	});
	it("stays visible through file-operation retries, then clears silently if they are exhausted", async () => {
		const { p, events, status } = await setup(); vi.spyOn(console, "error").mockImplementation(() => {});
		p.app.vault.read.mockRejectedValue(new Error("read failed"));
		events.get("metadataCache:changed")!(p.files[0]);
		await vi.advanceTimersByTimeAsync(1801);
		expect(status.el.textContent).toBe("Refreshing index...");
		await vi.advanceTimersByTimeAsync(901);
		expect(status.el.hidden).toBe(true);
		expect(p.refreshEpochViews).not.toHaveBeenCalled();
		expect(p.persist).not.toHaveBeenCalled();
	});
	it("persists an in-flight edit even when unload happens before its read resolves", async () => {
		const { p, events, cleanups } = await setup();
		let release!: (text: string) => void;
		p.app.vault.read.mockImplementationOnce(() => new Promise<string>(resolve => { release = resolve; }));
		events.get("metadataCache:changed")!(p.files[0]);
		await vi.advanceTimersByTimeAsync(901);
		cleanups.forEach(fn => fn()); release("Last edit");
		for (let i = 0; i < 20; i++) await Promise.resolve();
		expect(p.persist).toHaveBeenCalledOnce();
		expect(p.indexer.getFileIndexData("note.md").cdate.summary).toContain("Last edit");
	});
	it("saves an opened file after several concurrent index changes", async () => {
		const { p } = await setup({ "opened.md": "Just opened", "other.md": "Other note" });
		Object.assign(p, persistenceMethods);
		const [opened, other] = p.files;
		p.indexer.removeFile(opened.path);
		p.stored.set(p.indexFilePath, JSON.stringify(p.indexer.toJSON()));
		const quietAt = Date.now() + 120;
		let edits = 0;
		p.app.vault.adapter.read.mockImplementation(async (path: string) => {
			if (Date.now() < quietAt) {
				p.indexer.setFileReviewState(other.path, ++edits % 2 === 0 ? "reviewed" : "hidden");
			}
			return p.stored.get(path);
		});

		await Promise.all([
			expect(p.maybeIndexOpenedFile(opened)).resolves.toBeUndefined(),
			vi.advanceTimersByTimeAsync(1000)
		]);

		const saved = JSON.parse(p.stored.get(p.indexFilePath));
		expect(edits).toBeGreaterThan(1);
		expect(saved.files[opened.path]).toBeDefined();
		expect(saved.files[other.path].cdate.reviewState).toBe(edits % 2 === 0 ? "reviewed" : "hidden");
	});
	it("retries an unsaved open-file update without reparsing the note on reopen", async () => {
		const { p } = await setup();
		Object.assign(p, persistenceMethods);
		const [file] = p.files;
		p.indexer.removeFile(file.path);
		p.stored.set(p.indexFilePath, JSON.stringify(p.indexer.toJSON()));
		p.app.vault.adapter.write.mockRejectedValueOnce(new Error("write failed"));

		await expect(p.maybeIndexOpenedFile(file)).rejects.toThrow("write failed");
		expect(p.indexer.isFileKnown(file.path)).toBe(true);
		p.app.vault.read.mockClear();
		await p.maybeIndexOpenedFile(file);

		expect(p.app.vault.read).not.toHaveBeenCalled();
		expect(JSON.parse(p.stored.get(p.indexFilePath)).files[file.path]).toBeDefined();
	});
	it("does not reparse or persist a known file simply because it is reopened", async () => {
		const { p } = await setup();
		p.app.vault.read.mockClear();
		await p.maybeIndexOpenedFile(p.files[0]);
		expect(p.app.vault.read).not.toHaveBeenCalled(); expect(p.persist).not.toHaveBeenCalled();
	});
});
