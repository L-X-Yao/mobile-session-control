package dev.lxyao.msc

import org.junit.Assert.assertEquals
import org.junit.Test

class ChatEventsTest {
    @Test
    fun usageOnlyEventsStayOutOfTheChatList() {
        val events = listOf(
            MscEvent(seq = 1, type = "assistant-usage"),
            MscEvent(seq = 2, type = "assistant-message", content = "answer"),
            MscEvent(seq = 3, type = "turn-end", status = "completed"),
            MscEvent(seq = 4, type = "assistant-usage"),
        )
        assertEquals(listOf(2L, 3L), visibleChatEvents(events).map { it.seq })
    }
}
