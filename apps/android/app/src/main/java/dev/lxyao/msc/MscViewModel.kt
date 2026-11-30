package dev.lxyao.msc

import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject

enum class Screen { Pair, Sessions, Chat, History, HistoryDetail, Start }

data class UiState(
    val screen: Screen = Screen.Pair,
    val baseUrl: String = "",
    val pairLabel: String = "",
    val code: String = "",
    val servers: List<ServerConfig> = emptyList(),
    val activeServerId: String? = null,
    val activeServer: ServerConfig? = null,
    val chatServer: ServerConfig? = null,
    val input: String = "",
    val busy: Boolean = false,
    val error: String? = null,
    val status: String = "",
    val providers: List<Provider> = emptyList(),
    val selectedProviderId: String? = null,
    val sessions: List<SessionInfo> = emptyList(),
    val inbox: List<InboxItem> = emptyList(),
    val active: SessionInfo? = null,
    val events: List<MscEvent> = emptyList(),
    val questionSelections: Map<String, Set<String>> = emptyMap(),
    val decidedRequests: Set<String> = emptySet(),
    val historyQuery: String = "",
    val historyItems: List<HistoryItem> = emptyList(),
    val historyDetail: HistoryDetail? = null,
    val historyLoading: Boolean = false,
    val startEnabled: Boolean = false,
    val startProjects: List<StartProject> = emptyList(),
    val startProjectId: String? = null,
    val startGoal: String = "",
    val startLoading: Boolean = false,
)

class MscViewModel(application: Application) : AndroidViewModel(application) {
    private val store = MscStore(application)
    private val client = MscClient()
    private val _state = MutableStateFlow(
        run {
            val active = store.activeServer()
            UiState(
                baseUrl = active?.baseUrl ?: "",
                servers = store.servers(),
                activeServerId = active?.id,
                activeServer = active,
                screen = if (active != null) Screen.Sessions else Screen.Pair,
                status = if (active != null) "已配对" else "等待配对",
            )
        },
    )
    val state = _state.asStateFlow()
    private var pollJob: Job? = null
    private val serverGeneration = RequestGeneration()
    private val chatGeneration = RequestGeneration()
    private val historyGeneration = RequestGeneration()
    private val keepers = mutableMapOf<String, TokenKeeper>()
    // Generation bumps and the guarded state write share this lock, so a
    // check-then-act cannot interleave with a server/chat switch.
    private val stateLock = Any()

    init {
        retryPendingRemovals()
        if (store.activeServer() != null) {
            loadSessions()
            registerStoredPush()
        }
    }

    fun setBaseUrl(value: String) = _state.update { it.copy(baseUrl = value) }
    fun setPairLabel(value: String) = _state.update { it.copy(pairLabel = value) }
    fun setCode(value: String) = _state.update { it.copy(code = value) }
    fun setInput(value: String) = _state.update { it.copy(input = value) }
    fun appendInput(value: String) = _state.update {
        it.copy(input = if (it.input.isBlank()) value else "${it.input} $value")
    }
    fun clearError() = _state.update { it.copy(error = null) }

    fun pair() {
        val current = _state.value
        val base = current.baseUrl.trim().trimEnd('/')
        val code = current.code.trim()
        if (base.isEmpty() || code.isEmpty()) {
            _state.update { it.copy(error = "请输入 relay URL 和配对码") }
            return
        }
        _state.update { it.copy(busy = true, error = null, status = "配对中") }
        viewModelScope.launch(Dispatchers.IO) {
            try {
                val issued = client.pair(base, code)
                val server = store.addServer(
                    label = _state.value.pairLabel,
                    baseUrl = base,
                    token = issued.token,
                    ttlMs = issued.ttlMs,
                    issuedAtMs = System.currentTimeMillis(),
                )
                bumpGeneration(serverGeneration)
                _state.update {
                    it.copy(
                        busy = false,
                        screen = Screen.Sessions,
                        code = "",
                        pairLabel = "",
                        servers = store.servers(),
                        activeServerId = server.id,
                        activeServer = server,
                        status = "已配对",
                    )
                }
                loadSessions()
                registerStoredPush()
            } catch (error: Exception) {
                _state.update {
                    it.copy(busy = false, error = pairError(error), status = "未配对")
                }
            }
        }
    }

    private fun registerStoredPush() {
        val endpoint = store.pushEndpoint ?: return
        val servers = store.servers()
        if (servers.isEmpty()) return
        viewModelScope.launch(Dispatchers.IO) {
            for (server in servers) {
                val token = tokens(server).deviceToken() ?: continue
                runCatching { client.registerPush(server.baseUrl, token, endpoint) }
            }
        }
    }

    fun loadSessions() {
        val server = _state.value.activeServer ?: store.activeServer() ?: return
        val generation = serverGeneration.current()
        _state.update { it.copy(busy = true, error = null, activeServer = server) }
        viewModelScope.launch(Dispatchers.IO) {
            try {
                val token = tokens(server).deviceToken()
                    ?: throw IllegalStateException("token 失效，请重新配对")
                val catalog = client.providers(server.baseUrl, token)
                val sessions = client.sessions(server.baseUrl, token).map {
                    it.copy(serverId = server.id, serverLabel = server.label)
                }
                val inbox = client.inbox(server.baseUrl, token).map {
                    it.copy(serverId = server.id, serverLabel = server.label)
                }
                updateIfCurrent(serverGeneration, generation) {
                    it.copy(
                        busy = false,
                        providers = catalog.providers,
                        selectedProviderId = retainedProviderId(
                            it.selectedProviderId,
                            catalog.providers,
                        ),
                        sessions = sessions,
                        inbox = inbox,
                        status = "${server.label} · ${sessions.size} 个会话",
                    )
                }
            } catch (error: Exception) {
                updateIfCurrent(serverGeneration, generation) {
                    it.copy(busy = false, error = error.message, status = "加载失败")
                }
            }
        }
    }

    fun switchServer(id: String) {
        val server = store.server(id) ?: return
        bumpGeneration(serverGeneration)
        store.setActiveServer(id)
        _state.update {
            it.copy(
                activeServerId = id,
                activeServer = server,
                sessions = emptyList(),
                inbox = emptyList(),
                providers = emptyList(),
                selectedProviderId = null,
                error = null,
            )
        }
        loadSessions()
    }

    fun openAddServer() {
        _state.update {
            it.copy(
                screen = Screen.Pair,
                baseUrl = "",
                pairLabel = "",
                code = "",
                error = null,
                status = "添加服务器",
            )
        }
    }

    fun backToSessionsFromPair() {
        if (store.servers().isEmpty()) return
        _state.update { it.copy(screen = Screen.Sessions, error = null) }
        loadSessions()
    }

    fun renameServer(id: String, label: String) {
        store.renameServer(id, label)
        _state.update {
            val active = store.activeServer()
            it.copy(servers = store.servers(), activeServer = active, activeServerId = active?.id)
        }
    }

    fun removeServer(id: String) {
        val removed = store.server(id) ?: return
        bumpGeneration(serverGeneration)
        store.removeServer(id)
        val active = store.activeServer()
        _state.update {
            it.copy(
                servers = store.servers(),
                activeServer = active,
                activeServerId = active?.id,
                sessions = emptyList(),
                inbox = emptyList(),
                providers = emptyList(),
                screen = if (active == null) Screen.Pair else Screen.Sessions,
            )
        }
        unregisterTombstone(removed)
        if (active != null) loadSessions()
    }

    private fun retryPendingRemovals() {
        val removed = store.removedServers()
        if (removed.isEmpty()) return
        if (store.pushEndpoint == null) {
            removed.forEach { store.purgeRemovedServer(it.id) }
            return
        }
        removed.forEach(::unregisterTombstone)
    }

    private suspend fun registerPushForCurrent(serverId: String) {
        val endpoint = store.pushEndpoint ?: return
        val current = store.server(serverId) ?: return
        val token = tokens(current).deviceToken() ?: return
        runCatching { client.registerPush(current.baseUrl, token, endpoint) }
    }

    private fun unregisterTombstone(server: ServerConfig) {
        val endpoint = store.pushEndpoint ?: run {
            store.purgeRemovedServer(server.id)
            return
        }
        viewModelScope.launch(Dispatchers.IO) {
            // The tombstone keeps this server's credentials until the endpoint
            // is gone, so a renewal can still authenticate the unregister.
            val token = tokens(server).deviceToken()
            if (token == null) {
                // Without a credential the relay would reject the delete; keep
                // the tombstone instead of pretending the endpoint is gone.
                return@launch
            }
            try {
                if (!store.isRemoved(server.id)) return@launch
                client.unregisterPush(server.baseUrl, token, endpoint)
                if (!store.isRemoved(server.id)) {
                    // The same URL was re-added while the delete was in flight;
                    // restore the new registration instead of leaving it dead.
                    registerPushForCurrent(server.id)
                    return@launch
                }
                store.purgeRemovedServer(server.id)
            } catch (_: MscHttpException) {
                // Authentication/expiry failures mean the relay did not delete
                // the endpoint. Keep the tombstone for a later retry.
            } catch (_: Exception) {
                // Offline: keep the tombstone and retry on the next start.
            }
        }
    }

    fun selectProvider(id: String) = _state.update { it.copy(selectedProviderId = id) }

    fun createSession() {
        val server = _state.value.activeServer ?: return
        val base = server.baseUrl
        val selectedId = _state.value.selectedProviderId
        if (selectedId == null) {
            _state.update { it.copy(error = "请先选择 Provider") }
            return
        }
        val provider = _state.value.providers.firstOrNull {
            it.id == selectedId && it.enabled
        } ?: run {
            _state.update { it.copy(error = "Provider 不可用") }
            return
        }
        val generation = serverGeneration.current()
        _state.update { it.copy(busy = true, error = null, status = "创建会话中") }
        viewModelScope.launch(Dispatchers.IO) {
            try {
                val token = tokens(server).deviceToken()
                    ?: throw IllegalStateException("token 失效，请重新配对")
                val (sessionId, clientToken) = client.createSession(base, token, provider)
                store.saveSessionToken(
                    server.id,
                    sessionId,
                    clientToken,
                    store.deviceStamp(server.id)?.ttlMs ?: 0L,
                    System.currentTimeMillis(),
                )
                synchronized(stateLock) {
                    if (!serverGeneration.isCurrent(generation)) return@launch
                    _state.update { it.copy(busy = false, status = "会话已创建") }
                    loadSessions()
                    openSession(
                        SessionInfo(
                            sessionId = sessionId,
                            providerId = provider.id,
                            providerLabel = provider.label,
                            closed = false,
                            pendingKind = null,
                            eventCount = 0,
                            serverId = server.id,
                            serverLabel = server.label,
                        ),
                    )
                }
            } catch (error: Exception) {
                updateIfCurrent(serverGeneration, generation) {
                    it.copy(busy = false, error = error.message, status = "创建失败")
                }
            }
        }
    }

    fun openSession(session: SessionInfo) {
        if (session.closed) {
            _state.update { it.copy(error = "会话已关闭") }
            return
        }
        val server = session.serverId?.let(store::server) ?: run {
            _state.update { it.copy(error = "会话缺少服务器来源，拒绝打开") }
            return
        }
        val generation = serverGeneration.current()
        val stamp = store.sessionStamp(server.id, session.sessionId)
        val due = stamp == null
            || (session.kind == "managed" && tokenDue(System.currentTimeMillis(), stamp))
        if (due) {
            val device = tokens(server).deviceToken() ?: run {
                _state.update { it.copy(error = "token 失效，请重新配对") }
                return
            }
            if (session.kind != "managed") {
                _state.update { it.copy(error = "此会话缺少 client token，请从创建它的客户端打开") }
                return
            }
            _state.update { it.copy(busy = true, error = null, status = "领取任务 token") }
            viewModelScope.launch(Dispatchers.IO) {
                try {
                    val issued = client.mintClientToken(
                        server.baseUrl, device, session.sessionId,
                    )
                    synchronized(stateLock) {
                        if (!serverGeneration.isCurrent(generation)
                            || store.server(server.id) == null) {
                            return@launch
                        }
                        store.saveSessionToken(
                            server.id,
                            session.sessionId,
                            issued.token,
                            issued.ttlMs,
                            System.currentTimeMillis(),
                        )
                        _state.update { it.copy(busy = false) }
                        openReadySession(server, session)
                    }
                } catch (error: Exception) {
                    updateIfCurrent(serverGeneration, generation) {
                        it.copy(busy = false, error = error.message, status = "打开失败")
                    }
                }
            }
            return
        }
        openReadySession(server, session)
    }

    private fun openReadySession(server: ServerConfig, session: SessionInfo) {
        pollJob?.cancel()
        bumpGeneration(chatGeneration)
        _state.update {
            it.copy(
                screen = Screen.Chat,
                active = session,
                chatServer = server,
                events = emptyList(),
                decidedRequests = emptySet(),
                error = null,
                status = "运行中",
            )
        }
        pollJob = viewModelScope.launch(Dispatchers.IO) { poll(server, session.sessionId) }
    }

    private suspend fun poll(server: ServerConfig, sessionId: String) {
        val base = server.baseUrl
        val generation = chatGeneration.current()
        var lastSeq = 0L
        while (_state.value.screen == Screen.Chat && _state.value.active?.sessionId == sessionId) {
            try {
                val token = ensureSessionToken(server, sessionId)
                if (token == null) {
                    updateIfCurrent(chatGeneration, generation) { current ->
                        if (current.active?.sessionId == sessionId) {
                            current.copy(
                                status = "token 失效，请重新配对",
                                error = "token 失效，请重新配对",
                            )
                        } else {
                            current
                        }
                    }
                    return
                }
                val events = client.events(base, token, sessionId, lastSeq)
                if (events.isNotEmpty()) {
                    lastSeq = maxOf(lastSeq, events.maxOf { it.seq })
                    val status = when (val last = events.lastOrNull()) {
                        null -> _state.value.status
                        else -> when (last.type) {
                            "permission-request" -> "等待审批"
                            "question-request" -> "等待回答"
                            "turn-end" -> when (last.status) {
                                "completed" -> "已完成"
                                "cancelled" -> "已停止"
                                else -> "失败"
                            }
                            "command-status" -> when (last.status) {
                                "accepted" -> "已提交"
                                "consumed" -> "已送达"
                                "executed" -> "已执行"
                                "failed" -> "操作失败"
                                else -> "处理中"
                            }
                            else -> "运行中"
                        }
                    }
                    val control = events.lastOrNull { it.type == "control-changed" }
                    val resolved = events.filter {
                        it.type == "request-status" &&
                            it.status in setOf("decided", "consumed", "expired", "revoked")
                    }.mapNotNull { it.requestId }
                    updateIfCurrent(chatGeneration, generation) { current ->
                        if (current.chatServer?.id != server.id
                            || current.active?.sessionId != sessionId) {
                            current
                        } else {
                            current.copy(
                                events = current.events + events,
                                status = status,
                                decidedRequests = current.decidedRequests + resolved,
                                active = if (control != null) {
                                    current.active?.copy(
                                        controlOwner = control.owner,
                                        controlRevision = control.revision
                                            ?: (current.active?.controlRevision ?: 1L),
                                        localPresent = control.localPresent ?: false,
                                    )
                                } else {
                                    current.active
                                },
                            )
                        }
                    }
                }
            } catch (error: MscHttpException) {
                if (error.status == 401 || error.status == 403) {
                    updateIfCurrent(chatGeneration, generation) { current ->
                        if (current.active?.sessionId == sessionId) {
                            current.copy(status = "token 失效，请重新配对", error = error.message)
                        } else {
                            current
                        }
                    }
                    return
                }
                updateIfCurrent(chatGeneration, generation) { current ->
                    if (current.active?.sessionId == sessionId) {
                        current.copy(status = "连接失败：${error.message}")
                    } else {
                        current
                    }
                }
            } catch (error: Exception) {
                updateIfCurrent(chatGeneration, generation) { current ->
                    if (current.active?.sessionId == sessionId) {
                        current.copy(status = "连接失败：${error.message}")
                    } else {
                        current
                    }
                }
            }
            delay(700)
        }
    }

    fun backToSessions() {
        pollJob?.cancel()
        pollJob = null
        bumpGeneration(chatGeneration)
        _state.update {
            it.copy(
                screen = Screen.Sessions,
                active = null,
                chatServer = null,
                events = emptyList(),
            )
        }
        loadSessions()
    }

    fun setHistoryQuery(value: String) = _state.update { it.copy(historyQuery = value) }

    fun openHistory() {
        _state.update {
            it.copy(
                screen = Screen.History,
                historyDetail = null,
                historyQuery = "",
                historyItems = emptyList(),
                error = null,
            )
        }
        searchHistory()
    }

    fun searchHistory() {
        val server = _state.value.activeServer ?: return
        val base = server.baseUrl
        val query = _state.value.historyQuery.trim()
        val generation = serverGeneration.current()
        val request = bumpGeneration(historyGeneration)
        _state.update { it.copy(historyLoading = true, error = null) }
        viewModelScope.launch(Dispatchers.IO) {
            try {
                val token = tokens(server).deviceToken()
                    ?: throw IllegalStateException("token 失效，请重新配对")
                val items = client.history(base, token, query)
                updateIfCurrent(serverGeneration, generation) {
                    if (!historyGeneration.isCurrent(request)) {
                        it
                    } else {
                        it.copy(
                            historyLoading = false,
                            historyItems = items,
                            status = "历史 ${items.size} 条",
                        )
                    }
                }
            } catch (error: Exception) {
                updateIfCurrent(serverGeneration, generation) {
                    if (!historyGeneration.isCurrent(request)) {
                        it
                    } else {
                        it.copy(
                            historyLoading = false,
                            error = error.message,
                            status = "历史加载失败",
                        )
                    }
                }
            }
        }
    }

    fun openHistoryItem(item: HistoryItem) {
        val server = _state.value.activeServer ?: return
        val base = server.baseUrl
        val generation = serverGeneration.current()
        val request = bumpGeneration(historyGeneration)
        _state.update { it.copy(historyLoading = true, error = null) }
        viewModelScope.launch(Dispatchers.IO) {
            try {
                val token = tokens(server).deviceToken()
                    ?: throw IllegalStateException("token 失效，请重新配对")
                val detail = client.historyDetail(base, token, item.sessionId)
                updateIfCurrent(serverGeneration, generation) {
                    if (!historyGeneration.isCurrent(request)) {
                        it
                    } else {
                        it.copy(
                            screen = Screen.HistoryDetail,
                            historyDetail = detail,
                            historyLoading = false,
                        )
                    }
                }
            } catch (error: Exception) {
                updateIfCurrent(serverGeneration, generation) {
                    if (!historyGeneration.isCurrent(request)) {
                        it
                    } else {
                        it.copy(historyLoading = false, error = error.message)
                    }
                }
            }
        }
    }

    fun backToHistory() {
        _state.update { it.copy(screen = Screen.History, historyDetail = null) }
    }

    fun backFromHistory() {
        _state.update { it.copy(screen = Screen.Sessions, historyDetail = null) }
        loadSessions()
    }

    fun openStart() {
        val server = _state.value.activeServer ?: return
        val generation = serverGeneration.current()
        _state.update {
            it.copy(
                screen = Screen.Start,
                startLoading = true,
                startProjects = emptyList(),
                startProjectId = null,
                startGoal = "",
                error = null,
                status = "加载可启动项目",
            )
        }
        viewModelScope.launch(Dispatchers.IO) {
            try {
                val token = tokens(server).deviceToken()
                    ?: throw IllegalStateException("token 失效，请重新配对")
                val catalog = client.startProjects(server.baseUrl, token)
                updateIfCurrent(serverGeneration, generation) {
                    it.copy(
                        startLoading = false,
                        startEnabled = catalog.enabled,
                        startProjects = catalog.projects,
                        startProjectId = catalog.projects.firstOrNull()?.id,
                        status = if (catalog.enabled) "选择项目并填写目标" else "手机发起任务未启用",
                    )
                }
            } catch (error: Exception) {
                updateIfCurrent(serverGeneration, generation) {
                    it.copy(
                        startLoading = false,
                        startEnabled = false,
                        error = error.message,
                        status = "加载失败",
                    )
                }
            }
        }
    }

    fun setStartProject(id: String) = _state.update { it.copy(startProjectId = id) }
    fun setStartGoal(value: String) = _state.update { it.copy(startGoal = value) }

    fun submitStart() {
        val current = _state.value
        val server = current.activeServer ?: return
        val projectId = current.startProjectId ?: return
        val goal = current.startGoal.trim()
        if (!current.startEnabled) {
            _state.update { it.copy(error = "手机发起任务未启用") }
            return
        }
        if (goal.isEmpty()) {
            _state.update { it.copy(error = "请输入任务目标") }
            return
        }
        val generation = serverGeneration.current()
        _state.update { it.copy(startLoading = true, error = null, status = "启动任务中") }
        viewModelScope.launch(Dispatchers.IO) {
            try {
                val token = tokens(server).deviceToken()
                    ?: throw IllegalStateException("token 失效，请重新配对")
                val taskId = client.startTask(server.baseUrl, token, projectId, goal)
                updateIfCurrent(serverGeneration, generation) {
                    it.copy(
                        startLoading = false,
                        startGoal = "",
                        screen = Screen.Sessions,
                        status = "任务已启动 · ${taskId.takeLast(8)}",
                    )
                }
                // The registry binds the new task on its next scan.
                delay(1500)
                loadSessions()
            } catch (error: Exception) {
                updateIfCurrent(serverGeneration, generation) {
                    it.copy(
                        startLoading = false,
                        error = error.message,
                        status = "启动失败",
                    )
                }
            }
        }
    }

    fun backFromStart() {
        _state.update { it.copy(screen = Screen.Sessions, error = null) }
        loadSessions()
    }

    fun send() {
        val current = _state.value
        val session = current.active ?: return
        val server = current.chatServer ?: return
        val base = server.baseUrl
        val text = current.input.trim()
        if (text.isEmpty()) return
        if (session.localPresent) {
            _state.update { it.copy(status = "电脑接管中，手机只读") }
            return
        }
        _state.update {
            it.copy(
                input = "",
                events = it.events + MscEvent(
                    seq = Long.MAX_VALUE,
                    type = "local-user-message",
                    content = text,
                ),
                status = "等待回复",
            )
        }
        viewModelScope.launch(Dispatchers.IO) {
            try {
                val token = ensureSessionToken(server, session.sessionId)
                    ?: throw IllegalStateException("token 失效，请重新配对")
                client.sendMessage(base, token, session.sessionId, text, session.controlRevision)
            } catch (error: Exception) {
                _state.update { it.copy(status = "发送失败：${error.message}") }
            }
        }
    }

    fun decide(event: MscEvent, decision: String) {
        val session = _state.value.active ?: return
        val server = _state.value.chatServer ?: return
        val base = server.baseUrl
        val requestId = event.requestId ?: return
        viewModelScope.launch(Dispatchers.IO) {
            try {
                val token = ensureSessionToken(server, session.sessionId)
                    ?: throw IllegalStateException("token 失效，请重新配对")
                client.permissionDecision(
                    base,
                    token,
                    session.sessionId,
                    requestId,
                    decision,
                    event.nonce,
                    event.actionFingerprint,
                )
                _state.update {
                    it.copy(
                        status = "已提交，等待执行",
                        decidedRequests = it.decidedRequests + requestId,
                    )
                }
            } catch (error: Exception) {
                _state.update { it.copy(error = error.message) }
            }
        }
    }

    fun toggleQuestionOption(question: String, option: String, multi: Boolean) {
        _state.update { current ->
            val existing = current.questionSelections[question].orEmpty()
            val next = if (multi) {
                if (option in existing) existing - option else existing + option
            } else {
                setOf(option)
            }
            current.copy(questionSelections = current.questionSelections + (question to next))
        }
    }

    fun submitQuestion(event: MscEvent) {
        val session = _state.value.active ?: return
        val server = _state.value.chatServer ?: return
        val base = server.baseUrl
        val questions = event.questions ?: return
        val requestId = event.requestId ?: return
        val answers = JSONObject()
        for (index in 0 until questions.length()) {
            val question = questions.getJSONObject(index)
            val text = question.optString("question")
            val selected = _state.value.questionSelections[text].orEmpty()
            if (selected.isEmpty()) {
                _state.update { it.copy(error = "每个问题至少选择一个选项") }
                return
            }
            if (selected.size == 1) answers.put(text, selected.first())
            else answers.put(text, JSONArray(selected.toList()))
        }
        viewModelScope.launch(Dispatchers.IO) {
            try {
                val token = ensureSessionToken(server, session.sessionId)
                    ?: throw IllegalStateException("token 失效，请重新配对")
                client.questionAnswer(base, token, session.sessionId, requestId, answers)
                _state.update {
                    it.copy(
                        status = "回答已提交，等待执行",
                        questionSelections = emptyMap(),
                        decidedRequests = it.decidedRequests + requestId,
                    )
                }
            } catch (error: Exception) {
                _state.update { it.copy(error = error.message) }
            }
        }
    }

    fun stop() {
        val session = _state.value.active ?: return
        val server = _state.value.chatServer ?: return
        val base = server.baseUrl
        viewModelScope.launch(Dispatchers.IO) {
            try {
                val token = ensureSessionToken(server, session.sessionId)
                    ?: throw IllegalStateException("token 失效，请重新配对")
                client.stop(base, token, session.sessionId)
                _state.update { it.copy(status = "Stop 已提交") }
            } catch (error: Exception) {
                _state.update { it.copy(error = error.message) }
            }
        }
    }

    fun close() {
        val session = _state.value.active ?: return
        val server = _state.value.chatServer ?: return
        val base = server.baseUrl
        viewModelScope.launch(Dispatchers.IO) {
            try {
                val token = ensureSessionToken(server, session.sessionId)
                    ?: throw IllegalStateException("token 失效，请重新配对")
                client.close(base, token, session.sessionId)
                backToSessions()
            } catch (error: Exception) {
                _state.update { it.copy(error = error.message) }
            }
        }
    }

    private fun bumpGeneration(generation: RequestGeneration): Int =
        synchronized(stateLock) { generation.bump() }

    private fun updateIfCurrent(
        generation: RequestGeneration,
        snapshot: Int,
        transform: (UiState) -> UiState,
    ) {
        synchronized(stateLock) {
            if (generation.isCurrent(snapshot)) _state.update(transform)
        }
    }

    private fun ensureSessionToken(server: ServerConfig, sessionId: String): String? {
        val keeper = tokens(server)
        keeper.sessionToken(sessionId)?.let { return it }
        val device = keeper.deviceToken() ?: return null
        val issued = client.mintClientToken(server.baseUrl, device, sessionId)
        store.saveSessionToken(
            server.id,
            sessionId,
            issued.token,
            issued.ttlMs,
            System.currentTimeMillis(),
        )
        return issued.token
    }

    private fun tokens(server: ServerConfig): TokenKeeper =
        keepers.getOrPut(server.id) {
            TokenKeeper(server.baseUrl, ServerTokenStore(store, server.id), client)
        }

    private fun pairError(error: Exception): String = when ((error as? MscHttpException)?.status) {
        401 -> "配对码无效或已使用"
        else -> error.message ?: "配对失败"
    }
}

private fun MutableStateFlow<UiState>.update(transform: (UiState) -> UiState) {
    // Compare-and-set, not read/write: an unrelated UI update racing a guarded
    // response must not be lost.
    while (true) {
        val current = value
        val next = transform(current)
        if (compareAndSet(current, next)) return
    }
}
