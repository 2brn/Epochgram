import { normalizeSerializedEpochIndexForDisk } from "./disk-serialization";
import { sortIndex } from "./indexer-utils";
import { collectJsonParts, jsonObjectParts } from "./json-parts";
import type { EpochIndex, SerializedEpochIndex } from "./types";

const RECORD_CHUNK_SIZE = 64;

function* orderedRecords<T>(records: Record<string, T>): Iterable<Record<string, T>> {
	const originalKeys = Object.keys(records);
	let firstTextKey = 0;
	for (const key of originalKeys) {
		const id = Number(key);
		if (!Number.isInteger(id) || id < 0 || id >= 0xFFFFFFFF || String(id) !== key) break;
		firstTextKey++;
	}
	const keys = originalKeys.slice(0, firstTextKey).concat(originalKeys.slice(firstTextKey).sort((a, b) => a.localeCompare(b)));
	for (let start = 0; start < keys.length; start += RECORD_CHUNK_SIZE) {
		const chunk = Object.fromEntries(keys.slice(start, start + RECORD_CHUNK_SIZE).map(key => [key, records[key]]));
		yield chunk;
	}
}

function* fileRows(snapshot: SerializedEpochIndex): Iterable<[string, unknown]> {
	for (const files of orderedRecords(snapshot.files)) {
		yield* Object.entries(normalizeSerializedEpochIndexForDisk({ files, dates: {} }).files);
	}
}

function* dateRows(snapshot: SerializedEpochIndex): Iterable<[string, EpochIndex[string]]> {
	for (const dates of orderedRecords(snapshot.dates)) {
		yield* Object.entries(normalizeSerializedEpochIndexForDisk({ files: {}, dates: sortIndex(dates) }).dates);
	}
}

function* indexParts(snapshot: SerializedEpochIndex): Iterable<string> {
	yield '{"files":';
	yield* jsonObjectParts(fileRows(snapshot));
	yield ',"dates":{';
	let dateSeparator = "";
	for (const [date, entries] of dateRows(snapshot)) {
		yield `${dateSeparator}${JSON.stringify(date)}:[`;
		let rowSeparator = "";
		for (const entry of entries) {
			yield rowSeparator + JSON.stringify(entry);
			rowSeparator = ",";
		}
		yield "]";
		dateSeparator = ",";
	}
	yield "}}";
}

export function serializeDiskIndexInSlices(snapshot: SerializedEpochIndex, isCurrent?: () => boolean): Promise<string | null> {
	return collectJsonParts(indexParts(snapshot), isCurrent);
}
