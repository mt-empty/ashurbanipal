"""Fail-closed configuration (`spec/protocol.md` §4)."""

from __future__ import annotations

import tomllib
from dataclasses import dataclass, field, replace


@dataclass
class Limits:
    """Bounds on what one request can ask of the database."""

    # Rows per page when the request gives no `limit`.
    default_page_size: int = 50
    # The most rows a page can have; a larger `limit` is lowered to it.
    # Below 1 means the default.
    max_page_size: int = 100
    # How long one query may run; below 1 means the default.
    query_timeout_secs: int = 5

    def __post_init__(self) -> None:
        # Below 1 s falls back to the default: 0 would disable the engine's
        # statement timeout (`spec/protocol.md` §6).
        if self.query_timeout_secs < 1:
            self.query_timeout_secs = Limits.query_timeout_secs
        if self.max_page_size < 1:
            self.max_page_size = Limits.max_page_size


@dataclass
class Instance:
    """This instance's own name and label. Labels are opaque host strings:
    echoed, never parsed or acted on (`spec/protocol.md` §4)."""

    # An empty name or label makes the whole instance ignored.
    name: str
    label: str


@dataclass
class Sibling:
    """Another service the UI lists, with a link and an optional health check."""

    name: str
    # Where the service is reached, scheme included.
    base_url: str
    # The path to request for the health check, starting with `/`; None or empty
    # means listed but never checked. It is joined to the scheme and host of
    # `base_url`, dropping any path there.
    health_path: str | None = None
    # Which copy of the service this is. A sibling whose name and label both
    # match `Config.instance` is this instance.
    label: str | None = None


@dataclass
class Config:
    """Everything a host can configure. The default is a disabled viewer."""

    # Turns the viewer on. Only a real `True` does.
    enabled: bool = False
    limits: Limits = field(default_factory=Limits)
    # This instance's own name and label, as `/api/siblings` reports them.
    instance: Instance | None = None
    # Other services to list in the UI.
    siblings: list[Sibling] = field(default_factory=list)
    # `Host` headers the viewer answers to, as `name` or `name:port`; empty turns the Host check off
    # (`spec/protocol.md` §3.1).
    allowed_hosts: list[str] = field(default_factory=list)
    # Sends the UI page uncompressed whatever `Accept-Encoding` says
    # (`spec/protocol.md` §5.1). Only a real boolean `True` turns compression off.
    disable_page_compression: bool = False

    def __post_init__(self) -> None:
        # A lone value is one entry, never iterated letter by letter; a bad
        # entry is then warned about and matches nothing.
        if not isinstance(self.allowed_hosts, list):
            self.allowed_hosts = [self.allowed_hosts]

    def is_enabled(self) -> bool:
        """Whether the viewer is on."""
        # Only a real boolean counts: `bool("false")` is True, and a malformed switch must mean disabled.
        return self.enabled is True

    def siblings_view(self) -> SiblingsView:
        """What `/api/siblings` reports; built once, at router construction."""
        warnings: list[str] = []
        instance = self.instance
        if instance is not None and not (instance.name and instance.label):
            warnings.append("instance needs a non-empty name and label; ignored")
            instance = None
        copies: dict[tuple[str, str | None], int] = {}
        siblings = []
        for s in self.siblings:
            if s.label == "":
                warnings.append(f'sibling "{s.name}" has an empty label; treated as unlabelled')
                s = replace(s, label=None)
            key = (s.name, s.label)
            copies[key] = copies.get(key, 0) + 1
            if copies[key] == 2:
                warnings.append(
                    f'two siblings share the name "{s.name}" and no label'
                    if s.label is None
                    else f'two siblings share the name "{s.name}" and the label "{s.label}"'
                )
            siblings.append(s)
        return SiblingsView(instance=instance, siblings=siblings, warnings=warnings)

    @classmethod
    def from_toml(cls, text: str) -> Config:
        """Reads a config from TOML text with these fields at its top level.

        Missing keys take their defaults. An unknown key is ignored at the top
        level but raises `TypeError` inside a table.
        """
        data = tomllib.loads(text)
        limits_data = data.get("limits", {})
        siblings_data = data.get("siblings", [])
        instance_data = data.get("instance")
        return cls(
            enabled=data.get("enabled") is True,
            limits=Limits(**limits_data),
            instance=Instance(**instance_data) if instance_data is not None else None,
            siblings=[Sibling(**s) for s in siblings_data],
            allowed_hosts=data.get("allowed_hosts", []),
            disable_page_compression=data.get("disable_page_compression") is True,
        )


@dataclass
class SiblingsView:
    """The sibling config after spec/protocol.md §5.6's corrections, which
    never reject it: each one is reported in `warnings`."""

    instance: Instance | None
    siblings: list[Sibling]
    warnings: list[str]

    def is_instance(self, s: Sibling) -> bool:
        """Whether `s` is this instance's own entry, which is reported healthy
        without a health check: it is serving the response."""
        i = self.instance
        return i is not None and (s.name, s.label) == (i.name, i.label)
