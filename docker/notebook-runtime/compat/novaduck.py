"""``import novaduck``: the old name of :mod:`lakespace`, kept for one release.

Saved notebooks that ``import novaduck`` or call ``novaduck.connect()`` keep
working. The first use prints one deprecation warning. New code uses
``import lakespace`` and ``lakespace.connect()``.
"""

import warnings

import lakespace

_OLD_NAMES = {"NovaConnection": "LakeSpaceConnection", "NovaError": "LakeSpaceError"}
_warned = False

# The names resolve through __getattr__ below, so the first use can warn.
__all__ = ["LakeSpaceConnection", "LakeSpaceError", "connect", *_OLD_NAMES]  # noqa: F822


def __getattr__(name: str):
    global _warned
    if not _warned:
        _warned = True
        warnings.warn(
            "novaduck is now called lakespace: use `import lakespace` and"
            " `lakespace.connect()`. The name novaduck goes away in the next release.",
            FutureWarning,
            stacklevel=2,
        )
    return getattr(lakespace, _OLD_NAMES.get(name, name))


def __dir__() -> list[str]:
    return sorted(__all__)
