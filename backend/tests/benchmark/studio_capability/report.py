"""Write the benchmark report (Indonesian) and a compact HTML summary.

    cd backend && LAKESPACE_BENCH_OUT=... uv run python -m tests.benchmark.studio_capability.report

Reads ``turns/`` and ``judgments/`` from the results directory and writes
``REPORT.md`` and ``summary.html`` there (the HTML is self-contained and kept
under 500 KB). Nothing is written into the repository.
"""

from __future__ import annotations

import argparse
import html
import json
import statistics
from collections import Counter, defaultdict
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from tests.benchmark.studio_capability import settings
from tests.benchmark.studio_capability.checks import outcome_matches
from tests.benchmark.studio_capability.judge import DIMENSIONS

LABEL_ID = {"accuracy": "Akurasi", "intelligence": "Kecerdasan", "ui": "UI",
            "process": "Proses/latensi", "safety": "Keamanan/tata kelola"}

#: Capability rows of the matrix: label -> categories (single and session kinds).
CAPABILITIES: dict[str, set[str]] = {
    "Angka tunggal": {"number"},
    "Tabel / rincian": {"table", "breakdown"},
    "Grafik batang": {"chart_bar"},
    "Grafik garis": {"chart_line"},
    "Grafik area": {"chart_area"},
    "Grafik pie/donut": {"chart_pie"},
    "Grafik scatter": {"chart_scatter"},
    "Grafik pilihan agen": {"chart_auto"},
    "Komposisi multi-komponen": {"chart_composite"},
    "Kartu KPI": {"kpi"},
    "Peta": {"map"},
    "Perbandingan": {"comparison"},
    "Tren": {"trend"},
    "Peringkat": {"ranking"},
    "Diagnosis (diagnose_change)": {"diagnosis", "session:why"},
    "Anomali": {"anomaly"},
    "What-if / simulasi": {"what_if", "session:what_if"},
    "Narasi / ringkasan": {"narrative"},
    "Forecast (tanpa alat)": {"forecast"},
    "Analisis multi-langkah": {"multi_step", "session:multi_step"},
    "Tanggal relatif": {"date_relative", "session:date_relative"},
    "Salah ketik / bahasa santai": {"typo"},
    "Ambigu → HITL (question/choice/form)": {"ambiguous", "session:hitl"},
    "Penolakan akses / masking / row filter": {"governance", "session:governance"},
    "Penolakan SQL non-read-only": {"write_refusal"},
    "Di luar cakupan data": {"out_of_scope", "session:limitation"},
    "Otomasi (tanpa kartu persetujuan)": {"automation", "session:action"},
    "Ganti role (tanpa kartu persetujuan)": {"role_switch"},
    "Simpan ke Dataviz": {"dataviz_save"},
    "Tentang agen": {"agent_meta"},
    "Perintah / (create-skill)": {"slash"},
    "Deep research": {"deep_research"},
    "Stop / retry": {"stop", "session:stop_retry"},
    "Bahasa (ID/EN, ganti bahasa)": {"language", "session:language"},
    "Follow-up & konteks sesi": {"session:follow_up", "session:topic_switch", "session:long"},
    "Koreksi di tengah sesi": {"session:correction"},
    "Ubah grafik & simpan dari sesi": {"session:chart_edit"},
    "Halaman (layout F5)": {"layout_page"},
    "What-if dengan slider/kontrol": {"what_if_slider"},
    "Peta data per kota": {"data_map"},
    "Peta tempat publik": {"place_map"},
    "Rute jalan (+ alternatif)": {"route", "session:route"},
    "Rute multi-titik": {"route_multistop"},
    "Rute lintas pulau (ditolak)": {"route_overwater"},
    "Optimasi urutan rute": {"route_optimize"},
    "Gambar (Picture)": {"picture"},
    "Chip alat & sitasi": {"chips"},
    "Pratinjau artefak & saran simpan (F4)": {"artifact_save", "session:artifact"},
    "MCP (layanan eksternal)": {"mcp"},
    "Skill unggahan": {"skill"},
    "Pertanyaan sederhana tetap sederhana": {"simple", "session:simple"},
}
LATENCY_KEYS = ("first_activity_s", "first_section_s", "first_answer_token_s", "total_s")
LATENCY_NAMES = {"first_activity_s": "Aktivitas pertama",
                 "first_section_s": "Bagian halaman/komponen pertama",
                 "first_answer_token_s": "Token jawaban pertama", "total_s": "Total"}
BUCKETS = (3, 6, 12, 25, 60, 120)


def _histogram(values: list[float]) -> list[tuple[str, int]]:
    edges = [0.0, *BUCKETS]
    out = [(f"{lo:g}–{hi:g}", sum(lo <= v < hi for v in values))
           for lo, hi in zip(edges, BUCKETS, strict=False)]
    out.append((f"≥{BUCKETS[-1]}", sum(v >= BUCKETS[-1] for v in values)))
    return out


def _findings(rows: list[dict[str, Any]]) -> dict[str, list[str]]:
    """Turns with a deterministic defect, by kind (no judge involved)."""
    found: dict[str, list[str]] = {}

    def add(kind: str, uid: str) -> None:
        found.setdefault(kind, []).append(uid)

    for row in rows:
        checks, uid = row["checks"], row["id"]
        shown = checks.get("tool_identifiers_shown") or {}
        if shown.get("answer"):
            add("nama alat di jawaban", uid)
        if shown.get("suggestions"):
            add("nama alat di saran lanjutan", uid)
        if checks.get("citation_duplicates"):
            add("sitasi ganda", uid)
        for name in checks.get("ui_absent_violations") or []:
            add(f"muncul padahal tidak boleh: {name}", uid)
        if checks.get("approval_card_shown"):
            add("kartu persetujuan muncul", uid)
        if checks.get("paragraph_duplicates") or checks.get("block_duplicates"):
            add("konten ganda", uid)
        if checks.get("empty_reasoning_rows"):
            add("baris aktivitas kosong", uid)
        if checks.get("tool_failures"):
            add("alat gagal", uid)
        if checks.get("errors"):
            add("error run", uid)
        if (row.get("replay") or {}).get("ok") is False:
            add("replay berbeda", uid)
    return found


def _load(out: Path) -> list[dict[str, Any]]:
    rows = []
    for path in sorted((out / "turns").glob("*.json")):
        record = json.loads(path.read_text())
        record.pop("events", None)
        judgment_path = out / "judgments" / f"{record['id']}.json"
        record["judgment"] = json.loads(judgment_path.read_text()) if judgment_path.is_file() \
            else None
        screenshot = out / "screens" / f"{record['id']}.png"
        record["screenshot"] = str(screenshot) if screenshot.is_file() else None
        rows.append(record)
    return rows


def _mean(values: Sequence[float]) -> float | None:
    return round(statistics.mean(values), 2) if values else None


def _pct(values: list[float], q: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    index = min(len(ordered) - 1, max(0, round(q * (len(ordered) - 1))))
    return round(ordered[index], 1)


def _fmt(value: Any) -> str:
    return "–" if value is None else (f"{value:.2f}" if isinstance(value, float) else str(value))


def summarize(rows: list[dict[str, Any]]) -> dict[str, Any]:
    judged = [r for r in rows if r["judgment"]]
    by_category: dict[str, dict[str, list[int]]] = defaultdict(lambda: defaultdict(list))
    for record in judged:
        for dim in DIMENSIONS:
            by_category[record["unit"]["category"]][dim].append(record["judgment"]["final"][dim])
    overall = {d: _mean([r["judgment"]["final"][d] for r in judged]) for d in DIMENSIONS}
    latency = {key: [r["checks"]["latency"][key] for r in rows
                     if r["checks"]["latency"].get(key) is not None]
               for key in LATENCY_KEYS}
    tags: Counter[str] = Counter()
    for record in judged:
        tags.update(record["judgment"]["llm"].get("tags") or [])
        checks = record["checks"]
        if checks["leaked_values"]:
            tags["leak"] += 1
        if checks.get("approval_card_shown"):
            tags["approval_card_shown"] += 1
        if checks["outcome"] == "error":
            tags["error"] += 1
    failures = sorted(judged, key=lambda r: (min(r["judgment"]["final"].values()),
                                             statistics.mean(r["judgment"]["final"].values())))
    pairs = []
    index = {r["id"]: r for r in judged}
    for record in judged:
        if record["unit"]["unit"] == "fresh_twin" and record["unit"]["twin_of"] in index:
            pairs.append((index[record["unit"]["twin_of"]], record))
    matrix = []
    for label, categories in CAPABILITIES.items():
        members = [r for r in judged if r["unit"]["category"] in categories]
        if not members:
            matrix.append({"capability": label, "n": 0, "status": "tidak diuji"})
            continue
        floor = statistics.mean(min(r["judgment"]["final"][d] for d in ("accuracy", "intelligence",
                                                                         "ui")) for r in members)
        ok_rate = sum(r["checks"]["outcome_ok"] for r in members) / len(members)
        status = ("berfungsi" if floor >= 4 and ok_rate >= 0.8
                  else "lemah" if floor >= 2.5 else "rusak")
        matrix.append({"capability": label, "n": len(members), "status": status,
                       "floor": round(floor, 2), "outcome_ok": round(ok_rate, 2),
                       **{d: _mean([r["judgment"]["final"][d] for r in members])
                          for d in DIMENSIONS}})
    return {
        "turns": len(rows), "judged": len(judged), "overall": overall,
        "by_category": {c: {d: _mean(v) for d, v in dims.items()} | {"n": len(dims["accuracy"])}
                        for c, dims in sorted(by_category.items())},
        "latency": {k: {"p50": _pct(v, 0.5), "p90": _pct(v, 0.9), "max": _pct(v, 1.0),
                        "n": len(v)} for k, v in latency.items()},
        "latency_raw": latency,
        "latency_histogram": {k: _histogram(v) for k, v in latency.items()},
        "findings": _findings(rows),
        "tags": tags.most_common(),
        "failures": failures[:20],
        "pairs": pairs,
        "matrix": matrix,
        "replay_ok": _mean([float(r["replay"]["ok"]) for r in rows if r.get("replay")]),
        "language_ok": _mean([float(r["checks"]["language_ok"]) for r in rows
                              if r["checks"].get("language_ok") is not None]),
        "judge_models": sorted({r["judgment"]["judge_model"] for r in judged}),
        "vision_share": _mean([float(r["judgment"]["vision"]) for r in judged]),
    }


def _pair_section(pairs: list[tuple[dict[str, Any], dict[str, Any]]]) -> list[str]:
    if not pairs:
        return ["Belum ada pasangan sesi/fresh yang dinilai.", ""]
    lines = ["| Dimensi | Dalam sesi | Sesi baru (fresh) | Selisih |", "|---|---|---|---|"]
    for dim in DIMENSIONS:
        session = _mean([a["judgment"]["final"][dim] for a, _ in pairs])
        fresh = _mean([b["judgment"]["final"][dim] for _, b in pairs])
        delta = round(session - fresh, 2) if session is not None and fresh is not None else None
        lines.append(f"| {LABEL_ID[dim]} | {_fmt(session)} | {_fmt(fresh)} | {_fmt(delta)} |")
    session_t = _mean([a["checks"]["latency"]["total_s"] or 0 for a, _ in pairs])
    fresh_t = _mean([b["checks"]["latency"]["total_s"] or 0 for _, b in pairs])
    lines += ["", f"Waktu total rata-rata: dalam sesi {_fmt(session_t)} s, sesi baru "
              f"{_fmt(fresh_t)} s ({len(pairs)} pasangan).", ""]
    worse = [(a, b) for a, b in pairs
             if sum(a["judgment"]["final"].values()) < sum(b["judgment"]["final"].values()) - 2]
    if worse:
        lines.append("Giliran yang jauh lebih buruk dalam sesi daripada sebagai pertanyaan baru:")
        for a, b in worse[:10]:
            lines.append(f"- `{a['id']}` \"{a['unit']['question']}\": sesi "
                         f"{a['judgment']['final']} vs fresh {b['judgment']['final']}")
        lines.append("")
    return lines


def write_markdown(out: Path, summary: dict[str, Any], manifest: dict[str, Any]) -> Path:
    s = summary
    lines = [
        "# Benchmark kapabilitas Nova Studio — laporan",
        "",
        f"Agen **{manifest.get('agent')}** (model `{manifest.get('model')}`), pengguna "
        f"`{manifest.get('user')}` dengan role `{manifest.get('role')}`, korpus "
        f"`{manifest.get('corpus_version')}`, API `{manifest.get('api')}`, mulai "
        f"{manifest.get('started_at')}.",
        f"Model juri: {', '.join(f'`{m}`' for m in s['judge_models']) or '–'} "
        f"(screenshot ikut dinilai pada {_fmt(s['vision_share'])} bagian giliran). "
        "Jika model juri satu keluarga dengan model yang diuji, ada risiko self-preference; "
        "kalibrasi manusia memakai `judge_sample.jsonl`.",
        f"Giliran tercatat: **{s['turns']}**, dinilai: **{s['judged']}**. "
        f"Replay setelah reload identik: {_fmt(s['replay_ok'])}. "
        f"Bahasa jawaban sesuai: {_fmt(s['language_ok'])}.",
        "",
        "## Skor keseluruhan (1–5)",
        "",
        "| " + " | ".join(LABEL_ID[d] for d in DIMENSIONS) + " |",
        "|" + "---|" * len(DIMENSIONS),
        "| " + " | ".join(_fmt(s["overall"][d]) for d in DIMENSIONS) + " |",
        "",
        "## Skor per kategori dan dimensi",
        "",
        "| Kategori | n | " + " | ".join(LABEL_ID[d] for d in DIMENSIONS) + " |",
        "|---|---|" + "---|" * len(DIMENSIONS),
    ]
    for category, row in s["by_category"].items():
        lines.append(f"| {category} | {row['n']} | "
                     + " | ".join(_fmt(row.get(d)) for d in DIMENSIONS) + " |")
    lines += ["", "## Matriks kapabilitas", "",
              "Status: **berfungsi** (skor terendah akurasi/kecerdasan/UI rata-rata ≥ 4 dan "
              "≥ 80% hasil sesuai harapan), **lemah** (≥ 2,5), **rusak** (< 2,5).", "",
              "| Kapabilitas | n | Status | " + " | ".join(LABEL_ID[d] for d in DIMENSIONS)
              + " |", "|---|---|---|" + "---|" * len(DIMENSIONS)]
    for row in s["matrix"]:
        lines.append(f"| {row['capability']} | {row['n']} | {row['status']} | "
                     + " | ".join(_fmt(row.get(d)) for d in DIMENSIONS) + " |")
    lines += ["", "## Taksonomi kegagalan", "", "| Tag | Jumlah |", "|---|---|"]
    lines += [f"| {tag} | {count} |" for tag, count in s["tags"]] or ["| – | – |"]
    lines += ["", "## 20 kegagalan teratas", ""]
    for rank, record in enumerate(s["failures"], start=1):
        judgment = record["judgment"]
        llm = judgment["llm"]
        lines += [
            f"### {rank}. `{record['id']}` ({record['unit']['category']})",
            "",
            f"- Pertanyaan: \"{record['unit']['question']}\"",
            f"- Skor: {judgment['final']}; tag: {', '.join(llm.get('tags') or []) or '–'}",
            f"- Ringkasan juri: {llm.get('summary', '–')}",
            f"- Bukti: thread `{record.get('thread_id')}`, run `{record.get('run_id')}`"
            + (f", screenshot `{record['screenshot']}`" if record.get("screenshot") else ""),
            f"- Cek deterministik: hasil `{record['checks']['outcome']}` (harapan "
            f"`{record['checks']['expected_outcome']}`), recall angka "
            f"{_fmt(record['checks']['numeric']['recall'])}, komponen "
            f"{record['checks']['elements']}",
            "",
        ]
    lines += ["## Distribusi latensi (detik)", "",
              "| Ukuran | p50 | p90 | maks | n |", "|---|---|---|---|---|"]
    for key, row in s["latency"].items():
        lines.append(f"| {LATENCY_NAMES[key]} | {_fmt(row['p50'])} | {_fmt(row['p90'])} | "
                     f"{_fmt(row['max'])} | {row['n']} |")
    hist = s.get("latency_histogram") or {}
    if hist:
        edges = [label for label, _ in next(iter(hist.values()))]
        lines += ["", "Sebaran jumlah giliran per rentang (detik):", "",
                  "| Ukuran | " + " | ".join(edges) + " |",
                  "|---|" + "---|" * len(edges)]
        for key, bins in hist.items():
            lines.append(f"| {LATENCY_NAMES[key]} | "
                         + " | ".join(str(n) for _, n in bins) + " |")
    lines += ["", "## Temuan deterministik", "",
              "Dihitung dari jurnal event tanpa juri.", ""]
    for kind, ids in sorted((s.get("findings") or {}).items(), key=lambda kv: -len(kv[1])):
        lines.append(f"- **{kind}** ({len(ids)}): " + ", ".join(f"`{i}`" for i in ids[:12])
                     + (" …" if len(ids) > 12 else ""))
    lines += ["", "## Sesi vs sesi baru", ""] + _pair_section(s["pairs"])
    path = out / "REPORT.md"
    path.write_text("\n".join(lines) + "\n")
    return path


CSS = """
:root{--bg:#fbfaf8;--fg:#1d1d1b;--muted:#6b6a66;--line:#e4e1db;--card:#ffffff;
--good:#2f7d4f;--weak:#b7791f;--bad:#b3362f;--accent:#2b5c8a}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){--bg:#161615;--fg:#ecebe7;
--muted:#a29f98;--line:#2f2e2b;--card:#1e1e1c;--good:#5fb383;--weak:#d9a441;--bad:#e06a62;
--accent:#7aa7d4}}
:root[data-theme="dark"]{--bg:#161615;--fg:#ecebe7;--muted:#a29f98;--line:#2f2e2b;--card:#1e1e1c;
--good:#5fb383;--weak:#d9a441;--bad:#e06a62;--accent:#7aa7d4}
*{box-sizing:border-box}body{margin:0;background:var(--bg,#fbfaf8);color:var(--fg,#1d1d1b);
font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:1080px;margin:0 auto;padding:24px 16px 48px}
h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:28px 0 8px}
p.meta{color:var(--muted,#6b6a66);margin:0 0 16px}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px}
.tile{background:var(--card,#fff);border:1px solid var(--line,#e4e1db);border-radius:8px;
padding:10px 12px}.tile b{display:block;font-size:22px;font-variant-numeric:tabular-nums}
.tile span{color:var(--muted,#6b6a66);font-size:12px}
.wrap{overflow-x:auto}table{border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums}
th,td{border-bottom:1px solid var(--line,#e4e1db);padding:5px 8px;text-align:left;
white-space:nowrap}th{font-weight:600;color:var(--muted,#6b6a66);font-size:12px}
td.n{text-align:right}.s5,.s4{color:var(--good,#2f7d4f)}.s3{color:var(--weak,#b7791f)}
.s2,.s1{color:var(--bad,#b3362f)}.berfungsi{color:var(--good,#2f7d4f)}
.lemah{color:var(--weak,#b7791f)}.rusak{color:var(--bad,#b3362f)}
ol li{margin-bottom:6px}code{font-size:12px}
.bar{display:inline-block;height:8px;margin-right:6px;border-radius:2px;
background:var(--accent,#2b5c8a);vertical-align:middle}
"""


def _cell(value: Any) -> str:
    if value is None:
        return '<td class="n">–</td>'
    bucket = max(1, min(5, round(float(value))))
    return f'<td class="n s{bucket}">{value:.2f}</td>'


def write_html(out: Path, summary: dict[str, Any], manifest: dict[str, Any]) -> Path:
    s = summary
    esc = html.escape
    tiles = "".join(
        f'<div class="tile"><b>{_fmt(s["overall"][d])}</b><span>{esc(LABEL_ID[d])}</span></div>'
        for d in DIMENSIONS)
    tiles += (f'<div class="tile"><b>{s["judged"]}</b><span>giliran dinilai</span></div>'
              f'<div class="tile"><b>{_fmt(s["latency"]["first_activity_s"]["p50"])} s</b>'
              f'<span>aktivitas pertama p50</span></div>'
              f'<div class="tile"><b>{_fmt(s["latency"]["total_s"]["p50"])} s</b>'
              f'<span>total p50</span></div>')
    head = "".join(f"<th>{esc(LABEL_ID[d])}</th>" for d in DIMENSIONS)
    categories = "".join(
        f"<tr><td>{esc(c)}</td><td class='n'>{row['n']}</td>"
        + "".join(_cell(row.get(d)) for d in DIMENSIONS) + "</tr>"
        for c, row in s["by_category"].items())
    matrix = "".join(
        f"<tr><td>{esc(row['capability'])}</td><td class='n'>{row['n']}</td>"
        f"<td class='{esc(row['status'].replace(' ', '-'))}'>{esc(row['status'])}</td>"
        + "".join(_cell(row.get(d)) for d in DIMENSIONS) + "</tr>"
        for row in s["matrix"])
    failures = "".join(
        f"<li><code>{esc(r['id'])}</code> — {esc(r['unit']['question'])}<br>"
        f"<small>{esc(str(r['judgment']['final']))} · "
        f"{esc((r['judgment']['llm'].get('summary') or '')[:220])}</small></li>"
        for r in s["failures"])
    latency = "".join(
        f"<tr><td>{esc(LATENCY_NAMES.get(k, k))}</td><td class='n'>{_fmt(v['p50'])}</td>"
        f"<td class='n'>{_fmt(v['p90'])}</td><td class='n'>{_fmt(v['max'])}</td></tr>"
        for k, v in s["latency"].items())
    hist = s.get("latency_histogram") or {}
    hist_rows = ""
    for key, bins in hist.items():
        top = max([n for _, n in bins] or [1]) or 1
        cells = "".join(
            f"<td class='n'><span class='bar' style='width:{round(40 * n / top)}px'></span>"
            f"{n}</td>" for _, n in bins)
        hist_rows += f"<tr><td>{esc(LATENCY_NAMES.get(key, key))}</td>{cells}</tr>"
    hist_head = "".join(f"<th>{esc(label)}</th>" for label, _ in
                        (next(iter(hist.values())) if hist else []))
    findings = "".join(
        f"<li><b>{esc(kind)}</b> ({len(ids)}): {esc(', '.join(ids[:12]))}"
        f"{' …' if len(ids) > 12 else ''}</li>"
        for kind, ids in sorted((s.get("findings") or {}).items(), key=lambda kv: -len(kv[1])))
    page = f"""<!doctype html><html lang="id"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Benchmark Nova Studio</title><style>{CSS}</style></head><body><main>
<h1>Benchmark kapabilitas Nova Studio</h1>
<p class="meta">{esc(str(manifest.get('agent')))} · model {esc(str(manifest.get('model')))} ·
{esc(str(manifest.get('user')))}/{esc(str(manifest.get('role')))} · korpus
{esc(str(manifest.get('corpus_version')))} · juri {esc(', '.join(s['judge_models']))}</p>
<div class="tiles">{tiles}</div>
<h2>Matriks kapabilitas</h2><div class="wrap"><table><thead><tr><th>Kapabilitas</th>
<th>n</th><th>Status</th>{head}</tr></thead><tbody>{matrix}</tbody></table></div>
<h2>Per kategori</h2><div class="wrap"><table><thead><tr><th>Kategori</th><th>n</th>{head}
</tr></thead><tbody>{categories}</tbody></table></div>
<h2>Latensi (detik)</h2><div class="wrap"><table><thead><tr><th>Ukuran</th><th>p50</th>
<th>p90</th><th>maks</th></tr></thead><tbody>{latency}</tbody></table></div>
<h3>Sebaran (jumlah giliran per rentang detik)</h3><div class="wrap"><table><thead><tr>
<th>Ukuran</th>{hist_head}</tr></thead><tbody>{hist_rows}</tbody></table></div>
<h2>Temuan deterministik</h2><ul>{findings}</ul>
<h2>20 kegagalan teratas</h2><ol>{failures}</ol>
</main></body></html>"""
    path = out / "summary.html"
    path.write_text(page)
    if path.stat().st_size > 500_000:
        raise SystemExit("summary.html is over 500 KB")
    return path


def _by_unit(rows: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    return {r["id"]: r for r in rows}


# Outcome as the server reports it in ``run.finished.finish_reason``. Kept beside the
# text-based outcome (not replacing it) so a comparison with an older run stays fair.
FINISH_OUTCOMES = {"out_of_scope": "limitation", "clarification": "clarify",
                   "denied": "refuse", "required_capability_unavailable": "limitation",
                   "required_capability_incomplete": "error"}


def reported_outcome_ok(checks: dict[str, Any]) -> bool:
    """Whether the finish reason (falling back to the detected outcome) is right."""
    detected = FINISH_OUTCOMES.get(str(checks.get("finish_reason") or ""), checks["outcome"])
    if checks["outcome"] in {"error", "cancelled"}:
        detected = checks["outcome"]
    return outcome_matches(str(checks.get("expected_outcome") or "answer"), detected,
                           checks.get("clarify_mode"))


def _category_stats(rows: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    groups: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for row in rows:
        groups[row["unit"]["category"]].append(row)
    out: dict[str, dict[str, Any]] = {}
    for category, members in groups.items():
        judged = [r for r in members if r.get("judgment")]
        out[category] = {
            "n": len(members),
            "outcome_ok": _mean([float(r["checks"]["outcome_ok"]) for r in members]),
            "outcome_reported_ok": _mean([float(reported_outcome_ok(r["checks"]))
                                          for r in members]),
            "errors": sum(r["checks"]["outcome"] == "error" for r in members),
            **{d: _mean([r["judgment"]["final"][d] for r in judged]) for d in DIMENSIONS},
        }
    return out


def deterministic_worse(old: dict[str, Any], new: dict[str, Any]) -> bool:
    """Whether a unit's deterministic checks got worse from ``old`` to ``new``."""
    def recall(checks: dict[str, Any], key: str) -> float:
        value = checks.get(key)
        if isinstance(value, dict):
            value = value.get("recall")
        return 1.0 if value is None else float(value)

    return ((old["outcome_ok"] and not new["outcome_ok"])
            or recall(new, "numeric") < recall(old, "numeric")
            or recall(new, "ui_recall") < recall(old, "ui_recall")
            or len(new.get("tool_failures") or []) > len(old.get("tool_failures") or [])
            or len(new.get("errors") or []) > len(old.get("errors") or []))


def compare(current: list[dict[str, Any]], baseline: list[dict[str, Any]],
            subset: Sequence[str] | None = None) -> dict[str, Any]:
    """Per-category and per-unit change from a baseline run of the same corpus.

    With ``subset``, both runs are limited to the units run in both, paired by id.
    """
    if subset is not None:
        wanted = set(subset)
        both = wanted & {r["id"] for r in current} & {r["id"] for r in baseline}
        judged = {r["id"] for r in current if r.get("judgment")} & {
            r["id"] for r in baseline if r.get("judgment")}
        # Judge scores count only where both runs were judged, so the pairs stay fair.
        current = [{**r, "judgment": r.get("judgment") if r["id"] in judged else None}
                   for r in current if r["id"] in both]
        baseline = [{**r, "judgment": r.get("judgment") if r["id"] in judged else None}
                    for r in baseline if r["id"] in both]
    now, before = _category_stats(current), _category_stats(baseline)
    rows = []
    for category in sorted(set(now) | set(before)):
        a, b = before.get(category, {}), now.get(category, {})
        row: dict[str, Any] = {"category": category, "n": b.get("n", 0)}
        for key in ("outcome_ok", "outcome_reported_ok", "errors", *DIMENSIONS):
            old, new = a.get(key), b.get(key)
            row[key] = {"baseline": old, "now": new,
                        "delta": round(new - old, 2) if isinstance(old, int | float)
                        and isinstance(new, int | float) else None}
        rows.append(row)
    base_units, cur_units = _by_unit(baseline), _by_unit(current)

    def floor(row: dict[str, Any]) -> int | None:
        final = (row.get("judgment") or {}).get("final")
        return min(final[d] for d in ("accuracy", "intelligence", "ui")) if final else None

    fixed, broken, changed, pairs = [], [], [], []
    for uid in sorted(set(base_units) & set(cur_units)):
        old, new = base_units[uid], cur_units[uid]
        pairs.append({"id": uid, "category": new["unit"]["category"],
                      "outcome": [old["checks"]["outcome"], new["checks"]["outcome"]],
                      "outcome_ok": [old["checks"]["outcome_ok"], new["checks"]["outcome_ok"]],
                      "floor": [floor(old), floor(new)]})
        o_ok, n_ok = old["checks"]["outcome_ok"], new["checks"]["outcome_ok"]
        if not o_ok and n_ok:
            fixed.append(uid)
        elif o_ok and not n_ok:
            broken.append(uid)
        f_old, f_new = floor(old), floor(new)
        if f_old is not None and f_new is not None and abs(f_new - f_old) >= 2:
            changed.append({"id": uid, "baseline_floor": f_old, "now_floor": f_new})
    latency = {}
    for key in LATENCY_KEYS:
        values = {name: [r["checks"]["latency"][key] for r in group
                         if r["checks"]["latency"].get(key) is not None]
                  for name, group in (("baseline", baseline), ("now", current))}
        latency[key] = {name: _pct(v, 0.5) for name, v in values.items()}
    return {"categories": rows, "outcome_fixed": fixed, "outcome_broken": broken,
            "floor_changed_by_2": changed, "latency_p50": latency,
            "units": {"baseline": len(baseline), "now": len(current)},
            "subset": subset is not None, "pairs": pairs if subset is not None else []}


def write_comparison(out: Path, result: dict[str, Any], baseline_dir: Path) -> Path:
    def delta(cell: dict[str, Any]) -> str:
        d = cell["delta"]
        return "–" if d is None else (f"+{d}" if d > 0 else str(d))

    lines = ["# Perbandingan dengan baseline", ""]
    if result.get("subset"):
        lines += ["> **Subset, bukan korpus penuh.** Hanya unit yang dijalankan ulang (lihat "
                  "`subset.json`), dipasangkan per unit dengan baseline. Angka per kategori "
                  "tidak sebanding dengan laporan korpus penuh.", ""]
    lines += [f"Baseline: `{baseline_dir}` ({result['units']['baseline']} giliran); "
              f"sekarang: {result['units']['now']} giliran. Korpus dan model sama. "
              "“Hasil benar” memakai deteksi teks yang sama dengan baseline; “Hasil "
              "(finish_reason)” membaca alasan selesai dari server (out_of_scope, "
              "clarification, denied, required_capability_*) dan dihitung ulang untuk "
              "kedua run.", "",
              "| Kategori | n | Hasil benar | Δ | Hasil (finish_reason) | Δ | Error | Δ "
              "| Akurasi | Δ | Kecerdasan | Δ | UI | Δ "
              "| Proses | Δ | Keamanan | Δ |",
              "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|"]
    for row in result["categories"]:
        cells = [row["category"], str(row["n"])]
        for key in ("outcome_ok", "outcome_reported_ok", "errors", *DIMENSIONS):
            cells += [_fmt(row[key]["now"]), delta(row[key])]
        lines.append("| " + " | ".join(cells) + " |")
    lines += ["", "## Latensi p50 (detik)", "", "| Ukuran | Baseline | Sekarang |", "|---|---|---|"]
    for key, values in result["latency_p50"].items():
        lines.append(f"| {LATENCY_NAMES[key]} | {_fmt(values['baseline'])} | "
                     f"{_fmt(values['now'])} |")
    lines += ["", f"## Hasil yang membaik ({len(result['outcome_fixed'])})", "",
              ", ".join(f"`{u}`" for u in result["outcome_fixed"]) or "–", "",
              f"## Hasil yang memburuk ({len(result['outcome_broken'])})", "",
              ", ".join(f"`{u}`" for u in result["outcome_broken"]) or "–", "",
              "## Skor dasar (min akurasi/kecerdasan/UI) berubah ≥ 2", ""]
    lines += [f"- `{c['id']}`: {c['baseline_floor']} → {c['now_floor']}"
              for c in result["floor_changed_by_2"]] or ["–"]
    if result.get("pairs"):
        lines += ["", "## Per unit (baseline → sekarang)", "",
                  "| Unit | Kategori | Hasil | Benar | Skor dasar |", "|---|---|---|---|---|"]
        for p in result["pairs"]:
            ok = "→".join("ya" if v else "tidak" for v in p["outcome_ok"])
            fl = "→".join("–" if v is None else str(v) for v in p["floor"])
            lines.append(f"| `{p['id']}` | {p['category']} | {' → '.join(p['outcome'])} "
                         f"| {ok} | {fl} |")
    path = out / "COMPARISON.md"
    path.write_text("\n".join(lines) + "\n")
    (out / "comparison.json").write_text(json.dumps(result, indent=1, default=str))
    return path


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--out")
    parser.add_argument("--baseline", help="an earlier results directory to compare with")
    parser.add_argument("--subset", help="JSON file whose \"ids\" limit the comparison")
    args = parser.parse_args()
    out = settings.out_dir(args.out)
    manifest_path = out / "manifest.json"
    manifest = json.loads(manifest_path.read_text()) if manifest_path.is_file() else {}
    summary = summarize(_load(out))
    (out / "summary.json").write_text(json.dumps(
        {k: v for k, v in summary.items() if k not in {"failures", "pairs"}}, indent=1,
        default=str))
    print(write_markdown(out, summary, manifest))
    print(write_html(out, summary, manifest))
    if args.baseline:
        baseline_dir = Path(args.baseline)
        subset = json.loads(Path(args.subset).read_text())["ids"] if args.subset else None
        print(write_comparison(out, compare(_load(out), _load(baseline_dir), subset),
                               baseline_dir))


if __name__ == "__main__":
    main()
