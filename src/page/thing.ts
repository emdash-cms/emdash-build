import type { PageThing } from "../shared/page-picks.js";
import { type Named, boxOfNamed } from "./describe.js";
import { markOf } from "./parts.js";

/** Its opening tag without our marks. Long values are cut, so an address does not push the classes out. */
function openingTag(el: Element): string {
	const attributes = [...el.attributes]
		.filter(({ name }) => !name.startsWith("data-eb"))
		.map(({ name, value }) => ` ${name}="${value.slice(0, 80).replace(/"/g, "&quot;")}"`);
	return `<${el.localName}${attributes.join("")}>`.replace(/\s+/g, " ").slice(0, 300).trim();
}

/** What the builder keeps of something on the page. */
export function toThing(named: Named): PageThing {
	const { el, twins } = named;
	const box = boxOfNamed(named);
	const root = document.documentElement.getBoundingClientRect();
	return {
		name: named.name,
		kind: named.kind,
		html: openingTag(el),
		at: [(box.right - root.left) / root.width, box.top - root.top],
		...(twins.length > 1 ? { of: [twins.indexOf(el) + 1, twins.length] } : {}),
		text: named.text?.slice(0, 600).trim(),
		field: named.field,
		mark: markOf(el),
		item: named.inItem,
		section: named.inSection,
	};
}
