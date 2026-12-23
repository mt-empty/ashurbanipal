package io.github.mtempty.ashurbanipal

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.springframework.test.context.DynamicPropertyRegistry
import org.springframework.test.context.DynamicPropertySource

/** `ashurbanipal.limits.max-page-size` below 1 falls back to the default. */
class ZeroMaxPageSizeHttpTest : AshurbanipalHttpTestBase() {
    companion object {
        @JvmStatic
        @DynamicPropertySource
        fun limitProperties(registry: DynamicPropertyRegistry) {
            registry.add("ashurbanipal.limits.max-page-size") { "0" }
        }
    }

    @Test
    fun `a page still has rows`() {
        val rows = getJson("/api/tables/data?table=sessions").get("rows")
        assertThat(rows.size()).isEqualTo(50)
    }
}
