#!/usr/bin/env python3
"""Check every HTML file for a title, a viewport meta tag, and an internal link."""

import argparse
import sys
from html.parser import HTMLParser
from pathlib import Path

HTML_SUFFIXES = {".html", ".htm"}
EXTERNAL_PREFIXES = (
    "http://",
    "https://",
    "//",
    "mailto:",
    "tel:",
    "javascript:",
    "data:",
)


class PageChecker(HTMLParser):
    """Collect the details the checker needs from a single HTML document."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self._in_title = False
        self._title_parts = []
        self.has_viewport = False
        self.internal_links = []

    def handle_starttag(self, tag, attrs):
        attributes = {key.lower(): (value or "") for key, value in attrs}
        if tag == "title":
            self._in_title = True
        elif tag == "meta":
            name = attributes.get("name", "").strip().lower()
            content = attributes.get("content", "").strip()
            if name == "viewport" and content:
                self.has_viewport = True
        elif tag == "a":
            href = attributes.get("href", "").strip()
            if (
                href
                and not href.startswith("#")
                and not href.lower().startswith(EXTERNAL_PREFIXES)
            ):
                self.internal_links.append(href)

    def handle_endtag(self, tag):
        if tag == "title":
            self._in_title = False

    def handle_data(self, data):
        if self._in_title:
            self._title_parts.append(data)

    @property
    def title(self):
        return " ".join("".join(self._title_parts).split())



def check_file(path):
    """Return a list of human-readable issues found in *path*."""
    checker = PageChecker()
    try:
        checker.feed(path.read_text(encoding="utf-8", errors="replace"))
        checker.close()
    except OSError as exc:
        return [f"could not read file: {exc}"]

    issues = []
    if not checker.title:
        issues.append("missing or empty <title>")
    if not checker.has_viewport:
        issues.append('missing <meta name="viewport"> tag')
    if not checker.internal_links:
        issues.append("no internal links")
    return issues


def find_html_files(root):
    """Return HTML files below *root*, skipping hidden directories."""
    files = []
    for path in root.rglob("*"):
        if not path.is_file() or path.suffix.lower() not in HTML_SUFFIXES:
            continue
        relative_parts = path.relative_to(root).parts
        if any(part.startswith(".") for part in relative_parts):
            continue
        files.append(path)
    return sorted(files)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "root",
        nargs="?",
        default=".",
        help="directory to scan recursively (default: current directory)",
    )
    args = parser.parse_args(argv)

    root = Path(args.root).resolve()
    files = find_html_files(root)
    if not files:
        print(f"No HTML files found under {root}")
        return 0

    failures = 0
    for path in files:
        issues = check_file(path)
        display = path.relative_to(root)
        if issues:
            failures += 1
            print(f"FAIL {display}")
            for issue in issues:
                print(f"  - {issue}")
        else:
            print(f"OK   {display}")

    print(f"\nChecked {len(files)} HTML file(s); {failures} with issues.")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
