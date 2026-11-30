# Roasted & Co. — static site

A small marketing site for a fictional Portland coffee shop, built with plain HTML, CSS, and JavaScript. No build step, no framework, no runtime dependencies — the folder can be served by any static file server.

## Site structure

```
.
├── index.html            # Home: hero, menu highlights, visit info
├── blog.html             # Blog listing (card grid of posts)
├── about.html            # Story, team, opening hours
├── services.html         # Wholesale, brewing help, workshops
├── contact.html          # Contact form with inline validation
├── sitemap.html          # Index of every page
├── css/
│   ├── style.css         # Landing/shared pages: tokens, components, dark theme
│   └── styles.css        # Contact & sitemap pages: base, components, dark theme
├── js/
│   └── main.js           # Theme toggle, mobile nav, contact validation
├── test/
│   └── validation.test.mjs  # Node test runner tests for the validators
├── tools/
│   └── check_site.py     # Lint: title, viewport, internal link per page
└── README.md
```

### Shared page skeleton

Every page uses the same bones:

- `<header>` with the primary `<nav>` linking to all six pages (plus in-page anchors on the home page)
- a **Dark mode** toggle button (`[data-theme-toggle]`)
- `<main id="main" tabindex="-1">` as the skip-link target
- `<footer>` with the secondary nav and contact details
- an inline theme bootstrap script in `<head>` (prevents a flash of the wrong theme)
- `<script src="js/main.js" defer>` before `</body>`

`main.js` guards each feature independently — `initContactForm()` returns early when `#contact-form` is absent, and `initNavigation()` skips a nav with no links — so one script safely serves all pages.

Two stylesheets exist for historical reasons: `css/style.css` is the larger design system used by the landing, blog, about, and services pages, while `css/styles.css` covers the simpler contact and sitemap layouts. Both define the same CSS custom properties (design tokens) and a `data-theme="dark"` token block.

## Previewing locally

Serve the directory over HTTP rather than opening files with `file://`, so relative paths and `localStorage` behave the way they will in production:

```bash
cd /home/codespace/soak-1h/work1
python3 -m http.server 8000
```

Then open <http://localhost:8000/> in a browser. If port 8000 is busy, pick another:

```bash
python3 -m http.server 8080
```

Stop the server with `Ctrl+C`. Nothing here needs server-side code, so any static host (GitHub Pages, Netlify, S3) works by uploading the folder as-is.

### Tests and checks

```bash
# Validator unit tests (Node 18+)
node --test test/validation.test.mjs

# HTML sanity check: every page has a title, a viewport tag, and an internal link
python3 tools/check_site.py .
```

## Design decisions

- **No frameworks or build tooling.** Six pages with a handful of interactions do not justify a bundler. The site stays readable, diffable, and deployable by copying the folder anywhere.
- **Duplicated markup instead of templating.** The nav and footer are repeated per page. With six static pages this is simpler than adding an include system that would require a build step; the link check below catches drift.
- **Mobile-first CSS.** Base styles target narrow screens; enhancements layer on with `min-width` breakpoints (480px, 768px, 1024px). The card grid goes 1 → 2 → 3 columns and the container widens from 720px to 960px.
- **Overflow safety.** Global `box-sizing: border-box`, `overflow-wrap: break-word` on `body`, `max-width: 100%` on inputs, and `min-width: 0` on grid items prevent horizontal scrolling on small screens. The nav uses `flex-wrap` so links never overflow.
- **Accessibility.** The current page is marked with `aria-current="page"` and styled with an underline, not colour alone. Focus is always visible via `:focus-visible`. Form errors render into `aria-live="polite"` spans, are tied to inputs through `aria-describedby`/`aria-invalid`, and the first invalid field receives focus on submit. A skip link jumps to `<main>`.
- **Progressive enhancement.** The contact form is `novalidate` and validated in JavaScript for consistent inline messages; without JS it still submits natively. The theme and nav enhancements are additive.
- **System font stack.** `system-ui` and friends render instantly with no webfont request or layout shift.
- **Semantic HTML.** `<header>`, `<nav>`, `<main>`, `<footer>`, `<article>`, `<time datetime>`, `<address>`, and description lists where they fit.

## Dark mode

Every page has a **Dark mode** toggle in the header. The theme is applied by setting `data-theme="dark"` or `data-theme="light"` on `<html>`; each stylesheet contains a matching token block.

- **First visit:** with no saved preference the page follows the OS via `prefers-color-scheme`, and keeps following it if the OS setting changes.
- **Explicit choice:** clicking the toggle stores `"dark"` or `"light"` under the `theme` key in `localStorage`, which wins over the OS setting on later visits.
- **No flash:** a small inline script in each `<head>` reads `localStorage` (falling back to `prefers-color-scheme`) and sets `data-theme` before the stylesheet applies.
- **Accessible control:** the button exposes state with `aria-pressed` and swaps its icon (🌙 / ☀️).
- **Multiple tabs:** a `storage` listener keeps other open tabs in sync.
- **Storage unavailable:** if `localStorage` is blocked the toggle still works for the current page; the choice just is not remembered.

To reset back to following the OS setting:

```js
localStorage.removeItem('theme');
```

## Navigation graph

Every page links to every other page through its header nav (and again in the footer), so the site is fully navigable from any entry point. The home page links to itself via its brand/`#top` anchor rather than a literal `href="index.html"`.

| Page | index | blog | about | services | contact | sitemap |
| --- | --- | --- | --- | --- | --- | --- |
| `index.html` | brand `#top` | ✓ | ✓ | ✓ | ✓ | ✓ |
| `blog.html` | ✓ | ✓ (current) | ✓ | ✓ | ✓ | ✓ |
| `about.html` | ✓ | ✓ | ✓ (current) | ✓ | ✓ | ✓ |
| `services.html` | ✓ | ✓ | ✓ | ✓ (current) | ✓ | ✓ |
| `contact.html` | ✓ | ✓ | ✓ | ✓ | ✓ (current) | ✓ |
| `sitemap.html` | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ (current) |

The `href="#"` "Read more" links in `blog.html` are intentional placeholders for future article pages and are not part of the navigation graph.

### Re-running the link check

```bash
cd /home/codespace/soak-1h/work1
for page in index.html blog.html about.html services.html contact.html sitemap.html; do
  for target in index.html blog.html about.html services.html contact.html sitemap.html; do
    [ "$page" = "$target" ] && continue
    grep -q "href=\"$target\"" "$page" || echo "$page is missing a link to $target"
  done
done
```

No output means every page links to every other page.
