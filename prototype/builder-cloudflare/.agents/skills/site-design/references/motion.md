# Motion

Motion on a website is rare and purposeful. Most sites need a hero entrance at most, a press response on buttons, quiet hover colour changes, and an opening for the mobile menu. Writing no animation code at all is a valid result.

## Decide in this order

1. **Should it animate?** How often a visitor sees it decides.

   | How often                     | Examples                                       | Decision                              |
   | ----------------------------- | ---------------------------------------------- | ------------------------------------- |
   | Every keystroke or focus move | Keyboard navigation, skip links, focus changes | Never animate                         |
   | Tens of times a visit         | Link, card and nav hovers                      | Colour or opacity only, 150ms or less |
   | Occasionally                  | Mobile menu, dialog, accordion                 | A standard, short animation           |
   | Once a visit                  | Hero on load, a form's success state           | The only place for a crafted moment   |

2. **Name the purpose in one word:** feedback, orientation, state, continuity or explanation. If you can't name it, don't build it. Every animated change also leaves a static cue (colour, icon or label), so motion is never the only signal.
3. **Use the cheapest tool:**
   1. a CSS transition;
   2. `@starting-style` for elements that appear;
   3. CSS keyframes for a one-time sequence.

   Never add a library or a scroll-reveal script.

4. **Animate only `transform`, `translate`, `scale` and `opacity`.** `clip-path` is allowed for image wipes. Name the properties (`transition-[scale,opacity]`, `transition-colors`); never use `transition-all`, and never animate width, height, margin or top.
5. **Choose the curve:**
   - Entering or exiting: `var(--ease-out)`, which is `cubic-bezier(0.23, 1, 0.32, 1)`.
   - Moving on screen: `var(--ease-in-out)`, which is `cubic-bezier(0.77, 0, 0.175, 1)`.
   - Colour changes: `ease`.
   - **Never `ease-in`.** It starts slow at the exact moment the visitor is watching.
6. **Set the duration.**
   - Press feedback: 100–160ms.
   - Hover colour: 150ms or less.
   - Menus: 250ms to open, 150ms to close.
   - Dialogs and sheets: 350–450ms. A full-screen sheet can take 500ms with `cubic-bezier(0.32, 0.72, 0, 1)`.
   - Press and hover feedback stays under 300ms. Among things the visitor triggers, dialogs and sheets are the only longer motion; a once-a-visit hero entrance may run up to 600ms.
7. **Handle interruption.** Anything that toggles (hover, menu, accordion) uses transitions, which reverse smoothly mid-way. Keyframes are only for sequences that play once. Putting `animation:` on `:hover` or `.open` is a defect.
8. **Plan the exit.** Exits are shorter and smaller than entrances, leave toward where they came from, and move everything at once.
9. **Reduced motion and hover gating ship with the animation,** not later.

## Values

- **Scale.** Never animate from `scale(0)`; nothing in the real world appears from nothing.
  - Small popups start at 0.95–0.97.
  - Dialogs and large panels start at 0.98–0.99.
  - Buttons press to `scale: 0.97`. Use one value across the whole site.
- **Distance.**
  - Text swaps travel 4px.
  - Most elements travel 8–24px.
  - Never move large media more than a few pixels.
- **Stagger.**
  - Between groups in a hero: 60–80ms.
  - Gaps shrink rather than stay uniform.
  - A long list stops adding delay after the fifth item.
  - Never stagger nav links, and never reveal a container and stagger its children at once.
- **Blur.** Avoid animated blur on entrances and large media; it is expensive, especially in Safari.

## Never

- the same fade-up on every section, which is the clearest tell of a generated page, and scroll reveals of any kind;
- content hidden at rest: a base `opacity: 0` that only a script or animation removes;
- hover lift, scale or a growing drop shadow on cards. A whole-card link may darken its shadow ring (`shadow-raised-hover`) or change colour, over 150ms;
- endless loops: pulsing badges, glowing borders, drifting orbs, and Tailwind's `animate-pulse`, `animate-ping` or `animate-bounce`;
- count-up numbers, typing effects, marquees, parallax and cursor-following decoration;
- word-by-word animated headlines, which break when an editor changes the words;
- fading or delaying content to hide a layout jump, because a fade on content that moves is a slower jump;
- a hidden hero image. It delays the most important paint, so keep it still.

## A hero entrance

Most sites need no entrance. Add one only when the idea benefits from it, and tune the timings to this site rather than copying them.

Give every element a role before you animate anything:

- **Lead** (the headline): moves first and travels furthest.
- **Support** (the paragraph and the actions): smaller and shorter.
- **Static** (navigation, background, images): does not move.

Two leads is a hierarchy problem motion can't fix. Use at most three moving groups.

The hidden state lives only in the `from` keyframe, with `both`, so everything is visible if the animation never runs:

```astro
<div class="hero">
	<h1 data-enter>…</h1>
	<p data-enter style="--delay: 80ms; --rise: 8px; --dur: 500ms">…</p>
	<div data-enter style="--delay: 140ms; --rise: 6px; --dur: 500ms">…</div>
	<!-- Images and the nav stay static: no data-enter. -->
</div>

<style>
	[data-enter] {
		animation: hero-fade 300ms var(--ease-out) both;
	}
	@media (prefers-reduced-motion: no-preference) {
		[data-enter] {
			animation: hero-rise var(--dur, 600ms) var(--ease-out) var(--delay, 0ms) both;
		}
	}
	@keyframes hero-fade {
		from {
			opacity: 0;
		}
	}
	@keyframes hero-rise {
		from {
			opacity: 0;
			translate: 0 var(--rise, 12px);
		}
	}
</style>
```

Keep the whole sequence under about 700ms. Everything stays clickable the moment it appears.

## Press and hover

Add the press response inside `src/components/ui/Button.astro`, once, so every button gets it. Passing these classes in from a page doesn't work: the base classes' `transition-colors` wins. In the base class list, replace `transition-colors` with:

```text
transition-[scale,background-color] duration-150 ease-out not-disabled:active:scale-[0.97]
```

In the solid variant, replace `hover:opacity-90` with `hover:bg-brand-strong`, so hover darkens instead of fading.

Tailwind 4's `hover:` applies only on devices that hover. Give every hover state an `:active` partner for touch, and never put information only behind hover.

## Mobile menu

Show the links inline from `md` up. Below that, put the same links in the scaffold's `Dialog`, which already traps focus, closes on Escape and returns focus to the button.

```astro
<nav aria-label="Primary navigation" class="hidden md:block">…links…</nav>
<Button variant="ghost" class="md:hidden" data-dialog-trigger="site-menu">Menu</Button>
<Dialog id="site-menu" title="Menu">…the same links…</Dialog>
```

Restyle the `Dialog` with the site's tokens. It ships with both a border and a large shadow, so keep one of them.

The dialog opens in 250ms and closes in 150ms. Browsers without `@starting-style` simply show and hide it.

```css
[data-ui-dialog] {
	opacity: 0;
	transition-property: opacity, display, overlay;
	transition-duration: 150ms;
	transition-timing-function: var(--ease-out);
	transition-behavior: allow-discrete;
}
[data-ui-dialog][open] {
	opacity: 1;
	transition-duration: 250ms;
}
@starting-style {
	[data-ui-dialog][open] {
		opacity: 0;
	}
}
@media (prefers-reduced-motion: no-preference) {
	[data-ui-dialog] {
		translate: 0 8px;
		transition-property: opacity, translate, display, overlay;
	}
	[data-ui-dialog][open] {
		translate: 0 0;
	}
	@starting-style {
		[data-ui-dialog][open] {
			translate: 0 8px;
		}
	}
}
```

Inside a long menu, set `overscroll-behavior: contain` on the scrolling part.

## Page transitions

A cross-document view transition keeps pages free of scripts:

```css
@view-transition {
	navigation: auto;
}
::view-transition-old(root),
::view-transition-new(root) {
	animation-duration: 200ms;
}
```

The default root transition is an opacity crossfade, so it is safe under reduced motion. Use it on brochure sites, and leave it out on magazines, where readers move between pages constantly.

## Reduced motion

- **The scaffold already handles timing.** Its base styles shorten every transition and animation to almost nothing under reduced motion, so state changes still happen, instantly. Keep that rule.
- **Make movement opt-in** with `@media (prefers-reduced-motion: no-preference)` or Tailwind's `motion-safe:`. Then reduced-motion visitors never see slides, scales or parallax, even for an instant.
- **Never hide anything behind an animation.** Under reduced motion every hidden start state must still end visible.
- **Turn off decoration.** No autoplaying video or looping decoration. A muted looping video in the hero still needs a visible pause button once it runs longer than 5 seconds.
