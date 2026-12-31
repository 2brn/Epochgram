const WORK_SLICE_MS = 8;

export function createWorkSlicer(): () => Promise<void> | undefined {
	let deadline = performance.now() + WORK_SLICE_MS;
	return () => {
		if (performance.now() < deadline) return;
		return new Promise<void>((resume) => window.setTimeout(resume, 0)).then(() => {
			deadline = performance.now() + WORK_SLICE_MS;
		});
	};
}
