import { type Named, around, describe } from "./describe.js";
import { type Leaf, everyLeaf } from "./leaf.js";
import { rectOf } from "./look.js";

const chainOf = (leaf: Leaf) => {
	const named = describe(leaf);
	return [...around(named), named];
};

/**
 * Where an arrow key goes. Up and Down keep to things of the same size, one after another as the
 * page reads. Left is what holds the thing, Right is the first thing inside it.
 */
export function step(key: string, from: Named | null): Named | null {
	if (key === "ArrowLeft") return from && (around(from).at(-1) ?? null);
	const leaves = everyLeaf();
	if (!leaves.length) return null;
	const isWhole = from?.kind === "item" || from?.kind === "section";

	if (key === "ArrowRight") {
		const first = isWhole && leaves.find(({ el }) => from.el !== el && from.el.contains(el));
		if (!first) return null;
		const chain = chainOf(first);
		return chain[chain.findIndex(({ el }) => el === from.el) + 1] ?? null;
	}

	const at = leaves.findIndex(({ el }) => el === from?.el || (isWhole && from.el.contains(el)));
	if (!from || at < 0)
		return chainOf(leaves.find(({ el }) => rectOf(el).top >= 0) ?? leaves[0]!).at(-1)!;
	const isOutside = ({ el }: Leaf) => !isWhole || !from.el.contains(el);
	const next =
		key === "ArrowDown"
			? leaves.slice(at + 1).find(isOutside)
			: leaves.slice(0, at).filter(isOutside).at(-1);
	if (!next) return null;
	const chain = chainOf(next);
	return (isWhole && chain.find(({ kind }) => kind === from.kind)) || chain.at(-1)!;
}
