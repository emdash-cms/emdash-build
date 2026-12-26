# Tokens and fonts

Set the whole system before writing components. Components then use only these tokens.

## The token layer

`src/styles/global.css` holds the token layer: two `@theme` blocks for type, radius, shadow and motion, the colour roles in `:root`, and the `page-inset` utility. Every value marked `plan` comes from your six decisions. Replace those values and keep the structure. The blank scaffold's greys are a placeholder: a site that keeps them has skipped its colour decision.

**Edit or rewrite `global.css` with its structure intact.** Keep its `@layer base` block, which holds the focus ring, body colours and reduced-motion handling. Keep the colour role names, because `RichText` and the primitives read them.

Use the tokens like this:

- `text-display font-display` on the h1;
- `text-heading` on section headings;
- `text-body` on running text, and `text-body font-semibold` on h3s;
- `text-small text-muted` on meta and captions;
- `rounded-card shadow-raised` on a raised card;
- `page-inset` on the inner wrapper of the header, every section and the footer;
- `py-(--section-space)` on sections, and `py-(--section-space-tight)` where sections belong together.

**Rules for the values**

- **Contrast.** Measure every text pair after choosing colours:
  - `ink` and `muted` on `canvas` and `surface`;
  - `on-brand` on `brand`.

  Text needs 4.5:1; text of 24px and up needs 3:1. White text on a mid-tone accent often fails, so darken the accent rather than lighten the text.

- **Neutrals.** Hold the neutral ramp's hue and temperature across all its steps.
- **The accent.** Take it from a photograph, a material, a sign or a uniform of the subject, not from a preset.
- **Dark grounds.** A dark site redefines the `--site-*` values. Shadows mostly disappear on dark grounds, so keep one faint white ring (`0 0 0 1px oklch(1 0 0 / 0.08)`) instead.
- **Shadows and borders.** A shadowed surface has no visible border. A `1px solid transparent` border under the shadow is fine; it keeps an edge in forced-colours mode.
- **Spacing.** Every padding, gap and margin uses a Tailwind spacing step or a spacing token above; no arbitrary values such as `p-[18px]`. The gap between groups is at least twice the gap inside one.
- **Names say where a value is used.** Add a token by its role: `--site-brand-strong` is the accent's hover and press, `--shadow-raised-hover` is a card's hover ring. Never use vague or poetic names such as `quiet`, `whisper` or `soft-2`.

## Fonts

The scaffold has a shelf of variable fonts installed. Loading one is a stylesheet change: the preview hot-reloads instead of restarting, and the files come from the site itself, so the preview screenshot shows them.

1. **Pick one family** from the shelf below by the subject's character.
2. **Import it in `src/styles/global.css`,** directly under `@import "tailwindcss";`:

   ```css
   @import "@fontsource-variable/literata";
   ```

   Add `@import "@fontsource-variable/literata/wght-italic.css";` only when the site sets text in italic and the family has italics.

3. **Name it in both font tokens** in `@theme inline`. The family name is the shelf name followed by ` Variable`:

   ```css
   --font-sans: "Literata Variable", serif;
   --font-display: "Literata Variable", serif;
   ```

   Only when the plan gives the h1 a second family, import that family too and name it in `--font-display`.

4. **Preload the first screen's face** in the head of `src/layouts/SiteLayout.astro`, so the text doesn't jump when the font arrives:

   ```astro
   ---
   import bodyFont from "@fontsource-variable/literata/files/literata-latin-wght-normal.woff2?url";
   ---
   <link rel="preload" href={bodyFont} as="font" type="font/woff2" crossorigin />
   ```

Shelf faces are variable, so any weight in their range works, including in-between weights such as 450 or 560.

**The shelf**, by id. Pick the one that fits the subject, which is rarely the first in a group.

- Serif:
  - `bodoni-moda`: high-contrast didone for fashion and editorial display; weak below 18px.
  - `crimson-pro`: bookish old-style serif for literary and long reading.
  - `eb-garamond`: classic Garamond; historic, literary, formal.
  - `literata`: sturdy serif made for long reading on screens.
  - `newsreader`: editorial news serif with optical sizes.
  - `source-serif-4`: clear transitional serif; civic and institutional.
- Sans:
  - `albert-sans`: Scandinavian geometric grotesk; friendly and clean.
  - `archivo`: grotesk with a width axis from condensed to expanded; posters, sport, data.
  - `atkinson-hyperlegible-next`: built for low-vision readers; public services and health.
  - `dm-sans`: low-contrast geometric; neutral product and studio sites.
  - `hanken-grotesk`: compact, warm grotesk.
  - `instrument-sans`: precise contemporary grotesk with a width axis.
  - `jost`: Futura-style geometric; modernist and architectural.
  - `onest`: plain modern grotesk; calm and practical. No italics.
  - `public-sans`: neutral and civic, from the US government's design system.
  - `red-hat-text`: open humanist; technical but warm.
  - `schibsted-grotesk`: confident news grotesk; media and journalism.
  - `source-sans-3`: humanist sans, clear in interfaces and long text.
- Display with a strong voice, for one bold place. None has italics.
  - `big-shoulders-display`: tall and condensed; industrial, signage, sport.
  - `bricolage-grotesque`: quirky grotesk with ink traps; playful headlines.
  - `syne`: wide and avant-garde; galleries and art spaces.
  - `unbounded`: wide, rounded and loud; festivals and launches.
- Code: `jetbrains-mono`, for code samples only.

**A family the brief names that isn't on the shelf** goes through Astro's font config instead, which restarts the preview on every edit. Make it one `edit_file` on `astro.config.mjs` whose `oldText` runs from the `astro/config` import line to `output: "server",`: add `fontProviders` to that import, and add a `fonts` entry (`provider: fontProviders.fontsource()`, `name`, `cssVariable: "--font-body-face"`, `weights` it ships, `subsets: ["latin"]`, `fallbacks`) before `output`. Render `<Font cssVariable="--font-body-face" preload />` (from `astro:assets`) in the layout head and set `--font-sans: var(--font-body-face);`.

**Choosing faces**

- **Choose from the subject's character.** Start from words, not names: is the subject literary, engineered, handmade, civic, playful, technical? Then find a family that carries that character.
- **One family by default.** A second family is only for one bold place, the h1, when the direction or the idea calls for it, and then it differs clearly from the first. A serif display over a sans body, picked by habit, is the most common generated look.
- **Overused faces to avoid unless the brief names them:** Inter, Roboto, Open Sans, Lato, Poppins, Montserrat, Space Grotesk, Playfair Display, Fraunces, Instrument Serif. They mark a page as a default.
- **Monospace is for code**, not for labels.
