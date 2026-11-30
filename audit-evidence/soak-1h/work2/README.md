# Ember & Oak

A small, static marketing site for a fictional neighbourhood coffee shop. Every
page is hand-written HTML, shares a single stylesheet (`css/style.css`), and
loads two small scripts from `js/`.

There is no build step, no framework, and no package manager — the files you
see are the files that ship.

## Site structure

```
work2/
├── index.html          Home — hero, features, menu, visit details
├── about.html          Story, team, opening hours
├── services.html       Offerings and workshops
├── blog.html           Short posts from the coffee bar
├── contact.html        Contact details and a validated message form
├── css/
│   └── style.css       All styling, light + dark themes, responsive rules
├── js/
│   ├── theme.js        Colour theme (loaded synchronously in <head>)
│   └── main.js         Mobile nav, contact form, footer year
├── tools/
│   └── check_site.py   Sanity check for titles, viewport, internal links
└── README.md           This file
```

### Pages

| File | Purpose |
| --- | --- |
| `index.html` | Home: hero, three feature cards, menu, visit details |
| `about.html` | Story, team, opening hours |
| `services.html` | Offerings and workshops |
| `blog.html` | Short posts from the coffee bar |
| `contact.html` | Contact details and a validated message form |

Every page shares the same header (brand + primary nav + "Find the shop") and
the same footer, so navigation is identical wherever a visitor lands. The
primary nav links to all four sibling pages; the home page's in-page anchors
(`#features`, `#menu`, `#visit`) are reused from the other pages as
`index.html#…` so those links work from anywhere.

### Assets

- `css/style.css` — the only stylesheet. Colours are CSS custom properties on
  `:root`, with a `[data-theme="dark"]` override block.
- `js/theme.js` — sets `data-theme` on `<html>` before first paint.
- `js/main.js` — progressive enhancement only: it builds the mobile menu button,
  wires the contact form's client-side validation, and keeps the footer year
  current. With JavaScript off the site still reads and navigates fine.

## Previewing locally

Any static file server works. From the project root:

```sh
python3 -m http.server 8000
```

Then open <http://localhost:8000/>.

Notes:

- Run the command from the directory that contains `index.html`, otherwise the
  relative links (`css/style.css`, `about.html`, …) will 404.
- To use a different port, pass it as the argument, e.g.
  `python3 -m http.server 8080`.
- To serve only on the loopback interface (the default), no extra flags are
  needed. Add `--bind 0.0.0.0` only if you intentionally want it reachable from
  other machines on your network.
- Stop the server with `Ctrl+C`.
- Opening `index.html` directly from the filesystem (`file://`) mostly works,
  but a real server is preferred because it matches how the site is deployed
  and avoids browser restrictions around `localStorage` on `file://` URLs.

## Site check

`tools/check_site.py` walks every HTML file below a directory (skipping hidden
folders) and reports any page that is missing a `<title>`, a viewport meta tag,
or an internal link:

```sh
python3 tools/check_site.py
```

It prints one `OK`/`FAIL` line per page and exits non-zero if anything failed,
which makes it easy to drop into CI later.

## Design decisions

**Plain HTML, one stylesheet, no build step.** The site is small enough that a
framework would add more moving parts than it removes. Anyone can edit a page
in a text editor, refresh, and see the result. Deploying is copying files.

**One shared stylesheet, not per-page CSS.** All pages use the same components
(header, hero, cards, footer), so a single `style.css` keeps them consistent and
makes a global change a one-line edit. Colours, radii, spacing, and the content
width live in custom properties at the top of the file.

**Design tokens and theming via CSS custom properties.** Light and dark palettes
are the same set of variables under `:root` and `[data-theme="dark"]`. The
JavaScript never sets individual colours — it only flips `data-theme` on
`<html>`, so the theme stays entirely a CSS concern.

**Theme applied before first paint.** `js/theme.js` is loaded synchronously in
`<head>`, before the stylesheet, so a visitor who prefers dark (or who chose
dark earlier) never sees a flash of light content. The resolution order is:

1. **First visit** — no saved choice, so follow the OS through
   `prefers-color-scheme`.
2. **Toggling** — the header button switches light/dark, updates its
   `aria-pressed` state, and saves the choice in `localStorage` under
   `ember-oak-theme`.
3. **Return visits** — the saved choice is applied before paint on every page.
4. **System changes** — while no explicit choice exists, live OS changes are
   followed; once the visitor toggles, their choice wins.
5. **No JavaScript** — the toggle is created by JavaScript, so without it the
   site simply stays light and no dead control is shown.

**Progressive enhancement.** The nav is plain links in the markup; `main.js`
only adds the small-screen toggle button and the `js` class that lets CSS hide
the nav when it can be reopened. The contact form is a normal form with
client-side validation layered on top. Nothing essential depends on script.

**Accessibility as a default, not a layer.** Every page has a skip link, a
single `<h1>`, labelled landmarks (`header`, `nav`, `main`, `footer`), and a
visible focus style. Decorative art is `aria-hidden`. Body and small text meet
4.5:1 contrast in both themes, and the stylesheet includes high-contrast and
forced-colours handling. The mobile toggle manages `aria-expanded`/
`aria-controls` and returns focus when it closes.

**Responsive by content width.** Layouts use `min(100% - 2.5rem, 1120px)`
wrappers and intrinsic grids rather than a fixed set of breakpoints, so pages
reflow sensibly at any width; breakpoints are only added where the content
actually needs a different arrangement (e.g. the mobile nav).

**Self-contained visuals.** The hero cup, beans, and other decorations are pure
CSS shapes — no image assets to optimise, cache-bust, or lose. That keeps the
repository tiny and the page fast.

**Every page links to every other page.** The header and footer carry the full
navigation, so a visitor can reach any page from any page in one click. The
link check below confirms this stays true as pages are added.

## Verifying links

`tools/check_site.py` confirms each page has *an* internal link; the table below
confirms the stronger property that each page links to **all four** siblings.

| From \ To | index | about | services | blog | contact |
| --- | --- | --- | --- | --- | --- |
| index | — | ✓ | ✓ | ✓ | ✓ |
| about | ✓ | — | ✓ | ✓ | ✓ |
| services | ✓ | ✓ | — | ✓ | ✓ |
| blog | ✓ | ✓ | ✓ | — | ✓ |
| contact | ✓ | ✓ | ✓ | ✓ | — |

To re-check the matrix by hand:

```sh
for f in index about services blog contact; do
  echo "$f.html:"
  grep -oE 'href="(index|about|services|blog|contact)\.html"' "$f.html" | sort -u
done
```
