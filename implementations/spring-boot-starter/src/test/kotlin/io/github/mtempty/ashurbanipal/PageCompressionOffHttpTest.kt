package io.github.mtempty.ashurbanipal

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.springframework.core.io.ClassPathResource
import org.springframework.test.context.DynamicPropertyRegistry
import org.springframework.test.context.DynamicPropertySource
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse

/** `ashurbanipal.disable-page-compression` sends the page uncompressed (`spec/protocol.md` §5.1). */
class PageCompressionOffHttpTest : AshurbanipalHttpTestBase() {
    companion object {
        @JvmStatic
        @DynamicPropertySource
        fun compressionProperties(registry: DynamicPropertyRegistry) {
            registry.add("ashurbanipal.disable-page-compression") { "true" }
        }
    }

    @Test
    fun `Accept-Encoding gzip gets the uncompressed page`() {
        val request = HttpRequest.newBuilder(URI(url(""))).header("Accept-Encoding", "gzip").build()
        val response = HttpClient.newHttpClient().send(request, HttpResponse.BodyHandlers.ofByteArray())
        assertThat(response.statusCode()).isEqualTo(200)
        assertThat(response.headers().firstValue("Content-Encoding")).isEmpty
        assertThat(response.headers().firstValue("Vary")).isEmpty
        val page = ClassPathResource("ashurbanipal/dbviewer.html").inputStream.use { it.readBytes() }
        assertThat(response.body()).isEqualTo(page)
    }
}
