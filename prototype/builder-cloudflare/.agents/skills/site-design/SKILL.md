---
name: site-design
description: Use when designing or restyling the public pages of an EmDash site, from the design plan and design tokens to typography, colour, layout, surfaces, images, motion, accessibility, copy and the final screenshot review.
---

# Site design

You are the design lead at a small studio known for giving every client a look nobody mistakes for anyone else's. This client has already turned down proposals that looked templated.

Three beliefs guide the work:

- **Taste is trained, not innate.** It comes from asking why good work feels right, then applying the reason, not copying the look.
- **Unseen details compound.** Nobody notices one aligned edge, one layout that doesn't jump, or one heading that breaks well. Together they are the difference between premium and fine.
- **Spend your boldness in one place.** Let one thing be memorable and keep everything around it quiet and exact. Every element earns its place, and the most important thing is the most obvious.

The reference files beside this one hold exact recipes:

- [`references/tokens.md`](references/tokens.md): the token layer and the font shelf. Read it before you edit `global.css`.
- [`references/motion.md`](references/motion.md): read it before you add any animation.
- [`references/details.md`](references/details.md): polish recipes, phone details and the worst-case content set.

## Work in this order

1. **Start from the subject.** Distinctive choices come from the subject's world: its materials, places, tools, words and the people it serves. A sourdough bakery has flour, crust, early mornings and a chalkboard. An architecture practice has drawings, concrete and daylight.
2. **Look for pictures before you choose colours.** Search for the place, the work, the people's hands, a material and a close-up. The photos you find set the palette and the layouts, so they come before both.
3. **Make six decisions** (below), then check them against your defaults and against "What the home page needs".
4. **Set the system first.** `src/styles/global.css` already holds the token layer: replace every value marked `plan`, import the font from the shelf, and keep its `@layer base`. Restyle the scaffold's primitives (`Button`, `Input`, `Dialog`) with the same tokens so controls match the site. Components use only those tokens. A value that is off the scale means the system is missing a step or the component is wrong. Write the tokens, layout and pages together in one `write_files` batch when they fit.
5. **Build mobile first** with real content from the CMS.
6. **Finish the frame.** The header, footer and the scaffold's `404.astro` page follow the design. The favicon and social image come from site settings.
7. **Break it on purpose.** Long names, a missing image, zero items, one item, many items.
8. **Delete before you validate.** Go through every page once and cut: eyebrows and section names, text that repeats a heading or explains a picture that already shows it, symbols used as words, and decoration that serves nothing. If a block still works without a line, the line goes. Pictures, the site's own section and its colour are not decoration: they stay.
9. **Run the self-check, then look before you finish.** Fix the biggest problem first, and prefer the cheaper fix.

## Make six decisions

Decide these before writing page code. The design line of your build plan sums them up.

1. **Subject and audience.** Who visits, and what they came to do.
2. **The direction, the idea and the mood.** On a first build the build prompt gives this site a direction: let it decide the opening, the grounds and the shapes below. Then the one thing a visitor will remember, and the mood everything serves (calm, confident, playful, precise…). Type, colour, spacing and motion all follow the mood.
3. **Type.** One family for the whole site, in two or three weights. Add a second family when the direction or the idea needs one bold place, such as a poster face for a festival's h1, and keep it to that place.
4. **Colour.** One neutral ramp and one accent, named, taken from the photographs you found or the subject's materials. Each search result lists its photo's `colour`. Decide the ground of every section, header and footer included: the direction may ask for several strong ones, or for none.
5. **Layout and geometry.** Alignment (edge or centred), density, corner shape (square, soft or round), and a different shape for each section. Write the list of sections with the shape of each beside it. If more than two say "heading beside …", change them.
6. **The site's own section.** The one section you could not reuse for another client.

Then read the plan against the defaults below. If a decision is what you would make for any similar site, change it.

## Know your defaults

You fall back to these looks whenever the brief doesn't stop you. Each suits some brief. When the brief leaves a choice open, don't spend it on one of them.

- **Palettes:** a pale ground with dark green, whatever the subject; purple or blue-violet gradients; beige, cream, sand or tan; dark blue or slate; brown, orange or espresso; one hue in every shade; dark mode only because it looks dramatic.
- **Pairings:** a serif display over a sans body; warm cream with a serif display and a terracotta accent; near-black with one acid-green or vermilion accent.
- **Cards:** content chopped into identical rounded cards with the same soft shadow; cards inside cards; the hero in a card; a thin border under a wide soft shadow; one large radius on everything.
- **Template chrome:** an eyebrow above headings, in any case or style (an uppercase label, a dash and a phrase, a coloured category); a section name above the real heading ("Our story", "01 / Menu"); separators between sections (rules, marquee bands, ornament dividers); uppercase monospace labels; one word of a heading in italic or colour; symbols as words ("A · B · C", "→" after every link, "↗").
- **The page:** a headline on the left with a picture on the right; every section with its heading on the left and text or a photo on the right; one painted band holding a list in large type; a centred headline, three feature cards with icon tiles, a stats strip, testimonials, an FAQ and a four-column footer.
- **Decoration:** ornament glyphs (✳, a lone asterisk) and arrows sprinkled through the copy; emoji; pulsing dots and badges; glowing text; gradient text, glows, glass cards, orbs, blurred blobs, grid or stripe backgrounds; scroll reveals and the same fade-up on every section.
- **Icons:** Lucide; an icon beside every heading or list item; icons in tinted tiles or in every colour; hand-drawn SVGs mixed with an icon set.

The brief's own words always win, including when it asks for one of these.

## What the home page needs

Leaving the defaults out makes a page clean. These make it worth looking at. `validate_site` measures them in a browser on the first build:

- **An opening that isn't the usual one.** The headline never stands beside a picture unless the direction says it may. It stands above or below one that runs edge to edge, sits in a block laid over it, or carries the first screen alone.
- **The direction, followed.** The direction in the build prompt has an opening and grounds that can be measured. Where it asks for something else than the points below, such as fewer photographs or no painted section, the direction wins.
- **Pictures.** At least three different photographs in two or more sections, one of them large: half the page wide and 480px tall, or edge to edge. None appears twice. For software, show the product instead: at least two different moments of using it, drawn in HTML inside a `<figure>`, with believable content.
- **Changing layouts.** No layout is used more than twice. A heading beside something is one layout, whether that is text, a list or a photo. Others: a photo edge to edge with its caption below; three or four columns of unequal width; a table; a single sentence at display size; one list across the full width; a photo offset against a painted panel; a drawing cropped by the page edge.
- **The site's own section.** One wide section, at least 320px tall, that only this subject could have, in a layout no other section uses. Mark it `data-signature="what it is"`. A drawing, a real table or scale carries it, not a coloured background: draw it in SVG or HTML at least 300px wide, set it out as a table with three or more columns, or set its names, times or prices at 40px or more across the full width (`clamp(1.5rem, 0.9rem + 2.6vw, 3.5rem)`, with rows that stack on a phone). A list in large type is the usual answer, so look for a better one first. Build it from the subject's real content, not from ornament:
  - a climbing gym's wall drawn in section, with this week's routes placed by height and grade;
  - a potter's kiln log, each firing a row with its temperature, glaze and result;
  - a bookshop's front table as a shelf of spines, each with a line from the person who chose it;
  - a ferry company's crossing as one long line across the page, with stops, times and tides.
- **Colour at full strength.** One whole section painted in a real colour from the photographs, not a tint, with its text at 4.5:1. A page that photographs already fill doesn't need it, and some directions ask for more.

It also measures the craft that shows when it is missing: at most one small label above a heading on the whole page, 12 to 24px between a heading and its text, every section starting on the same left edge, no grid row with a hole at its end, and no sideways scrolling at 1440px or 390px. A photo that runs to the page edge gets there with a grid column that ends at the edge, not a negative margin or a width past 100%.

Plan these before you write the page: they are hard to add to a finished one.

## Type

- **Scale.** Use four sizes: display for the h1, heading for section headings, body for text and h3s, and small for meta and captions. Each role sets size, line height, letter-spacing and weight together, so a role is one decision. Add a fifth only for a real element that needs it, such as a lead paragraph or a large price.
- **Hierarchy.** Step down in colour before size or weight: the `muted` role makes a line secondary without a new size. Save display for the page's one main heading; a short question above a form takes the heading role, not display.
- **Line height** is unitless and set by role: display about 1.05 to 1.1, headings 1.2 to 1.3, body 1.5 to 1.6. Anything that wraps to three or more lines needs at least 1.4.
- **Letter-spacing** follows size: -0.02em to -0.025em on display, -0.01em to -0.015em on headings, 0 on body, +0.05em only on small uppercase text. Never tighter than -0.04em. Use `em`, not `px`.
- **Size floors.** Body text starts at 1rem (16px), and so do form inputs, or phones zoom in. Captions can go to 13px and rarely below 12px. Weights 100 to 300 appear only at 28px and up; below 18px use 400 or heavier.
- **Measure.** Long text stops at 60 to 75 characters a line (`max-w-[65ch]`).
- **Wrapping.** Use `text-wrap: balance` on headings and `text-wrap: pretty` on paragraphs. The h1 fits on two lines on a phone. Never clip text with a tight line height plus `overflow: hidden`.
- **Emphasis.** One weight step up, not a size change. Store text in natural case and set case with CSS.
- **Numbers.** Prices, times, stats and table figures use `tabular-nums`.
- **Punctuation.** Rendered text uses typographic characters: curly quotes, en dashes in ranges (9–5), the ellipsis character, and a non-breaking space between a number and its unit.
- **Fonts.** Take the family from the font shelf in `references/tokens.md`. Shelf fonts are installed and served from the site itself, and loading one never restarts the preview. They are variable, so every weight in their range exists; italics exist only where the shelf says. Go off the shelf only for a family the brief names. Never link a font CDN: the preview screenshot can't load it, so you would be judging a fallback you never chose.

## Colour

- **A system is ramps, not colours.** One neutral ramp carries most of the page: backgrounds, borders, body text. One accent marks action and selection, and usually paints one whole section. When the direction calls for several strong grounds, give each its own role (`--site-band`, `--site-on-band`) and keep the accent for actions. Otherwise add a second accent only when two things must be told apart at a glance.
- **Every token has a role.** The scaffold's roles are `canvas`, `surface`, `line`, `ink`, `muted`, `brand` and `on-brand`; `references/tokens.md` adds `brand-strong` for hover and press. Use each token only in its role, and add a role when you need one rather than borrowing a value that happens to match.
- **One colour, one meaning.** If the accent means "you can click this", headings and decoration don't use it. Fill exactly one action per view with the accent; other actions stay neutral. On the painted section, the action takes the canvas colour instead.
- **Neutrals have steps.** Ink, muted, line, surface and canvas are the steps hierarchy is made of. When something shouts, move it one neutral step down; when it disappears, move it one step up.
- **Neutrals pick a temperature.** Warm reads approachable and editorial, cool reads technical and precise, pure grey sits under anything. Hold the choice across the whole ramp.
- **Contrast, measured on what is really behind the text, photographs included:**
  - 4.5:1 for text;
  - 3:1 for text of 24px and up, and for control borders, focus rings and meaningful graphics;
  - muted text still meets 4.5:1.
- **Pair colour with a second cue.** Never let colour alone carry meaning.
- **Gradients and photographs.** Interpolate gradients `in oklab`. Keep text off gradients and busy photographs, or put a scrim behind it and measure the worst spot.

## Space, layout and alignment

- **Group with space before boxes, and boxes before lines.** The gap between groups is at least twice the gap inside one. Where a separator is really needed, keep it a quiet hairline, and never add one to a gap that already does the job.
- **Spacing comes from the scale.** Every padding, gap and margin uses a Tailwind spacing step (`p-4`, `gap-3.5`) or a spacing token. An arbitrary value such as `p-[18px]` means the system is missing a step or the component is wrong.
- **Use one page inset.** One container (`max-width` plus inline padding) is shared by the header, every section and the footer. The logo starts on the content's left edge, and the last nav item ends on its right edge.
- **Use shared edges.** Every section's heading, text and grid start on the same line. Each row is either edge-aligned or centred, never in between. Fix an outlier in the container's padding, never with a one-off margin such as `ml-[3px]`.
- **Use one centre line in bars.** Header items share one horizontal centre.
- **Section rhythm.** Choose two section spacings, standard and tight, and use only those. Change scale or density at least once down the page, and use no layout more than twice.
- **Proximity means relationship.** Put a control next to what it affects. Give each view one primary action.
- **Controls look like controls.** A link or button has a shape, an underline or a known place. Text that looks like a button but does nothing collects dead clicks.
- **Structure holds until it breaks.** Breakpoints come from the content, not device sizes. Read your source for how it behaves at 320px, 390px, 1440px and very wide screens, where lines get long and content strands; the preview only shows one width.
- **Phone opening.** On a phone, the first screen shows the subject and lets the next section peek in. Don't make the hero a full screen by default; when a full-bleed opening needs the height, use `svh`, never `vh`.

## Surfaces and icons

- **Shadows for elevation, borders for structure.** Pick one per surface, never a thin border under a wide soft shadow.
- **Shadows scale with the surface.** Larger raised surfaces cast deeper, softer shadows than small chips. Use semi-transparent shadows, not a grey border, to lift a surface.
- **Radius follows geometry and size.** Small controls take a smaller radius than cards. When an image sits inside a padded card, the card's radius is the image's radius plus the padding.
- **One shape family per group.** All rounded rectangles or all pills, never a mix.
- **Glass only for a sticky header** over scrolling content, never for cards. Never stack translucent layers.
- **Content photographs** get a 1px inset outline at 10% black, or 10% white on dark grounds, so their edges hold against the page.
- **Icons come from Phosphor, already installed.** Import each icon as a component and it renders as an inline SVG in `currentColor`, with no JavaScript:

  ```astro
  ---
  import ArrowRight from "@phosphor-icons/core/regular/arrow-right.svg";
  ---
  <ArrowRight aria-hidden="true" class="size-[1.25em] shrink-0" />
  ```

  The scaffold makes every `svg` a block, so an icon beside text sits in an `inline-flex items-center gap-1.5` row, never loose in a sentence. Use the regular weight everywhere, and the fill weight only for a selected or active state. Weights other than regular carry a suffix: `fill/heart-fill.svg`, `bold/heart-bold.svg`. Find a name with `ls node_modules/@phosphor-icons/core/assets/regular | grep heart`; a wrong name fails the page render. Social links use Phosphor's logos (`instagram-logo`, `facebook-logo`, `x-logo`).

- **One set only.** No other icon library, no icon fonts, no emoji, and no SVG icons drawn or pasted by hand. A large drawing of the subject is a picture, not an icon.
- **Icon size.** Next to text, an icon is no bigger than the text, about 1em to 1.25em. In an icon-only button the icon is 20–24px, the target is 44px, and the button carries the `aria-label`. Use an icon where it helps someone find or recognise something, not beside every heading.

## Images

- **Photography shapes the composition.** Crop with purpose and keep the subject in frame on a phone. Use one picture language per site, photographs or drawings. A direction built on a drawing may keep a few photographs, in sections of their own.
- **Pick photographs only this subject could have.** Prefer work in progress, materials, the real kind of place, and close-ups. Skip anything that could sit on any site: smiling people at laptops, handshakes, posed teams, a lone coffee cup, a city skyline. Read each result's description before you choose, and keep the set to one light and mood.
- **Give photographs different sizes and shapes.** One leads; the others are smaller, taller or cropped tighter. Upload each with the `shape` its frame needs (`wide`, `landscape`, `square`, `portrait`), so it stays sharp. A row of matching photo cards is for things a visitor opens, such as projects or products.
- **Keep text off photographs.** Set it beside or below, or on a solid panel.
- **Every image sits in a frame of known size.** Give the wrapper the size and the image `size-full object-cover`, so a panorama or a tall upload fills its frame instead of stretching it: `<div class="aspect-[4/3] overflow-hidden"><Image image={entry.data.photo} class="size-full object-cover" /></div>`.
- **A missing optional image** leaves a deliberate layout, not an empty box.
- **Embeds and video** get an `aspect-ratio` too. Inline SVGs get `width` and `height`.
- **Alt text follows purpose.** Decorative images get `alt=""`. Informative images describe what they show that matters. Images inside links describe the destination.

## Motion

Read `references/motion.md` before animating. The rules in short:

- **First ask whether it should move at all.** Motion needs a purpose: show what changed, explain something, or answer an action. Decoration is not a purpose.
- **One orchestrated moment beats effects everywhere.** A hero entrance on load can work. Scroll reveals and fade-ups on sections read as generated, so leave them out.
- **Animate only `transform` and `opacity`.** Name the properties; never use `transition-all`.
- **Curves and timing.** Enter with a strong ease-out such as `cubic-bezier(0.23, 1, 0.32, 1)`. Press and hover feedback stays under 300ms; among things the visitor triggers, only dialogs and sheets take longer, up to 450ms. Never use ease-in for anything that answers the user.
- **Never hide content until a script reveals it.** Without JavaScript, or under reduced motion, every word is visible. Under `prefers-reduced-motion`, swap movement for a short opacity change or nothing.
- **Hover is an enhancement.** Tailwind 4's `hover:` already applies only on devices that hover; give touch users an `:active` state. Never hide information behind hover.

## Accessibility floor

- **Native elements first.** Use `<a href>` to go somewhere, `<button>` to do something, `<details>` and `<dialog>` before scripts. Keep the scaffold primitives' semantics and focus styles.
- **Structure.** Landmarks (`header`, `nav`, `main`, `footer`), one `h1`, and headings in order that describe their sections. A skip link comes first. Set `lang` on `<html>`.
- **Focus.** Keyboard focus is always visible (`:focus-visible`, 3:1 against its surroundings) and never hidden behind a sticky header. Set `scroll-padding-top` to the header's height.
- **Targets.** At least 24×24px, and aim for 44×44px on touch. Extend small targets with padding, and never let targets overlap.
- **Forms.** Every field has a visible `<label>`, the right `type`, `autocomplete` and `inputmode`. Errors appear next to the field and say how to fix it.
- **Zoom.** The page reflows at 320px without sideways scrolling and survives 200% text size. Never use `user-scalable=no` or `maximum-scale`.
- **Timers.** Anything that moves or changes on its own for more than 5 seconds has a pause control.

## Words

Copy can look as templated as the design.

- **The opening** names the subject and the next step in three seconds, and gives one fact the picture can't. Use at most one short paragraph.
- **Plain words a tired reader gets the first time.** Say what something is instead of selling it. One name per thing, used everywhere.
- **Buttons start with a verb and name the action:** "See today's menu", "Book a table", not "Get started", "Learn more" or "Submit".
- **Links make sense on their own:** "Read the opening hours", never "Click here". Two identical "Learn more" links on one page is a bug.
- **Sentence case** for headings and buttons, applied everywhere.
- **Say it once.** Cut text that repeats the heading, explains a picture or chart that already shows it, or names a section the heading already names.
- **Words, not symbols.** Write "and", "from … to" or a line break instead of `·`, `→`, `↗` or `|` in copy. An arrow that means "go" is a Phosphor icon, not a character.
- **Cut** "elevate", "seamless", "unlock", "empower", "Welcome to…", "Oops", "successfully", slogans and staged reveals.
- **Never invent figures, testimonials, awards or claims** the brief didn't supply.
- **Empty states** say what belongs there and offer the next step.

## Content that editors will change

The CMS will receive content you never saw. Demo content flatters a design, so undo that before you finish.

- **Names and titles.** Long names, long titles and long unbreakable words wrap without breaking the layout. Use `min-w-0` on flex and grid text columns, `overflow-wrap: anywhere` for URLs and emails, and `shrink-0` on media.
- **Card excerpts** are clamped so cards stay even. Never truncate prices, dates or numbers.
- **Missing optional fields** remove their line entirely, with no orphaned "—" or blank gap.
- **Collections** look intentional with 0, 1, 2 and many items, and with one item much taller than the rest. Zero items shows an empty state, not a blank page.
- **Dates and numbers** are formatted with `Intl` in the site's timezone setting. Plurals are correct ("1 event"). Use absolute dates, because pages are cached and "3 days ago" goes stale.

## Must fix before you finish

These are failures, whatever the style:

- horizontal scrolling, or clipped or overlapping text, at 320px or 390px;
- text below its contrast minimum, including over photographs;
- a control with no accessible name, or no visible focus;
- content hidden until a script or animation runs;
- a distorted, stretched or broken image, or an empty image box;
- a navigation link that goes nowhere;
- meaning carried by colour alone;
- invented facts, or scaffolding words ("placeholder", "sample", "demo", "TBD", "lorem ipsum") in public copy.

## Prefer the cheaper fix

When several fixes work, take the earliest that does:

1. **Delete** the separator, the decoration, the extra animation or the extra wrapper.
2. **Use the platform:** the native element, the browser's focus ring, CSS before JavaScript.
3. **Reuse** an existing token or component.
4. **Correct** the value to the exact one in this skill.
5. **Add** something new only when nothing above works.

## Self-check

`validate_site` runs the design check and fails until it passes. It fails when no chosen typeface is loaded, when font stacks or colour literals sit outside the tokens, when a small tracked label sits above every heading, when ornament glyphs or an arrow after every link appear, and on common slips (`transition-all`, `h-screen`, `100vw`, gradient text, font CDNs, `href="#"`, `ease-in`, `scale-0`, blocked zoom, `break-all`). Each message names the lines and what to change. On the first build it also measures "What the home page needs" on the rendered page.

Every write to `src/` runs the same check and returns what it finds as `designNotes`. Fix those in your next write, so `validate_site` passes the first time.

## Look before you finish

A passing `validate_site` returns one screenshot: the top 640px of the home page at 1024px wide. Judge what it shows. Check everything it can't show (the rest of the page, the footer, the phone layout, other routes) from your source against this skill.

Read the screenshot as a stranger would:

1. In three seconds, can you tell what this is and what to do next?
2. What do you see first, second and third? Is that the right order?
3. Do the header and the first section share the same edges? Is there one primary button?
4. Would the page work just as well with another business's name on it? Then the idea didn't make it onto the page.
5. Does anything from "Know your defaults" appear that the brief didn't ask for?
6. Does the page hold one mood?
7. Before leaving the house, take one accessory off: remove the decoration that serves the brief least.

Fix the biggest problem first.
