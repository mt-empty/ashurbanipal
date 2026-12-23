package io.github.mtempty.ashurbanipal

import org.springframework.beans.factory.ObjectProvider
import org.springframework.boot.autoconfigure.AutoConfiguration
import org.springframework.boot.autoconfigure.condition.ConditionalOnWebApplication
import org.springframework.boot.context.properties.EnableConfigurationProperties
import org.springframework.boot.web.servlet.FilterRegistrationBean
import org.springframework.context.ApplicationContext
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Conditional
import org.springframework.core.env.Environment
import org.springframework.core.Ordered
import org.springframework.web.servlet.HandlerMapping
import java.net.http.HttpClient
import java.time.Duration
import javax.sql.DataSource

/**
 * Fail-closed: [AshurbanipalEnabledCondition] gates this whole class, so
 * `enabled` defaulting to false or being unset registers zero beans —
 * indistinguishable from the starter never being on the classpath.
 */
@AutoConfiguration
@ConditionalOnWebApplication(type = ConditionalOnWebApplication.Type.SERVLET)
@EnableConfigurationProperties(AshurbanipalProperties::class)
@Conditional(AshurbanipalEnabledCondition::class)
class AshurbanipalAutoConfiguration {

    @Bean
    fun ashurbanipalFilterValidator(): FilterValidator = FilterValidator()

    /**
     * One [DbSource] per resolved source, keyed by name. The backend comes only from the entry's
     * `backend`, never classpath detection; config order is kept because the first entry is the
     * default source.
     */
    @Bean
    fun ashurbanipalDbSources(
        properties: AshurbanipalProperties,
        applicationContext: ApplicationContext,
    ): Map<String, DbSource> {
        val queryTimeoutSecs = properties.limits.effectiveQueryTimeoutSecs
        val result = LinkedHashMap<String, DbSource>()
        for (source in properties.resolvedSources) {
            val dataSource = source.dataSourceBean
                ?.let { applicationContext.getBean(it, DataSource::class.java) }
                ?: applicationContext.getBean(DataSource::class.java)
            result[source.name] = when (source.backend.lowercase()) {
                "postgres" -> PostgresSource(dataSource, queryTimeoutSecs)
                "mysql" -> MySqlSource(dataSource, queryTimeoutSecs)
                "sqlite" -> SqliteSource(dataSource, queryTimeoutSecs)
                else -> error("unreachable: AshurbanipalProperties validates backend at construction")
            }
        }
        return result
    }

    @Bean
    fun ashurbanipalHttpClient(): HttpClient =
        HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(3)).build()

    @Bean
    fun ashurbanipalMultipartExceptionResolver(
        properties: AshurbanipalProperties,
        environment: Environment,
    ): MultipartExceptionResolver = MultipartExceptionResolver(ViewerMount.of(environment, properties.basePath))

    /** Runs ahead of Spring's own filters, so a rejected request reaches nothing else. */
    @Bean
    fun ashurbanipalHostAllowListFilter(
        properties: AshurbanipalProperties,
        environment: Environment,
        handlerMappings: ObjectProvider<HandlerMapping>,
    ): FilterRegistrationBean<HostAllowListFilter> {
        val mount = ViewerMount.of(environment, properties.basePath)
        val hosts = HostAllowList(properties.allowedHosts)
        val hostRoutes = HostRouteLookup { handlerMappings.orderedStream().toList() }
        return FilterRegistrationBean(HostAllowListFilter(hosts, hostRoutes)).apply {
            addUrlPatterns(*mount.paths.toTypedArray())
            order = Ordered.HIGHEST_PRECEDENCE
            // Built either way so the filter logs the missing-list warning.
            isEnabled = hosts.active
        }
    }

    @Bean
    fun ashurbanipalController(
        properties: AshurbanipalProperties,
        dbSources: Map<String, DbSource>,
        filterValidator: FilterValidator,
        httpClient: HttpClient,
    ): AshurbanipalController = AshurbanipalController(properties, dbSources, filterValidator, httpClient)
}
