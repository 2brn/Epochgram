import { describe, expect, it, vi } from "vitest";

vi.mock("epochgram-whats-new-registry", () => ({
	default: {
		"1.7.0": "Sample"
	}
}));

import { resolveWhatsNewVersionToShow } from "../src/plugin/whats-new";

describe("what's new startup decision", () => {
	it("shows the current version when a page exists and hasn't been seen", () => {
		const next = resolveWhatsNewVersionToShow({
			currentVersion: "1.8.0",
			shownVersions: ["1.7.0"],
			optOut: false,
			availableVersions: ["1.8.0", "1.7.0"]
		});
		expect(next).toBe("1.8.0");
	});

	it("shows the newest unseen page from the same release line on a later patch", () => {
		const next = resolveWhatsNewVersionToShow({
			currentVersion: "1.8.33",
			shownVersions: ["1.8.6"],
			optOut: false,
			availableVersions: ["1.8.6", "1.8.22", "1.7.0"]
		});
		expect(next).toBe("1.8.22");
	});

	it.each(["1.9.0", "2.0.0"])("does not show a page from an older release line on %s", (currentVersion) => {
		const next = resolveWhatsNewVersionToShow({
			currentVersion,
			shownVersions: [],
			optOut: false,
			availableVersions: ["1.8.22", "1.8.6", "1.7.0"]
		});
		expect(next).toBeNull();
	});

	it("skips future pages and shows the newest eligible patch even with no history", () => {
		const next = resolveWhatsNewVersionToShow({
			currentVersion: "1.8.20",
			shownVersions: [],
			optOut: false,
			availableVersions: ["1.9.0", "1.8.22", "1.8.6", "1.8.0"]
		});
		expect(next).toBe("1.8.6");
	});

	it("shows nothing when the only same-line page is newer than the installed patch", () => {
		const next = resolveWhatsNewVersionToShow({
			currentVersion: "1.8.20",
			shownVersions: [],
			optOut: false,
			availableVersions: ["1.8.22", "1.7.0"]
		});
		expect(next).toBeNull();
	});

	it("respects opt-out", () => {
		const next = resolveWhatsNewVersionToShow({
			currentVersion: "1.8.0",
			shownVersions: [],
			optOut: true,
			availableVersions: ["1.8.0"]
		});
		expect(next).toBeNull();
	});

	it("does not repeat a shown version or backfill an older page", () => {
		const next = resolveWhatsNewVersionToShow({
			currentVersion: "1.8.33",
			shownVersions: ["1.8.22"],
			optOut: false,
			availableVersions: ["1.8.22", "1.8.6"]
		});
		expect(next).toBeNull();
	});
});
