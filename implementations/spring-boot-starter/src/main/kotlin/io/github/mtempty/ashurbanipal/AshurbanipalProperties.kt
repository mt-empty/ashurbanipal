package io.github.mtempty.ashurbanipal

import org.springframework.boot.context.properties.ConfigurationProperties

private val VALID_BACKENDS = setOf("postgres", "mysql", "sqlite")

/** Config load fails outright on an unrecognized `backend` value. */
class InvalidBackendException(value: String) : RuntimeException(
    "ashurbanipal.backend must be one of $VALID_BACKENDS, got \"$value\""
)

/** Rejects invalid source names before lookup (`spec/protocol.md` §1). */
class InvalidSourceException(message: String) : RuntimeException(message)

/** A named browsable data source (`spec/protocol.md` §1). */
data class Source(
    /** What the UI and a request's `source` param call it. Must be unique and not blank. */
    val name: String = "",
    /** The `DataSource` bean to browse; null means the application's only or primary one. */
    val dataSourceBean: String? = null,
    /** `postgres`, `mysql` (MariaDB too) or `sqlite`, in any case. */
    val backend: String = "postgres",
)

/** Everything a host can configure, under `ashurbanipal.*`. Defaults to disabled (`spec/protocol.md` §4). */
@ConfigurationProperties(prefix = "ashurbanipal")
class AshurbanipalProperties(
    /** Turns the viewer on. */
    val enabled: Boolean = false,
    /** Where the viewer is mounted. It must not be the root. */
    val basePath: String = "/__ashurbanipal",
    /** The databases to browse; the first is the default. Empty resolves to the implicit `default` source (`spec/protocol.md` §1). */
    val sources: List<Source> = emptyList(),
    /** Page sizes and the query timeout. */
    val limits: Limits = Limits(),
    /** This instance's own name and label, as `/api/siblings` reports them. */
    val instance: Instance? = null,
    /** Other services to list in the UI. */
    val siblings: List<Sibling> = emptyList(),
    /** `Host` headers the viewer answers to, as `name` or `name:port`; empty turns the `Host` check off (`spec/protocol.md` §3.1). */
    val allowedHosts: List<String> = emptyList(),
    /** Sends the UI page uncompressed whatever `Accept-Encoding` says (`spec/protocol.md` §5.1). */
    val disablePageCompression: Boolean = false,
) {
    init {
        for (source in sources) {
            if (source.backend.lowercase() !in VALID_BACKENDS) {
                throw InvalidBackendException(source.backend)
            }
            if (source.name.isBlank()) {
                throw InvalidSourceException("every ashurbanipal.sources entry needs a non-blank name")
            }
        }
        val duplicates = sources.groupBy { it.name }.filterValues { it.size > 1 }.keys
        if (duplicates.isNotEmpty()) {
            throw InvalidSourceException("ashurbanipal.sources names must be unique, duplicated: $duplicates")
        }
    }

    /** What `/api/siblings` reports; never rejected, see [SiblingsView]. */
    val siblingsView: SiblingsView = buildSiblingsView()

    private fun buildSiblingsView(): SiblingsView {
        val warnings = mutableListOf<String>()
        val instance = instance?.takeIf { it.name.isNotEmpty() && it.label.isNotEmpty() }
        if (this.instance != null && instance == null) warnings += "instance needs a non-empty name and label; ignored"
        val copies = mutableMapOf<Pair<String, String?>, Int>()
        val siblings = siblings.map { configured ->
            val sibling = if (configured.label == "") {
                warnings += "sibling \"${configured.name}\" has an empty label; treated as unlabelled"
                configured.copy(label = null)
            } else {
                configured
            }
            val n = copies.merge(sibling.name to sibling.label, 1, Int::plus)
            if (n == 2) {
                warnings += if (sibling.label == null) {
                    "two siblings share the name \"${sibling.name}\" and no label"
                } else {
                    "two siblings share the name \"${sibling.name}\" and the label \"${sibling.label}\""
                }
            }
            sibling
        }
        return SiblingsView(instance, siblings, warnings)
    }

    /** Whether the viewer is on. */
    val isEnabled: Boolean get() = enabled

    /** Never empty: falls back to `default` (`spec/protocol.md` §1). */
    val resolvedSources: List<Source> get() = sources.ifEmpty { listOf(Source(name = "default")) }
}

/** Bounds on what one request can ask of the database. */
data class Limits(
    /** Rows per page when the request gives no `limit`. */
    val defaultPageSize: Int = 50,
    /** The most rows a page can have; a larger `limit` is lowered to it. Below 1 means the default. */
    val maxPageSize: Int = 100,
    /** How long one query may run; below 1 means the default. */
    val queryTimeoutSecs: Int = DEFAULT_QUERY_TIMEOUT_SECS,
) {
    /** The query timeout to apply, in seconds. */
    val effectiveQueryTimeoutSecs: Int get() = effectiveQueryTimeoutSecs(queryTimeoutSecs)

    /** The most rows a page can have: [maxPageSize], or the default when that is below 1. */
    val effectiveMaxPageSize: Int get() = maxPageSize.takeIf { it >= 1 } ?: Limits().maxPageSize
}

private const val DEFAULT_QUERY_TIMEOUT_SECS = 5

/** Below 1 s falls back to the default: 0 would disable the engine's statement timeout (`spec/protocol.md` §6). */
internal fun effectiveQueryTimeoutSecs(secs: Int): Int = secs.takeIf { it >= 1 } ?: DEFAULT_QUERY_TIMEOUT_SECS

/** This instance's own name and label. Labels are opaque host strings: echoed, never parsed or acted on (`spec/protocol.md` §4). */
data class Instance(
    /** The service's name. An empty one makes the whole instance ignored. */
    val name: String = "",
    /** Which copy of the service this is. An empty one makes the whole instance ignored. */
    val label: String = "",
)

/**
 * Another service the UI lists, with a link and an optional health check.
 *
 * `label` is last so a positional `Sibling(name, baseUrl, healthPath)` keeps its meaning.
 */
data class Sibling(
    /** The service's name. */
    val name: String = "",
    /** Where the service is reached, scheme included. */
    val baseUrl: String = "",
    /**
     * The path to request for the health check, starting with `/`; empty means the sibling is listed
     * but never checked. It is joined to the scheme and host of [baseUrl], dropping any path there.
     */
    val healthPath: String = "",
    /** Which copy of the service this is. A sibling whose name and label both match the instance's is this instance. */
    val label: String? = null,
)

/** The sibling config after `spec/protocol.md` §5.6's corrections, which never reject it: each one is reported in [warnings]. */
data class SiblingsView(val instance: Instance?, val siblings: List<Sibling>, val warnings: List<String>) {
    /** Whether [sibling] is this instance's own entry, reported healthy without a health check: it is serving the response. */
    fun isInstance(sibling: Sibling): Boolean =
        instance != null && sibling.name == instance.name && sibling.label == instance.label
}
