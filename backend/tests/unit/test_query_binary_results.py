from types import SimpleNamespace

from app.modules.query.repository import (
    _decode_result_rows,
    _text_rows,
)


def test_engine_results_decode_text_and_preserve_binary_and_invalid_utf8():
    fields = [
        SimpleNamespace(type_code=code, charsetnr=charset)
        for code, charset in [
            (253, 45),
            (253, 45),
            (252, 63),
            (245, 63),
            (3, 63),
            (253, 45),
        ]
    ]
    cursor = SimpleNamespace(_result=SimpleNamespace(fields=fields))
    values = ["Jakarta 🐘".encode(), b"\x00\xff\x00", b"ASCII binary", b'{"a":1}', 42, None]
    expected = [["Jakarta 🐘", b"\x00\xff\x00", b"ASCII binary", '{"a":1}', 42, None]]
    assert _decode_result_rows(cursor, [tuple(values)]) == expected
    assert _decode_result_rows(cursor, [dict(zip("abcdef", values, strict=True))]) == expected


def test_web_results_render_binary_as_text_so_the_json_response_never_fails():
    """A ``VARBINARY`` cell (a Snowflake ``BINARY`` column, ``to_binary``) used to
    reach the JSON encoder as raw bytes and turn the whole query into a 500."""
    rows = [(b"\xca\xfe", b"plain", bytearray(b"\x00\xff"), 7, None)]
    expected = [["0xCAFE", "plain", "0x00FF", 7, None]]
    assert _text_rows(rows) == expected
    assert _text_rows([dict(zip("abcde", rows[0], strict=True))]) == expected
