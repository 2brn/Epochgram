import { Notice } from "obsidian";
import type { EpochPlugin } from "../../main";
import { editorQuietDelay } from "../editor-activity";

type AiPersistState = {
	aiBridgePersistTimer?: number | null;
};

function getErrorMessage(error: unknown): string {
	if (error instanceof Error && typeof error.message === "string" && error.message) return error.message;
	if (typeof error === "string" && error) return error;
	return "Unknown error";
}

export function schedulePersist(plugin: EpochPlugin, delayMs = 1500): void {
	const state: AiPersistState = plugin;
	if (state.aiBridgePersistTimer != null) return;
	if (typeof window === "undefined") return;
	state.aiBridgePersistTimer = window.setTimeout(() => {
		void (async () => {
			state.aiBridgePersistTimer = null;
			try {
				const indexer = plugin.indexer;
				await plugin.indexLoadPromise?.catch(() => undefined);
				if (plugin.indexer !== indexer) return;
				const quietDelay = editorQuietDelay(plugin);
				if (quietDelay > 0) {
					schedulePersist(plugin, quietDelay);
					return;
				}
				await plugin.persistIndex({ skipEnsure: true, skipSettings: true });
				plugin.refreshEpochViews();
			} catch (error) {
				new Notice(`Failed to persist AI summaries: ${getErrorMessage(error)}`, 5000);
			}
		})();
	}, delayMs);
}
