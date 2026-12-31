import { afterEach, describe, expect, it, vi } from "vitest";
import { serializeDiskIndexInSlices } from "../src/indexer/background-index-serialization";
import { normalizeSerializedEpochIndexForDisk } from "../src/indexer/disk-serialization";
import { createEmptyFileIndex } from "../src/indexer/file-index-factory";
import { sortIndex } from "../src/indexer/indexer-utils";
import type { DateEntry, SerializedEpochIndex } from "../src/indexer/types";
import { TimelineSearchIndex } from "../src/search/timeline-search-index";

function entry(file: string, date: string): DateEntry {
	return { file, date, source: "cdate", blockStart: 0, blockEnd: 0, summary: "ordinary note" };
}

function indexSnapshot(length = 3): SerializedEpochIndex {
	const files: SerializedEpochIndex["files"] = {};
	const dates: SerializedEpochIndex["dates"] = {};
	for (let i = length - 1; i >= 0; i--) {
		const path = `notes/Note ${i}.md`;
		const date = new Date(Date.UTC(2020, 0, i + 1)).toISOString().slice(0, 10);
		const cdate = { ...entry(path, date), aiSummary: "not in the index cache", aiSummaryInputHash: "summary-hash" };
		files[path] = { ...createEmptyFileIndex(), cdate };
		dates[date] = [cdate, { ...entry("epoch://week", date), source: "epoch" }, { ...entry(path, date), recurring: true }];
	}
	return { files, dates };
}

function searchIndex(count: number): TimelineSearchIndex {
	const index = new TimelineSearchIndex();
	for (let i = 0; i < count; i++) {
		const name = `Note ${i}`;
		const path = `notes/${name}.md`;
		index.upsert({ id: path, kind: "file", path, basename: name, directory: "notes", meta: "source: md", content: `Some words for note ${i}.` });
	}
	return index;
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("background cache snapshots", () => {
	it("writes the same canonical timeline payload as the synchronous serializer", async () => {
		const snapshot = indexSnapshot(150);
		const expected = normalizeSerializedEpochIndexForDisk({ files: snapshot.files, dates: sortIndex(snapshot.dates) });
		expect(await serializeDiskIndexInSlices(snapshot)).toBe(JSON.stringify(expected));
	});

	it("lets a pending input task run before the timeline snapshot finishes", async () => {
		let ms = 0;
		vi.spyOn(performance, "now").mockImplementation(() => (ms += 10));
		let finished = false;
		const pendingInput = new Promise<boolean>(resolve => window.setTimeout(() => resolve(finished), 0));
		const writing = serializeDiskIndexInSlices(indexSnapshot(130)).then((payload) => { finished = true; return payload; });
		await expect(pendingInput).resolves.toBe(false);
		await expect(writing).resolves.toContain("notes/Note 129.md");
	});

	it("round-trips the time-sliced MiniSearch cache without changing the format", async () => {
		const index = searchIndex(100);
		index.removeById("notes/Note 4.md");
		const payload = await index.serializeCache();
		expect(JSON.parse(payload!)).toEqual(index.serialize());
		const loaded = new TimelineSearchIndex();
		expect(loaded.loadSerialized(payload)).toBe(true);
		for (const includeText of ["notes", "note 10", "note 4"]) {
			const query = { includeText, exactPhrases: [], excludedPhrases: [], excludeTokens: [] };
			expect(loaded.searchFileIds(query)).toEqual(index.searchFileIds(query));
		}
	});

	it("does not publish a search snapshot that changed during a yield", async () => {
		let ms = 0;
		vi.spyOn(performance, "now").mockImplementation(() => (ms += 10));
		const index = searchIndex(100);
		let current = true;
		window.setTimeout(() => {
			index.removeById("notes/Note 4.md");
			current = false;
		}, 0);
		await expect(index.serializeCache(() => current)).resolves.toBeNull();
	});
});
