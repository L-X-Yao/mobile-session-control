package dev.lxyao.msc

import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import java.util.UUID

data class Provider(
    val id: String,
    val label: String,
    val model: String,
    val effort: String,
    val transport: String,
    val enabled: Boolean,
)

data class UsageInfo(
    val inputTokens: Long = 0,
    val outputTokens: Long = 0,
    val cacheReadInputTokens: Long = 0,
    val cacheCreationInputTokens: Long = 0,
    val calls: Int = 0,
    val estimatedCostUsd: Double? = null,
    val pricingConfigured: Boolean = false,
)

data class SessionInfo(
    val sessionId: String,
    val providerId: String,
    val providerLabel: String,
    val closed: Boolean,
    val pendingKind: String?,
    val eventCount: Int,
    val kind: String = "standard",
    val taskId: String? = null,
    val name: String? = null,
    val state: String? = null,
    val profile: String? = null,
    val model: String? = null,
    val controlOwner: String? = null,
    val controlRevision: Long = 1,
    val localPresent: Boolean = false,
    val updatedAt: String? = null,
    val groupId: String? = null,
    val groupRole: String? = null,
    val groupState: String? = null,
    val usage: UsageInfo = UsageInfo(),
    val serverId: String? = null,
    val serverLabel: String? = null,
)

data class HistoryMatch(
    val kind: String,
    val text: String,
    val at: String?,
)

data class HistoryItem(
    val sessionId: String,
    val providerId: String,
    val providerLabel: String,
    val name: String?,
    val taskId: String?,
    val state: String?,
    val closed: Boolean,
    val updatedAt: String?,
    val lastTurnStatus: String?,
    val lastOutput: String?,
    val messageCount: Int,
    val eventCount: Int,
    val usage: UsageInfo,
    val matchCount: Int,
    val matches: List<HistoryMatch>,
)

data class HistoryMessage(
    val seq: Long,
    val role: String,
    val content: String,
    val at: String?,
)

data class HistoryEvent(
    val seq: Long,
    val type: String,
    val at: String?,
    val content: String?,
    val status: String?,
    val error: String?,
    val tool: String?,
    val detail: String?,
    val kind: String?,
    val decision: String?,
    val actor: String?,
)

data class HistoryDetail(
    val session: HistoryItem,
    val messages: List<HistoryMessage>,
    val events: List<HistoryEvent>,
)

data class IssuedToken(val token: String, val ttlMs: Long)

data class InboxItem(
    val itemId: String,
    val kind: String,
    val relaySessionId: String,
    val requestId: String?,
    val status: String,
    val taskName: String,
    val risk: String?,
    val allowedActions: List<String>,
    val groupId: String? = null,
    val parentTaskId: String? = null,
    val childTaskId: String? = null,
    val childName: String? = null,
    val trigger: String? = null,
    val parentDecision: String? = null,
    val serverId: String? = null,
    val serverLabel: String? = null,
)

data class ProviderCatalog(val providers: List<Provider>, val tokenTtlMs: Long)

data class StartProject(val id: String, val label: String)

data class StartCatalog(val enabled: Boolean, val projects: List<StartProject>)

data class MscEvent(
    val seq: Long,
    val type: String,
    val content: String? = null,
    val tool: String? = null,
    val detail: String? = null,
    val requestId: String? = null,
    val status: String? = null,
    val error: String? = null,
    val questions: JSONArray? = null,
    val action: JSONObject? = null,
    val nonce: String? = null,
    val actionFingerprint: String? = null,
    val risk: String? = null,
    val pinnedOwner: String? = null,
    val allowedActions: List<String> = emptyList(),
    val expiresAt: String? = null,
    val owner: String? = null,
    val localPresent: Boolean? = null,
    val revision: Long? = null,
    val decision: String? = null,
    val commandId: String? = null,
)

class MscHttpException(val status: Int, message: String) : Exception(message)

internal class MscClient : TokenRenewalClient {
    fun pair(baseUrl: String, code: String): IssuedToken {
        val body = JSONObject().put("code", code)
        val response = request(baseUrl, "/v1/pair", null, "POST", body)
        val token = response.optString("token").ifEmpty { error("invalid_pair_response") }
        return IssuedToken(token, response.optLong("tokenTtlMs", 0))
    }

    fun providers(baseUrl: String, token: String): ProviderCatalog {
        val response = request(baseUrl, "/v1/providers", token, "GET", null)
        val array = response.optJSONArray("providers") ?: JSONArray()
        val providers = (0 until array.length()).map { index ->
            val item = array.getJSONObject(index)
            Provider(
                id = item.optString("id"),
                label = item.optString("label"),
                model = item.optString("model"),
                effort = item.optString("effort"),
                transport = item.optString("transport"),
                enabled = item.optBoolean("enabled", true),
            )
        }
        return ProviderCatalog(providers, response.optLong("tokenTtlMs", 0))
    }

    override fun renew(baseUrl: String, token: String): IssuedToken {
        val response = request(baseUrl, "/v1/tokens/renew", token, "POST", null)
        val renewed = response.optString("token").ifEmpty { error("invalid_renew_response") }
        return IssuedToken(renewed, response.optLong("tokenTtlMs", 0))
    }

    fun sessions(baseUrl: String, token: String): List<SessionInfo> {
        val response = request(baseUrl, "/v1/sessions", token, "GET", null)
        val array = response.optJSONArray("sessions") ?: JSONArray()
        return (0 until array.length()).map { index ->
            val item = array.getJSONObject(index)
            val provider = item.optJSONObject("provider")
            SessionInfo(
                sessionId = item.optString("sessionId"),
                providerId = provider?.optString("id") ?: "unknown",
                providerLabel = item.optString("name").ifEmpty {
                    item.optString("profile").ifEmpty { provider?.optString("id") ?: "unknown" }
                },
                closed = item.optBoolean("closed", false),
                pendingKind = item.optString("pendingKind").ifEmpty { null },
                eventCount = item.optInt("eventCount", 0),
                kind = item.optString("kind", "standard"),
                taskId = item.optString("taskId").ifEmpty { null },
                name = item.optString("name").ifEmpty { null },
                state = item.optString("state").ifEmpty { null },
                profile = item.optJSONObject("profile")?.optString("id")?.ifEmpty { null }
                    ?: item.optString("profileId").ifEmpty { null }
                    ?: item.optString("profile").ifEmpty { null },
                model = item.optString("model").ifEmpty { null },
                controlOwner = item.optJSONObject("control")?.optString("owner")?.ifEmpty { null },
                controlRevision = item.optJSONObject("control")?.optLong("revision", 1) ?: 1,
                localPresent = item.optJSONObject("control")?.optBoolean("localPresent", false) ?: false,
                updatedAt = item.optString("updatedAt").ifEmpty { null },
                groupId = item.optJSONObject("group")?.optString("groupId")?.ifEmpty { null },
                groupRole = item.optJSONObject("group")?.optString("role")?.ifEmpty { null },
                groupState = item.optJSONObject("group")?.optString("state")?.ifEmpty { null },
                usage = item.optJSONObject("usage")?.usageInfo() ?: UsageInfo(),
            )
        }
    }

    fun history(
        baseUrl: String,
        token: String,
        query: String,
        limit: Int = 20,
    ): List<HistoryItem> {
        val encoded = URLEncoder.encode(query, StandardCharsets.UTF_8.name())
        val response = request(
            baseUrl,
            "/v1/history?limit=$limit&q=$encoded",
            token,
            "GET",
            null,
        )
        val array = response.optJSONArray("items") ?: JSONArray()
        return (0 until array.length()).map { index -> array.getJSONObject(index).historyItem() }
    }

    fun historyDetail(baseUrl: String, token: String, sessionId: String): HistoryDetail {
        val response = request(baseUrl, "/v1/history/$sessionId", token, "GET", null)
        val messages = response.optJSONArray("messages") ?: JSONArray()
        val events = response.optJSONArray("events") ?: JSONArray()
        return HistoryDetail(
            session = response.optJSONObject("session")?.historyItem()
                ?: error("invalid_history_response"),
            messages = (0 until messages.length()).map { index ->
                val item = messages.getJSONObject(index)
                HistoryMessage(
                    seq = item.optLong("seq", 0),
                    role = item.optString("role", "user"),
                    content = item.optString("content"),
                    at = item.optString("at").ifEmpty { null },
                )
            },
            events = (0 until events.length()).map { index ->
                val item = events.getJSONObject(index)
                HistoryEvent(
                    seq = item.optLong("seq", 0),
                    type = item.optString("type"),
                    at = item.optString("at").ifEmpty { null },
                    content = item.optString("content").ifEmpty { null },
                    status = item.optString("status").ifEmpty { null },
                    error = item.optString("error").ifEmpty { null },
                    tool = item.optString("tool").ifEmpty { null },
                    detail = item.optString("detail").ifEmpty { null },
                    kind = item.optString("kind").ifEmpty { null },
                    decision = item.optString("decision").ifEmpty { null },
                    actor = item.optString("actor").ifEmpty { null },
                )
            },
        )
    }

    fun startProjects(baseUrl: String, token: String): StartCatalog {
        val response = request(baseUrl, "/v1/start/projects", token, "GET", null)
        val array = response.optJSONArray("projects") ?: JSONArray()
        return StartCatalog(
            enabled = response.optBoolean("enabled", false),
            projects = (0 until array.length()).map { index ->
                val item = array.getJSONObject(index)
                StartProject(item.optString("id"), item.optString("label"))
            },
        )
    }

    fun startTask(baseUrl: String, token: String, projectId: String, goal: String): String {
        val response = request(
            baseUrl,
            "/v1/start",
            token,
            "POST",
            JSONObject().put("projectId", projectId).put("goal", goal),
        )
        return response.optString("taskId").ifEmpty { error("invalid_start_response") }
    }

    fun inbox(baseUrl: String, token: String): List<InboxItem> {
        val response = request(baseUrl, "/v1/inbox", token, "GET", null)
        val array = response.optJSONArray("items") ?: JSONArray()
        return (0 until array.length()).map { index ->
            val item = array.getJSONObject(index)
            val task = item.optJSONObject("task")
            InboxItem(
                itemId = item.optString("itemId"),
                kind = item.optString("kind"),
                relaySessionId = item.optString("relaySessionId"),
                requestId = item.optString("requestId").ifEmpty { null },
                status = item.optString("status"),
                taskName = task?.optString("name").orEmpty().ifEmpty { "task" },
                risk = item.optJSONObject("payload")?.optString("risk")?.ifEmpty { null },
                allowedActions = item.optJSONArray("allowedActions")?.let { actions ->
                    (0 until actions.length()).map { action -> actions.optString(action) }
                } ?: emptyList(),
                groupId = item.optString("groupId").ifEmpty { null },
                parentTaskId = item.optString("parentTaskId").ifEmpty { null },
                childTaskId = item.optString("childTaskId").ifEmpty { null },
                childName = item.optString("childName").ifEmpty { null },
                trigger = item.optString("trigger").ifEmpty { null },
                parentDecision = item.optString("parentDecision").ifEmpty { null },
            )
        }
    }

    fun mintClientToken(baseUrl: String, token: String, sessionId: String): IssuedToken {
        val response = request(
            baseUrl,
            "/v1/sessions/$sessionId/client-token",
            token,
            "POST",
            null,
        )
        val minted = response.optString("clientToken").ifEmpty { error("invalid_client_token") }
        return IssuedToken(minted, response.optLong("tokenTtlMs", 0))
    }

    fun createSession(
        baseUrl: String,
        token: String,
        provider: Provider,
    ): Pair<String, String> {
        val body = JSONObject().put(
            "provider",
            JSONObject()
                .put("id", provider.id)
                .put("model", provider.model)
                .put("effort", provider.effort)
                .put("transport", provider.transport),
        )
        val response = request(baseUrl, "/v1/sessions", token, "POST", body)
        val sessionId = response.optString("sessionId")
        val clientToken = response.optString("clientToken")
        if (sessionId.isEmpty() || clientToken.isEmpty()) error("invalid_session_response")
        return sessionId to clientToken
    }

    fun events(
        baseUrl: String,
        token: String,
        sessionId: String,
        after: Long,
    ): List<MscEvent> {
        val response = request(
            baseUrl,
            "/v1/sessions/$sessionId/events?after=$after&limit=500",
            token,
            "GET",
            null,
        )
        val array = response.optJSONArray("events") ?: JSONArray()
        return (0 until array.length()).map { index ->
            val item = array.getJSONObject(index)
            MscEvent(
                seq = item.optLong("seq", 0),
                type = item.optString("type"),
                content = item.optString("content").ifEmpty { null },
                tool = item.optString("tool").ifEmpty { null },
                detail = item.optString("detail").ifEmpty { null },
                requestId = item.optString("requestId").ifEmpty { null },
                status = item.optString("status").ifEmpty { null },
                error = item.optString("error").ifEmpty { null },
                questions = item.optJSONArray("questions"),
                action = item.optJSONObject("action"),
                nonce = item.optString("nonce").ifEmpty { null },
                actionFingerprint = item.optString("actionFingerprint").ifEmpty { null },
                risk = item.optString("risk").ifEmpty { null },
                pinnedOwner = item.optString("pinnedOwner").ifEmpty { null },
                allowedActions = item.optJSONArray("allowedActions")?.let { array ->
                    (0 until array.length()).map { index -> array.optString(index) }
                } ?: emptyList(),
                expiresAt = item.optString("expiresAt").ifEmpty { null },
                owner = item.optString("owner").ifEmpty { null },
                localPresent = if (item.has("localPresent")) item.optBoolean("localPresent") else null,
                revision = if (item.has("revision")) item.optLong("revision") else null,
                decision = item.optString("decision").ifEmpty { null },
                commandId = item.optString("commandId").ifEmpty { null },
            )
        }
    }

    fun sendMessage(
        baseUrl: String,
        token: String,
        sessionId: String,
        content: String,
        expectedRevision: Long,
    ) {
        request(
            baseUrl,
            "/v1/sessions/$sessionId/messages",
            token,
            "POST",
            JSONObject()
                .put("commandId", UUID.randomUUID().toString())
                .put("type", "message")
                .put("relaySessionId", sessionId)
                .put("payload", JSONObject().put("content", content))
                .put("expectedRevision", expectedRevision),
        )
    }

    fun permissionDecision(
        baseUrl: String,
        token: String,
        sessionId: String,
        requestId: String,
        decision: String,
        nonce: String? = null,
        actionFingerprint: String? = null,
    ) {
        val payload = JSONObject()
            .put("requestId", requestId)
            .put("decision", decision)
        if (nonce != null) payload.put("nonce", nonce)
        if (actionFingerprint != null) payload.put("actionFingerprint", actionFingerprint)
        val body = JSONObject()
            .put("commandId", UUID.randomUUID().toString())
            .put("type", "permission-decision")
            .put("relaySessionId", sessionId)
            .put("payload", payload)
        request(
            baseUrl,
            "/v1/sessions/$sessionId/commands",
            token,
            "POST",
            body,
        )
    }

    fun registerPush(baseUrl: String, token: String, endpoint: String) {
        request(
            baseUrl,
            "/v1/push/register",
            token,
            "POST",
            JSONObject().put("endpoint", endpoint),
        )
    }

    fun unregisterPush(baseUrl: String, token: String, endpoint: String) {
        request(
            baseUrl,
            "/v1/push/unregister",
            token,
            "POST",
            JSONObject().put("endpoint", endpoint),
        )
    }

    fun questionAnswer(
        baseUrl: String,
        token: String,
        sessionId: String,
        requestId: String,
        answers: JSONObject,
    ) {
        request(
            baseUrl,
            "/v1/sessions/$sessionId/commands",
            token,
            "POST",
            JSONObject()
                .put("commandId", UUID.randomUUID().toString())
                .put("type", "question-answer")
                .put("relaySessionId", sessionId)
                .put(
                    "payload",
                    JSONObject()
                        .put("requestId", requestId)
                        .put("answers", answers),
                ),
        )
    }

    fun stop(baseUrl: String, token: String, sessionId: String) {
        request(
            baseUrl,
            "/v1/sessions/$sessionId/commands",
            token,
            "POST",
            JSONObject()
                .put("commandId", UUID.randomUUID().toString())
                .put("type", "stop")
                .put("relaySessionId", sessionId)
                .put("payload", JSONObject()),
        )
    }

    fun close(baseUrl: String, token: String, sessionId: String) {
        request(baseUrl, "/v1/sessions/$sessionId/close", token, "POST", null)
    }

    private fun request(
        baseUrl: String,
        path: String,
        token: String?,
        method: String,
        body: JSONObject?,
    ): JSONObject {
        val root = baseUrl.trim().trimEnd('/')
        require(root.startsWith("https://") || root.startsWith("http://127.0.0.1")
            || root.startsWith("http://localhost")) { "relay URL must be HTTPS or loopback" }
        val connection = (URL("$root$path").openConnection() as HttpURLConnection).apply {
            requestMethod = method
            instanceFollowRedirects = false
            connectTimeout = 10_000
            readTimeout = 15_000
            setRequestProperty("accept", "application/json")
            if (token != null) setRequestProperty("authorization", "Bearer $token")
            if (body != null) {
                doOutput = true
                setRequestProperty("content-type", "application/json")
            }
        }
        try {
            if (body != null) {
                connection.outputStream.use { it.write(body.toString().toByteArray(StandardCharsets.UTF_8)) }
            }
            val status = connection.responseCode
            val stream = if (status in 200..299) connection.inputStream else connection.errorStream
            val text = stream?.use { input ->
                BufferedReader(InputStreamReader(input, StandardCharsets.UTF_8)).readText()
            }.orEmpty()
            val json = if (text.isBlank()) JSONObject() else JSONObject(text)
            if (status !in 200..299) {
                throw MscHttpException(status, json.optString("error", "HTTP_$status"))
            }
            return json
        } finally {
            connection.disconnect()
        }
    }
}

private fun JSONObject.usageInfo(): UsageInfo = UsageInfo(
    inputTokens = optLong("inputTokens", 0),
    outputTokens = optLong("outputTokens", 0),
    cacheReadInputTokens = optLong("cacheReadInputTokens", 0),
    cacheCreationInputTokens = optLong("cacheCreationInputTokens", 0),
    calls = optInt("calls", 0),
    estimatedCostUsd = if (has("estimatedCostUsd") && !isNull("estimatedCostUsd")) {
        optDouble("estimatedCostUsd", 0.0)
    } else {
        null
    },
    pricingConfigured = optBoolean("pricingConfigured", false),
)

private fun JSONObject.historyItem(): HistoryItem = HistoryItem(
    sessionId = optString("sessionId"),
    providerId = optString("providerId", "unknown"),
    providerLabel = optString("providerLabel", "unknown"),
    name = optString("name").ifEmpty { null },
    taskId = optString("taskId").ifEmpty { null },
    state = optString("state").ifEmpty { null },
    closed = optBoolean("closed", false),
    updatedAt = optString("updatedAt").ifEmpty { null },
    lastTurnStatus = optJSONObject("lastTurn")?.optString("status")?.ifEmpty { null },
    lastOutput = optString("lastOutput").ifEmpty { null },
    messageCount = optInt("messageCount", 0),
    eventCount = optInt("eventCount", 0),
    usage = optJSONObject("usage")?.usageInfo() ?: UsageInfo(),
    matchCount = optInt("matchCount", 0),
    matches = optJSONArray("matches")?.let { array ->
        (0 until array.length()).map { index ->
            val item = array.getJSONObject(index)
            HistoryMatch(
                kind = item.optString("kind"),
                text = item.optString("text"),
                at = item.optString("at").ifEmpty { null },
            )
        }
    } ?: emptyList(),
)
