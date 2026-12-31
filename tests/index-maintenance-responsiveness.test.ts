import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { App, TFile } from "obsidian";
import { Indexer } from "../src/indexer/indexer";
import type { SerializedEpochIndex } from "../src/indexer/types";
import type { EpochPlugin } from "../src/main";
import { fileEventMethods } from "../src/plugin/file-events";
import { persistenceMethods } from "../src/plugin/persistence";
import { pollingMethods } from "../src/plugin/polling";
import { holdTimelineNoteOpen, pendingTimelineNoteOpen } from "../src/plugin/timeline-note-open";
import { TimelineSearchIndex } from "../src/search/timeline-search-index";
import { TFile as TestFile } from "./obsidian-mock";

const EDITED_TEXT = "Indexable change with hummingbird";

function fixture() {
	vi.useFakeTimers();
	const makeFile = (basename: string) => new TestFile(`${basename}.md`, { basename }) as unknown as TFile;
	const active = makeFile("open-note");
	const files = new Map([[active.path, active]]);
	const content = new Map([[active, "Original note"]]);
	const disk = new Map<string, string>();
	const adapter = {
		exists: async (path: string) => disk.has(path),
		read: async (path: string) => disk.get(path) ?? "",
		write: vi.fn(async (path: string, value: string) => { disk.set(path, value); }),
		mkdir: async () => {},
		stat: async (path: string) => ({ mtime: Date.now(), size: disk.get(path)?.length ?? 0 }),
	};
	const vault = Object.assign(new EventEmitter(), {
		adapter,
		configDir: ".obsidian",
		read: async (file: TFile) => content.get(file) ?? "",
		getAbstractFileByPath: (path: string) => files.get(path),
	});
	const editor = { getValue: () => content.get(active) ?? "" };
	const workspace = Object.assign(new EventEmitter(), {
		getActiveFile: () => active,
		getActiveViewOfType: () => ({ file: active, editor }),
	});
	const timelineSearchIndex = new TimelineSearchIndex();
	const plugin = {
		...persistenceMethods,
		settings: { summaryWordsCount: 5 },
		app: { vault, workspace, metadataCache: new EventEmitter() },
		pluginDirPath: ".obsidian/plugins/epochgram",
		indexFilePath: ".obsidian/epochgram-index.json",
		dataFilePath: ".obsidian/plugins/epochgram/data.json",
		timelineSearchFilePath: ".obsidian/epochgram-search.json",
		epochSummariesFilePath: ".obsidian/epochgram-summaries.json",
		indexReady: true,
		indexLoadPromise: null,
		vaultEventRefs: [],
		workspaceEventRefs: [],
		metadataEventRefs: [],
		registerEvent: () => {},
		getManagedFileType: () => null,
		isPluginDataFile: () => false,
		shouldIndexFile: () => true,
		shouldIndexPath: () => true,
		waitForExcludedSync: async () => {},
		ensureIndexLoaded: async () => {},
		refreshEpochViews: vi.fn(),
		saveData: vi.fn(async () => {}),
	};
	const indexer = new Indexer(plugin);
	Object.assign(plugin, { indexer });
	const runtime = plugin as unknown as EpochPlugin;
	return {
		active, editor, workspace, vault, content, files, disk, adapter, indexer, plugin, timelineSearchIndex,
		async start() {
			await indexer.processFile(active);
			Object.assign(plugin, { timelineSearchIndex });
			fileEventMethods.registerFileEvents.call(runtime);
		},
		create() {
			const file = makeFile("created-note");
			files.set(file.path, file);
			content.set(file, EDITED_TEXT);
			vault.emit("create", file);
			return file;
		},
		rename(file: TFile) {
			const oldPath = file.path;
			files.delete(oldPath);
			file.basename = "renamed-note";
			file.path = "renamed-note.md";
			files.set(file.path, file);
			vault.emit("rename", file, oldPath);
		},
		type() {
			workspace.emit("editor-change", editor, { file: active });
		},
	};
}

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("automatic index maintenance while typing", () => {
	it.each(["modify", "create", "rename"] as const)("keeps %s searchable without writing full snapshots during typing", async (action) => {
		const runtime = fixture();
		await runtime.start();
		const saveSearch = vi.spyOn(runtime.timelineSearchIndex, "serializeCache");
		const serializeSearchSynchronously = vi.spyOn(runtime.timelineSearchIndex, "serialize");
		const serializeIndexSynchronously = vi.spyOn(runtime.indexer, "toJSON");
		const typing = window.setInterval(() => runtime.type(), 200);
		let path = runtime.active.path;
		if (action === "modify") {
			runtime.content.set(runtime.active, EDITED_TEXT);
			runtime.active.stat.mtime++;
			runtime.vault.emit("modify", runtime.active);
		} else {
			const file = runtime.create();
			if (action === "rename") {
				await vi.advanceTimersByTimeAsync(100);
				runtime.rename(file);
			}
			path = file.path;
		}
		runtime.plugin.app.metadataCache.emit("changed", runtime.active);
		await vi.advanceTimersByTimeAsync(4800);

		expect(runtime.indexer.isFileKnown(path)).toBe(true);
		expect(runtime.timelineSearchIndex.searchFileIds({
			includeText: "hummingbird", exactPhrases: [], excludedPhrases: [], excludeTokens: [],
		})).toEqual(new Set([path]));
		if (action === "rename") expect(runtime.indexer.isFileKnown("created-note.md")).toBe(false);
		expect({ indexWrites: runtime.adapter.write.mock.calls.length, searchSerializations: saveSearch.mock.calls.length }).toEqual({
			indexWrites: 0, searchSerializations: 0,
		});
		expect(runtime.plugin.refreshEpochViews).not.toHaveBeenCalled();

		window.clearInterval(typing);
		await vi.runAllTimersAsync();
		const snapshot = JSON.parse(runtime.disk.get(runtime.plugin.indexFilePath) ?? "null") as SerializedEpochIndex;
		expect(snapshot.files[path]?.cdate?.summary).toBe(EDITED_TEXT);
		expect(runtime.adapter.write.mock.calls.filter(([p]) => p === runtime.plugin.indexFilePath)).toHaveLength(1);
		expect(saveSearch).toHaveBeenCalledTimes(1);
		expect(runtime.disk.has(runtime.plugin.timelineSearchFilePath)).toBe(true);
		expect(runtime.plugin.saveData).not.toHaveBeenCalled();
		expect(serializeIndexSynchronously).not.toHaveBeenCalled();
		expect(serializeSearchSynchronously).not.toHaveBeenCalled();
		expect(runtime.plugin.refreshEpochViews).toHaveBeenCalledExactlyOnceWith({ forceSemanticRelated: true });
	});

	it("waits for a timeline-created note to open before indexing it", async () => {
		const runtime = fixture();
		await runtime.start();
		const release = holdTimelineNoteOpen(runtime.plugin.app as unknown as App, "created-note.md");
		const file = runtime.create();
		await vi.advanceTimersByTimeAsync(120);
		expect(runtime.indexer.isFileKnown(file.path)).toBe(false);

		release();
		await vi.advanceTimersByTimeAsync(150);
		expect(runtime.indexer.isFileKnown(file.path)).toBe(true);
	});

	it("does not release a timeline note while another open for the same path is pending", async () => {
		const app = fixture().plugin.app as unknown as App;
		const path = "created-note.md";
		const first = holdTimelineNoteOpen(app, path);
		const second = holdTimelineNoteOpen(app, path);
		const opening = pendingTimelineNoteOpen(app, path);
		first(false);
		expect(pendingTimelineNoteOpen(app, path)).toBe(opening);
		second(false);
		await opening;
		expect(pendingTimelineNoteOpen(app, path)).toBeUndefined();
	});

	it("flushes the latest edit and search cache on quit without waiting for the editor to go quiet", async () => {
		const runtime = fixture();
		await runtime.start();
		runtime.content.set(runtime.active, EDITED_TEXT);
		runtime.active.stat.mtime++;
		runtime.vault.emit("modify", runtime.active);
		runtime.type();
		const created = runtime.create();
		const flushes: Promise<unknown>[] = [];
		runtime.workspace.emit("quit", { addPromise: (promise: Promise<unknown>) => flushes.push(promise) });
		await Promise.all(flushes);
		const snapshot = JSON.parse(runtime.disk.get(runtime.plugin.indexFilePath) ?? "null") as SerializedEpochIndex;
		expect(snapshot?.files[runtime.active.path]?.cdate?.summary).toBe(EDITED_TEXT);
		expect(snapshot.files[created.path]?.cdate?.summary).toBe(EDITED_TEXT);
		expect(runtime.disk.has(runtime.plugin.timelineSearchFilePath)).toBe(true);
	});

	it("defers periodic polling, but still checks explicit Sync events during typing", async () => {
		const runtime = fixture();
		await runtime.start();
		Object.assign(runtime.plugin, { refreshExcludedMatchers: () => false });
		const stat = vi.spyOn(runtime.plugin, "statIndexFile");
		const plugin = runtime.plugin as unknown as EpochPlugin;
		runtime.type();
		await pollingMethods.pollExternalIndexChanges.call(plugin);
		expect(stat).not.toHaveBeenCalled();

		await pollingMethods.pollExternalIndexChanges.call(plugin, { forceData: true });
		expect(stat).toHaveBeenCalledTimes(1);
	});

	it("does not write a pre-rename snapshot after a background save has yielded", async () => {
		const runtime = fixture();
		await runtime.start();
		const file = runtime.create();
		await vi.runAllTimersAsync();
		let finishRead!: () => void;
		const reading = new Promise<void>((resolve) => { finishRead = resolve; });
		const read = runtime.adapter.read;
		const readSpy = vi.spyOn(runtime.adapter, "read").mockImplementationOnce(async (path) => {
			await reading;
			return read(path);
		});
		const save = runtime.plugin.persist.call(runtime.plugin as unknown as EpochPlugin, { skipSettings: true });
		await vi.advanceTimersByTimeAsync(0);
		expect(readSpy).toHaveBeenCalled();
		runtime.rename(file);
		await vi.advanceTimersByTimeAsync(0);
		finishRead();
		await save;

		const snapshot = JSON.parse(runtime.disk.get(runtime.plugin.indexFilePath) ?? "null") as SerializedEpochIndex;
		expect(snapshot.files["created-note.md"]).toBeUndefined();
		expect(snapshot.files["renamed-note.md"]?.cdate?.file).toBe("renamed-note.md");
	});

	it("waits for an in-flight snapshot and its summaries before quitting", async () => {
		const runtime = fixture();
		await runtime.start();
		let finishWrite!: () => void;
		const writingSummaries = new Promise<void>((resolve) => { finishWrite = resolve; });
		runtime.adapter.write.mockImplementation(async (path, value) => {
			if (path === runtime.plugin.epochSummariesFilePath) await writingSummaries;
			runtime.disk.set(path, value);
		});
		runtime.create();
		await vi.advanceTimersByTimeAsync(2200);

		const flushes: Promise<unknown>[] = [];
		runtime.workspace.emit("quit", { addPromise: (promise: Promise<unknown>) => flushes.push(promise) });
		let finished = false;
		const quit = Promise.all(flushes).then(() => { finished = true; });
		await vi.advanceTimersByTimeAsync(0);
		expect(finished).toBe(false);

		finishWrite();
		await quit;
		expect(runtime.disk.has(runtime.plugin.epochSummariesFilePath)).toBe(true);
	});
});
