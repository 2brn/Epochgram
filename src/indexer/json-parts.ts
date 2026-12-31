import { createWorkSlicer } from "./work-slice";

export function* jsonObjectParts(rows: Iterable<readonly [string | number, unknown]>): Iterable<string> {
	yield "{";
	let separator = "";
	for (const [key, value] of rows) {
		const json = JSON.stringify(value);
		if (json === undefined) continue;
		yield `${separator}${JSON.stringify(String(key))}:${json}`;
		separator = ",";
	}
	yield "}";
}

export async function collectJsonParts(parts: Iterable<string>, isCurrent = () => true): Promise<string | null> {
	if (!isCurrent()) return null;
	const takeBreak = createWorkSlicer();
	const chunks: string[] = [];
	let buffer = "";
	let count = 0;
	for (const part of parts) {
		buffer += part;
		if (buffer.length >= 32_768) {
			chunks.push(buffer);
			buffer = "";
		}
		if (++count % 32 !== 0) continue;
		const pause = takeBreak();
		if (pause) {
			await pause;
			if (!isCurrent()) return null;
		}
	}
	if (buffer) chunks.push(buffer);
	return isCurrent() ? chunks.join("") : null;
}
