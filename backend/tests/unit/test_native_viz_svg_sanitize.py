"""D12: an SVG drawing is rebuilt from an allowlist; nothing that runs or fetches survives."""

import pytest

from app.modules.viz.svg_sanitize import SvgRefused, is_svg, sanitize_svg

HEAD = b'<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"'


def clean(body: bytes, attrs: bytes = b' width="120" height="40"') -> str:
    return sanitize_svg(HEAD + attrs + b">" + body + b"</svg>").data.decode()


def test_a_plain_logo_keeps_its_drawing_and_size():
    result = sanitize_svg(
        HEAD + b' viewBox="0 0 240 80"><defs><linearGradient id="g"><stop offset="0"'
        b' stop-color="#1A66CC"/></linearGradient></defs><path d="M0 0H10V10Z" fill="url(#g)"/>'
        b'<text x="4" y="20" font-size="12">Nusa <tspan>Retail</tspan></text></svg>'
    )
    text = result.data.decode()
    assert (result.width, result.height) == (240, 80)
    assert (
        'd="M0 0H10V10Z"' in text
        and 'fill="url(#g)"' in text
        and "Nusa" in text
        and "Retail" in text
    )


@pytest.mark.parametrize(
    "body",
    [
        b"<script>alert(1)</script>",
        b'<script xlink:href="https://evil.example/x.js"/>',
        b'<foreignObject><div xmlns="http://www.w3.org/1999/xhtml">'
        b'<img src="x" onerror="alert(1)"/></div></foreignObject>',
        b'<image href="https://evil.example/track.png" width="1" height="1"/>',
        b'<a href="javascript:alert(1)"><rect width="5" height="5"/></a>',
        b'<animate attributeName="href" to="javascript:alert(1)"/>',
        b'<set attributeName="onclick" to="alert(1)"/>',
        b"<style>@import url(https://evil.example/a.css); rect{fill:url(https://evil.example/f)}</style>",
        b'<iframe src="https://evil.example"/>',
    ],
)
def test_elements_that_run_fetch_or_embed_are_removed_with_their_content(body: bytes):
    text = clean(b'<rect width="5" height="5"/>' + body)
    lowered = text.lower()
    for word in (
        "script",
        "foreignobject",
        "image",
        "javascript",
        "evil",
        "<a",
        "animate",
        "<set",
        "style",
        "iframe",
        "onerror",
        "alert",
    ):
        assert word not in lowered
    assert "<rect" in text


@pytest.mark.parametrize(
    "attrs",
    [
        b' onload="alert(1)"',
        b' onclick="alert(1)"',
        b' OnMouseOver="alert(1)"',
        b' style="fill:url(https://evil.example/x)"',
        b' fill="url(https://evil.example/x#a)"',
        b' xlink:href="https://evil.example/x.svg#a"',
        b' href="data:image/svg+xml;base64,PHN2Zz4="',
        b' fill="url(data:image/png;base64,AAAA)"',
        b' xml:base="https://evil.example/"',
    ],
)
def test_handlers_external_references_and_styles_are_dropped(attrs: bytes):
    text = clean(b"<use" + attrs + b' x="1"/><rect' + attrs + b' width="5" height="5"/>')
    lowered = text.lower()
    assert (
        "alert" not in lowered
        and "evil" not in lowered
        and "data:" not in lowered
        and "style=" not in lowered
    )
    assert 'x="1"' in text and "<rect" in text


def test_a_link_inside_the_drawing_is_kept():
    text = clean(b'<defs><path id="p" d="M0 0"/></defs><use xlink:href="#p"/><use href="#p"/>')
    assert 'xlink:href="#p"' in text and 'href="#p"' in text


@pytest.mark.parametrize(
    "data",
    [
        # Billion laughs: entity expansion.
        b'<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY a "aaaaaaaaaa">'
        b'<!ENTITY b "&a;&a;&a;&a;&a;&a;">]>'
        + HEAD
        + b' width="1" height="1"><text>&b;</text></svg>',
        # XXE: an external entity.
        b'<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]>'
        + HEAD
        + b' width="1" height="1"><text>&x;</text></svg>',
        b"<!doctype svg>" + HEAD + b' width="1" height="1"/>',
    ],
)
def test_doctypes_and_entities_are_refused_before_parsing(data: bytes):
    with pytest.raises(SvgRefused):
        sanitize_svg(data)


@pytest.mark.parametrize(
    "data",
    [
        b"<html><body>hi</body></html>",
        HEAD + b' width="1" height="1"><rect',
        HEAD + b"><rect/></svg>",
        b'<svg xmlns="http://example.com/not-svg" width="1" height="1"/>',
        '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'.encode("utf-16"),
    ],
)
def test_damaged_sizeless_foreign_and_non_utf8_drawings_are_refused(data: bytes):
    with pytest.raises(SvgRefused):
        sanitize_svg(data)


def test_sniffing_and_idempotence():
    assert is_svg(b'\xef\xbb\xbf<?xml version="1.0"?>\n<svg>') and not is_svg(b"\x89PNG")
    once = sanitize_svg(
        HEAD + b' width="10" height="10"><rect width="1" height="1" onload="x()"/></svg>'
    )
    assert sanitize_svg(once.data) == once
