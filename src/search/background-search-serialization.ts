import { collectJsonParts, jsonObjectParts } from "../indexer/json-parts";

type Posting = ReadonlyMap<number, ReadonlyMap<number, number>>;

type SearchSnapshotSource = {
	_documentCount: number;
	_nextId: number;
	_documentIds: ReadonlyMap<number, string | number>;
	_fieldIds: Record<string, number>;
	_fieldLength: ReadonlyMap<number, number[]>;
	_avgFieldLength: number[];
	_storedFields: ReadonlyMap<number, unknown>;
	_dirtCount: number;
	_index: Iterable<[string, Posting]>;
};

function readSource(index: unknown): SearchSnapshotSource | null {
	if (!index || typeof index !== "object") return null;
	const s = index as Partial<SearchSnapshotSource>;
	if (
		typeof s._documentCount !== "number" || typeof s._nextId !== "number" || typeof s._dirtCount !== "number" ||
		!(s._documentIds instanceof Map) || !(s._fieldLength instanceof Map) || !(s._storedFields instanceof Map) ||
		!s._fieldIds || !Array.isArray(s._avgFieldLength) || typeof s._index?.[Symbol.iterator] !== "function"
	) return null;
	return s as SearchSnapshotSource;
}

function* searchParts(s: SearchSnapshotSource): Iterable<string> {
	yield `{"documentCount":${s._documentCount},"nextId":${s._nextId},"documentIds":`;
	yield* jsonObjectParts(s._documentIds);
	yield `,"fieldIds":${JSON.stringify(s._fieldIds)},"fieldLength":`;
	yield* jsonObjectParts(s._fieldLength);
	yield `,"averageFieldLength":${JSON.stringify(s._avgFieldLength)},"storedFields":`;
	yield* jsonObjectParts(s._storedFields);
	yield `,"dirtCount":${s._dirtCount},"index":[`;
	let termSeparator = "";
	for (const [term, fields] of s._index) {
		yield `${termSeparator}[${JSON.stringify(term)},{`;
		let fieldSeparator = "";
		for (const [fieldId, frequencies] of fields) {
			yield `${fieldSeparator}${JSON.stringify(String(fieldId))}:`;
			yield* jsonObjectParts(frequencies);
			fieldSeparator = ",";
		}
		yield "}]";
		termSeparator = ",";
	}
	yield '],"serializationVersion":2}';
}

export function serializeSearchInSlices(index: unknown, isCurrent: () => boolean): Promise<string | null> | null {
	const source = readSource(index);
	return source ? collectJsonParts(searchParts(source), isCurrent) : null;
}
