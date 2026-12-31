import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TFile } from "obsidian";
import type { EpochPlugin } from "../src/main";
import { Indexer } from "../src/indexer/indexer";
import { fileEventMethods } from "../src/plugin/file-events";
import { indexingMethods } from "../src/plugin/indexing";
import { TFile as TestFile } from "./obsidian-mock";

function makeFile(name: string): TFile {
	return new TestFile(`${name}.md`, { basename: name }) as unknown as TFile;
}

function fakeWorkClock() {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	let ms = 0;
	vi.spyOn(performance, "now").mockImplementation(() => ms);
	return () => { ms += 4; };
}

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("vault indexing while editing", () => {
	it.each(["rebuild", "refresh"] as const)("accepts note input during a cached %s and indexes the edit afterward", async (mode) => {
		const work = fakeWorkClock();
		const active = makeFile("open-note");
		const files = [active, ...Array.from({ length: 12 }, (_, i) => makeFile(`note-${i}`))];
		const contents = new Map(files.map((file) => [file.path, "Original text"]));
		const vault = Object.assign(new EventEmitter(), {
			async read(file: TFile) {
				const body = contents.get(file.path)!;
				if (++readCount === 1) {
					window.setTimeout(() => {
						readCountAtInput = readCount;
						readyAtInput = plugin.indexReady;
						contents.set(active.path, "Edited text");
						active.stat.mtime++;
						vault.emit("modify", active);
					}, 0);
				}
				work();
				return body;
			},
			getAbstractFileByPath: (path: string) => files.find((file) => file.path === path),
		});
		const workspace = Object.assign(new EventEmitter(), {
			getActiveFile: () => active,
			getActiveViewOfType: () => ({ file: active, editor: { getValue: () => contents.get(active.path) } }),
		});
		const plugin = {
			settings: { summaryWordsCount: 5, completedMigrations: ["1.7.0-frontmatter-pin-mark-sync"] },
			app: { vault, workspace, metadataCache: new EventEmitter() },
			indexReady: true,
			indexLoadPromise: null,
			vaultEventRefs: [],
			workspaceEventRefs: [],
			metadataEventRefs: [],
			registerEvent: () => {},
			getManagedFileType: () => null,
			shouldIndexFile: () => true,
			refreshExcludedMatchers: () => false,
			waitForExcludedSync: async () => {},
			ensureIndexLoaded: async () => {},
			getIndexableFiles: () => files,
			persist: vi.fn(async () => {}),
			refreshEpochViews: () => {},
		};
		const indexer = new Indexer(plugin);
		Object.assign(plugin, { indexer });
		const runtime = plugin as unknown as EpochPlugin;
		fileEventMethods.registerFileEvents.call(runtime);
		let readCount = 0;
		let readCountAtInput = 0;
		let readyAtInput = true;
		const finished = indexingMethods.runIndexOperation.call(runtime, mode, { skipEnsure: true, suppressNotices: true });
		await vi.runAllTimersAsync();
		await finished;

		expect(readCountAtInput).toBeGreaterThan(0);
		expect(readCountAtInput).toBeLessThan(files.length);
		expect(readyAtInput).toBe(false);
		expect(indexer.getIndexedPaths()).toHaveLength(files.length);
		expect(indexer.getFileIndexData(active.path)?.cdate?.summary).toBe("Edited text");
	});

	it.each(["rebuildAll", "reprocessAll"] as const)("can cancel %s from an input task without replacing the existing timeline", async (scan) => {
		const work = fakeWorkClock();
		const plugin = {
			settings: { summaryWordsCount: 5 },
			__epochCancelRequestedAt: { index: 0 },
			app: { vault: { read: async () => { work(); return "Example note"; } } },
		};
		const indexer = new Indexer(plugin);
		const original = makeFile("original");
		await indexer.processFile(original);
		const previous = indexer.index;
		const files = Array.from({ length: 12 }, (_, i) => makeFile(`new-note-${i}`));
		const completion = indexer[scan](files, (processed) => {
			if (processed === 1) window.setTimeout(() => { plugin.__epochCancelRequestedAt.index = 1; }, 0);
		}).catch((error: unknown) => error);
		await vi.runAllTimersAsync();

		await expect(completion).resolves.toMatchObject({ code: "EPOCH_CANCELLED" });
		expect(indexer.getIndexedPaths()).toEqual([original.path]);
		expect(indexer.index).toBe(previous);
	});

	it.each(["rebuildAll", "reprocessAll"] as const)("preserves a review made after a note was scanned during %s", async (scan) => {
		const work = fakeWorkClock();
		const original = makeFile("reviewed-during-scan");
		const indexer = new Indexer({
			settings: { summaryWordsCount: 5 },
			app: { vault: {
				read: async () => { work(); return "Example note"; },
				getAbstractFileByPath: (path: string) => path === original.path ? original : null,
			} },
		});
		await indexer.processFile(original);
		const files = [original, ...Array.from({ length: 12 }, (_, i) => makeFile(`new-note-${i}`))];
		const completion = indexer[scan](files, (processed) => {
			if (processed !== 1) return;
			window.setTimeout(() => { indexer.setFileReviewStateForAllRecords(original.path, "reviewed"); }, 0);
		});
		await vi.runAllTimersAsync();
		await completion;

		expect(indexer.getFileIndexData(original.path)?.cdate?.reviewState).toBe("reviewed");
		expect(Object.values(indexer.index).flat().find((entry) => entry.file === original.path)?.reviewState).toBe("reviewed");
	});

	it.each(["rebuildAll", "reprocessAll"] as const)("publishes replacement entries with %s without dropping epochs", async (scan) => {
		const changed = makeFile("changed-note");
		const excluded = makeFile("excluded-note");
		const deleted = makeFile("deleted-note");
		const files = [changed, excluded, deleted];
		const contents = new Map(files.map((file) => [file.path, "---\ndate: 2020-01-01\n---\nOriginal note"]));
		const indexer = new Indexer({
			settings: { summaryWordsCount: 5 },
			app: { vault: { read: async (file: TFile) => contents.get(file.path) ?? "" } },
		});
		await indexer.rebuildAll(files);
		const epoch = { ...indexer.index["2020-01-01"][0], file: "epoch://year/2020-01-01", source: "epoch" as const };
		indexer.index["2020-01-01"].push(epoch);
		contents.set(changed.path, "---\ndate: 2020-02-01\n---\nMoved note");
		contents.set(excluded.path, "---\nnoindex: true\n---\nExcluded note");

		await indexer[scan]([changed, excluded]);

		expect(indexer.getIndexedPaths()).toEqual([changed.path]);
		expect(indexer.index["2020-01-01"]).toEqual([epoch]);
		expect(indexer.index["2020-02-01"]).toMatchObject([{ file: changed.path, summary: "Moved note" }]);
	});
});
