"""Check SPEC.md and the templates against the rule registry.

python3 scripts/check_docs.py

Doc drift guard, run by `just check`: every rule has a heading in SPEC.md with the
right level, window and source, the rule index matches the registry, every cited
source is defined, and the template examples pass the checker.
"""

from __future__ import annotations

import contextlib
import io
import json
import re
import sys
import tempfile
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "src"))

from mcp_gateway_check import SPEC_VERSION  # noqa: E402
from mcp_gateway_check.cli import main  # noqa: E402
from mcp_gateway_check.rules import RULES  # noqa: E402

TEMPLATES = ROOT / "templates"


def check_spec() -> list[str]:
    spec = (ROOT / "SPEC.md").read_text(encoding="utf-8")
    problems = []
    headings = re.findall(r"^#### ([A-Z]+-\d+)$", spec, re.M)
    if len(headings) != len(set(headings)):
        problems.append("SPEC.md: duplicate rule heading")
    if set(headings) != set(RULES):
        problems.append(f"SPEC.md: headings and registry differ: {sorted(set(headings) ^ set(RULES))}")
    for rule_id, rule in RULES.items():
        if f"#### {rule_id}\n" not in spec:
            continue
        block = spec.split(f"#### {rule_id}\n", 1)[1].split("\n#### ", 1)[0]
        if rule.until is None:
            window = f"MCP {rule.since}+"
        elif rule.until == rule.since:
            window = f"MCP {rule.since} only"
        else:
            window = f"MCP {rule.since} to {rule.until}"
        test = "checked" if rule.checked else "manual"
        if not block.startswith(f"**{rule.level}** · {test} · {window} · "):
            problems.append(f"SPEC.md {rule_id}: level, checked flag or window differs from the registry")
        if "*Why:*" not in block:
            problems.append(f"SPEC.md {rule_id}: no *Why:*")
        if not re.search(r"\*Source:\*.*\[S\d+\]", block):
            problems.append(f"SPEC.md {rule_id}: no *Source:* with an [S<n>] reference")
    index = spec.split("## 17. Rule index", 1)[1].split("\n## ", 1)[0]
    rows = re.findall(
        r"^\| \[([A-Z]+-\d+)\]\(#[a-z]+-\d+\) \| ([A-Z ]+) \| (\w+) \| ([\d-]+) \| ([\d-]*) \| (.+) \|$",
        index,
        re.M,
    )
    expected = [
        (r.id, r.level, "checked" if r.checked else "manual", r.since, r.until or "", r.title) for r in RULES.values()
    ]
    if rows != expected:
        problems.append("SPEC.md: rule index does not match the registry")
    cited = set(re.findall(r"\[(S\d+)\](?!:)", spec))
    defined = set(re.findall(r"^\[(S\d+)\]: ", spec, re.M))
    if cited - defined:
        problems.append(f"SPEC.md: sources cited but undefined: {sorted(cited - defined)}")
    if defined - cited:
        problems.append(f"SPEC.md: sources defined but unused: {sorted(defined - cited)}")
    return problems


def json_block(name: str) -> dict:
    text = (TEMPLATES / name).read_text(encoding="utf-8")
    return json.loads(re.search(r"```json\n(.*?)\n```", text, re.S).group(1))


def check_templates() -> list[str]:
    problems = []
    doc = json_block("group.md")
    doc["tools"] = [json_block("tool-description.md")]
    with tempfile.TemporaryDirectory() as tmp:
        (Path(tmp) / "tracker.json").write_text(json.dumps(doc), encoding="utf-8")
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = main(["check", tmp, "--namespace", "path", "--format", "json"])
    report = json.loads(out.getvalue())
    if code != 0 or report["findings"]:
        problems.append(f"templates: the tool and group examples do not pass the checker: {report['findings']}")
    view = tomllib.loads((TEMPLATES / "view.toml").read_text(encoding="utf-8"))
    if view["spec_version"] != SPEC_VERSION:
        problems.append(f"templates/view.toml: spec_version {view['spec_version']} is not {SPEC_VERSION}")
    for entry in view["view"]:
        if len(entry.get("pinned", [])) > 5:
            problems.append(f"templates/view.toml: view {entry['name']} pins more than 5 tools")
    return problems


def main_cli() -> int:
    problems = check_spec() + check_templates()
    for problem in problems:
        print(problem, file=sys.stderr)
    if not problems:
        print(f"spec and templates match the registry ({len(RULES)} rules)")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main_cli())
