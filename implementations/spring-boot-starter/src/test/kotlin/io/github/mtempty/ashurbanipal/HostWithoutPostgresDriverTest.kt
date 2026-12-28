package io.github.mtempty.ashurbanipal

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Test
import org.springframework.boot.test.context.runner.WebApplicationContextRunner
import org.springframework.jdbc.datasource.SimpleDriverDataSource
import java.io.File
import java.net.URI
import java.net.URLClassLoader
import java.nio.file.Files
import java.sql.SQLException
import java.util.concurrent.Callable
import javax.sql.DataSource

/** A MySQL or SQLite host need not have the Postgres driver, which the library is only compiled against. */
class HostWithoutPostgresDriverTest {
    @Test
    fun `MySQL and SQLite work without the Postgres driver`() {
        val classpath = System.getProperty("java.class.path").split(File.pathSeparator)
        val rest = classpath.filterNot { File(it).name.startsWith("postgresql-") }
        assertEquals(classpath.size - 1, rest.size, "the driver is on the test classpath once")
        URLClassLoader(rest.map { File(it).toURI().toURL() }.toTypedArray(), ClassLoader.getPlatformClassLoader()).use { loader ->
            val previous = Thread.currentThread().contextClassLoader
            // Spring looks classes up through it.
            Thread.currentThread().contextClassLoader = loader
            try {
                val host = loader.loadClass(HostWithoutPostgresDriver::class.java.name).getDeclaredConstructor().newInstance()
                (host as Callable<*>).call()
            } finally {
                Thread.currentThread().contextClassLoader = previous
            }
        }
    }
}

/** Loaded by a class loader of its own, so it shares only the JDK's types with the test. */
class HostWithoutPostgresDriver : Callable<Unit> {
    override fun call() {
        assertThrows(ClassNotFoundException::class.java) { Class.forName("org.postgresql.Driver") }
        val file = Files.createTempFile("ashurbanipal-no-postgres-driver", ".db").toFile()
        try {
            browse("sqlite", SimpleDriverDataSource(org.sqlite.JDBC(), "jdbc:sqlite:$file"))
        } finally {
            file.delete()
        }
        val uri = URI(requireTestEnv("MYSQL_TEST_URL") ?: return)
        val (user, password) = uri.userInfo.split(":", limit = 2)
        val url = "jdbc:mysql://${uri.host}:${uri.port}${uri.path}"
        browse("mysql", SimpleDriverDataSource(com.mysql.cj.jdbc.Driver(), url, user, password))
    }

    private fun browse(backend: String, dataSource: DataSource) {
        WebApplicationContextRunner()
            .withUserConfiguration(AshurbanipalAutoConfiguration::class.java)
            .withBean(DataSource::class.java, { dataSource })
            .withPropertyValues(
                "ashurbanipal.enabled=true",
                "ashurbanipal.sources[0].name=default",
                "ashurbanipal.sources[0].backend=$backend",
            )
            .run { context ->
                val controller = context.getBean(AshurbanipalController::class.java)
                assertEquals(200, controller.listTables(null, null).statusCode.value(), backend)
                assertEquals("database error", controller.handleUnexpectedError(SQLException("a driver's words")).body!!.title)
            }
    }
}
