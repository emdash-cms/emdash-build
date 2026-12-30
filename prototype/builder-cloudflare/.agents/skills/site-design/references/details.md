# Details

Small recipes that separate a finished site from a draft. Use the project's tokens in place of the example values.

## Page-wide settings

Put these once in `global.css` or the layout, never per component:

```css
html {
	scrollbar-gutter: stable; /* the page doesn't shift when a scrollbar appears */
	-webkit-text-size-adjust: 100%;
	scroll-padding-top: 5rem; /* the sticky header's height, so anchors and focus land below it */
}
body {
	-webkit-font-smoothing: antialiased;
	-moz-osx-font-smoothing: grayscale;
}
a,
button {
	touch-action: manipulation;
}
/* Only on controls that draw their own :active state, so the grey flash doesn't double it. */
.has-press {
	-webkit-tap-highlight-color: transparent;
}
```

The viewport meta stays `width=device-width, initial-scale=1`. Add `viewport-fit=cover` only if you also pad with `env(safe-area-inset-*, 0px)`. Add a `theme-color` meta that matches the header background, not the brand colour.

## Header

- The header's inner wrapper uses `page-inset`. The site name starts on the content's left edge, and the last link ends on its right edge.
- All header items share one vertical centre.
- Keep the height constant: no shrinking on scroll.
- A sticky header may use the one allowed translucent material:

  ```css
  background: color-mix(in oklab, var(--color-canvas) 80%, transparent);
  backdrop-filter: blur(16px) saturate(160%);
  ```

  Under `prefers-reduced-transparency: reduce`, make it solid.

- Mark the current page with `aria-current="page"` and a visible cue other than colour alone. If the current link turns bold, reserve its bold width so the nav doesn't shift:

  ```css
  .nav-link::after {
  	content: attr(data-text);
  	font-weight: 600;
  	visibility: hidden;
  	height: 0;
  	display: block;
  	overflow: hidden;
  }
  ```

## Buttons and links

- **Width.** Size buttons from their content with a `min-width`, never a fixed width. Labels never wrap (`whitespace-nowrap`).
- **Padding beside an icon.** A button with a trailing icon takes about 2px less padding on the icon side: `ps-4 pe-3.5`.
- **Changing labels.** When a label changes, as in "Send" to "Sending…", stack both in one grid cell and hide the inactive one with `visibility: hidden`, so the button keeps its width.
- **Link underlines.** Body links are underlined. Use `underline-offset-[0.2em]` and `decoration-from-font`, and change only the colour on hover.
- **One shape family.** All buttons share one shape family. The single primary button is filled with the accent; the others stay neutral.

## Surfaces

- **Concentric radius.** A padded parent's radius is the child's radius plus the padding: an 8px image inside a card with 8px of padding gives the card a 16px radius.
- **Hover on a whole-card link.** Darken the shadow ring (`hover:shadow-raised-hover`) or change a colour. Never lift or scale the card:

  ```css
  transition: box-shadow 150ms ease;
  ```

  Add `border: 1px solid transparent` under a shadow ring, so forced-colours mode still draws an edge.

- **Image outlines.** Content photographs get an inset outline: `outline: 1px solid oklch(0 0 0 / 0.1); outline-offset: -1px;`, or 10% white on dark grounds. Never use a tinted grey or the accent, which shows as a coloured fringe. Skip logos and transparent artwork.
- **Fades over photographs.** Use several eased colour stops, not a plain two-stop linear gradient, which shows a visible edge.

## Typography details

- **Characters.**
  - Curly quotes and apostrophes: “ ” ’.
  - The ellipsis character: …
  - En dashes in ranges: 9–5, Mon–Fri.
  - A non-breaking space between a number and its unit: `12&nbsp;km`.
- **Numbers.**
  - Use `tabular-nums` on prices, times, menus and tables.
  - Align number columns to the end and text columns to the start.
- **Wrapping.**
  - `text-balance` on headings and short descriptions.
  - `text-pretty` on paragraphs.
  - `overflow-wrap: anywhere` on URLs, emails and long words.
  - Never `break-all` on headings.
- **Case.** Use `uppercase` with `tracking-wider` (+0.05em) only on short labels of 14px or less, and only when the design calls for it.
- **Sizes in `rem`, letter-spacing in `em`, line height unitless.**

## Forms

- Every field uses the scaffold's `Field` and `Input` primitives, with a visible label. A placeholder is an example of the format (`name@example.com`), never the label.
- Inputs are at least 16px, or phones zoom the page.
- Set the right `type`, `autocomplete`, `inputmode` and `enterkeyhint`. Never block paste.
- Reserve a line under each field for its error. An error says how to fix it: "Enter an email like name@example.com", not "Invalid input".
- Keep the submit button enabled and validate on submit. Focus the first invalid field.

## Phones

- **Hero height.** Use `min-h-svh`, never `h-screen` or `100vh`, which hide content under the browser toolbar. Most heroes need less than a full screen: let the next section peek in.
- **Full-bleed sections.** Use `width: 100%`, never `100vw` or `w-screen`, which include the scrollbar and scroll sideways.
- **Tap targets.** At least 44×44px where possible. Add padding rather than enlarging the text.
- **No hover-only reveals.** Touch can't reach them.
- **Carousels.** Use native scroll snap (`snap-x snap-mandatory` on the track, `snap-start` on items) with a fixed `aspect-ratio`, and let the next item peek in 16–32px.

## Layout shift

- **Images and media.** Every image, video and embed has known dimensions or sits in an `aspect-ratio` frame.
- **Things that load late.** A widget that loads late gets a `min-height`.
- **Banners.** Cookie and announcement banners render from first paint or are fixed to the bottom.
- **Fonts.** Preload the face the first screen uses (`references/tokens.md`, step 4).
- **Hover and selected states.** Never change border width or font weight in a way that moves neighbours. Keep a transparent border in every state and colour it when active.

## Worst-case content

Before finishing, imagine each list and detail page with these values arriving from the CMS, and make sure nothing breaks:

- a long name: `Aleksandra Wiśniewska-Kowalczyk`, `Christopher Alexander Montgomery III`;
- a long unbreakable word: `Benachrichtigungseinstellungen`;
- tall diacritics: `Đặng Thị Ngọc Hân`, and CJK: `王秀英`;
- a title three times longer than the sample, and a title of one word;
- a French or German translation about 30% longer than the English;
- a long URL or email address;
- twelve tags, or one tag of 45 characters;
- a large price, such as `$12,345,678.90`;
- an event late in the evening in another timezone, which can fall on another day;
- an empty optional field, a missing image, and `&` or `<` in a title, which must render as text.

For collections, check 0, 1, 2 and many items, one item much taller than the others, and exactly one page plus one item.

**Fixes:**

- `min-w-0` on flex and grid text columns, or `minmax(0, 1fr)` tracks;
- `shrink-0` on images, icons and trailing actions;
- `line-clamp-3` on card excerpts;
- `items-start` once text can wrap;
- leave out the whole line, separators included, when a field is empty.

Format numbers and dates with `Intl.NumberFormat` and `Intl.DateTimeFormat`, using the site's timezone setting. Use `Intl.PluralRules`, never `n === 1 ? "" : "s"`. Use `set:html` only on trusted, sanitised content.
