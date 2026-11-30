#!/usr/bin/env python3
"""Check HTML files for a title, a viewport meta tag, and an internal link."""

from __future__ import annotations

import argparse
import sys
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import urlparse


class PageInspector(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.in_title = False
        self.title_parts: list[str] = []
        self.has_viewport = False
        self.internal_links: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        attributes = {name.lower(): (value or "") for name, value in attrs}

        if tag == "title":
            self.in_title = True
        elif tag == "meta":
            if attributes.get("name", "").strip().lower() == "viewport":
                self.has_viewport = True
        elif tag == "a":
            href = attributes.get("href", "").strip()
            if href and is_internal_link(href):
                self.internal_links.append(href)

    def handle_endtag(self, tag: str) -> None:
        if tag == "title":
            self.in_title = False

    def handle_data(self, data: str) -> None:
        if self.in_title:
            self.title_parts.append(data)

    @property
    def title(self) -> str:
        return "".join(self.title_parts).strip()


def is_internal_link(href: str) -> bool:
    """Return True for links that point somewhere inside the site."""
    parsed = urlparse(href)

    # Absolute URLs to another host, or non-navigational schemes.
    if parsed.scheme or parsed.netloc:
        return False

    # Same-page anchors do not count as internal page links.
    if href.startswith("#"):
        return False

    # Protocol-relative URLs point off-site.
    if href.startswith("//"):
        return False

    return True


def check_file(path: Path, root: Path) -> list[str]:
    problems: list[str] = []
    try:
        source = path.read_text(encoding="utf-8")
    except UnicodeDecodeError:
        return [f"{path}: not valid UTF-8"]

    inspector = PageInspector()
    inspector.feed(source)
    inspector.close()

    if not inspector.title:
        problems.append("missing or empty <title>")
    if not inspector.has_viewport:
        problems.append("missing viewport meta tag")
    if not inspector.internal_links:
        problems.append("no internal link found")

    try:
        display = path.relative_to(root)
    except ValueError:
        display = path

    return [f"{display}: {problem}" for problem in problems]


def find_html_files(root: Path) -> list[Path]:
    return sorted(
        path
        for path in root.rglob("*.html")
        if "node_modules" not in path.parts and ".git" not in path.parts
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "root",
        nargs="?",
        default=".",
        help="Directory to scan recursively (default: current directory)",
    )
    args = parser.parse_args()

    root = Path(args.root).resolve()
    if not root.is_dir():
        print(f"error: {root} is not a directory", file=sys.stderr)
        return 2

    files = find_html_files(root)
    if not files:
        print(f"No HTML files found under {root}")
        return 0

    problems: list[str] = []
    for path in files:
        problems.extend(check_file(path, root))

    if problems:
        print(f"Found {len(problems)} issue(s) in {len(files)} HTML file(s):")
        for problem in problems:
            print(f"  - {problem}")
        return 1

    print(f"OK: checked {len(files)} HTML file(s), no issues found.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())