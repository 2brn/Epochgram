import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EpochCanvas } from "../src/ui/epoch-canvas";
import type { EpochIndex } from "../src/indexer/types";
import { getEntriesCountForDateFast, getEntriesForDate } from "../src/ui/entry-helpers";
import type { CanvasDrawState } from "../src/ui/epoch-canvas-draw/state";
import { computeRenderIndicesAndEntries } from "../src/ui/epoch-canvas-draw/draw-days-entries";

vi.mock("../src/ui/entry-helpers", () => ({
	getEntriesCountForDateFast: vi.fn((_canvas, date: Date) => date.getDate() === 17 ? 1 : 0),
	getEntriesForDate: vi.fn(() => []),
}));

const today = new Date(2026, 1, 20);
const index: EpochIndex = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [
	`2026-02-${String(i + 1).padStart(2, "0")}`,
	[{ file: `${i}.md`, date: `2026-02-${String(i + 1).padStart(2, "0")}`, source: "cdate", blockStart: 0, blockEnd: 0, summary: "Note" }],
]));

function render(scale: number) {
	const s = {
		index,
		scale,
		getDateForIndex: (i: number) => new Date(2026, 1, 20 - i),
	} as CanvasDrawState;
	return computeRenderIndicesAndEntries({
		canvas: {} as EpochCanvas,
		s,
		today,
		minIndex: 0,
		maxIndex: 5,
		epochsViewActive: false,
		epochBucket: null,
		prevEpochBucket: null,
		bucketFadeT: 1,
	});
}

beforeEach(() => vi.clearAllMocks());

describe("timeline viewport refresh", () => {
	it("does not rescan the vault when the viewport already renders every visible day", () => {
		expect(render(1).renderIndices).toEqual([0, 1, 2, 3, 4, 5]);
		expect(getEntriesForDate).toHaveBeenCalledTimes(6);
		expect(getEntriesCountForDateFast).not.toHaveBeenCalled();
	});

	it("keeps an occupied date when the timeline is downsampled", () => {
		expect(render(0.001).renderIndices).toContain(3);
	});
});
