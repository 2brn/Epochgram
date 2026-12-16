import type { EpochPlugin } from "../main";
import type { RebuildSelection } from "./maintenance-types";
import { cancelTimelineSearchRebuild } from "./search-rebuild-scheduler";
export async function runRebuild(plugin: EpochPlugin, selection: RebuildSelection): Promise<void> {
	if (!selection.index && !selection.search) return;
	const backgroundSearch = cancelTimelineSearchRebuild(plugin);
	if (selection.index) await plugin.rebuildIndexWithProgress({ rebuildSearch: false });
	if (selection.search) {
		await backgroundSearch;
		await plugin.rebuildTimelineSearchIndex();
	}
}
