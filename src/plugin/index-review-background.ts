import { reconcileIndexReviewPayload, type IndexReviewRequest } from "../indexer/index-review-reconciliation";

const MIN_WORKER_CHARS = 64_000;
const WORKER_TIMEOUT_MS = 15_000;

export async function reconcileIndexInBackground(request: IndexReviewRequest): Promise<string | null> {
	if (typeof Worker === "function" && request.payload.length + request.incoming.length >= MIN_WORKER_CHARS) {
		let worker: Worker | undefined;
		try {
			const bundle: unknown = await import("./index-review.worker");
			const factory = (bundle as { default?: () => Worker }).default;
			if (factory) {
				const active = worker = factory();
				return await new Promise<string | null>((resolve, reject) => {
					const timeout = window.setTimeout(() => reject(new Error("Index review worker timed out")), WORKER_TIMEOUT_MS);
					const fail = () => {
						window.clearTimeout(timeout);
						reject(new Error("Index review worker failed"));
					};
					active.onerror = fail;
					active.onmessageerror = fail;
					active.onmessage = ({ data }: MessageEvent<string | null>) => {
						window.clearTimeout(timeout);
						resolve(data);
					};
					try {
						active.postMessage(request);
					} catch {
						fail();
					}
				});
			}
		} catch {
			return reconcileIndexReviewPayload(request);
		} finally {
			worker?.terminate();
		}
	}
	return reconcileIndexReviewPayload(request);
}
