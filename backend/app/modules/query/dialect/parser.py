"""@stage SQL dialect — parse, translate, inject credentials, detect formats.

LakeSpace's custom SQL dialect: @stage_name.path.file.csv
Translates to StarRocks FILES() function with auto-detected format + injected credentials.

Examples:
    SELECT * FROM @stage1.data.csv
    → SELECT * FROM FILES('path'='s3://bucket/prefix/data.csv', 'format'='csv', creds...)

    SELECT * FROM @silver.stage1.folder.file.parquet
    → SELECT * FROM FILES('path'='s3://.../folder/file.parquet', 'format'='parquet', creds...)

The stage registry is built from the **ANTLR4 parse tree** (NOVA-126 / 109-B),
not from a regex over the raw text. ``StarRocks.g4`` carries a LakeSpace
``stageReference`` rule in ``relationPrimary`` (added by NOVA-125 / 109-A), so a
``@stage`` is a stage exactly where the grammar says a table may stand. That is
what closes the NOVA-17 parse defects this slice owns:

* a ``@stage`` inside a string literal or a comment is one token to the lexer and
  never a ``stageReference`` node, so it cannot become a false positive;
* ``@@version`` is the engine's ``systemVariable`` (two ``AT`` tokens), never a
  stage;
* the slash path ``@stage1/folder/x.csv`` and the glob ``@stage1.data/*.csv``
  are a single ``stageReference`` node, so the reference is detected whole
  instead of leaving a dangling ``/folder/x.csv`` / ``*.csv`` fragment that
  corrupts the SQL after translation.

This module owns only the *parse*: the translator and the credential injector
stay LakeSpace's (``translator.py``, ``sql_pipeline.py``).

``LIST`` and ``COPY INTO`` are the two LakeSpace surfaces the vendored StarRocks 4.1
grammar does not model (``LIST`` does not exist in StarRocks; ``COPY INTO`` is
4.2+). They are recognised by a **token scan of the statement prefix** — never a
regex over the text — and their stage references still come from the grammar's
``stageReference`` rule wherever the grammar can see them. The recovery is
documented on :func:`_nova_surface_stage_refs`.
"""

from __future__ import annotations

from dataclasses import dataclass
from enum import Enum

from antlr4 import CommonTokenStream, Token
from antlr4.error.ErrorListener import ErrorListener

from app.sql_dialect.grammar import StarRocksLexer
from app.sql_frontend.antlr_utils import (
    CaseInsensitiveInputStream as CaseInsensitiveInputStream,
)
from app.sql_frontend.antlr_utils import (
    walk_nodes as _walk_nodes,
)
from app.sql_frontend.stage_parser import (
    StageReference,
    _build_reference,
)
from app.sql_frontend.stage_parser import (
    _decimal_atom_parts as _decimal_atom_parts,
)
from app.sql_frontend.stage_parser import (
    _stage_path_atom_glue as _stage_path_atom_glue,
)
from app.sql_frontend.stage_parser import (
    _stage_segment_parts as _stage_segment_parts,
)
from app.sql_frontend.stage_parser import (
    stage_reference_from_atom as _stage_reference_from_atom,
)


class CommandType(Enum):
    """Types of SQL commands that can contain @stage references."""

    STAGE_QUERY = "stage_query"  # SELECT FROM @stage
    STAGE_BROWSE = "stage_browse"  # LIST FILES @stage
    STAGE_LOAD = "stage_load"  # COPY INTO table FROM @stage
    STAGE_EXPORT = "stage_export"  # COPY INTO @stage FROM table
    STAGE_UNLOAD = "stage_unload"  # INSERT INTO FILES / INTO OUTFILE / EXPORT to '@stage/...'
    STAGE_BROKER_LOAD = "stage_broker_load"  # LOAD LABEL ... DATA INFILE("@stage/...")
    STAGE_REPOSITORY = "stage_repository"  # CREATE REPOSITORY ... ON LOCATION "@stage/..."
    REGULAR = "regular"  # No @stage references


class UnsupportedStageCommandError(ValueError):
    """Compatibility exception for callers rejecting unsupported stage forms."""


class StageParseError(ValueError):
    """A syntax error carrying the engine's exact ``line:col`` position.

    ``str(error)`` is ``"<line>:<col> <message>"`` — the position prefix is what
    lets a caller point at *where* the statement is malformed instead of a bare
    "parse failed". The message never contains a credential: it is produced
    before any translation or injection runs.
    """

    def __init__(self, line: int, column: int, message: str) -> None:
        self.line = line
        self.column = column
        self.message = message
        super().__init__(f"{line}:{column} {message}")


@dataclass
class ParsedSQL:
    """Result of parsing a SQL statement."""

    command_type: CommandType
    stage_refs: list[StageReference]
    original_sql: str
    base_sql: str  # SQL without @stage references (for translation)
    errors: list[StageParseError]


#: File extensions that name a file rather than a directory segment.
_FILE_EXTENSIONS = {
    "csv",
    "tsv",
    "json",
    "parquet",
    "orc",
    "avro",
    "txt",
    "gz",
    "bz2",
    "snappy",
    "zstd",
    "lzo",
    "xlsx",
    "xls",
    "xml",
    "log",
    "sql",
    "ndjson",
    "jsonl",
}

#: The grammar's ``stageReference`` path separators, by token type. The token
#: text is compared, not the generated constant, so this survives a grammar
#: regeneration that renumbers the tokens.
_STAGE_SEPARATORS = frozenset({".", "/"})


class _RecordingErrorListener(ErrorListener):
    """Compatibility listener for the semantic-expression entrypoint."""

    def __init__(self) -> None:
        self.errors: list[StageParseError] = []

    def syntaxError(self, recognizer, offendingSymbol, line, column, msg, e):  # noqa: N802
        self.errors.append(StageParseError(line, column, "Unexpected or missing SQL token"))


def _lex(sql: str) -> CommonTokenStream:
    """Lex ``sql`` into a token stream, dropping whitespace and comments.

    Channel choice is the lexer's: ``StarRocksLexer`` sends comments to the
    hidden channel, so ``token.text`` below is always live SQL. That is what
    makes a ``@stage`` in a comment invisible to the token scan, exactly as it
    is to the parser.
    """
    from app.sql_frontend.parser import tokenize_sql

    stream, _ = tokenize_sql(sql)
    return stream


def _visible_tokens(stream: CommonTokenStream) -> list:
    """The default-channel tokens of ``stream`` in source order.

    Whitespace and comments sit on the hidden channel (``StarRocksLexer`` sends
    them there), so filtering on the channel is what makes the token list read
    like live SQL: ``COPY INTO`` is two adjacent tokens, and a ``@stage`` in a
    comment never appears at all.
    """
    return [
        token
        for token in stream.tokens
        if token.channel == Token.DEFAULT_CHANNEL
        and token.type not in (Token.EOF, Token.INVALID_TYPE)
    ]


def _parse_tree(sql: str):
    """Compatibility return shape for callers outside the production frontend."""
    from app.sql_frontend.parser import parse_tree

    stream, tree, diagnostics = parse_tree(sql)
    return (
        stream,
        tree,
        [
            StageParseError(diagnostic.line, diagnostic.column, diagnostic.message)
            for diagnostic in diagnostics
        ],
    )


def _find_stage_atoms(tree) -> list:
    """Every ``StageAtomContext`` in ``tree``, in source order.

    A plain recursive walk rather than a visitor: the registry only needs the
    nodes, and this keeps the dependency surface to the generated node types.
    """
    return [node for node in _walk_nodes(tree) if type(node).__name__ == "StageAtomContext"]


# ---------------------------------------------------------------------------
# Command classification
# ---------------------------------------------------------------------------

#: Statement node kinds whose first token is the whole discriminator. The
#: grammar already proved the shape, so membership is a classification, never a
#: validation. ``SingleStatementContext`` is the outermost wrapper every
#: statement carries; the *inner* concrete node names the command, so the
#: classifier reads the deepest one.
_QUERY_STATEMENTS = frozenset(
    {
        "QueryStatementContext",
        "ExplainStatementContext",
        "DescStatementContext",
        "ShowStmtContext",
        "ShowFunctionsStatementContext",
    }
)

_BROWSE_STATEMENTS = frozenset({"ShowStagesStatementContext"})

#: Tokens that may sit between ``COPY INTO`` and the operand it introduces.
_COPY_INTO_NOISE = frozenset({"TABLE", "FILES", "IF"})


#: Wrapper nodes that only carry the statement; the concrete command node is
#: their child. Classification must skip past them or every statement reads as
#: ``SingleStatementContext``.
_STATEMENT_WRAPPERS = frozenset({"SingleStatementContext", "StatementContext"})


def _first_statement(tree) -> object:
    """The first concrete statement node of ``tree``, or ``tree`` itself.

    ``sqlStatements`` wraps each statement in a ``SingleStatementContext`` and a
    ``StatementContext``; both are generic, so the classifier walks past them to
    the node that names the command (``QueryStatementContext``,
    ``ExplainStatementContext``, …).
    """
    fallback = tree
    for node in _walk_nodes(tree):
        name = type(node).__name__
        if name.endswith("StatementContext") and name not in _STATEMENT_WRAPPERS:
            return node
        if name.endswith("StatementContext"):
            fallback = node
    return fallback


def _texts(tokens: list) -> list[str]:
    return [token.text.upper() for token in tokens]


def detect_command_type(tree, token_texts: list[str]) -> CommandType:
    """Detect the type of SQL command from ``tree`` and its leading token texts.

    The tree has been validated by the grammar, so the statement *kind* decides
    the engine surfaces. The two LakeSpace-only surfaces (``LIST``, ``COPY INTO``) do
    not exist in the StarRocks grammar, so their statements parse as
    ``ErrorStatementContext`` and are classified from the leading tokens.
    ``token_texts`` is the visible-token prefix of the statement, supplied by
    :func:`parse_sql`; comparing text (not generated token constants) keeps the
    check stable across a grammar regeneration.
    """
    kind = type(_first_statement(tree)).__name__

    if token_texts[:1] == ["COPY"] and token_texts[1:2] == ["INTO"]:
        # Direction decides load vs export. ``COPY INTO @stage`` is an export;
        # the reference itself comes from the registry, so the ``@`` operand is
        # never guessed here.
        return CommandType.STAGE_LOAD

    if token_texts[:1] == ["LIST"]:
        return CommandType.STAGE_BROWSE

    if kind in _QUERY_STATEMENTS:
        return CommandType.STAGE_QUERY

    if kind in _BROWSE_STATEMENTS:
        return CommandType.STAGE_BROWSE

    return CommandType.REGULAR


def _direction_from_tokens(token_texts: list[str]) -> CommandType:
    """Load vs export for ``COPY INTO``, read from the token order.

    The stage's side of the statement is the operand position itself: ``FROM
    @stage`` is a load, ``INTO @stage`` an export. Both spellings appear in the
    token list, so the operator nearest ``@`` wins.
    """
    for index, text in enumerate(token_texts):
        if text == "@":
            before = token_texts[max(0, index - 4) : index]
            if "INTO" in before and "FROM" not in before:
                return CommandType.STAGE_EXPORT
            return CommandType.STAGE_LOAD
    return CommandType.STAGE_LOAD


# ---------------------------------------------------------------------------
# LakeSpace-surface recovery (LIST / COPY INTO)
# ---------------------------------------------------------------------------


def _nova_surface_stage_refs(sql: str) -> list[StageReference]:
    """Stage references in a LakeSpace surface the StarRocks grammar cannot parse.

    ``LIST`` and ``COPY INTO`` are LakeSpace commands with no rule in StarRocks 4.1.
    They are recognised by scanning the **token stream** of the statement for
    the grammar's own ``stageReference`` shape, so the reference grammar is
    still the single source of truth:

    * an ``@`` token begins a reference only when it is not the second ``@`` of
      a ``@@...`` system variable (``@@version`` stays a variable);
    * a reference runs over ``stageSegment`` atoms — an identifier, ``*``, an
      integer, or a decimal — joined by ``.`` / ``/``;
    * the scan only starts after the surface keyword, so a variable operand such
      as ``COPY INTO t (a) VALUES (@x)`` is never claimed.

    Comments and literals are already off the token stream, so a ``@stage`` in
    ``'FROM @x'`` or ``-- @x`` cannot appear here.
    """
    tokens = _visible_tokens(_lex(sql))
    for index, token in enumerate(tokens):
        if token.text.upper() in ("LIST", "COPY"):
            tokens = tokens[index:]
            break

    if not tokens:
        return []
    leading = [token.text.upper() for token in tokens[:3]]
    target_index: int | None = None
    if leading[:1] == ["LIST"]:
        target_index = 2 if leading[1:2] == ["FILES"] else 1
    elif leading[:2] == ["COPY", "INTO"]:
        if len(tokens) > 2 and tokens[2].text == "@":
            target_index = 2
        else:
            for index, token in enumerate(tokens[3:], start=3):
                if token.text.upper() == "FROM":
                    target_index = index + 1
                    break
    if target_index is None or target_index >= len(tokens):
        return []
    ref = _reference_from_tokens(tokens, target_index, sql)
    return [ref] if ref is not None else []


#: Token types whose text is a numeric path segment the lexer fused the leading
#: ``.`` separator into: ``.2024`` → ``DECIMAL_VALUE``, ``.2024_01`` →
#: ``DOT_IDENTIFIER``, ``.2e3`` → ``DOUBLE_VALUE`` (NOVA-132). The grammar's
#: ``fusedDecimal``/``decimalAtom`` accept all three; the token scan has to as
#: well, or the LakeSpace surfaces (``LIST``/``COPY INTO``) would stop the reference at
#: the stage name and leave ``.2024.csv`` dangling.
_FUSED_DECIMAL_TOKENS = frozenset(
    {
        StarRocksLexer.DECIMAL_VALUE,
        StarRocksLexer.DOT_IDENTIFIER,
        StarRocksLexer.DOUBLE_VALUE,
    }
)


def _fused_decimal_parts(token) -> list[str] | None:
    """Split a fused leading-dot numeric token into its path segments, or ``None``.

    ``DECIMAL_VALUE`` text comes in two shapes on this surface: leading (``.2024``
    — separator first, ``['2024']``) and trailing (``2.`` — separator last, after
    a hyphen, ``['2']``). ``DOT_IDENTIFIER`` is always leading (``.2024_01``), and
    ``DOUBLE_VALUE`` is the exponent form (``.2e3`` → ``['2e3']``). The split
    drops empty pieces, so the ``.`` is a separator and never a segment. Returns
    ``None`` when the token is not one of the fused numeric types.
    """
    if token.type not in _FUSED_DECIMAL_TOKENS:
        return None
    return [piece for piece in token.text.split(".") if piece]


def _is_segment_atom(token) -> bool:
    """Whether ``token`` can be one ``stageSegment`` atom.

    Mirrors the grammar's ``stagePathAtom``: an identifier (including a
    backquoted one), ``*``, an integer, or a decimal (``DECIMAL_VALUE`` /
    ``DOT_IDENTIFIER`` / ``DOUBLE_VALUE``). A keyword such as ``FROM`` parses as
    an identifier in the grammar, and the token type for the literal ``*`` is the
    same wherever it appears, so the test is on token text.
    """
    if token.text == "*":
        return True
    if token.type in (
        StarRocksLexer.INTEGER_VALUE,
        StarRocksLexer.DECIMAL_VALUE,
        StarRocksLexer.DOT_IDENTIFIER,
        StarRocksLexer.DOUBLE_VALUE,
    ):
        return True
    return _is_identifier_token(token)


def _is_identifier_token(token) -> bool:
    """Whether ``token`` is an identifier (bare, backquoted, or a keyword).

    StarRocks keywords are usable as identifiers, so the grammar's
    ``identifier`` rule accepts the reserved words too; the lexer tags them by
    keyword type. A token is an identifier when it is not a punctuation /
    operator / literal — checked structurally on the accepted character set,
    which is exactly what ``identifier`` allows (``[A-Za-z_][A-Za-z0-9_$]*``).
    """
    text = token.text
    if not text:
        return False
    if text.startswith("`") and text.endswith("`") and len(text) >= 2:
        return True
    head = text[0]
    if not (head.isalpha() or head == "_"):
        return False
    return all(char.isalnum() or char in "_$" for char in text)


# ---------------------------------------------------------------------------
# Public entry point
# ---------------------------------------------------------------------------


def parse_sql(sql: str) -> ParsedSQL:
    """Parse SQL and extract all @stage references.

    References come from the ANTLR4 parse tree: every ``StageAtomContext`` the
    vendored grammar produced is one ``StageReference``. There is no
    ``_STAGE_PATTERN`` / ``_AT_TOKEN`` candidate scan over the raw text and
    therefore nothing that can drift from the grammar.

    The two LakeSpace surfaces the grammar does not model (``LIST``, ``COPY INTO``)
    fall back to :func:`_nova_surface_stage_refs`, which scans the *token
    stream* for the same reference shape.

    A syntax error is recorded in ``ParsedSQL.errors`` with its exact
    ``line:col`` and the stage registry is left empty, so a statement LakeSpace could
    not parse travels the ordinary path and the engine answers with its own
    error rather than LakeSpace guessing at a rewrite from a partial tree.

    The translator lowers supported LIST/COPY forms to FILES-based reads and
    writes. Native StarRocks has no LIST statement; callers must use the shared
    translation pipeline rather than forwarding these surfaces unchanged.
    """
    if not sql.strip():
        return ParsedSQL(
            command_type=CommandType.REGULAR,
            stage_refs=[],
            original_sql=sql,
            base_sql=sql,
            errors=[],
        )

    if "@" not in sql:
        # Invariant this short-circuit relies on: every stage form the dialect
        # acts on carries a literal ``@`` — ``@stage1``, ``@stage1/``, the dotted
        # ``@stage1.data.csv``, the glob ``@stage1.data/*.csv``, and the ``LIST``
        # / ``COPY INTO`` LakeSpace surfaces. A statement with no ``@`` at all cannot
        # contain a stage, so ``stage_refs=[]`` and ``REGULAR`` are the grammar's
        # own answer and building the ANTLR4 tree would only re-derive it at a
        # ~50x p95 cost on the request path (AC-5 / NOVA-17). The test is the
        # literal character, not a regex: anything subtler reintroduces a
        # text-pattern source of truth, which is exactly what 109-B removes.
        return ParsedSQL(
            command_type=CommandType.REGULAR,
            stage_refs=[],
            original_sql=sql,
            base_sql=sql,
            errors=[],
        )

    stream, tree, errors = _parse_tree(sql)
    leading = _texts(_visible_tokens(stream)[:4])

    visible = _visible_tokens(stream)
    insert_stage = leading[:2] == ["INSERT", "INTO"] and len(visible) > 2 and visible[2].text == "@"
    nova_surface = leading[:1] in (["LIST"], ["COPY"]) or insert_stage
    if errors and not nova_surface:
        # A partial tree must not drive a rewrite: a missing token can make a
        # later ``@stage`` parse as something else, and the translator would then
        # rewrite the user's statement into a credential-bearing ``FILES()`` call
        # that is not the statement they wrote.
        return ParsedSQL(
            command_type=CommandType.REGULAR,
            stage_refs=[],
            original_sql=sql,
            base_sql=sql,
            errors=errors,
        )

    command_type = detect_command_type(tree, leading)

    if insert_stage:
        target = _reference_from_tokens(visible, 2, sql)
        stage_refs = [target] if target else []
        command_type = CommandType.STAGE_EXPORT
        if target:
            source = sql[target.end :]
            source_parsed = parse_sql(source.lstrip())
            if source_parsed.errors:
                errors.extend(source_parsed.errors)
            shift = target.end + len(source) - len(source.lstrip())
            for ref in source_parsed.stage_refs:
                ref.start += shift
                ref.end += shift
                ref.original_text = sql
                stage_refs.append(ref)
    elif nova_surface:
        stage_refs = _nova_surface_stage_refs(sql)
        if leading[1:2] == ["INTO"]:
            command_type = _direction_from_tokens(_all_token_texts(stream))
    else:
        stage_refs = [_stage_reference_from_atom(atom, sql) for atom in _find_stage_atoms(tree)]

    # A ``LIST``/``COPY`` with no stage reference is not a stage command at all.
    # Falling back to REGULAR (rather than keeping STAGE_BROWSE) routes it down
    # the ordinary path, where the engine answers its own syntax error naming the
    # keyword. That is not silent: the statement is passed through untouched and
    # fails visibly rather than guessing a stage destination or source.
    if not stage_refs:
        command_type = CommandType.REGULAR

    return ParsedSQL(
        command_type=command_type,
        stage_refs=stage_refs,
        original_sql=sql,
        base_sql=sql,
        errors=[],
    )


def _all_token_texts(stream: CommonTokenStream) -> list[str]:
    """Every visible token text of ``stream``, upper-cased."""
    return _texts(_visible_tokens(stream))


# ---------------------------------------------------------------------------
# Helpers for the MySQL proxy's session-variable substitution
# ---------------------------------------------------------------------------


def _token_index_at(tokens: list, position: int) -> int | None:
    """The index in ``tokens`` of the ``@`` token starting at ``position``."""
    for index, token in enumerate(tokens):
        if token.start == position:
            return index if token.text == "@" else None
        if token.start > position:
            return None
    return None


def _stage_path_atom_glue_from_tokens(tokens: list, index: int) -> tuple[list[str], list[str], int]:
    """``(closed, opened, consumed)`` for one ``stagePathAtom`` at ``index``.

    The token-level mirror of :func:`_stage_path_atom_glue` /
    :func:`_decimal_atom_glue`. A plain atom (identifier, ``*``, integer) is
    literal text for the current segment and opens nothing. A fused decimal
    (``DECIMAL_VALUE`` / ``DOT_IDENTIFIER``) is a ``decimalAtom``: its pieces
    ``.`` split into segments, and a *trailing-dot* token (``2.``) also absorbs
    the following atom — the grammar's ``decimalAtom : (DECIMAL_VALUE |
    DOT_IDENTIFIER) stagePathAtom?`` — which opens the next segment
    (``@stage-2.data`` reads ``stage-2`` then ``data``).
    """
    token = tokens[index]
    fused = _fused_decimal_parts(token)
    if fused is None:
        return [token.text], [], 1

    closed = fused[:1]
    opened = fused[1:]
    consumed = 1
    # A trailing dot is the separator the lexer fused onto the *end* of the
    # token, so the atom that follows it is the ``stagePathAtom?`` of this
    # ``decimalAtom`` and belongs to the next segment.
    if token.text.endswith(".") and index + 1 < len(tokens) and _is_segment_atom(tokens[index + 1]):
        tail_closed, tail_opened, tail_used = _stage_path_atom_glue_from_tokens(tokens, index + 1)
        opened = opened + tail_closed + tail_opened
        consumed += tail_used
    return closed, opened, consumed


def _stage_segment_from_tokens(tokens: list, index: int) -> tuple[list[str], int]:
    """The path segments of one ``stageSegment`` token run, and where it ends.

    The token-level mirror of :func:`_stage_segment_parts`:
    ``stageSegment : stagePathAtom (MINUS_SYMBOL stagePathAtom)*``. A hyphen is
    a literal within the segment (``daily-load-2`` is one segment), while a
    trailing-dot fused decimal inside it closes the segment and opens the next
    (``stage-2.data`` is two segments). The run starts at an atom and continues
    only while a ``-`` and another atom follow, so the returned index is the
    first token the reference level should look at again.
    """
    segments: list[str] = []
    current: list[str] = []

    def flush() -> None:
        if current:
            segments.append("".join(current))
            current.clear()

    def take_atom(at: int) -> int:
        closed, opened, consumed = _stage_path_atom_glue_from_tokens(tokens, at)
        current.extend(closed)
        if opened:
            flush()
            current.extend(opened)
        return at + consumed

    if index >= len(tokens) or not _is_segment_atom(tokens[index]):
        return [], index

    index = take_atom(index)
    while (
        index + 1 < len(tokens)
        and tokens[index].text == "-"
        and _is_segment_atom(tokens[index + 1])
    ):
        current.append("-")
        index = take_atom(index + 1)
    flush()
    return segments, index


def _reference_from_tokens(tokens: list, start_index: int, sql: str) -> StageReference | None:
    """The reference shape beginning at ``tokens[start_index]``, or ``None``.

    Shared by the LakeSpace-surface scan and :func:`stage_reference_at`, so the
    proxy's decision to leave a reference alone is made by the same token logic
    that builds the engine's registry. The grammar is the source of truth —
    ``stageReference : AT stageSegment (stageSeparator stageSegment |
    fusedDecimal)* '/'?`` — so the scan walks that rule token by token rather
    than inventing a second one:

    * a ``stageSegment`` is one or more atoms joined by ``MINUS_SYMBOL``
      (``@daily-load-2`` is a single name), split where a trailing-dot decimal
      hid a ``.`` separator inside it (``@stage-2.data`` → ``stage-2`` / ``data``);
    * a ``stageSeparator`` (``.`` / ``/``) starts the next segment;
    * a fused decimal (``.2024``, ``.2024_01``, ``@stage1.2024.01``) is a
      separator+segment pair the lexer glued into one token, so it continues the
      reference directly and does **not** absorb a following atom (``fusedDecimal``,
      not ``decimalAtom``) — that is what keeps ``FROM @stage1.2024 t``'s ``t``
      a table alias;
    * a ``MINUS_SYMBOL`` straight after a fused decimal is where the grammar
      stops matching (``@stage1.data.2024-11-30.csv``), so the reference is
      rejected rather than closed early (NOVA-141).
    """
    if start_index >= len(tokens) or tokens[start_index].text != "@":
        return None
    if start_index + 1 < len(tokens) and tokens[start_index + 1].text == "@":
        return None

    index = start_index + 1
    if index >= len(tokens) or not _is_segment_atom(tokens[index]):
        return None

    segments, index = _stage_segment_from_tokens(tokens, index)
    if not segments:
        return None

    while index < len(tokens):
        token = tokens[index]
        if token.text in _STAGE_SEPARATORS:
            if index + 1 >= len(tokens):
                break
            following = tokens[index + 1]
            if following.text == "@" or not _is_segment_atom(following):
                break
            more, next_index = _stage_segment_from_tokens(tokens, index + 1)
            if not more:
                break
            segments.extend(more)
            index = next_index
            continue
        # A fused decimal stands in for one ``stageSeparator stageSegment`` pair
        # (its own leading ``.`` is the separator), so its pieces are path
        # segments; it never absorbs the atom after it.
        fused = _fused_decimal_parts(token)
        if fused is None:
            break
        # ``stageReference`` is ``AT stageSegment (stageSeparator stageSegment |
        # fusedDecimal)*``: after a ``fusedDecimal`` the only legal continuation
        # is another ``stageSeparator`` or another ``fusedDecimal``. A
        # ``MINUS_SYMBOL`` is neither, so the grammar cannot continue and rejects
        # (``@stage1.data.2024-11-30.csv`` is a syntax error at the hyphen). The
        # scan must mirror that: returning the truncated ``@stage1.data.2024``
        # with ``errs=0`` would hand the LakeSpace surfaces a wrong path while the
        # remainder (``-11-30.csv``) is silently re-parsed as other tokens.
        if index + 1 < len(tokens) and tokens[index + 1].text == "-":
            return None
        segments.extend(fused)
        index += 1

    if index < len(tokens) and tokens[index].text == "/":
        index += 1

    start = tokens[start_index].start
    end = tokens[index - 1].stop + 1
    full_match = sql[start:end]
    return _build_reference(
        full_match=full_match,
        stage_name=segments[0],
        raw_parts=segments[1:],
        original_sql=sql,
        start=start,
        end=end,
    )


def stage_reference_at(sql: str, position: int) -> StageReference | None:
    """The stage reference beginning at ``position`` in ``sql``, or ``None``.

    The MySQL proxy substitutes session variables into a statement before it
    reaches the dialect engine, and it must not substitute inside a stage
    reference (the two are spelled identically and only position separates them).
    Rather than a second classifier that could disagree with the engine, the
    proxy asks this module, which answers from the same token logic the registry
    is built from — and then confirms against the parse tree, so a variable
    operand such as ``SELECT @x`` is never claimed as a stage:

    1. the token at ``position`` must be an ``@`` (not the second ``@`` of a
       ``@@`` system variable);
    2. the token stream must form the grammar's reference shape at that point;
    3. for a statement the grammar parses, the tree must contain a
       ``stageReference`` node whose span starts exactly at ``position`` — which
       is what rules out ``SELECT @x``, where the ``@`` is a ``systemVariable``
       operand and no reference node exists.

    A LakeSpace surface (``LIST``/``COPY INTO``), which the grammar cannot parse,
    skips step 3: its reference is recognised from the token shape alone.
    """
    if position < 0 or position >= len(sql) or sql[position] != "@":
        return None
    if position + 1 < len(sql) and sql[position + 1] == "@":
        return None

    tokens = _visible_tokens(_lex(sql))
    start_index = _token_index_at(tokens, position)
    if start_index is None:
        return None

    ref = _reference_from_tokens(tokens, start_index, sql)
    if ref is None:
        return None

    stream, tree, errors = _parse_tree(sql)
    leading = _texts(_visible_tokens(stream)[:1])
    if errors and leading not in (["LIST"], ["COPY"]):
        return None
    if leading in (["LIST"], ["COPY"]):
        return ref

    for atom in _find_stage_atoms(tree):
        parsed = _stage_reference_from_atom(atom, sql)
        if token_span_start(atom) == position:
            return parsed
    return None


def token_span_start(atom) -> int:
    """Character offset of a ``#stageAtom``'s stage reference."""
    return atom.stageReference().start.start
