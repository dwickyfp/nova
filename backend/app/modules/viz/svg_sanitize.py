"""D12: SVG drawings for dashboard images, rebuilt from an allowlist before they are kept.

An SVG is a document that can run script, load other resources and embed HTML,
so the uploaded bytes are never stored as sent. The drawing is parsed with the
standard library's expat parser after any DOCTYPE or ENTITY declaration has been
refused (so no entity expansion and no external entity can happen), and a new
document is written from it that keeps only drawing elements and presentation
attributes:

- no ``script``, ``foreignObject``, ``image``, ``a``, ``style``, animation or any
  element outside the allowlist; their content goes with them;
- no event handler (``on…``) or any attribute outside the allowlist;
- links (``href``, ``xlink:href``) and ``url(…)`` values only to ``#id`` inside the
  drawing, so nothing outside it is fetched;
- no comments or processing instructions.

The result is served as ``image/svg+xml`` with ``nosniff`` and a sandboxing CSP.
"""

from __future__ import annotations

import contextlib
import re
import xml.etree.ElementTree as ET
from dataclasses import dataclass

SVG_NS = "http://www.w3.org/2000/svg"
XLINK_NS = "http://www.w3.org/1999/xlink"

ELEMENTS = frozenset(
    {
        "svg",
        "g",
        "defs",
        "symbol",
        "use",
        "title",
        "desc",
        "path",
        "rect",
        "circle",
        "ellipse",
        "line",
        "polyline",
        "polygon",
        "text",
        "tspan",
        "textPath",
        "linearGradient",
        "radialGradient",
        "stop",
        "pattern",
        "clipPath",
        "mask",
    }
)

ATTRIBUTES = frozenset(
    {
        "id",
        "class",
        "d",
        "x",
        "y",
        "x1",
        "y1",
        "x2",
        "y2",
        "cx",
        "cy",
        "r",
        "rx",
        "ry",
        "fx",
        "fy",
        "dx",
        "dy",
        "rotate",
        "width",
        "height",
        "viewBox",
        "preserveAspectRatio",
        "points",
        "transform",
        "version",
        "fill",
        "fill-opacity",
        "fill-rule",
        "stroke",
        "stroke-width",
        "stroke-opacity",
        "stroke-linecap",
        "stroke-linejoin",
        "stroke-dasharray",
        "stroke-dashoffset",
        "stroke-miterlimit",
        "opacity",
        "clip-path",
        "clip-rule",
        "mask",
        "offset",
        "stop-color",
        "stop-opacity",
        "gradientUnits",
        "gradientTransform",
        "spreadMethod",
        "patternUnits",
        "patternContentUnits",
        "patternTransform",
        "maskUnits",
        "maskContentUnits",
        "clipPathUnits",
        "font-family",
        "font-size",
        "font-weight",
        "font-style",
        "text-anchor",
        "dominant-baseline",
        "letter-spacing",
        "word-spacing",
        "textLength",
        "lengthAdjust",
        "visibility",
        "display",
        "color",
        "vector-effect",
        "shape-rendering",
        "href",
    }
)

#: A declaration that could expand or fetch entities; refused before parsing.
_DECLARATION = re.compile(rb"<!\s*(DOCTYPE|ENTITY)", re.IGNORECASE)
_URL = re.compile(r"url\s*\(", re.IGNORECASE)
_LOCAL_URL = re.compile(r"url\(\s*['\"]?#[A-Za-z_][\w.:-]*['\"]?\s*\)", re.IGNORECASE)
_LOCAL_HREF = re.compile(r"#[A-Za-z_][\w.:-]*")
_NUMBER = re.compile(r"^\s*([0-9]*\.?[0-9]+)\s*(px)?\s*$")
#: A scheme anywhere in a value: ``javascript:``, ``data:``, ``vbscript:``.
_SCHEME = re.compile(r"(javascript|vbscript|data)\s*:", re.IGNORECASE)


class SvgRefused(ValueError):
    """The drawing cannot be kept; the message is safe to show."""


@dataclass(frozen=True)
class CleanSvg:
    data: bytes
    width: int
    height: int


def is_svg(data: bytes) -> bool:
    """An SVG by its start: an optional BOM, XML declaration or whitespace, then ``<svg``."""
    head = data[:512].lstrip(b"\xef\xbb\xbf").lstrip()
    if head.startswith(b"<?xml"):
        end = head.find(b"?>")
        head = head[end + 2 :].lstrip() if end >= 0 else b""
    return head.startswith(b"<svg")


def _local(tag: str) -> str | None:
    """The element's SVG name, or None for any other namespace."""
    if tag.startswith("{"):
        namespace, _, name = tag[1:].partition("}")
        return name if namespace == SVG_NS else None
    return None


def _attribute(name: str) -> str | None:
    """The kept attribute's name, or None to drop it."""
    if name == f"{{{XLINK_NS}}}href":
        return name
    if name.startswith("{"):
        return None  # other namespaces, xml:base and the like
    return name if name in ATTRIBUTES and not name.lower().startswith("on") else None


def _safe_value(name: str, value: str) -> bool:
    if _SCHEME.search(value):
        return False
    if name in {"href", f"{{{XLINK_NS}}}href"}:
        return bool(_LOCAL_HREF.fullmatch(value.strip()))
    # Every url(...) must point inside the drawing.
    return len(_URL.findall(value)) == len(_LOCAL_URL.findall(value))


def _copy(source: ET.Element, target: ET.Element | None) -> ET.Element | None:
    name = _local(source.tag)
    if name is None or name not in ELEMENTS:
        return None
    element = (
        ET.Element(f"{{{SVG_NS}}}{name}")
        if target is None
        else ET.SubElement(target, f"{{{SVG_NS}}}{name}")
    )
    for key, value in source.attrib.items():
        kept = _attribute(key)
        if kept and _safe_value(kept, value):
            element.set(kept, value)
    element.text = source.text if name in {"text", "tspan", "textPath", "title", "desc"} else None
    for child in source:
        copied = _copy(child, element)
        if copied is not None:
            copied.tail = child.tail if name in {"text", "tspan", "textPath"} else None
    return element


def _length(value: str | None) -> float | None:
    match = _NUMBER.match(value or "")
    return float(match.group(1)) if match else None


def _size(root: ET.Element) -> tuple[int, int]:
    width, height = _length(root.get("width")), _length(root.get("height"))
    box = (root.get("viewBox") or "").replace(",", " ").split()
    if (width is None or height is None) and len(box) == 4:
        with contextlib.suppress(ValueError):
            width, height = width or float(box[2]), height or float(box[3])
    if not width or not height:
        raise SvgRefused("This SVG drawing has no size. Give it a width and height or a viewBox.")
    return max(1, round(width)), max(1, round(height))


def sanitize_svg(data: bytes) -> CleanSvg:
    """The drawing rebuilt from the allowlist, with its size; raises SvgRefused."""
    if not is_svg(data):
        raise SvgRefused("This file is not an SVG drawing.")
    try:
        data.decode("utf-8")
    except UnicodeDecodeError:
        raise SvgRefused("SVG drawings must be saved as UTF-8.") from None
    if _DECLARATION.search(data):
        raise SvgRefused("SVG drawings with a DOCTYPE or entities are not accepted.")
    try:
        root = ET.fromstring(data, parser=ET.XMLParser())
    except ET.ParseError:
        raise SvgRefused("This SVG drawing is damaged.") from None
    if _local(root.tag) != "svg":
        raise SvgRefused("This file is not an SVG drawing.")
    clean = _copy(root, None)
    assert clean is not None
    width, height = _size(clean)
    ET.register_namespace("", SVG_NS)
    ET.register_namespace("xlink", XLINK_NS)
    return CleanSvg(ET.tostring(clean, encoding="utf-8", xml_declaration=False), width, height)
