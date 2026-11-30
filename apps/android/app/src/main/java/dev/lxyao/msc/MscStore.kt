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
    // EncryptedSharedPreferences editors are atomic individually, but the
    // server list and token maps are read-modify-write values. The lock is
    // shared by every MscStore instance in the process (ViewModel, push
    // service), so a renewal cannot write a stale array over a removal.
    private val lock = PROCESS_LOCK

    init {
        synchronized(lock) { migrateLegacy() }
    }

    fun servers(): List<ServerConfig> = synchronized(lock) {
        records().filterNot { it.removed }.map {
            ServerConfig(id = it.id, label = it.label, baseUrl = it.baseUrl)
        }
    }

    fun server(id: String): ServerConfig? = synchronized(lock) {
        records().firstOrNull { it.id == id && !it.removed }?.let {
            ServerConfig(id = it.id, label = it.label, baseUrl = it.baseUrl)
        }
    }

    fun removedServers(): List<ServerConfig> = synchronized(lock) {
        records().filter { it.removed }.map {
            ServerConfig(id = it.id, label = it.label, baseUrl = it.baseUrl)
        }
    }

    fun isRemoved(serverId: String): Boolean = synchronized(lock) {
        records().firstOrNull { it.id == serverId }?.removed == true
    }

    fun activeServerId(): String? = synchronized(lock) {
        val current = prefs.getString(KEY_ACTIVE, null)
        current?.takeIf { id -> records().any { it.id == id && !it.removed } }
    }

    fun activeServer(): ServerConfig? = synchronized(lock) {
        val all = records().filterNot { it.removed }
            .map { ServerConfig(it.id, it.label, it.baseUrl) }
        val current = prefs.getString(KEY_ACTIVE, null)?.let { id ->
            all.firstOrNull { it.id == id }
        }
        current ?: all.firstOrNull()
    }

    fun addServer(
        label: String,
        baseUrl: String,
        token: String,
        ttlMs: Long,
        issuedAtMs: Long,
    ): ServerConfig = synchronized(lock) {
        val normalized = baseUrl.trim().trimEnd('/')
        val all = records().toMutableList()
        val existing = all.firstOrNull { it.baseUrl == normalized }
        val record = if (existing != null) {
            existing.copy(
                label = label.trim().ifEmpty { existing.label },
                deviceToken = token,
                deviceTtlMs = ttlMs,
                deviceIssuedAtMs = issuedAtMs,
                removed = false,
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
            all[all.indexOf(existing)] = record
        } else {
            all.add(record)
        }
        saveRecords(all)
        prefs.edit { putString(KEY_ACTIVE, record.id) }
        ServerConfig(record.id, record.label, record.baseUrl)
    }

    fun setActiveServer(id: String) = synchronized(lock) {
        if (records().any { it.id == id && !it.removed }) {
            prefs.edit { putString(KEY_ACTIVE, id) }
        }
    }

    fun renameServer(id: String, label: String) = synchronized(lock) {
        val clean = label.trim()
        if (clean.isEmpty()) return@synchronized
        saveRecords(records().map { if (it.id == id) it.copy(label = clean) else it })
    }

    // A removed server keeps a tombstone with its credentials until the push
    // endpoint is unregistered or the credential is known dead. servers() hides
    // it; retryRemovals() finishes the cleanup.
    fun removeServer(id: String) = synchronized(lock) {
        val all = records().map { if (it.id == id) it.copy(removed = true) else it }
        saveRecords(all)
        saveSessionStamps(sessionStamps().filterKeys { !it.startsWith("$id:") })
        if (prefs.getString(KEY_ACTIVE, null) == id) {
            prefs.edit { putString(KEY_ACTIVE, all.firstOrNull { !it.removed }?.id) }
        }
    }

    fun purgeRemovedServer(id: String) = synchronized(lock) {
        // A late unregister must not delete a server that was re-added with the
        // same id (same base URL) in the meantime.
        val record = records().firstOrNull { it.id == id } ?: return@synchronized
        if (!record.removed) return@synchronized
        saveRecords(records().filterNot { it.id == id })
        saveSessionStamps(sessionStamps().filterKeys { !it.startsWith("$id:") })
        if (prefs.getString(KEY_ACTIVE, null) == id) {
            prefs.edit {
                putString(KEY_ACTIVE, records().firstOrNull { !it.removed }?.id)
            }
        }
    }

    fun deviceStamp(serverId: String): TokenStamp? = synchronized(lock) {
        val record = records().firstOrNull { it.id == serverId } ?: return@synchronized null
        if (record.deviceToken.isEmpty()) return@synchronized null
        TokenStamp(record.deviceToken, record.deviceIssuedAtMs, record.deviceTtlMs)
    }

    fun saveDeviceToken(
        serverId: String,
        token: String,
        ttlMs: Long,
        issuedAtMs: Long,
    ) = synchronized(lock) {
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

    fun sessionStamp(serverId: String, sessionId: String): TokenStamp? = synchronized(lock) {
        sessionStamps()[sessionTokenKey(serverId, sessionId)]
    }

    fun saveSessionToken(
        serverId: String,
        sessionId: String,
        token: String,
        ttlMs: Long,
        issuedAtMs: Long,
    ) = synchronized(lock) {
        val record = records().firstOrNull { it.id == serverId }
        if (record == null || record.removed) return@synchronized
        val map = sessionStamps()
        map[sessionTokenKey(serverId, sessionId)] = TokenStamp(token, issuedAtMs, ttlMs)
        saveSessionStamps(map)
    }

    fun clear() = synchronized(lock) {
        prefs.edit { clear() }
    }

    private fun migrateLegacy() {
        val rawServers = prefs.getString(KEY_SERVERS, null)
        val legacyBase = prefs.getString(KEY_BASE, null)
        val existing = records()
        val hasServers = rawServers != null && existing.isNotEmpty()
        if (!hasServers && legacyBase.isNullOrBlank()) return
        if (!hasServers) {
            val id = "srv_${UUID.randomUUID().toString().replace("-", "").take(16)}"
            val record = ServerRecord(
                id = id,
                label = defaultServerLabel(legacyBase.orEmpty()),
                baseUrl = legacyBase.orEmpty().trim().trimEnd('/'),
                deviceToken = prefs.getString(KEY_DEVICE, "").orEmpty(),
                deviceTtlMs = prefs.getLong(KEY_DEVICE_TTL, 0),
                deviceIssuedAtMs = prefs.getLong(KEY_DEVICE_ISSUED, 0),
            )
            val stamps = sessionStamps().filterKeys { !it.contains(':') }
                .mapKeys { (sessionId, _) -> sessionTokenKey(id, sessionId) }
            // One editor commit keeps the server record, active pointer and
            // namespaced tokens together; a crash cannot leave a half-migrated
            // set that the next start refuses to repair.
            prefs.edit {
                putString(KEY_SERVERS, recordsJson(listOf(record)))
                putString(KEY_ACTIVE, id)
                if (stamps.isNotEmpty()) putString(KEY_SESSIONS, stampsJson(stamps))
                removeLegacyKeys()
            }
            return
        }
        // Repair a partial migration whenever an unnamespaced session token is
        // present, even if the legacy base key is already gone. Attribute it to
        // the matching base URL, else the active/first server.
        val current = sessionStamps()
        val legacy = current.filterKeys { !it.contains(':') }
        if (legacy.isNotEmpty()) {
            val candidates = existing.filterNot { it.removed }.ifEmpty { existing }
            val target = candidates.firstOrNull {
                !legacyBase.isNullOrBlank()
                    && it.baseUrl == legacyBase.trim().trimEnd('/')
            } ?: candidates.firstOrNull { it.id == prefs.getString(KEY_ACTIVE, null) }
                ?: candidates.first()
            val merged = current.filterKeys { it.contains(':') }.toMutableMap()
            for ((sessionId, stamp) in legacy) {
                merged[sessionTokenKey(target.id, sessionId)] = stamp
            }
            prefs.edit {
                putString(KEY_SESSIONS, stampsJson(merged))
                if (legacyBase != null) removeLegacyKeys()
            }
            return
        }
        if (legacyBase != null) prefs.edit { removeLegacyKeys() }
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
                    removed = item.optBoolean("removed", false),
                )
            }
        } catch (_: Exception) {
            emptyList()
        }
    }

    private fun saveRecords(records: List<ServerRecord>) {
        prefs.edit { putString(KEY_SERVERS, recordsJson(records)) }
    }

    private fun recordsJson(records: List<ServerRecord>): String {
        val array = JSONArray()
        for (record in records) {
            array.put(
                JSONObject()
                    .put("id", record.id)
                    .put("label", record.label)
                    .put("baseUrl", record.baseUrl)
                    .put("deviceToken", record.deviceToken)
                    .put("deviceTtlMs", record.deviceTtlMs)
                    .put("deviceIssuedAtMs", record.deviceIssuedAtMs)
                    .put("removed", record.removed),
            )
        }
        return array.toString()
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

    private fun saveSessionStamps(map: Map<String, TokenStamp>) {
        prefs.edit { putString(KEY_SESSIONS, stampsJson(map)) }
    }

    private fun stampsJson(map: Map<String, TokenStamp>): String {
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
        return json.toString()
    }

    private fun android.content.SharedPreferences.Editor.removeLegacyKeys() {
        remove(KEY_BASE)
        remove(KEY_DEVICE)
        remove(KEY_DEVICE_TTL)
        remove(KEY_DEVICE_ISSUED)
    }

    private data class ServerRecord(
        val id: String,
        val label: String,
        val baseUrl: String,
        val deviceToken: String,
        val deviceTtlMs: Long,
        val deviceIssuedAtMs: Long,
        val removed: Boolean = false,
    )

    private companion object {
        val PROCESS_LOCK = Any()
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
