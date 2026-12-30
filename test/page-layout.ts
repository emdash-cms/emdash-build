import { onTestFinished } from "vitest";

/**
 * jsdom has no layout. This one reads it from the markup: `data-box="left top width height"` in page
 * pixels. An element without one covers its children, or fills its parent when it has none.
 */
export function layOut(html: string): void {
	document.body.innerHTML = html;
	const undo: (() => void)[] = [];
	onTestFinished(() => {
		for (const put of undo.reverse()) put();
		document.body.innerHTML = "";
	});
	const stub = (target: object, methods: Record<string, unknown>) => {
		for (const [key, value] of Object.entries(methods)) {
			const before = Object.getOwnPropertyDescriptor(target, key);
			undo.push(() =>
				before ? Object.defineProperty(target, key, before) : Reflect.deleteProperty(target, key),
			);
			Object.defineProperty(target, key, { configurable: true, writable: true, value });
		}
	};
	stub(Element.prototype, {
		getBoundingClientRect(this: Element) {
			return boxOf(this);
		},
		getClientRects(this: Element) {
			return !this.isConnected || this.closest("[hidden]") ? [] : [boxOf(this)];
		},
	});
	stub(Range.prototype, {
		getBoundingClientRect(this: Range) {
			return boxOf(around(this));
		},
		getClientRects(this: Range) {
			return [boxOf(around(this))];
		},
	});
	stub(document, {
		elementsFromPoint: (x: number, y: number) =>
			[...document.querySelectorAll("*")]
				.filter((el) => {
					const box = boxOf(el);
					return x >= box.left && x < box.right && y >= box.top && y < box.bottom;
				})
				.reverse(),
	});
	stub(globalThis, { CSS: { escape: (value: string) => value.replace(/["\\]/g, "\\$&") } });
}

const around = (range: Range) => {
	const node = range.startContainer;
	return node instanceof Element ? node : node.parentElement!;
};

/** As wide as the pages the tests draw, and higher. */
const PAGE = { width: 1000, height: 1300 };

function boxOf(el: Element): DOMRect {
	if (el === document.documentElement || el.parentElement === document.documentElement)
		return new DOMRect(-window.scrollX, -window.scrollY, PAGE.width, PAGE.height);
	const own = el.getAttribute("data-box");
	if (own) {
		const [left, top, width, height] = own.split(" ").map(Number) as [
			number,
			number,
			number,
			number,
		];
		return new DOMRect(left, top - window.scrollY, width, height);
	}
	const boxes = [...el.querySelectorAll("[data-box]")].map(boxOf);
	if (!boxes.length) {
		const holder = el.parentElement?.closest("[data-box]");
		return holder ? boxOf(holder) : new DOMRect(0, 0, 0, 0);
	}
	const left = Math.min(...boxes.map((box) => box.left));
	const top = Math.min(...boxes.map((box) => box.top));
	const right = Math.max(...boxes.map((box) => box.right));
	const bottom = Math.max(...boxes.map((box) => box.bottom));
	return new DOMRect(left, top, right - left, bottom - top);
}

/** A small site with one of most things: a menu, a headline, a photo, a list from a loop, a form. */
export const BAKERY = `
<header data-box="0 0 1000 60">
	<a id="home" href="/" data-box="20 10 120 40">Crumb &amp; Crust</a>
	<nav><ul>
		<li><a id="menu-link" href="/#menu" data-box="700 20 80 20">Today’s menu</a></li>
		<li><a href="/#visit" data-box="800 20 80 20">Visit us</a></li>
	</ul></nav>
</header>
<main data-box="0 60 1000 1140">
	<section id="hero" data-box="0 60 1000 300">
		<h1 data-box="40 90 400 60">Good <em id="em">bread</em></h1>
		<p id="intro" data-box="40 170 400 40">Sourdough, something sweet, and a warm welcome in the heart of Bristol.</p>
		<button id="go" data-box="40 230 120 40" disabled>See the menu →</button>
		<img id="hero-photo" alt="A photo of a crusty loaf." data-box="600 90 300 200">
	</section>
	<section id="menu" data-box="0 360 1000 440">
		<h2 id="menu-title" data-box="40 380 300 40">Today’s menu</h2>
		<ul data-box="40 440 900 320">
			<li data-eb="src/pages/index.astro:9:3" data-box="40 440 900 80"><strong style="display:block" data-eb="src/pages/index.astro:9:9" data-eb-f="title" data-box="40 450 200 20">Rye loaf</strong><span style="display:block" data-eb="src/pages/index.astro:9:40" data-eb-f="price" data-box="860 450 60 20">£5.00</span></li>
			<li data-eb="src/pages/index.astro:9:3" data-box="40 520 900 80"><strong style="display:block" id="bun" data-eb="src/pages/index.astro:9:9" data-eb-f="title" data-box="40 530 200 20">Cardamom bun</strong><span style="display:block" id="bun-price" class="price" data-eb="src/pages/index.astro:9:40" data-eb-f="price" data-box="860 530 60 20">£3.50</span></li>
			<li data-eb="src/pages/index.astro:9:3" data-box="40 600 900 80"><strong style="display:block" data-eb="src/pages/index.astro:9:9" data-eb-f="title" data-box="40 610 200 20">Fruit tart</strong><span style="display:block" data-eb="src/pages/index.astro:9:40" data-eb-f="price" data-box="860 610 60 20">£4.00</span></li>
		</ul>
	</section>
	<section id="visit" data-box="0 800 1000 400">
		<h2 data-box="40 820 300 40">Visit us</h2>
		<label id="email-label" for="email" data-box="40 880 100 20">Your email</label>
		<input id="email" type="email" data-box="40 910 260 40">
		<p id="visit-text" data-box="40 980 400 20">Come <a id="map" href="https://maps.test" data-box="90 980 60 20">by bike</a> if you can.</p>
	</section>
</main>
<footer data-box="0 1200 1000 100"><p id="copyright" data-box="40 1230 200 20">© 2026 Crumb &amp; Crust</p></footer>`;
