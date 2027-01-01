#!/usr/bin/env bash
# Docs site: robots.txt names the sitemap, the IndexNow key file is published, and every page in the nav has its own description and a title under 70 characters.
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

workflow = pathlib.Path(".github/workflows/docs.yml").read_text()
proof = re.search(r"^\s*INDEXNOW_PROOF: ([0-9a-f]{32})$", workflow, re.M)
if not proof:
    errors.append("docs.yml must set INDEXNOW_PROOF and notify IndexNow after the deploy")
else:
    name = f"docs/{proof.group(1)}.txt"
    if not pathlib.Path(name).is_file() or pathlib.Path(name).read_text().strip() != proof.group(1):
        errors.append(f"{name} must exist and contain the IndexNow key")
    allowlist = pathlib.Path(".publish/allowlist")  # private repo only
    if allowlist.is_file() and name not in allowlist.read_text().splitlines():
        errors.append(f"{name} must be in .publish/allowlist, or the live site will not serve it")

# Material appends " - <site_name>" to every title, which pushes most of them past Bing's 70 character limit.
override = pathlib.Path("overrides/main.html").read_text()
if not re.search(r"{% block htmltitle %}.*<title>{{ page\.meta\.title }}</title>.*?{% endblock %}", override, re.S):
    errors.append("overrides/main.html must render page.meta.title as the whole <title>, with no site name suffix")

nav = config.split("\nnav:\n", 1)[1]
seen = {}
seen_titles = {}
for page in re.findall(r"([\w./-]+\.md)\s*$", nav, re.M):
    text = pathlib.Path("docs", page).read_text()
    front = re.match(r"---\n(.*?)\n---\n", text, re.S)
    found = front and re.search(r"^description:[ \t]*(.+)$", front.group(1), re.M)
    if not found:
        errors.append(f"{page}: no description")
    else:
        desc = found.group(1).strip().strip("\"'")
        if not 50 <= len(desc) <= 200:
            errors.append(f"{page}: description is {len(desc)} characters (want 50-200)")
        if desc in seen:
            errors.append(f"{page}: same description as {seen[desc]}")
        seen[desc] = page

    title_found = front and re.search(r"^title:[ \t]*(.+)$", front.group(1), re.M)
    if not title_found:
        errors.append(f"{page}: no title")
        continue
    title = title_found.group(1).strip().strip("\"'")
    if len(title) >= 70:
        errors.append(f"{page}: title is {len(title)} characters (want under 70)")
    if title in seen_titles:
        errors.append(f"{page}: same title as {seen_titles[title]}")
    seen_titles[title] = page

# Directory links such as ../runbooks/ resolve to a missing /user-guide/runbooks/ page.
broken_dir = re.compile(r"\]\((?:\.\./)*runbooks/?\)")
for path in pathlib.Path("docs").rglob("*.md"):
    body = path.read_text()
    if "../runbooks/" in body and broken_dir.search(body):
        errors.append(f"{path.relative_to('docs')}: broken directory link to runbooks/")
    elif broken_dir.search(body):
        errors.append(f"{path.relative_to('docs')}: broken directory link to runbooks/")

print("\n".join(errors))
sys.exit(1 if errors else 0)
PY
