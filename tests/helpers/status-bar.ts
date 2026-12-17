import { vi } from "vitest";
import type { EpochPlugin } from "../../src/main";
import { initEpochStatusBarProgress } from "../../src/plugin/progress";

export function mountStatusBar(plugin: EpochPlugin) {
	const attrs = new Map<string, string>();
	const listeners = new Map<string, () => void>();
	const el = {
		textContent: "",
		hidden: false,
		addClass: vi.fn(),
		setAttribute: vi.fn((key: string, value: string) => { attrs.set(key, value); }),
		addEventListener: (event: string, callback: () => void) => { listeners.set(event, callback); },
		removeEventListener: (event: string) => { listeners.delete(event); }
	};
	const add = vi.fn(() => el as unknown as HTMLElement);
	plugin.addStatusBarItem = add;
	initEpochStatusBarProgress(plugin);
	return { el, attrs, add, click: () => listeners.get("click")?.() };
}
