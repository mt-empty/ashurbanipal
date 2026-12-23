package io.github.mtempty.ashurbanipal.demo

import org.springframework.boot.jdbc.autoconfigure.DataSourceProperties
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Configuration
import org.springframework.context.annotation.Primary
import org.springframework.context.annotation.Profile
import javax.sql.DataSource

/**
 * Adds the `other_schema`-pinned second source for the `conformance-second-source` profile
 * (`conformance/runner/two_source.rs`).
 *
 * The primary DataSource is redefined as `@Primary` from [DataSourceProperties] (keeping Hikari
 * tuning), since any user DataSource bean turns off Boot's auto-configuration.
 */
@Configuration
@Profile("conformance-second-source")
class ConformanceSecondSourceConfig {

    @Bean
    @Primary
    fun primaryDataSource(properties: DataSourceProperties): DataSource =
        properties.initializeDataSourceBuilder().build()

    @Bean(name = ["otherSchemaDataSource"])
    fun otherSchemaDataSource(properties: DataSourceProperties): DataSource {
        val url = requireNotNull(properties.url) { "spring.datasource.url must be set" }
        val separator = if (url.contains("?")) "&" else "?"
        return properties.initializeDataSourceBuilder()
            .url("$url${separator}currentSchema=other_schema")
            .build()
    }
}
