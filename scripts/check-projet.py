#!/usr/bin/env python3
"""
scripts/check-projet.py — Contrôle qualité et garde-fous de clôture pour `inventaire-surcouche` (`biblio-collection` V2).

Exécution :
    python3 scripts/check-projet.py

Contraintes :
- 100 % bibliothèque standard Python 3 (zéro dépendance pip).
- Zéro création de `__pycache__/` (`sys.dont_write_bytecode = True`, compilation en mémoire).
"""

import sys

sys.dont_write_bytecode = True

import json
import os
import re
import shutil
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
INBOX_DIR = Path.home() / "projets" / "_inbox"
INBOX_TARGET_RE = re.compile(r"(?:^|_)pour-inventaire-surcouche(?:_|\.|$)")
SEMVER_RE = re.compile(r"^\d+\.\d+\.\d+(-dev\.\d+)?$")
JOURNAL_FILENAME_RE = re.compile(r"^\d{4}-\d{2}-\d{2}_[a-z0-9][a-z0-9-]*\.md$")
BEGIN_INDEX_MARKER = "<!-- BEGIN_INDEX_ACTIF -->"
END_INDEX_MARKER = "<!-- END_INDEX_ACTIF -->"

results: list[tuple[str, str, str]] = []


def record(level: str, check: str, detail: str) -> None:
    results.append((level, check, detail))
    print(f"[{level}] {check}: {detail}")


def run_cmd(cmd: list[str], cwd: Path = ROOT) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        cmd,
        cwd=str(cwd),
        text=True,
        capture_output=True,
        check=False,
    )


def check_python_scripts() -> None:
    scripts_dir = ROOT / "scripts"
    pycache_dir = scripts_dir / "__pycache__"
    if pycache_dir.exists():
        record("FAIL", "python-scripts", f"Dossier interdit présent : {pycache_dir.relative_to(ROOT)}")
        return

    py_files = sorted(scripts_dir.glob("*.py"))
    if not py_files:
        record("FAIL", "python-scripts", "Aucun script Python trouvé dans scripts/")
        return

    for py_file in py_files:
        try:
            source = py_file.read_text(encoding="utf-8")
            compile(source, str(py_file), "exec")
        except SyntaxError as exc:
            record("FAIL", "python-scripts", f"Erreur de syntaxe dans {py_file.name}:{exc.lineno}: {exc.msg}")
            return

    record("OK", "python-scripts", f"{len(py_files)} script(s) compilé(s) en mémoire, zéro __pycache__")


def check_version_sync() -> None:
    pkg_path = ROOT / "package.json"
    ver_path = ROOT / "src" / "shared" / "version.ts"

    try:
        pkg_version = str(json.loads(pkg_path.read_text(encoding="utf-8")).get("version", "")).strip()
    except Exception as exc:
        record("FAIL", "semver-sync", f"Impossible de lire package.json : {exc}")
        return

    ver_text = ver_path.read_text(encoding="utf-8")
    match = re.search(r"export\s+const\s+APP_VERSION\s*=\s*['\"]([^'\"]+)['\"]", ver_text)
    if not match:
        record("FAIL", "semver-sync", "APP_VERSION introuvable dans src/shared/version.ts")
        return
    app_version = match.group(1).strip()

    if pkg_version != app_version:
        record("FAIL", "semver-sync", f"Désynchronisation : package.json={pkg_version} != version.ts={app_version}")
        return

    if not SEMVER_RE.match(pkg_version):
        record("FAIL", "semver-sync", f"Format SemVer invalide : {pkg_version}")
        return

    branch_proc = run_cmd(["git", "rev-parse", "--abbrev-ref", "HEAD"])
    branch = branch_proc.stdout.strip() if branch_proc.returncode == 0 else ""
    if branch == "main" and "-dev." in pkg_version:
        record("FAIL", "semver-sync", f"Version -dev interdite sur la branche main ({pkg_version})")
        return

    record("OK", "semver-sync", f"v{pkg_version} synchronisée (branche {branch or '?'})")


def parse_inline_yaml_list(raw: str) -> list[str]:
    raw = raw.strip()
    if not raw or raw == "[]":
        return []
    if raw.startswith("[") and raw.endswith("]"):
        inner = raw[1:-1].strip()
        if not inner:
            return []
        return [item.strip().strip("'\"") for item in inner.split(",") if item.strip().strip("'\"")]
    return [raw.strip("'\"")]


def parse_journal_frontmatter(path: Path) -> dict[str, object]:
    content = path.read_text(encoding="utf-8")
    lines = content.splitlines()
    if not lines or lines[0].strip() != "---":
        raise ValueError("frontmatter YAML manquant (début '---' attendu)")
    end_idx = None
    for idx in range(1, len(lines)):
        if lines[idx].strip() == "---":
            end_idx = idx
            break
    if end_idx is None:
        raise ValueError("frontmatter YAML non fermé ('---' manquant)")

    data: dict[str, object] = {}
    current_list_key: str | None = None
    for raw_line in lines[1:end_idx]:
        stripped = raw_line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if stripped.startswith("- ") and current_list_key is not None:
            lst = data.setdefault(current_list_key, [])
            assert isinstance(lst, list)
            lst.append(stripped[2:].strip().strip("'\""))
            continue
        current_list_key = None
        if ":" not in raw_line:
            raise ValueError(f"ligne frontmatter invalide : {raw_line!r}")
        key, value = raw_line.split(":", 1)
        key = key.strip()
        value = value.strip()
        if key in ("remplace", "supprime"):
            if value == "":
                data[key] = []
                current_list_key = key
            else:
                data[key] = parse_inline_yaml_list(value)
        else:
            data[key] = value.strip("'\"")

    required = ("date", "id", "titre", "statut", "remplace", "supprime")
    missing = [k for k in required if k not in data]
    if missing:
        raise ValueError(f"champ(s) frontmatter manquant(s) : {', '.join(missing)}")
    if not re.match(r"^\d{4}-\d{2}-\d{2}$", str(data["date"])):
        raise ValueError(f"date invalide : {data['date']!r}")
    if data["statut"] not in ("actif", "cloture"):
        raise ValueError(f"statut invalide : {data['statut']!r} (attendu: actif|cloture)")
    return data


def render_active_index_block(entries: list[tuple[Path, dict[str, object]]]) -> str:
    retired_ids: set[str] = set()
    for _, meta in entries:
        for key in ("remplace", "supprime"):
            vals = meta.get(key, [])
            if isinstance(vals, list):
                retired_ids.update(str(v) for v in vals)

    active = [
        (path, meta)
        for path, meta in entries
        if meta.get("statut") == "actif" and str(meta.get("id")) not in retired_ids
    ]
    active.sort(key=lambda item: (str(item[1]["date"]), str(item[1]["id"])), reverse=True)

    table_lines = [
        BEGIN_INDEX_MARKER,
        "| Date | ID | Décision en vigueur | Entrée |",
        "| --- | --- | --- | --- |",
    ]
    if not active:
        table_lines.append("| — | — | Aucune décision active enregistrée | — |")
    else:
        for path, meta in active:
            rel_link = f"../../journal/{path.name}"
            title_safe = str(meta["titre"]).replace("|", "\\|")
            table_lines.append(
                f"| {meta['date']} | `{meta['id']}` | {title_safe} | [`{path.name}`]({rel_link}) |"
            )
    table_lines.append(END_INDEX_MARKER)
    return "\n".join(table_lines)


def check_journal_and_active_index() -> None:
    journal_dir = ROOT / "journal"
    etat_path = ROOT / "documentation" / "v2" / "ETAT_ACTUEL.md"

    if not journal_dir.is_dir():
        record("FAIL", "journal-index", "Dossier journal/ manquant")
        return
    if not etat_path.is_file():
        record("FAIL", "journal-index", "Fichier documentation/v2/ETAT_ACTUEL.md manquant")
        return

    md_files = sorted(journal_dir.glob("*.md"))
    if not md_files:
        record("FAIL", "journal-index", "Aucune entrée datée trouvée dans journal/")
        return

    entries: list[tuple[Path, dict[str, object]]] = []
    seen_ids: set[str] = set()
    for path in md_files:
        if not JOURNAL_FILENAME_RE.match(path.name):
            record("FAIL", "journal-index", f"Nom de fichier invalide dans journal/ : {path.name} (attendu YYYY-MM-DD_<slug>.md)")
            return
        try:
            meta = parse_journal_frontmatter(path)
        except ValueError as exc:
            record("FAIL", "journal-index", f"{path.name} : {exc}")
            return
        entry_id = str(meta["id"])
        if entry_id in seen_ids:
            record("FAIL", "journal-index", f"ID dupliqué dans journal/ : {entry_id}")
            return
        seen_ids.add(entry_id)
        entries.append((path, meta))

    etat_text = etat_path.read_text(encoding="utf-8")
    start_pos = etat_text.find(BEGIN_INDEX_MARKER)
    end_pos = etat_text.find(END_INDEX_MARKER)
    if start_pos == -1 or end_pos == -1 or end_pos < start_pos:
        record("FAIL", "journal-index", f"Marqueurs {BEGIN_INDEX_MARKER} / {END_INDEX_MARKER} introuvables dans ETAT_ACTUEL.md")
        return

    actual_block = etat_text[start_pos : end_pos + len(END_INDEX_MARKER)].strip()
    expected_block = render_active_index_block(entries).strip()
    if actual_block != expected_block:
        record(
            "FAIL",
            "journal-index",
            "Le bloc INDEX_ACTIF de documentation/v2/ETAT_ACTUEL.md diverge de journal/.\n"
            f"Bloc attendu :\n{expected_block}",
        )
        return

    record("OK", "journal-index", f"{len(entries)} entrée(s) journal/ validée(s) et bloc INDEX_ACTIF strictement synchronisé")


def check_append_only() -> None:
    targets = ["migrations/", "journal/"]
    diff_specs: list[tuple[str, list[str]]] = [
        ("working-tree", ["git", "diff", "--name-status", "HEAD", "--", *targets]),
        ("staged", ["git", "diff", "--cached", "--name-status", "--", *targets]),
    ]
    if run_cmd(["git", "rev-parse", "--verify", "origin/main"]).returncode == 0:
        diff_specs.append(
            ("branch-vs-origin/main", ["git", "diff", "--name-status", "origin/main...HEAD", "--", *targets])
        )

    violations: list[str] = []
    for label, cmd in diff_specs:
        proc = run_cmd(cmd)
        if proc.returncode != 0:
            record("FAIL", "append-only", f"Échec git diff ({label}) : {proc.stderr.strip()}")
            return
        for line in proc.stdout.splitlines():
            parts = line.split("\t")
            if not parts:
                continue
            status = parts[0].strip()
            if not status.startswith("A"):
                violations.append(f"[{label}] {line}")

    if violations:
        record(
            "FAIL",
            "append-only",
            "Violation append-only détectée sur migrations/ ou journal/ (seul 'A' est autorisé) : "
            + "; ".join(violations),
        )
        return

    record("OK", "append-only", "migrations/ et journal/ strictement append-only (HEAD, staged, origin/main...HEAD)")


def check_docker_compose() -> None:
    caddy_file = ROOT / "docker-compose.yml"
    if caddy_file.exists():
        record("FAIL", "docker-compose", "Fichier interdit présent : docker-compose.yml (Caddy banni)")
        return

    tunnel_file = ROOT / "docker-compose.tunnel.yml"
    if not tunnel_file.is_file():
        record("FAIL", "docker-compose", "Fichier requis absent : docker-compose.tunnel.yml")
        return

    text = tunnel_file.read_text(encoding="utf-8")
    lines = text.splitlines()

    in_ports = False
    ports_indent = -1
    port_entries: list[str] = []
    for line in lines:
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        indent = len(line) - len(line.lstrip(" "))
        if stripped == "ports:":
            in_ports = True
            ports_indent = indent
            continue
        if in_ports:
            if indent <= ports_indent and not stripped.startswith("-"):
                in_ports = False
                continue
            if stripped.startswith("-"):
                val = stripped[1:].strip().strip("'\"")
                port_entries.append(val)

    if not port_entries:
        record("FAIL", "docker-compose", "Aucune exposition de port détectée dans docker-compose.tunnel.yml")
        return

    bad_ports = [p for p in port_entries if not p.startswith("127.0.0.1:") or "0.0.0.0" in p]
    if bad_ports:
        record("FAIL", "docker-compose", f"Bind port non-loopback détecté : {', '.join(bad_ports)}")
        return

    required_snippets = [
        ("read_only: true", "read_only: true"),
        ("cap_drop ALL", "ALL"),
        ("no-new-privileges:true", "no-new-privileges:true"),
    ]
    missing = [label for label, needle in required_snippets if needle not in text]
    if missing:
        record("FAIL", "docker-compose", f"Durcissement manquant dans docker-compose.tunnel.yml : {', '.join(missing)}")
        return

    record("OK", "docker-compose", f"docker-compose.tunnel.yml conforme ({', '.join(port_entries)}, read_only/cap_drop/no-new-privileges)")


def check_secrets_and_hygiene() -> None:
    ls_proc = run_cmd(["git", "ls-files"])
    staged_proc = run_cmd(["git", "diff", "--cached", "--name-only"])
    tracked = set(ls_proc.stdout.splitlines()) | set(staged_proc.stdout.splitlines())

    forbidden: list[str] = []
    for rel in sorted(tracked):
        name = Path(rel).name
        if (name == ".env" or name.startswith(".env.")) and name != ".env.example":
            forbidden.append(rel)
        elif name.endswith((".pem", ".key", ".sqlite", ".sqlite-wal", ".sqlite-shm", ".pyc")):
            forbidden.append(rel)
        elif "__pycache__" in Path(rel).parts:
            forbidden.append(rel)

    if forbidden:
        record("FAIL", "git-hygiene", f"Fichier(s) sensible(s) ou parasite(s) suivi(s) dans Git : {', '.join(forbidden)}")
        return

    record("OK", "git-hygiene", "Aucun .env, clé privée, SQLite ou __pycache__ suivi dans Git")

    gitleaks_bin = shutil.which("gitleaks")
    if not gitleaks_bin:
        for candidate in ("/opt/homebrew/bin/gitleaks", "/usr/local/bin/gitleaks"):
            if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
                gitleaks_bin = candidate
                break

    if not gitleaks_bin:
        record("WARN", "gitleaks", "Binaire gitleaks absent du poste — scan anti-secrets ignoré (installer gitleaks)")
        return

    gl_git = run_cmd([gitleaks_bin, "git", "--redact", "--no-banner", "."])
    if gl_git.returncode != 0:
        detail = (gl_git.stderr or gl_git.stdout).strip().splitlines()[-3:]
        record("FAIL", "gitleaks-git", "Fuite détectée par gitleaks git : " + " | ".join(detail))
        return

    gl_pre = run_cmd([gitleaks_bin, "git", "--pre-commit", "--redact", "--no-banner", "."])
    if gl_pre.returncode != 0:
        detail = (gl_pre.stderr or gl_pre.stdout).strip().splitlines()[-3:]
        record("FAIL", "gitleaks-pre-commit", "Fuite détectée sur les modifications locales : " + " | ".join(detail))
        return

    record("OK", "gitleaks", "gitleaks git + --pre-commit propres (0 fuite détectée)")


def check_npm_typecheck_and_tests() -> None:
    npm_bin = shutil.which("npm")
    if not npm_bin:
        record("FAIL", "npm", "Binaire npm introuvable dans le PATH")
        return

    tc = run_cmd([npm_bin, "run", "typecheck"])
    if tc.returncode != 0:
        tail = "\n".join((tc.stdout + "\n" + tc.stderr).strip().splitlines()[-20:])
        record("FAIL", "typecheck", f"Échec npm run typecheck :\n{tail}")
        return
    record("OK", "typecheck", "vue-tsc (client) + tsc (server) : 0 erreur")

    vt = run_cmd([npm_bin, "run", "test:run"])
    if vt.returncode != 0:
        tail = "\n".join((vt.stdout + "\n" + vt.stderr).strip().splitlines()[-25:])
        record("FAIL", "vitest", f"Échec npm run test:run :\n{tail}")
        return

    summary_lines = [
        line.strip()
        for line in vt.stdout.splitlines()
        if "Test Files" in line or re.match(r"^\s*Tests\s+\d+", line)
    ]
    summary = " | ".join(summary_lines[-2:]) if summary_lines else "tous les tests passés"
    record("OK", "vitest", summary)


def check_inbox_warning() -> None:
    if not INBOX_DIR.is_dir():
        record("OK", "inbox", "Dossier ~/projets/_inbox absent (rien à signaler)")
        return

    pending = sorted(
        p.name
        for p in INBOX_DIR.iterdir()
        if p.is_file() and p.suffix == ".md" and INBOX_TARGET_RE.search(p.name)
    )
    if pending:
        record("WARN", "inbox", f"{len(pending)} fichier(s) en attente dans ~/projets/_inbox : {', '.join(pending)}")
    else:
        record("OK", "inbox", "Aucun fichier en attente pour inventaire-surcouche")


def main() -> int:
    print("=== check-projet.py — inventaire-surcouche (biblio-collection V2) ===")
    check_python_scripts()
    check_version_sync()
    check_journal_and_active_index()
    check_append_only()
    check_docker_compose()
    check_secrets_and_hygiene()
    check_npm_typecheck_and_tests()
    check_inbox_warning()

    fails = [r for r in results if r[0] == "FAIL"]
    warns = [r for r in results if r[0] == "WARN"]
    oks = [r for r in results if r[0] == "OK"]
    print(f"=== Résumé : {len(oks)} OK | {len(warns)} WARN | {len(fails)} FAIL ===")
    return 1 if fails else 0


if __name__ == "__main__":
    raise SystemExit(main())
