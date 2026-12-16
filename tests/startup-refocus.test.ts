import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TFile } from "obsidian";
import type { EpochPlugin } from "../src/main";
import { indexingMethods } from "../src/plugin/indexing";
import { startStartupDefaultNoteRefocus } from "../src/ui/epoch-view/startup-refocus";
import { makeReviewPlugin } from "./helpers/review-plugin";

beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.clearAllTimers(); vi.restoreAllMocks(); vi.useRealTimers(); });

function makeRefocusView(plugin: Awaited<ReturnType<typeof makeReviewPlugin>>, activeFile: TFile | null) {
	return {
		plugin,
		app: { ...plugin.app, workspace: { ...plugin.app.workspace, getActiveFile: () => activeFile } },
		canvas: { setActiveFile: vi.fn(), hasVisibleEntryForFile: vi.fn((path: string) => plugin.indexer.isFileKnown(path)) },
		startupRefocusTimer: null, startupRefocusDone: false, startupSnapPath: null,
		shouldSuppressExternalAutoScroll: () => false
	};
}

it("indexes the restored note when startup refocus runs before a file-open event", async () => {
	const plugin = await makeReviewPlugin();
	const file: TFile = plugin.files[0];
	plugin.indexer.removeFile(file.path);
	const attempts: Promise<void>[] = [];
	plugin.maybeIndexOpenedFile = function (this: EpochPlugin, opened: TFile) {
		const attempt = indexingMethods.maybeIndexOpenedFile.call(this, opened);
		attempts.push(attempt);
		// Observe the rejection ourselves so Vitest can assert on the timer's async work.
		void attempt.catch(() => {});
		return attempt;
	};
	startStartupDefaultNoteRefocus(makeRefocusView(plugin, file));
	await vi.advanceTimersByTimeAsync(600);

	expect(attempts).toHaveLength(1);
	await expect(attempts[0]).resolves.toBeUndefined();
	expect(plugin.indexer.isFileKnown(file.path)).toBe(true);
});

it("reads the file from a restoring leaf's view state before the view has a file", async () => {
	const plugin = await makeReviewPlugin();
	const file: TFile = plugin.files[0];
	const leaf = { path: file.path, getViewState() { return { state: { file: this.path } }; } };
	const view = makeRefocusView(plugin, null);
	view.app.workspace.getLeavesOfType = () => [leaf];

	startStartupDefaultNoteRefocus(view);
	await vi.advanceTimersByTimeAsync(600);

	expect(view.canvas.hasVisibleEntryForFile).toHaveBeenCalledWith(file.path, null);
});

it("handles a rejected startup indexing attempt", async () => {
	const plugin = await makeReviewPlugin();
	const error = new Error("read failed");
	const rejected = Promise.reject(error);
	void rejected.catch(() => {});
	plugin.maybeIndexOpenedFile = () => rejected;
	const log = vi.spyOn(console, "error").mockImplementation(() => {});

	startStartupDefaultNoteRefocus(makeRefocusView(plugin, plugin.files[0]));
	await vi.advanceTimersByTimeAsync(600);

	expect(log).toHaveBeenCalledWith("Epochgram: Startup note indexing failed", error);
});
