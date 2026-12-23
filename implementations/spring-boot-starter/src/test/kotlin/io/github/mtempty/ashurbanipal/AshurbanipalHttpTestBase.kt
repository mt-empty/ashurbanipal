package io.github.mtempty.ashurbanipal

import tools.jackson.databind.JsonNode
import tools.jackson.databind.ObjectMapper
import org.springframework.boot.autoconfigure.SpringBootApplication
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.boot.test.web.server.LocalServerPort
import org.springframework.test.context.DynamicPropertyRegistry
import org.springframework.test.context.DynamicPropertySource
import org.springframework.web.client.RestTemplate
import java.net.URI

/**
 * Boots the starter as a Spring Boot app against the devcontainer's Postgres.
 * A subclass adds properties with its own `@DynamicPropertySource` method, which layers on
 * [baseProperties].
 */
@SpringBootTest(
    webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
    classes = [AshurbanipalHttpTestBase.TestApp::class],
)
abstract class AshurbanipalHttpTestBase {

    // Scan an empty package: scanning this one would register a second AshurbanipalController
    // ("Ambiguous mapping").
    @SpringBootApplication(scanBasePackages = ["io.github.mtempty.ashurbanipal.testapp"])
    class TestApp

    companion object {
        @JvmStatic
        @DynamicPropertySource
        fun baseProperties(registry: DynamicPropertyRegistry) {
            val databaseUrl = requireTestEnv("DATABASE_URL")
                ?: error("DATABASE_URL must be set (the devcontainer sets it automatically)")
            val uri = URI(databaseUrl)
            val (user, password) = (uri.userInfo ?: ":").split(":", limit = 2).let { it[0] to it.getOrElse(1) { "" } }
            registry.add("spring.datasource.url") { "jdbc:postgresql://${uri.host}:${uri.port}${uri.path}" }
            registry.add("spring.datasource.username") { user }
            registry.add("spring.datasource.password") { password }
            registry.add("ashurbanipal.enabled") { "true" }
        }
    }

    @LocalServerPort
    protected var port: Int = 0

    protected val http = RestTemplate()
    protected val mapper = ObjectMapper()

    protected fun url(path: String) = "http://localhost:$port/__ashurbanipal$path"

    protected fun getJson(path: String): JsonNode = mapper.readTree(http.getForObject(url(path), String::class.java))
}
