package io.github.mtempty.ashurbanipal

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Test
import org.springframework.dao.DataAccessResourceFailureException
import org.springframework.transaction.CannotCreateTransactionException
import java.net.http.HttpClient
import java.sql.SQLException

class DatabaseErrorTitleTest {
    private val controller =
        AshurbanipalController(AshurbanipalProperties(), emptyMap(), FilterValidator(), HttpClient.newHttpClient())

    @Test
    fun `an error the database did not report keeps its detail in the log`() {
        val e = DataAccessResourceFailureException("PreparedStatementCallback; SQL [select secret from t]")
        val login = CannotCreateTransactionException("no connection", SQLException("denied for user 'secret'@'host'", "28000", 1045))
        for (response in listOf(e, login).map(controller::handleUnexpectedError)) {
            assertEquals(500, response.statusCode.value())
            assertEquals("database_error", response.body!!.code)
            assertEquals("database error", response.body!!.title)
        }
    }

    @Test
    fun `the database's own words are the title`() {
        val cause = SQLException("driver's wrapping")
        val failed = controller.handleUnexpectedError(DatabaseErrorException("disk full", cause))
        assertEquals(listOf(500, "database_error", "disk full"), listOf(failed.statusCode.value(), failed.body!!.code, failed.body!!.title))
        val refused = controller.handleRequestError(QueryFailedException("no such operator", cause))
        assertEquals(
            listOf(400, "query_failed", "no such operator"),
            listOf(refused.statusCode.value(), refused.body!!.code, refused.body!!.title),
        )
    }

    @Test
    fun `an unexpected non-database error is an internal error with no message`() {
        val response = controller.handleUnexpectedError(IllegalArgumentException("secret detail"))
        assertEquals(500, response.statusCode.value())
        assertEquals("internal error", response.body!!.title)
        assertFalse(response.body.toString().contains("secret"))
    }
}
