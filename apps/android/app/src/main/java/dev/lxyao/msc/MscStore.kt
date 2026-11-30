package dev.lxyao.msc

import android.content.Context
import androidx.core.content.edit
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

data class ServerConfig(
    val id: String,
    val label: String,
    val baseUrl: String,
)

internal fun defaultServerLabel(baseUrl: String): String {
    val trimmed = baseUrl.trim().trimEnd('/')
    return trimmed.substringAfter("://", trimmed).substringBefore('/').ifEmpty { trimmed }
}

internal fun sessionTokenKey(serverId: String, sessionId: String): String =
    "$serverId:$sessionId"

internal class MscStore(context: Context) {
    private val prefs = EncryptedSharedPreferences.create(
        context,
        "msc_secure",
        MasterKey.Builder(context)
            .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
            .build(),
        EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
        EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
    )

    init {
        migrateLegacy()
    }

    fun servers(): List<ServerConfig> = records().map {
        ServerConfig(id = it.id, label = it.label, baseUrl = it.baseUrl)
    }

    fun server(id: String): ServerConfig? = records().firstOrNull { it.id == id }?.let {
        ServerConfig(id = it.id, label = it.label, baseUrl = it.baseUrl)
    }

    fun activeServerId(): String? {
        val current = prefs.getString(KEY_ACTIVE, null)
        return current?.takeIf { id -> records().any { it.id == id } }
    }

    fun activeServer(): ServerConfig? {
        val all = servers()
        val current = activeServerId()?.let { id -> all.firstOrNull { it.id == id } }
        return current ?: all.firstOrNull()
    }

    fun addServer(
        label: String,
        baseUrl: String,
        token: String,
        ttlMs: Long,
        issuedAtMs: Long,
    ): ServerConfig {
        val normalized = baseUrl.trim().trimEnd('/')
        val all = records().toMutableList()
        val existing = all.firstOrNull { it.baseUrl == normalized }
        val record = if (existing != null) {
            existing.copy(
                label = label.trim().ifEmpty { existing.label },
                deviceToken = token,
                deviceTtlMs = ttlMs,
                deviceIssuedAtMs = issuedAtMs,
            )
        } else {
            ServerRecord(
                id = "srv_${UUID.randomUUID().toString().replace("-", "").take(16)}",
                label = label.trim().ifEmpty { defaultServerLabel(normalized) },
                baseUrl = normalized,
                deviceToken = token,
                deviceTtlMs = ttlMs,
                deviceIssuedAtMs = issuedAtMs,
            )
        }
        if (existing != null) {
            val index = all.indexOf(existing)
            all[index] = record
        } else {
            all.add(record)
        }
        saveRecords(all)
        setActiveServer(record.id)
        return ServerConfig(record.id, record.label, record.baseUrl)
    }

    fun setActiveServer(id: String) {
        prefs.edit { putString(KEY_ACTIVE, id) }
    }

    fun renameServer(id: String, label: String) {
        val clean = label.trim()
        if (clean.isEmpty()) return
        val all = records().map { if (it.id == id) it.copy(label = clean) else it }
        saveRecords(all)
    }

    fun removeServer(id: String) {
        val all = records().filterNot { it.id == id }
        saveRecords(all)
        val stamps = sessionStamps().filterKeys { !it.startsWith("$id:") }
        saveSessionStamps(stamps)
        if (activeServerId() == id || prefs.getString(KEY_ACTIVE, null) == id) {
            prefs.edit { putString(KEY_ACTIVE, all.firstOrNull()?.id) }
        }
    }

    fun deviceStamp(serverId: String): TokenStamp? {
        val record = records().firstOrNull { it.id == serverId } ?: return null
        if (record.deviceToken.isEmpty()) return null
        return TokenStamp(record.deviceToken, record.deviceIssuedAtMs, record.deviceTtlMs)
    }

    fun saveDeviceToken(
        serverId: String,
        token: String,
        ttlMs: Long,
        issuedAtMs: Long,
    ) {
        val all = records().map {
            if (it.id == serverId) {
                it.copy(deviceToken = token, deviceTtlMs = ttlMs, deviceIssuedAtMs = issuedAtMs)
            } else {
                it
            }
        }
        saveRecords(all)
    }

    var pushEndpoint: String?
        get() = prefs.getString(KEY_PUSH, null)
        set(value) {
            prefs.edit { putString(KEY_PUSH, value) }
        }

    fun sessionToken(serverId: String, sessionId: String): String? =
        sessionStamp(serverId, sessionId)?.token

    fun sessionStamp(serverId: String, sessionId: String): TokenStamp? =
        sessionStamps()[sessionTokenKey(serverId, sessionId)]

    fun saveSessionToken(
        serverId: String,
        sessionId: String,
        token: String,
        ttlMs: Long,
        issuedAtMs: Long,
    ) {
        val map = sessionStamps()
        map[sessionTokenKey(serverId, sessionId)] = TokenStamp(token, issuedAtMs, ttlMs)
        saveSessionStamps(map)
    }

    fun clear() {
        prefs.edit { clear() }
    }

    private fun migrateLegacy() {
        val rawServers = prefs.getString(KEY_SERVERS, null)
        val legacyBase = prefs.getString(KEY_BASE, null)
        val hasServers = rawServers != null && records().isNotEmpty()
        if (!hasServers && !legacyBase.isNullOrBlank()) {
            val id = "srv_${UUID.randomUUID().toString().replace("-", "").take(16)}"
            val record = ServerRecord(
                id = id,
                label = defaultServerLabel(legacyBase),
                baseUrl = legacyBase.trim().trimEnd('/'),
                deviceToken = prefs.getString(KEY_DEVICE, "").orEmpty(),
                deviceTtlMs = prefs.getLong(KEY_DEVICE_TTL, 0),
                deviceIssuedAtMs = prefs.getLong(KEY_DEVICE_ISSUED, 0),
            )
            saveRecords(listOf(record))
            prefs.edit { putString(KEY_ACTIVE, id) }
            val legacySessions = parseLegacySessionStamps()
            if (legacySessions.isNotEmpty()) {
                saveSessionStamps(legacySessions.mapKeys { (sessionId, _) ->
                    sessionTokenKey(id, sessionId)
                })
            }
        }
        if (rawServers != null || legacyBase != null) {
            prefs.edit {
                remove(KEY_BASE)
                remove(KEY_DEVICE)
                remove(KEY_DEVICE_TTL)
                remove(KEY_DEVICE_ISSUED)
            }
        }
    }

    private fun records(): List<ServerRecord> {
        val raw = prefs.getString(KEY_SERVERS, null) ?: return emptyList()
        return try {
            val array = JSONArray(raw)
            (0 until array.length()).mapNotNull { index ->
                val item = array.optJSONObject(index) ?: return@mapNotNull null
                val id = item.optString("id")
                val baseUrl = item.optString("baseUrl")
                if (id.isEmpty() || baseUrl.isEmpty()) return@mapNotNull null
                ServerRecord(
                    id = id,
                    label = item.optString("label").ifEmpty { defaultServerLabel(baseUrl) },
                    baseUrl = baseUrl,
                    deviceToken = item.optString("deviceToken"),
                    deviceTtlMs = item.optLong("deviceTtlMs", 0),
                    deviceIssuedAtMs = item.optLong("deviceIssuedAtMs", 0),
                )
            }
        } catch (_: Exception) {
            emptyList()
        }
    }

    private fun saveRecords(records: List<ServerRecord>) {
        val array = JSONArray()
        for (record in records) {
            array.put(
                JSONObject()
                    .put("id", record.id)
                    .put("label", record.label)
                    .put("baseUrl", record.baseUrl)
                    .put("deviceToken", record.deviceToken)
                    .put("deviceTtlMs", record.deviceTtlMs)
                    .put("deviceIssuedAtMs", record.deviceIssuedAtMs),
            )
        }
        prefs.edit { putString(KEY_SERVERS, array.toString()) }
    }

    private fun sessionStamps(): MutableMap<String, TokenStamp> {
        val raw = prefs.getString(KEY_SESSIONS, null) ?: return mutableMapOf()
        return try {
            val json = JSONObject(raw)
            val map = mutableMapOf<String, TokenStamp>()
            for (key in json.keys()) {
                when (val value = json.opt(key)) {
                    is String -> map[key] = TokenStamp(value, 0, 0)
                    is JSONObject -> map[key] = TokenStamp(
                        token = value.optString("token"),
                        issuedAtMs = value.optLong("issuedAtMs", 0),
                        ttlMs = value.optLong("ttlMs", 0),
                    )
                }
            }
            map
        } catch (_: Exception) {
            mutableMapOf()
        }
    }

    private fun parseLegacySessionStamps(): Map<String, TokenStamp> =
        sessionStamps()

    private fun saveSessionStamps(map: Map<String, TokenStamp>) {
        val json = JSONObject()
        for ((key, stamp) in map) {
            json.put(
                key,
                JSONObject()
                    .put("token", stamp.token)
                    .put("issuedAtMs", stamp.issuedAtMs)
                    .put("ttlMs", stamp.ttlMs),
            )
        }
        prefs.edit { putString(KEY_SESSIONS, json.toString()) }
    }

    private data class ServerRecord(
        val id: String,
        val label: String,
        val baseUrl: String,
        val deviceToken: String,
        val deviceTtlMs: Long,
        val deviceIssuedAtMs: Long,
    )

    private companion object {
        const val KEY_SERVERS = "servers_v2"
        const val KEY_ACTIVE = "active_server_id"
        const val KEY_BASE = "base_url"
        const val KEY_DEVICE = "device_token"
        const val KEY_DEVICE_TTL = "device_token_ttl_ms"
        const val KEY_DEVICE_ISSUED = "device_token_issued_at_ms"
        const val KEY_SESSIONS = "session_tokens"
        const val KEY_PUSH = "push_endpoint"
    }
}
