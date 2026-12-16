import { afterEach, expect, it, vi } from "vitest";
import { App } from "obsidian";
import { promptMaintenanceChoices } from "../src/ui/modals/maintenance-modal";

const ui = vi.hoisted(() => ({
	buttons: new Map<string, { disabled: boolean; click(): void }>(),
	toggles: new Map<string, (value: boolean) => void>()
}));

vi.mock("obsidian", async importOriginal => {
	function element() {
		return {
			addClass() {}, empty() {}, setText() {}, createDiv: element,
			createEl(tag: string, { text }: { text: string }) {
				const button = {
					disabled: false,
					click() {}, setAttr() {},
					addEventListener(_event: string, handler: () => void) { this.click = handler; }
				};
				if (tag === "button") ui.buttons.set(text, button);
				return button;
			}
		};
	}
	return {
		...(await importOriginal<typeof import("obsidian")>()),
		Modal: class {
			titleEl = element(); contentEl = element(); modalEl = element();
			onOpen() {} onClose() {}
			open() { this.onOpen(); }
			close() { this.onClose(); }
		},
		Setting: class {
			name = "";
			setName(name: string) { this.name = name; return this; }
			setDesc() { return this; }
			addToggle(configure: (toggle: unknown) => void) {
				configure({ setValue() {}, setDisabled() {}, onChange: (handler: (value: boolean) => void) => ui.toggles.set(this.name, handler) });
				return this;
			}
		}
	};
});

afterEach(() => { ui.buttons.clear(); ui.toggles.clear(); });

it.each(["Rebuild", "Reset"])("disables %s whenever no operation is selected", async action => {
	const choice = action === "Rebuild" ? { key: "index", label: "Index" } : { key: "dataFiles", label: "Data files" };
	const result = promptMaintenanceChoices(new App(), {
		title: action, confirmText: action, confirmWarning: action === "Reset",
		choices: [{ key: "__all", label: "All", checked: false }, { ...choice, checked: false }, { key: "search", label: "Search", checked: false }]
	});
	const confirm = ui.buttons.get(action)!;
	expect(confirm.disabled).toBe(true);
	confirm.click(); // A dispatched click cannot submit an empty selection either.
	ui.toggles.get(choice.label)!(true);
	expect(confirm.disabled).toBe(false);
	ui.toggles.get(choice.label)!(false);
	expect(confirm.disabled).toBe(true);
	ui.toggles.get("All")!(true);
	expect(confirm.disabled).toBe(false);
	ui.toggles.get(choice.label)!(false);
	expect(confirm.disabled).toBe(false);
	ui.toggles.get("Search")!(false);
	expect(confirm.disabled).toBe(true);
	ui.toggles.get("All")!(true);
	ui.toggles.get("All")!(false);
	expect(confirm.disabled).toBe(true);
	ui.toggles.get("Search")!(true);
	confirm.click();
	await expect(result).resolves.toEqual({ [choice.key]: false, search: true });
});
