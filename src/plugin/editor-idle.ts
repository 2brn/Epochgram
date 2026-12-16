import type { EpochPlugin } from "../main";

// A short hesitation between typing bursts is not a good time for full-index work.
const EDITOR_QUIET_MS = 2500;
const idleAt = new WeakMap<EpochPlugin, number>();

export function recordEditorActivity(plugin: EpochPlugin): void {
	idleAt.set(plugin, performance.now() + EDITOR_QUIET_MS);
}

export function msUntilEditorIdle(plugin: EpochPlugin): number {
	const deadline = idleAt.get(plugin);
	return deadline === undefined ? 0 : Math.max(0, Math.ceil(deadline - performance.now()));
}
