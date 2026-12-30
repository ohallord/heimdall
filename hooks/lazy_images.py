"""Add loading=lazy to content images below the first screen."""

from __future__ import annotations

import re

IMG_RE = re.compile(r"<img\b[^>]*>", re.I)


def on_page_content(html, page, config, files):
    seen = 0

    def repl(match: re.Match[str]) -> str:
        nonlocal seen
        tag = match.group(0)
        seen += 1
        if re.search(r"\bloading\s*=", tag, re.I):
            return tag
        # Keep the landing hero and the first content image on each page eager.
        if "hm-shot" in tag or seen == 1:
            return tag
        if tag.endswith("/>"):
            return tag[:-2].rstrip() + ' loading="lazy" />'
        return tag[:-1].rstrip() + ' loading="lazy">'

    return IMG_RE.sub(repl, html)
