package io.github.mtempty.ashurbanipal

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.springframework.boot.test.context.runner.WebApplicationContextRunner
import com.fasterxml.jackson.annotation.JsonInclude
import tools.jackson.databind.ObjectMapper
import tools.jackson.databind.json.JsonMapper

/** `/api/siblings` instance and label handling (`spec/protocol.md` §5.6); port 9 refuses at once, so every check is a fast `healthy: false`. */
class SiblingsConfigTest {
    private val unreachable = "http://127.0.0.1:9/__ashurbanipal"

    private fun runner(vararg extra: String): WebApplicationContextRunner =
        WebApplicationContextRunner()
            .withUserConfiguration(AshurbanipalAutoConfiguration::class.java, TestDataSourceConfig::class.java)
            .withPropertyValues(
                "ashurbanipal.enabled=true",
                "ashurbanipal.instance.name=orders",
                "ashurbanipal.instance.label=dev",
                "ashurbanipal.siblings[0].name=orders",
                "ashurbanipal.siblings[0].label=dev",
                "ashurbanipal.siblings[0].base-url=$unreachable",
                "ashurbanipal.siblings[0].health-path=/health",
                "ashurbanipal.siblings[1].name=orders",
                "ashurbanipal.siblings[1].label=int",
                "ashurbanipal.siblings[1].base-url=$unreachable",
                "ashurbanipal.siblings[1].health-path=/health",
                "ashurbanipal.siblings[2].name=billing",
                "ashurbanipal.siblings[2].base-url=$unreachable",
                "ashurbanipal.siblings[2].health-path=/health",
                *extra,
            )

    @Test
    fun `reports this instance in place without a check`() {
        runner().run { context ->
            assertThat(context).hasNotFailed()
            val body = context.getBean(AshurbanipalController::class.java).siblings().body
            val mapper = ObjectMapper()
            assertThat(mapper.readTree(mapper.writeValueAsString(body))).isEqualTo(
                mapper.readTree(
                    """
                    {
                      "instance": { "name": "orders", "label": "dev" },
                      "siblings": [
                        { "name": "orders", "label": "dev", "base_url": "$unreachable", "healthy": true },
                        { "name": "orders", "label": "int", "base_url": "$unreachable", "healthy": false },
                        { "name": "billing", "base_url": "$unreachable", "healthy": false }
                      ]
                    }
                    """,
                ),
            )
        }
    }

    @Test
    fun `reports a sibling without a health path as unchecked, even under a non-null mapper`() {
        runner(
            "ashurbanipal.siblings[3].name=links",
            "ashurbanipal.siblings[3].base-url=$unreachable",
        ).run { context ->
            assertThat(context).hasNotFailed()
            val body = context.getBean(AshurbanipalController::class.java).siblings().body
            val mapper = JsonMapper.builder()
                .changeDefaultPropertyInclusion { it.withValueInclusion(JsonInclude.Include.NON_NULL) }
                .build()
            assertThat(mapper.readTree(mapper.writeValueAsString(body)).get("siblings").get(3)).isEqualTo(
                mapper.readTree("""{ "name": "links", "base_url": "$unreachable", "healthy": null }"""),
            )
        }
    }

    private fun assertWarned(warning: String, vararg extra: String) {
        runner(*extra).run { context ->
            assertThat(context).hasNotFailed()
            val body = context.getBean(AshurbanipalController::class.java).siblings().body!!
            assertThat(body.siblings).hasSize(3)
            assertThat(body.warnings).containsExactly(warning)
        }
    }

    @Test
    fun `an instance without a label is ignored with a warning`() =
        assertWarned("instance needs a non-empty name and label; ignored", "ashurbanipal.instance.label=")

    @Test
    fun `a duplicate name and label is kept with a warning`() =
        assertWarned("two siblings share the name \"orders\" and the label \"dev\"", "ashurbanipal.siblings[1].label=dev")
}
