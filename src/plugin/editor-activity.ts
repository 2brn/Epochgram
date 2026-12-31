import type { EpochPlugin } from "../main";

const EDITOR_QUIET_MS = 1200;
const editorQuietAt = new WeakMap<EpochPlugin, number>();

export function recordEditorActivity(plugin: EpochPlugin): void {
	editorQuietAt.set(plugin, performance.now() + EDITOR_QUIET_MS);
}

export function editorQuietDelay(plugin: EpochPlugin): number {
	return Math.max(0, Math.ceil((editorQuietAt.get(plugin) ?? 0) - performance.now()));
}
