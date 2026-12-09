"""Apache Ossie interchange: official Ossie YAML to and from a semantic view.

What: :func:`import_ossie_yaml` reads one Ossie document in the official
shape (``version`` and a ``semantic_model`` list) and gives the stored
semantic view definition, with every problem named by its YAML path.
:func:`export_ossie_yaml` writes a stored definition back as that document.

Why: LakeSpace semantic views follow the open standard (Apache Ossie,
incubating; formerly Open Semantic Interchange), so a model written for
another tool can be used as is and a LakeSpace view can move to any tool
that reads Ossie. ``SYSTEM$CREATE_SEMANTIC_VIEW_FROM_OSSIE_YAML`` and
``SYSTEM$READ_OSSIE_YAML_FROM_SEMANTIC_VIEW`` and the Semantic views page
use this module.

How: the pinned version is :data:`OSSIE_VERSION`, the stable release
(``core-spec/osi-schema.json`` at tag ``osi-0.1.1-rc1``). The document is
checked against that schema strictly: a key it does not define, a second
semantic model, a field or metric without an ``ANSI_SQL`` expression, or a
SQL query as a dataset source is an error at its path; nothing is dropped
silently. Other dialect entries and other vendors' ``custom_extensions`` are
kept, exported again and reported as warnings, because LakeSpace runs only
the ``ANSI_SQL`` expression. Settings LakeSpace has and Ossie 0.1.1 does not
(grain, cardinality, metric additivity, named filters and the like) travel
in one ``COMMON`` extension whose data is ``{"lakespace": {...}}``, so an
export imports back to the same definition. The stored definition is the
one :func:`app.modules.agents.semantic.ossie.parse_ossie` normalises.
"""

from __future__ import annotations

import copy
import json
import re
from dataclasses import dataclass, field
from typing import Any

import yaml  # type: ignore[import-untyped]

from app.modules.agents.semantic.ossie import parse_ossie
from app.modules.assistant.skills import contains_credential_shape

#: The Ossie version LakeSpace reads and writes.
OSSIE_VERSION = "0.1.1"
#: The largest document accepted, in characters.
MAX_DOCUMENT_CHARS = 1_000_000

DIALECTS = ("ANSI_SQL", "SNOWFLAKE", "MDX", "TABLEAU", "DATABRICKS", "MAQL")
VENDORS = ("COMMON", "SNOWFLAKE", "SALESFORCE", "DBT", "DATABRICKS", "GOODDATA")
#: The dialect LakeSpace runs.
RUN_DIALECT = "ANSI_SQL"
#: The vendor and key of LakeSpace's own extension.
LAKESPACE_VENDOR = "COMMON"
LAKESPACE_KEY = "lakespace"

#: The keys Ossie 0.1.1 defines at each level (``additionalProperties: false``).
DOCUMENT_KEYS = ("version", "dialects", "vendors", "semantic_model")
MODEL_KEYS = (
    "name", "description", "ai_context", "datasets", "relationships", "metrics",
    "custom_extensions",
)
DATASET_KEYS = (
    "name", "source", "primary_key", "unique_keys", "description", "ai_context", "fields",
    "custom_extensions",
)
FIELD_KEYS = (
    "name", "expression", "dimension", "label", "description", "ai_context",
    "custom_extensions",
)
RELATIONSHIP_KEYS = (
    "name", "from", "to", "from_columns", "to_columns", "ai_context", "custom_extensions",
)
METRIC_KEYS = ("name", "expression", "description", "ai_context", "custom_extensions")

_IDENT = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,127}$")
_QUERY = re.compile(r"^\s*(SELECT|WITH)\b", re.IGNORECASE)


@dataclass(frozen=True)
class Problem:
    """One problem with the document, at its YAML path."""

    path: str
    message: str

    def as_dict(self) -> dict[str, str]:
        return {"path": self.path, "message": self.message}

    def __str__(self) -> str:
        return f"{self.path}: {self.message}" if self.path else self.message


@dataclass
class ImportResult:
    """The stored definition, or the errors that keep it from being one."""

    definition: dict[str, Any] | None = None
    errors: list[Problem] = field(default_factory=list)
    warnings: list[Problem] = field(default_factory=list)

    @property
    def valid(self) -> bool:
        return self.definition is not None and not self.errors

    @property
    def name(self) -> str | None:
        return str(self.definition["name"]) if self.definition else None

    def as_dict(self) -> dict[str, Any]:
        return {
            "valid": self.valid,
            "name": self.name,
            "errors": [p.as_dict() for p in self.errors],
            "warnings": [p.as_dict() for p in self.warnings],
        }


# ── Import ─────────────────────────────────────────────────────


def import_ossie_yaml(text: str) -> ImportResult:
    """Read one Ossie 0.1.1 document as a stored semantic view definition."""
    result = ImportResult()
    if not isinstance(text, str) or not text.strip():
        result.errors.append(Problem("", "The Ossie YAML is empty"))
        return result
    if len(text) > MAX_DOCUMENT_CHARS:
        result.errors.append(
            Problem("", f"The Ossie YAML is longer than {MAX_DOCUMENT_CHARS:,} characters")
        )
        return result
    if contains_credential_shape(text):
        result.errors.append(Problem(
            "", "The Ossie YAML contains a credential-shaped value; semantic models must "
            "not carry credentials",
        ))
        return result
    try:
        document = yaml.safe_load(text)
    except yaml.YAMLError as exc:
        mark = getattr(exc, "problem_mark", None)
        where = f" at line {mark.line + 1}, column {mark.column + 1}" if mark else ""
        result.errors.append(Problem("", f"The text is not valid YAML{where}"))
        return result
    if not isinstance(document, dict):
        result.errors.append(Problem("", "An Ossie document is a mapping"))
        return result

    checker = _Checker(result)
    model = checker.document(document)
    if model is None or result.errors:
        return result
    flat = _flat_model(model)
    parsed = parse_ossie(
        yaml.safe_dump(flat, sort_keys=False, allow_unicode=True), raise_on_error=False,
    )
    if not parsed.valid:
        result.errors.extend(Problem("semantic_model[0]", e) for e in parsed.errors)
        return result
    definition = parsed.as_dict()
    try:
        from app.modules.agents.semantic.ir import SemanticModelIR

        SemanticModelIR.from_ossie(definition)
    except ValueError as exc:
        result.errors.append(Problem("semantic_model[0]", str(exc)))
        return result
    result.definition = definition
    return result


def _at(path: str, key: str) -> str:
    """The YAML path of ``key`` under ``path``."""
    return f"{path}.{key}" if path else key


class _Checker:
    """Checks a document against the Ossie 0.1.1 schema, collecting problems."""

    def __init__(self, result: ImportResult) -> None:
        self.result = result

    def error(self, path: str, message: str) -> None:
        self.result.errors.append(Problem(path, message))

    def warn(self, path: str, message: str) -> None:
        self.result.warnings.append(Problem(path, message))

    def keys(self, item: dict, allowed: tuple[str, ...], path: str) -> None:
        for key in item:
            if key not in allowed:
                where = f"{_at(path, key)}" if path else str(key)
                self.error(where, f"Ossie {OSSIE_VERSION} does not define {key!r} here; "
                           f"the keys are {', '.join(allowed)}")

    def text(self, item: dict, key: str, path: str, *, required: bool = False) -> str | None:
        value = item.get(key)
        if value is None:
            if required:
                self.error(f"{_at(path, key)}", f"{key!r} is required")
            return None
        if not isinstance(value, str) or (required and not value.strip()):
            self.error(f"{_at(path, key)}", f"{key!r} must be text")
            return None
        return value

    def texts(self, item: dict, key: str, path: str, *, required: bool = False) -> list[str]:
        value = item.get(key)
        if value is None:
            if required:
                self.error(f"{_at(path, key)}", f"{key!r} is required")
            return []
        if not isinstance(value, list) or not all(isinstance(v, str) for v in value):
            self.error(f"{_at(path, key)}", f"{key!r} must be a list of text values")
            return []
        if required and not value:
            self.error(f"{_at(path, key)}", f"{key!r} needs at least one value")
        return value

    def mappings(self, item: dict, key: str, path: str, *, required: bool = False) -> list:
        value = item.get(key)
        if value is None:
            if required:
                self.error(f"{_at(path, key)}", f"{key!r} is required")
            return []
        if not isinstance(value, list):
            self.error(f"{_at(path, key)}", f"{key!r} must be a list")
            return []
        if required and not value:
            self.error(f"{_at(path, key)}", f"{key!r} needs at least one entry")
        out = []
        for index, entry in enumerate(value):
            if isinstance(entry, dict):
                out.append((f"{_at(path, key)}[{index}]", entry))
            else:
                self.error(f"{_at(path, key)}[{index}]", "each entry is a mapping")
        return out

    def ai_context(self, item: dict, path: str) -> None:
        value = item.get("ai_context")
        if value is None or isinstance(value, str):
            return
        if not isinstance(value, dict):
            self.error(f"{path}.ai_context", "'ai_context' is text or a mapping")
            return
        for key in ("synonyms", "examples"):
            entries = value.get(key)
            if entries is not None and not (
                isinstance(entries, list) and all(isinstance(e, str) for e in entries)
            ):
                self.error(f"{path}.ai_context.{key}", f"{key!r} must be a list of text values")
        if value.get("instructions") is not None and not isinstance(value["instructions"], str):
            self.error(f"{path}.ai_context.instructions", "'instructions' must be text")

    def extensions(self, item: dict, path: str) -> None:
        for where, extension in self.mappings(item, "custom_extensions", path):
            self.keys(extension, ("vendor_name", "data"), where)
            vendor = extension.get("vendor_name")
            data = extension.get("data")
            if vendor not in VENDORS:
                self.error(f"{where}.vendor_name",
                           f"'vendor_name' is one of {', '.join(VENDORS)}")
                continue
            if not isinstance(data, str):
                self.error(f"{where}.data", "'data' is a JSON string")
                continue
            if _lakespace_data(extension) is not None:
                continue
            if _lakespace_key_present(data):
                self.error(f"{where}.data", "the LakeSpace extension data is not valid")
                continue
            self.warn(where, f"A {vendor} extension is kept and exported again; "
                      "LakeSpace does not use it")

    def expression(self, item: dict, path: str) -> None:
        expression = item.get("expression")
        where = f"{path}.expression"
        before = len(self.result.errors)
        if not isinstance(expression, dict):
            self.error(where, "'expression' is required, with a 'dialects' list")
            return
        self.keys(expression, ("dialects",), where)
        entries = self.mappings(expression, "dialects", where, required=True)
        runnable = False
        others: list[str] = []
        for entry_path, entry in entries:
            self.keys(entry, ("dialect", "expression"), entry_path)
            dialect = entry.get("dialect")
            text = entry.get("expression")
            if dialect not in DIALECTS:
                self.error(f"{entry_path}.dialect", f"'dialect' is one of {', '.join(DIALECTS)}")
                continue
            if not isinstance(text, str) or not text.strip():
                self.error(f"{entry_path}.expression", "'expression' must be text")
                continue
            if dialect == RUN_DIALECT:
                runnable = True
            else:
                others.append(dialect)
        if entries and not runnable and len(self.result.errors) == before:
            self.error(f"{where}.dialects",
                       f"LakeSpace runs {RUN_DIALECT} expressions; add an {RUN_DIALECT} entry")
        if others and runnable:
            self.warn(f"{where}.dialects",
                      f"{', '.join(others)} kept for export; LakeSpace runs the "
                      f"{RUN_DIALECT} expression")

    def document(self, document: dict) -> dict | None:
        if "semantic_model" not in document and ("datasets" in document or "name" in document):
            self.error("semantic_model", "An Ossie document lists its model under "
                       "'semantic_model'; write the model as its first entry")
            return None
        self.keys(document, DOCUMENT_KEYS, "")
        version = document.get("version")
        if version is None:
            self.error("version", f"'version' is required; LakeSpace reads Ossie {OSSIE_VERSION}")
        elif str(version) != OSSIE_VERSION:
            self.error("version", f"Ossie {version} is not supported; LakeSpace reads Ossie "
                       f"{OSSIE_VERSION}, the stable release")
        for key, allowed in (("dialects", DIALECTS), ("vendors", VENDORS)):
            values = document.get(key)
            if values is None:
                continue
            if not isinstance(values, list):
                self.error(key, f"{key!r} must be a list")
                continue
            for index, value in enumerate(values):
                if value not in allowed:
                    self.error(f"{key}[{index}]", f"one of {', '.join(allowed)}")
        if "semantic_model" not in document:
            self.error("semantic_model", "'semantic_model' is required")
            return None
        models = self.mappings(document, "semantic_model", "", required=True)
        if len(models) > 1:
            self.error("semantic_model[1]", "One call creates one semantic view; put each "
                       "semantic model in its own file")
        if not models:
            return None
        path, model = models[0]
        self.model(model, path)
        return model

    def model(self, model: dict, path: str) -> None:
        self.keys(model, MODEL_KEYS, path)
        name = self.text(model, "name", path, required=True)
        if name is not None and not _IDENT.fullmatch(name):
            self.error(f"{path}.name", "The view name starts with a letter or '_' and has "
                       "only letters, digits and '_'")
        self.text(model, "description", path)
        self.ai_context(model, path)
        self.extensions(model, path)
        names: set[str] = set()
        for dataset_path, dataset in self.mappings(model, "datasets", path, required=True):
            self.dataset(dataset, dataset_path, names)
        for rel_path, rel in self.mappings(model, "relationships", path):
            self.relationship(rel, rel_path, names)
        metric_names: set[str] = set()
        for metric_path, metric in self.mappings(model, "metrics", path):
            self.keys(metric, METRIC_KEYS, metric_path)
            metric_name = self.text(metric, "name", metric_path, required=True)
            if metric_name in metric_names:
                self.error(f"{metric_path}.name", f"metric {metric_name!r} is defined twice")
            if metric_name:
                metric_names.add(metric_name)
            self.text(metric, "description", metric_path)
            self.ai_context(metric, metric_path)
            self.extensions(metric, metric_path)
            self.expression(metric, metric_path)

    def dataset(self, dataset: dict, path: str, names: set[str]) -> None:
        self.keys(dataset, DATASET_KEYS, path)
        name = self.text(dataset, "name", path, required=True)
        if name in names:
            self.error(f"{path}.name", f"dataset {name!r} is defined twice")
        if name:
            names.add(name)
        source = self.text(dataset, "source", path, required=True)
        if source is not None:
            if _QUERY.match(source):
                self.error(f"{path}.source", "A SQL query is not a LakeSpace dataset source; "
                           "create a view for the query and name the view")
            elif len(source.split(".")) not in (2, 3) or not all(
                _IDENT.fullmatch(part) for part in source.split(".")
            ):
                self.error(f"{path}.source", "The source is a table or view name, "
                           "'<database>.<schema>.<table>' or '<schema>.<table>', without quotes")
        self.texts(dataset, "primary_key", path)
        unique = dataset.get("unique_keys")
        if unique is not None and not (
            isinstance(unique, list)
            and all(isinstance(k, list) and all(isinstance(c, str) for c in k) for k in unique)
        ):
            self.error(f"{path}.unique_keys", "'unique_keys' is a list of column lists")
        self.text(dataset, "description", path)
        self.ai_context(dataset, path)
        self.extensions(dataset, path)
        fields: set[str] = set()
        for field_path, item in self.mappings(dataset, "fields", path):
            self.keys(item, FIELD_KEYS, field_path)
            field_name = self.text(item, "name", field_path, required=True)
            if field_name in fields:
                self.error(f"{field_path}.name", f"field {field_name!r} is defined twice")
            if field_name:
                fields.add(field_name)
            dimension = item.get("dimension")
            if dimension is not None:
                if not isinstance(dimension, dict):
                    self.error(f"{field_path}.dimension", "'dimension' is a mapping")
                else:
                    self.keys(dimension, ("is_time",), f"{field_path}.dimension")
                    if "is_time" in dimension and not isinstance(dimension["is_time"], bool):
                        self.error(f"{field_path}.dimension.is_time",
                                   "'is_time' is true or false")
            for key in ("label", "description"):
                self.text(item, key, field_path)
            self.ai_context(item, field_path)
            self.extensions(item, field_path)
            self.expression(item, field_path)

    def relationship(self, rel: dict, path: str, names: set[str]) -> None:
        self.keys(rel, RELATIONSHIP_KEYS, path)
        self.text(rel, "name", path, required=True)
        for side in ("from", "to"):
            target = self.text(rel, side, path, required=True)
            if target is not None and target not in names:
                self.error(f"{path}.{side}", f"no dataset is named {target!r}")
        left = self.texts(rel, "from_columns", path, required=True)
        right = self.texts(rel, "to_columns", path, required=True)
        if left and right and len(left) != len(right):
            self.error(f"{path}.to_columns", "'from_columns' and 'to_columns' must have the "
                       "same number of columns")
        self.ai_context(rel, path)
        self.extensions(rel, path)


def _lakespace_key_present(data: str) -> bool:
    try:
        value = json.loads(data)
    except ValueError:
        return False
    return isinstance(value, dict) and LAKESPACE_KEY in value


def _lakespace_data(extension: Any) -> dict[str, Any] | None:
    """The settings of a LakeSpace extension, or ``None`` for any other one."""
    if not isinstance(extension, dict) or extension.get("vendor_name") != LAKESPACE_VENDOR:
        return None
    try:
        value = json.loads(str(extension.get("data")))
    except ValueError:
        return None
    if not isinstance(value, dict) or set(value) != {LAKESPACE_KEY}:
        return None
    settings = value[LAKESPACE_KEY]
    return settings if isinstance(settings, dict) else None


def _split_extensions(item: dict) -> tuple[dict[str, Any], list[dict]]:
    """LakeSpace's settings and the other extensions of one item."""
    settings: dict[str, Any] = {}
    others: list[dict] = []
    for extension in item.get("custom_extensions") or []:
        data = _lakespace_data(extension)
        if data is None:
            others.append(copy.deepcopy(extension))
        else:
            settings.update(data)
    return settings, others


def _flat_item(item: dict, keys: tuple[str, ...]) -> dict[str, Any]:
    """An Ossie item in the stored shape: its own keys, then LakeSpace's."""
    settings, others = _split_extensions(item)
    flat = {
        key: copy.deepcopy(item[key])
        for key in keys
        if key in item and key not in {"custom_extensions", "expression"}
    }
    if isinstance(item.get("expression"), dict):
        entries = item["expression"].get("dialects") or []
        flat["expression"] = {
            "dialects": [e for e in entries if e.get("dialect") == RUN_DIALECT][:1]
        }
        other = [
            {"dialect": e["dialect"], "expression": e["expression"]}
            for e in entries
            if e.get("dialect") != RUN_DIALECT
        ]
        if other:
            flat["other_dialects"] = other
    if others:
        flat["custom_extensions"] = others
    flat.update(copy.deepcopy(settings))
    return flat


def _flat_model(model: dict) -> dict[str, Any]:
    """The model in the shape ``parse_ossie`` reads."""
    flat = _flat_item(model, MODEL_KEYS)
    flat["version"] = OSSIE_VERSION
    flat["datasets"] = []
    for dataset in model.get("datasets") or []:
        item = _flat_item(dataset, DATASET_KEYS)
        item["fields"] = [_flat_item(f, FIELD_KEYS) for f in dataset.get("fields") or []]
        flat["datasets"].append(item)
    flat["relationships"] = [
        {"cardinality": "many_to_one", **_flat_item(rel, RELATIONSHIP_KEYS)}
        for rel in model.get("relationships") or []
    ]
    flat["metrics"] = [_flat_item(m, METRIC_KEYS) for m in model.get("metrics") or []]
    return flat


# ── Export ─────────────────────────────────────────────────────


def _defaults() -> dict[str, dict[str, Any]]:
    """What ``parse_ossie`` stores for an item that sets nothing, per level."""
    minimal = {
        "version": OSSIE_VERSION,
        "name": "m",
        "datasets": [{"name": "d", "source": "a.b", "fields": [
            {"name": "f", "expression": {"dialects": [
                {"dialect": RUN_DIALECT, "expression": "f"}]}}]}],
        "relationships": [{"name": "r", "from": "d", "to": "d", "from_columns": ["f"],
                           "to_columns": ["f"]}],
        "metrics": [{"name": "x", "expression": {"dialects": [
            {"dialect": RUN_DIALECT, "expression": "COUNT(*)"}]}}],
    }
    stored = parse_ossie(yaml.safe_dump(minimal), raise_on_error=True).as_dict()
    dataset = stored["datasets"][0]
    return {
        "model": stored,
        "dataset": dataset,
        "field": dataset["fields"][0],
        "relationship": stored["relationships"][0],
        "metric": stored["metrics"][0],
    }


def _expression(item: dict) -> dict[str, Any]:
    text = item.get("expression")
    run = text if isinstance(text, str) and text else str(item.get("name") or "")
    entries: list[dict[str, Any]] = [{"dialect": RUN_DIALECT, "expression": run}]
    for other in item.get("other_dialects") or []:
        if isinstance(other, dict):
            entries.append({"dialect": other.get("dialect"),
                            "expression": other.get("expression")})
    return {"dialects": entries}


def _export_item(
    item: dict, keys: tuple[str, ...], default: dict[str, Any], *, skip: tuple[str, ...] = (),
) -> dict[str, Any]:
    """One stored item as Ossie: its Ossie keys, the rest in LakeSpace's extension."""
    out: dict[str, Any] = {}
    settings: dict[str, Any] = {}
    for key in keys:
        if key in {"custom_extensions", "expression", *skip}:
            continue
        value = item.get(key)
        if value is None or value == "" or value == []:
            if key in item and key in default and value != default.get(key):
                settings[key] = value
            continue
        out[key] = copy.deepcopy(value)
    if "expression" in keys:
        out["expression"] = _expression(item)
    if "ai_context" in out and not _valid_ai_context(out["ai_context"]):
        # Ossie's examples are questions as text; LakeSpace's may carry a
        # plan. Other tools read the text part; the import restores the rest.
        settings["ai_context"] = copy.deepcopy(out["ai_context"])
        out["ai_context"] = _plain_ai_context(out["ai_context"])
    for key, value in item.items():
        if key in keys or key in skip or key in {"other_dialects", "version"}:
            continue
        if key in default and value == default[key]:
            continue
        settings[key] = copy.deepcopy(value)
    extensions = [copy.deepcopy(e) for e in item.get("custom_extensions") or []
                  if isinstance(e, dict)]
    if settings:
        extensions.append({
            "vendor_name": LAKESPACE_VENDOR,
            "data": json.dumps({LAKESPACE_KEY: settings}, sort_keys=True, default=str),
        })
    if extensions:
        out["custom_extensions"] = extensions
    return out


def _valid_ai_context(value: Any) -> bool:
    if isinstance(value, str):
        return True
    if not isinstance(value, dict):
        return False
    for key in ("synonyms", "examples"):
        entries = value.get(key)
        if entries is not None and not (
            isinstance(entries, list) and all(isinstance(e, str) for e in entries)
        ):
            return False
    return value.get("instructions") is None or isinstance(value["instructions"], str)


def _plain_ai_context(value: Any) -> Any:
    """The part of an ``ai_context`` Ossie 0.1.1 can hold."""
    if not isinstance(value, dict):
        return str(value)
    plain: dict[str, Any] = {}
    if isinstance(value.get("instructions"), str):
        plain["instructions"] = value["instructions"]
    for key in ("synonyms", "examples"):
        entries = value.get(key)
        if isinstance(entries, list):
            texts = [
                e if isinstance(e, str) else str(e.get("question"))
                for e in entries
                if isinstance(e, str) or (isinstance(e, dict) and e.get("question"))
            ]
            if texts:
                plain[key] = texts
    return plain


def export_ossie_document(definition: dict[str, Any]) -> dict[str, Any]:
    """A stored definition as one Ossie 0.1.1 document."""
    defaults = _defaults()
    model = _export_item(
        definition, MODEL_KEYS, defaults["model"],
        skip=("datasets", "relationships", "metrics"),
    )
    datasets = []
    for dataset in definition.get("datasets") or []:
        out = _export_item(dataset, DATASET_KEYS, defaults["dataset"], skip=("fields",))
        fields = []
        for item in dataset.get("fields") or []:
            exported = _export_item(item, FIELD_KEYS, defaults["field"], skip=("dimension",))
            dimension = item.get("dimension")
            if isinstance(dimension, dict) and set(dimension) <= {"is_time"} and all(
                isinstance(v, bool) for v in dimension.values()
            ):
                exported["dimension"] = dict(dimension)
            elif dimension is not None:
                _add_setting(exported, "dimension", dimension)
            fields.append(_ordered(exported, FIELD_KEYS))
        if fields:
            out["fields"] = fields
        # The stored grain defaults to the primary key; an equal one is not
        # a setting of its own.
        _drop_setting(out, "grain", {"keys": dataset.get("primary_key") or []}, dataset)
        datasets.append(_ordered(out, DATASET_KEYS))
    model["datasets"] = datasets
    relationships = []
    for rel in definition.get("relationships") or []:
        out = _export_item(rel, RELATIONSHIP_KEYS, defaults["relationship"])
        _drop_setting(out, "cardinality", "many_to_one", rel)
        relationships.append(_ordered(out, RELATIONSHIP_KEYS))
    if relationships:
        model["relationships"] = relationships
    metrics = [
        _ordered(_export_item(m, METRIC_KEYS, defaults["metric"]), METRIC_KEYS)
        for m in definition.get("metrics") or []
    ]
    if metrics:
        model["metrics"] = metrics
    return {"version": OSSIE_VERSION, "semantic_model": [_ordered(model, MODEL_KEYS)]}


def _settings_of(out: dict) -> dict[str, Any] | None:
    for extension in out.get("custom_extensions") or []:
        data = _lakespace_data(extension)
        if data is not None:
            return data
    return None


def _write_settings(out: dict, settings: dict[str, Any]) -> None:
    others = [e for e in out.get("custom_extensions") or [] if _lakespace_data(e) is None]
    if settings:
        others.append({
            "vendor_name": LAKESPACE_VENDOR,
            "data": json.dumps({LAKESPACE_KEY: settings}, sort_keys=True, default=str),
        })
    if others:
        out["custom_extensions"] = others
    else:
        out.pop("custom_extensions", None)


def _add_setting(out: dict, key: str, value: Any) -> None:
    settings = dict(_settings_of(out) or {})
    settings[key] = copy.deepcopy(value)
    _write_settings(out, settings)


def _drop_setting(out: dict, key: str, implied: Any, item: dict) -> None:
    """Leave out a setting whose value the import implies anyway."""
    settings = _settings_of(out)
    if key in item and item[key] == implied:
        if settings is not None and key in settings:
            settings = {k: v for k, v in settings.items() if k != key}
            _write_settings(out, settings)
    elif key in item and (settings is None or key not in settings):
        _add_setting(out, key, item[key])


def _ordered(item: dict, keys: tuple[str, ...]) -> dict[str, Any]:
    return {key: item[key] for key in keys if key in item}


def export_ossie_yaml(definition: dict[str, Any]) -> str:
    """A stored definition as Ossie 0.1.1 YAML."""
    return yaml.safe_dump(
        export_ossie_document(definition), sort_keys=False, allow_unicode=True, width=100,
    )
