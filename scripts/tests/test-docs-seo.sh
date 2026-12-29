#!/usr/bin/env bash
# Docs site: robots.txt names the sitemap, and every page in the nav has its own description.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."

python3 - <<'PY'
import pathlib, re, sys

errors = []
config = pathlib.Path("mkdocs.yml").read_text()
site_url = re.search(r"^site_url:\s*(\S+)", config, re.M).group(1).rstrip("/")

robots = pathlib.Path("docs/robots.txt")
if not robots.is_file() or f"Sitemap: {site_url}/sitemap.xml" not in robots.read_text().splitlines():
    errors.append(f"docs/robots.txt must contain: Sitemap: {site_url}/sitemap.xml")

nav = config.split("\nnav:\n", 1)[1]
seen = {}
for page in re.findall(r"([\w./-]+\.md)\s*$", nav, re.M):
    front = re.match(r"---\n(.*?)\n---\n", pathlib.Path("docs", page).read_text(), re.S)
    found = front and re.search(r"^description:[ \t]*(.+)$", front.group(1), re.M)
    if not found:
        errors.append(f"{page}: no description")
        continue
    text = found.group(1).strip().strip("\"'")
    if not 50 <= len(text) <= 200:
        errors.append(f"{page}: description is {len(text)} characters (want 50-200)")
    if text in seen:
        errors.append(f"{page}: same description as {seen[text]}")
    seen[text] = page

print("\n".join(errors))
sys.exit(1 if errors else 0)
PY
