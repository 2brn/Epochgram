import { reconcileIndexReviewPayload, type IndexReviewRequest } from "../indexer/index-review-reconciliation";

if (typeof window === "undefined" && typeof self !== "undefined") {
	const port = self as unknown as {
		onmessage: ((event: MessageEvent<IndexReviewRequest>) => void) | null;
		postMessage: (payload: string | null) => void;
	};
	if (typeof port.postMessage === "function") {
		port.onmessage = ({ data }) => port.postMessage(reconcileIndexReviewPayload(data));
	}
}
