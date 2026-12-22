import { normalizePath } from "obsidian";
import type { EpochPlugin } from "../main";

const DATA_FILES = {
	indexFilePath: "epochgram-index.json",
	timelineSearchFilePath: "epochgram-search.json",
	epochSummariesFilePath: "epochgram-summaries.json",
	vectorsFilePath: "epochgram-semantics.json",
	termSimilarityFilePath: "epochgram-topics.json"
};

function dataPaths(dir: string) {
	return {
		indexFilePath: normalizePath(`${dir}/${DATA_FILES.indexFilePath}`),
		timelineSearchFilePath: normalizePath(`${dir}/${DATA_FILES.timelineSearchFilePath}`),
		epochSummariesFilePath: normalizePath(`${dir}/${DATA_FILES.epochSummariesFilePath}`),
		vectorsFilePath: normalizePath(`${dir}/${DATA_FILES.vectorsFilePath}`),
		termSimilarityFilePath: normalizePath(`${dir}/${DATA_FILES.termSimilarityFilePath}`)
	};
}

export function getEpochgramDataPaths(plugin: EpochPlugin) {
	return dataPaths(plugin.settings.useObsidianConfigFolder === false
		? plugin.pluginDirPath
		: plugin.app.vault.configDir);
}

export function isEpochgramConfigFile(plugin: EpochPlugin, path: string): boolean {
	const configDir = plugin.app?.vault?.configDir;
	return !!configDir && Object.values(DATA_FILES).some((file) => path === normalizePath(`${configDir}/${file}`));
}
