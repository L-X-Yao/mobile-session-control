package dev.lxyao.msc

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Test

class ServerRoutingTest {
    @Test
    fun defaultLabelIsTheHostWithoutASchemeOrPath() {
        assertEquals("desk:8787", defaultServerLabel("https://desk:8787/private/"))
        assertEquals("laptop.local", defaultServerLabel("http://laptop.local"))
        assertEquals("relay", defaultServerLabel("relay"))
    }

    @Test
    fun sessionTokensAreNamespacedPerServer() {
        val a = sessionTokenKey("srv-a", "sess-1")
        val b = sessionTokenKey("srv-b", "sess-1")
        assertNotEquals(a, b)
        assertEquals("srv-a:sess-1", a)

        // A token saved under one server can never resolve for another even
        // when the session id is identical.
        val stamps = mapOf(a to "token-a", b to "token-b")
        assertEquals("token-a", stamps[sessionTokenKey("srv-a", "sess-1")])
        assertEquals("token-b", stamps[sessionTokenKey("srv-b", "sess-1")])
        assertEquals(null, stamps[sessionTokenKey("srv-c", "sess-1")])
    }

    @Test
    fun serversKeepTheirOwnLabelsAndUrls() {
        val desk = ServerConfig("srv-a", "工作站", "https://desk:8787")
        val laptop = ServerConfig("srv-b", "笔记本", "https://laptop:8787")
        assertEquals("工作站", desk.label)
        assertEquals("笔记本", laptop.label)
        assertNotEquals(desk.baseUrl, laptop.baseUrl)
        assertNotEquals(desk.id, laptop.id)
    }
}
