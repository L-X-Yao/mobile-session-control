package dev.lxyao.msc

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class RequestGenerationTest {
    @Test
    fun aNewerRequestInvalidatesAnInFlightSnapshot() {
        val generation = RequestGeneration()
        val first = generation.current()
        assertTrue(generation.isCurrent(first))
        generation.bump()
        assertFalse(generation.isCurrent(first))
        assertTrue(generation.isCurrent(generation.current()))
    }

    @Test
    fun independentCountersDoNotInvalidateEachOther() {
        val server = RequestGeneration()
        val chat = RequestGeneration()
        val history = RequestGeneration()
        val serverSnapshot = server.current()
        chat.bump()
        history.bump()
        assertTrue(server.isCurrent(serverSnapshot))
        assertFalse(chat.isCurrent(serverSnapshot))
    }
}
