import { Notice, Platform } from "obsidian";
import type { EpochPlugin } from "../main";
export type EpochProgressKind = "index" | "search" | "review";
type StatusBar = { el: HTMLElement; refreshes: number; text?: string; cancellable?: boolean };
type Runtime = EpochPlugin & {
	__epochUnloaded?: boolean;
	__epochStatusBarProgress?: StatusBar;
	__epochProgressByKind?: Partial<Record<EpochProgressKind, string>>;
	__epochCancelRequestedAt?: Partial<Record<EpochProgressKind, number>>;
};

function visibleProgressKind(progress: Runtime["__epochProgressByKind"]): EpochProgressKind | undefined {
	return progress?.index ? "index" : progress?.search ? "search" : progress?.review ? "review" : undefined;
}

function refresh(state: Runtime): void {
	const status = state.__epochStatusBarProgress;
	if (!status) return;
	const kind = visibleProgressKind(state.__epochProgressByKind);
	const text = kind ? state.__epochProgressByKind?.[kind] ?? "" : status.refreshes ? "Refreshing index..." : "";
	const cancellable = kind !== undefined;
	if (status.text === text && status.cancellable === cancellable) return;
	status.text = text;
	status.cancellable = cancellable;
	status.el.textContent = text;
	status.el.hidden = !text;
	status.el.setAttribute("aria-label", cancellable ? `${text} (click to cancel)` : text);
	status.el.setAttribute("data-cancellable", String(cancellable));
}

export function initEpochStatusBarProgress(plugin: EpochPlugin): void {
	const state = plugin as Runtime;
	if (!Platform.isDesktop || state.__epochUnloaded || state.__epochStatusBarProgress) return;
	const el = plugin.addStatusBarItem();
	el.addClass("epoch-status-progress");
	state.__epochStatusBarProgress = { el, refreshes: 0 };
	const cancel = () => {
		const kind = visibleProgressKind(state.__epochProgressByKind);
		if (!kind) return;
		(state.__epochCancelRequestedAt ??= {})[kind] = Date.now();
		clearEpochProgress(plugin, kind);
		new Notice("Canceled", 2500);
	};
	el.addEventListener("click", cancel);
	plugin.register?.(() => {
		delete state.__epochStatusBarProgress;
		el.removeEventListener?.("click", cancel);
	});
	refresh(state);
}

const noop = () => {};

/** Track unpublished index work independently of the cancellable progress shown in the same slot. */
export function beginIndexRefresh(plugin: EpochPlugin): () => void {
	const state = plugin as Runtime;
	const status = state.__epochStatusBarProgress;
	if (!status || state.__epochUnloaded) return noop;
	if (++status.refreshes === 1) refresh(state);
	let finished = false;
	return () => {
		if (finished) return;
		finished = true;
		if (--status.refreshes === 0) refresh(state);
	};
}
export function setEpochProgress(plugin: EpochPlugin, kind: EpochProgressKind, text: string): void {
	initEpochStatusBarProgress(plugin);
	const state = plugin as Runtime;
	(state.__epochProgressByKind ??= {})[kind] = text;
	refresh(state);
}
export function clearEpochProgress(plugin: EpochPlugin, kind: EpochProgressKind, _delayMs = 0): void {
	const state = plugin as Runtime;
	delete state.__epochProgressByKind?.[kind];
	refresh(state);
}
export function consumeCancelRequested(plugin: EpochPlugin, kind: EpochProgressKind): boolean {
	const map = (plugin as Runtime).__epochCancelRequestedAt;
	const requested = !!map?.[kind];
	if (map) delete map[kind];
	return requested;
}
