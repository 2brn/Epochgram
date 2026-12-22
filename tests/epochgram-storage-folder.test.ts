import { describe, expect, it, vi } from "vitest";
import { Indexer } from "../src/indexer/indexer";
import type { EpochPlugin } from "../src/main";
import { indexingMethods } from "../src/plugin/indexing";
import { persistenceMethods } from "../src/plugin/persistence";
import { pollingMethods } from "../src/plugin/polling";
import { settingsHandlerMethods } from "../src/plugin/settings-handler";
import { readTermStore } from "../src/plugin/similarity-term-store";
import { getEpochgramDataPaths } from "../src/plugin/storage-paths";
import { DEFAULT_SETTINGS } from "../src/settings-model";
import { TimelineSearchIndex } from "../src/search/timeline-search-index";

const configDir = ".vault-config";
const pluginDirPath = `${configDir}/plugins/epochgram`;
const date = "2026-12-22";
const note = "note.md";

function search(plugin: EpochPlugin, phrase: string): Set<string> {
	return plugin.timelineSearchIndex.searchFileIds({
		includeText: phrase, exactPhrases: [phrase], excludedPhrases: [], excludeTokens: []
	});
}

function makeStores(dir: string, word: string, reviewed: boolean): Array<[string, string]> {
	const entry = {
		file: note, date, source: "cdate", blockStart: 0, blockEnd: 0,
		summary: word, reviewState: reviewed ? "reviewed" : "draft"
	};
	const search = new TimelineSearchIndex();
	search.upsert({ id: note, kind: "file", path: note, basename: "note", directory: "", content: word, meta: "" });
	return [
		[`${dir}/epochgram-index.json`, JSON.stringify({
			dates: { [date]: [entry] }, files: { [note]: { cdate: entry } }
		})],
		[`${dir}/epochgram-search.json`, JSON.stringify(search.serialize())],
		[`${dir}/epochgram-summaries.json`, JSON.stringify({
			aiSummaries: { [`${note}|${date}|anchor`]: { s: word, h: "input", v: 1 } }
		})],
		[`${dir}/epochgram-semantics.json`, "{}"],
		[`${dir}/epochgram-topics.json`, JSON.stringify({ files: { [note]: { term: word } } })]
	];
}

function fixture(pluginFiles = true) {
	const files = new Map(makeStores(configDir, "shared", true));
	if (pluginFiles) for (const [path, data] of makeStores(pluginDirPath, "isolated", false)) files.set(path, data);
	const adapter = {
		exists: vi.fn(async (path: string) => files.has(path)),
		read: vi.fn(async (path: string) => files.get(path) ?? ""),
		stat: vi.fn(async () => ({ mtime: 1, size: 1 })),
		mkdir: vi.fn(async () => {}),
		write: vi.fn(async (path: string, payload: string) => { files.set(path, payload); }),
		remove: vi.fn(async (path: string) => { files.delete(path); })
	};
	const saveData = vi.fn(async (_data: unknown) => {});
	const loadData = vi.fn<() => Promise<unknown>>(async () => null);
	const plugin = Object.assign({
		app: { vault: { configDir, adapter, getFiles: () => [] } },
		manifest: { id: "epochgram" },
		pluginDirPath,
		dataFilePath: `${pluginDirPath}/data.json`,
		settings: { ...DEFAULT_SETTINGS, completedMigrations: ["1.7.0-frontmatter-pin-mark-sync"] },
		timelineSearchIndex: new TimelineSearchIndex(),
		indexReady: true,
		saveData,
		loadData,
		waitForExcludedSync: async () => {},
		ensureExcludedSync: async () => {},
		refreshExcludedMatchers: () => false,
		refreshEpochViews: () => {},
		clearInheritedMarksCache: () => {},
		registerFileEvents: () => {}
	}, indexingMethods, persistenceMethods, pollingMethods, settingsHandlerMethods) as unknown as EpochPlugin;
	Object.assign(plugin, getEpochgramDataPaths(plugin));
	plugin.indexer = new Indexer(plugin);
	return { plugin, adapter, files, saveData, loadData };
}

describe("Epochgram storage folder", () => {
	it("defaults to the vault config folder and swaps all five store paths without copying", async () => {
		const { plugin, files, adapter, saveData } = fixture();
		const originals = new Map(files);
		expect(plugin.settings.useObsidianConfigFolder).toBe(true);
		await plugin.initializeIndex({ saveSettings: false });
		expect(plugin.indexer.index[date]?.[0]?.reviewState).toBe("reviewed");
		expect((await readTermStore(plugin)).files[note]?.term).toBe("shared");

		plugin.settings.useObsidianConfigFolder = false;
		await plugin.onSettingsChanged("useObsidianConfigFolder");

		expect(getEpochgramDataPaths(plugin)).toEqual({
			indexFilePath: `${pluginDirPath}/epochgram-index.json`,
			timelineSearchFilePath: `${pluginDirPath}/epochgram-search.json`,
			epochSummariesFilePath: `${pluginDirPath}/epochgram-summaries.json`,
			vectorsFilePath: `${pluginDirPath}/epochgram-semantics.json`,
			termSimilarityFilePath: `${pluginDirPath}/epochgram-topics.json`
		});
		for (const path of Object.values(getEpochgramDataPaths(plugin))) {
			expect(adapter.exists).toHaveBeenCalledWith(path);
		}
		expect(plugin.dataFilePath).toBe(`${pluginDirPath}/data.json`);
		expect(saveData).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
			settings: expect.objectContaining({ useObsidianConfigFolder: false })
		}));
		expect(plugin.indexer.index[date]?.[0]?.reviewState).not.toBe("reviewed");
		expect(plugin.indexer.index[date]?.[0]?.aiSummary).toBe("isolated");
		expect(search(plugin, "shared")).toEqual(new Set());
		expect(search(plugin, "isolated")).toEqual(new Set([note]));
		expect((await readTermStore(plugin)).files[note]?.term).toBe("isolated");
		expect(adapter.write).not.toHaveBeenCalled();
		expect(files).toEqual(originals);
	});

	it("follows a synced setting and switches back without rewriting either folder", async () => {
		const { plugin, loadData, adapter, saveData } = fixture();
		await plugin.initializeIndex({ saveSettings: false });
		for (const value of [false, true]) {
			loadData.mockResolvedValue({ settings: { useObsidianConfigFolder: value } });
			await plugin.reloadIndexFromPluginData();
			expect(plugin.settings.useObsidianConfigFolder).toBe(value);
			expect(plugin.indexFilePath).toBe(`${value ? configDir : pluginDirPath}/epochgram-index.json`);
			expect(plugin.indexer.index[date]?.[0]?.aiSummary).toBe(value ? "shared" : "isolated");
		}
		expect(adapter.write).not.toHaveBeenCalled();
		expect(saveData).not.toHaveBeenCalled();
	});

	it("builds an empty index when the new folder has no data, without carrying over old entries", async () => {
		const { plugin, files } = fixture(false);
		await plugin.initializeIndex({ saveSettings: false });
		expect(plugin.indexer.isFileKnown(note)).toBe(true);
		plugin.settings.useObsidianConfigFolder = false;
		await plugin.onSettingsChanged("useObsidianConfigFolder");
		expect(plugin.indexer.isFileKnown(note)).toBe(false);
		expect(JSON.parse(files.get(`${pluginDirPath}/epochgram-index.json`) ?? "null")).toEqual({ dates: {}, files: {} });
		expect(search(plugin, "shared")).toEqual(new Set());
	});
});
