import { normalizeSerializedEpochIndexForDisk } from "./disk-serialization";
import { mergeReviewStatesForSync } from "./review-state-sync";
import type { SerializedEpochIndex } from "./types";

export type IndexReviewRequest = { payload: string; incoming: string };

export function reconcileIndexReviewPayload({ payload, incoming }: IndexReviewRequest): string | null {
	try {
		const local = JSON.parse(payload) as SerializedEpochIndex;
		const disk = JSON.parse(incoming) as SerializedEpochIndex;
		if (!mergeReviewStatesForSync(local, disk)) return null;
		return JSON.stringify(normalizeSerializedEpochIndexForDisk(local));
	} catch {
		return null;
	}
}
