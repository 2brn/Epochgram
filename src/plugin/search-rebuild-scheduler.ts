import type { EpochPlugin } from "../main";
import { msUntilEditorIdle } from "./editor-idle";

type Runtime = EpochPlugin & {
	__epochSearchRefreshTimer?: number;
	__epochSearchRefreshRegistered?: boolean;
	__epochSearchRefreshDisposed?: boolean;
	__epochSearchRefreshPending?: boolean;
	__epochSearchRefreshAbort?: AbortController;
	__epochSearchRefreshTask?: Promise<void>;
	timelineSearchRebuildStartedAt?: number;
};

export function cancelTimelineSearchRebuild(plugin: EpochPlugin): Promise<void> | undefined {
	const runtime = plugin as Runtime;
	runtime.__epochSearchRefreshPending = false;
	if (runtime.__epochSearchRefreshTimer != null) window.clearTimeout(runtime.__epochSearchRefreshTimer);
	delete runtime.__epochSearchRefreshTimer;
	runtime.__epochSearchRefreshAbort?.abort();
	return runtime.__epochSearchRefreshTask;
}

/** Keep cached full-text search usable immediately, then reconcile it with vault content. */
export function scheduleTimelineSearchRebuild(plugin: EpochPlugin): void {
	const runtime = plugin as Runtime;
	if (runtime.__epochSearchRefreshDisposed || typeof plugin.rebuildTimelineSearchIndex !== "function") return;
	if (!runtime.__epochSearchRefreshRegistered) {
		runtime.__epochSearchRefreshRegistered = true;
		plugin.register?.(() => {
			runtime.__epochSearchRefreshDisposed = true;
			void cancelTimelineSearchRebuild(plugin);
		});
	}
	runtime.__epochSearchRefreshPending = true;
	if (runtime.__epochSearchRefreshTask) return;
	if (runtime.__epochSearchRefreshTimer != null) window.clearTimeout(runtime.__epochSearchRefreshTimer);
	const refresh = () => {
		delete runtime.__epochSearchRefreshTimer;
		if (runtime.__epochSearchRefreshDisposed) return;
		const delay = msUntilEditorIdle(plugin);
		if (delay > 0) {
			runtime.__epochSearchRefreshTimer = window.setTimeout(refresh, delay);
			return;
		}
		if (runtime.timelineSearchRebuildStartedAt) { scheduleTimelineSearchRebuild(plugin); return; }
		runtime.__epochSearchRefreshPending = false;
		const controller = runtime.__epochSearchRefreshAbort = new AbortController();
		runtime.__epochSearchRefreshTask = Promise.resolve()
			.then(() => plugin.rebuildTimelineSearchIndex({ background: true, signal: controller.signal }))
			.catch(error => console.error("Epochgram: Search refresh failed", error))
			.finally(() => {
				delete runtime.__epochSearchRefreshAbort;
				delete runtime.__epochSearchRefreshTask;
				if (runtime.__epochSearchRefreshPending) scheduleTimelineSearchRebuild(plugin);
			});
	};
	runtime.__epochSearchRefreshTimer = window.setTimeout(refresh, Math.max(2500, msUntilEditorIdle(plugin)));
}
