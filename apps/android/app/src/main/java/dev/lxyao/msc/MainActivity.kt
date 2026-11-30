package dev.lxyao.msc

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.core.app.ActivityCompat
import androidx.core.net.toUri
import androidx.fragment.app.FragmentActivity
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.viewmodel.compose.viewModel
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import org.unifiedpush.android.connector.UnifiedPush
import org.json.JSONArray
import org.json.JSONObject
import java.util.Locale

private val DarkColors = darkColorScheme(
    primary = Color(0xFF4FD1C5),
    onPrimary = Color(0xFF071312),
    background = Color(0xFF101418),
    surface = Color(0xFF171C22),
    surfaceVariant = Color(0xFF202730),
    onSurface = Color(0xFFE6EDF3),
    onSurfaceVariant = Color(0xFF9BA7B4),
    error = Color(0xFFFF7B72),
)

class MainActivity : FragmentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (Build.VERSION.SDK_INT >= 33
            && ActivityCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
            != PackageManager.PERMISSION_GRANTED
        ) {
            ActivityCompat.requestPermissions(
                this, arrayOf(Manifest.permission.POST_NOTIFICATIONS), 100,
            )
        }
        UnifiedPush.tryUseCurrentOrDefaultDistributor(this) { success ->
            if (success) UnifiedPush.register(this)
        }
        setContent {
            MaterialTheme(colorScheme = DarkColors) {
                BiometricGate {
                    val model: MscViewModel = viewModel()
                    val state by model.state.collectAsState()
                    Surface(color = MaterialTheme.colorScheme.background, modifier = Modifier.fillMaxSize()) {
                        when (state.screen) {
                            Screen.Pair -> PairScreen(state, model)
                            Screen.Sessions -> SessionsScreen(state, model)
                            Screen.Chat -> ChatScreen(state, model)
                            Screen.History -> HistoryScreen(state, model)
                            Screen.HistoryDetail -> HistoryDetailScreen(state, model)
                            Screen.Start -> StartScreen(state, model)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun BiometricGate(content: @Composable () -> Unit) {
    val context = LocalContext.current
    val activity = context as? FragmentActivity
    val hasToken = remember { MscStore(context).activeServer() != null }
    var unlocked by remember { mutableStateOf(!hasToken) }
    var message by remember { mutableStateOf<String?>(null) }

    fun prompt() {
        val current = activity ?: run { unlocked = true; return }
        val manager = BiometricManager.from(current)
        val allowed = BiometricManager.Authenticators.BIOMETRIC_WEAK or
            BiometricManager.Authenticators.DEVICE_CREDENTIAL
        if (manager.canAuthenticate(allowed) != BiometricManager.BIOMETRIC_SUCCESS) {
            message = "设备未设置可用的锁屏，应用锁已跳过"
            unlocked = true
            return
        }
        val biometric = BiometricPrompt(
            current,
            ContextCompat.getMainExecutor(current),
            object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                    message = null
                    unlocked = true
                }
                override fun onAuthenticationError(code: Int, text: CharSequence) {
                    message = text.toString()
                }
            },
        )
        biometric.authenticate(
            BiometricPrompt.PromptInfo.Builder()
                .setTitle("解锁 Mobile Session Control")
                .setAllowedAuthenticators(allowed)
                .build(),
        )
    }

    LaunchedEffect(hasToken) {
        if (hasToken && !unlocked) prompt()
    }

    if (unlocked) {
        content()
        return
    }
    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(24.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Text("Mobile Session Control", style = MaterialTheme.typography.headlineSmall)
        Text("已锁定", color = MaterialTheme.colorScheme.onSurfaceVariant)
        Spacer(Modifier.height(16.dp))
        Button(onClick = ::prompt) { Text("解锁") }
        message?.let {
            Spacer(Modifier.height(12.dp))
            Text(it, color = MaterialTheme.colorScheme.error)
        }
    }
}

@Composable
private fun PairScreen(state: UiState, model: MscViewModel) {
    val scanner = rememberLauncherForActivityResult(ScanContract()) { result ->
        val contents = result.contents ?: return@rememberLauncherForActivityResult
        val uri = contents.toUri()
        val fragment = uri.fragment.orEmpty()
        val code = fragment.split('&').firstOrNull { it.startsWith("code=") }
            ?.removePrefix("code=")
        val host = uri.host
        if (host != null && !code.isNullOrEmpty()) {
            val port = if (uri.port >= 0) ":${uri.port}" else ""
            model.setBaseUrl("${uri.scheme}://$host$port")
            model.setCode(code)
            model.pair()
        }
    }
    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(24.dp),
        verticalArrangement = Arrangement.Center,
    ) {
        Text("Mobile Session Control", style = MaterialTheme.typography.headlineSmall)
        Spacer(Modifier.height(8.dp))
        Text(
            if (state.servers.isEmpty()) {
                "输入电脑端 relay URL 与一次性配对码"
            } else {
                "添加另一台电脑：标签、relay URL 与一次性配对码"
            },
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Spacer(Modifier.height(24.dp))
        OutlinedTextField(
            value = state.pairLabel,
            onValueChange = model::setPairLabel,
            label = { Text("机器标签（可选）") },
            placeholder = { Text("例如：工作站、笔记本") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
        )
        Spacer(Modifier.height(12.dp))
        OutlinedTextField(
            value = state.baseUrl,
            onValueChange = model::setBaseUrl,
            label = { Text("Relay URL") },
            placeholder = { Text("https://your-private-host") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
        )
        Spacer(Modifier.height(12.dp))
        OutlinedTextField(
            value = state.code,
            onValueChange = model::setCode,
            label = { Text("配对码") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
        )
        Spacer(Modifier.height(16.dp))
        Button(
            onClick = model::pair,
            enabled = !state.busy,
            modifier = Modifier.fillMaxWidth(),
        ) {
            Text(if (state.busy) "配对中…" else "配对")
        }
        Spacer(Modifier.height(8.dp))
        TextButton(onClick = {
            scanner.launch(
                ScanOptions()
                    .setDesiredBarcodeFormats(ScanOptions.QR_CODE)
                    .setPrompt("扫描配对二维码")
                    .setBeepEnabled(false)
                    .setOrientationLocked(false),
            )
        }) { Text("扫描二维码") }
        if (state.servers.isNotEmpty()) {
            TextButton(onClick = model::backToSessionsFromPair) { Text("返回会话") }
        }
        state.error?.let {
            Spacer(Modifier.height(12.dp))
            Text(it, color = MaterialTheme.colorScheme.error)
        }
        Spacer(Modifier.height(8.dp))
        Text(state.status, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun SessionsScreen(state: UiState, model: MscViewModel) {
    var managing by remember { mutableStateOf<ServerConfig?>(null) }
    val lifecycleOwner = LocalLifecycleOwner.current
    DisposableEffect(lifecycleOwner) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) model.loadSessions()
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }
    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("会话") },
                actions = {
                    var serverMenu by remember { mutableStateOf(false) }
                    Box {
                        TextButton(onClick = { serverMenu = true }) {
                            Text(state.activeServer?.label ?: "服务器")
                        }
                        DropdownMenu(
                            expanded = serverMenu,
                            onDismissRequest = { serverMenu = false },
                        ) {
                            state.servers.forEach { server ->
                                DropdownMenuItem(
                                    text = {
                                        Text(
                                            if (server.id == state.activeServerId) {
                                                "✓ ${server.label}"
                                            } else {
                                                server.label
                                            },
                                        )
                                    },
                                    onClick = {
                                        serverMenu = false
                                        model.switchServer(server.id)
                                    },
                                )
                            }
                            DropdownMenuItem(
                                text = { Text("添加服务器") },
                                onClick = {
                                    serverMenu = false
                                    model.openAddServer()
                                },
                            )
                            state.activeServer?.let { active ->
                                DropdownMenuItem(
                                    text = { Text("管理当前服务器") },
                                    onClick = {
                                        serverMenu = false
                                        managing = active
                                    },
                                )
                            }
                        }
                    }
                    TextButton(onClick = model::openStart) { Text("发起") }
                    TextButton(onClick = model::openHistory) { Text("历史") }
                    TextButton(onClick = model::loadSessions) { Text("刷新") }
                },
                colors = TopAppBarDefaults.topAppBarColors(
                    containerColor = MaterialTheme.colorScheme.surface,
                ),
            )
        },
    ) { padding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding)
                .padding(16.dp),
        ) {
            Text(state.status, color = MaterialTheme.colorScheme.onSurfaceVariant)
            state.error?.let {
                Text(it, color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(top = 8.dp))
            }
            Spacer(Modifier.height(12.dp))
            ProviderPicker(state, model)
            Spacer(Modifier.height(12.dp))
            LazyColumn(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                items(state.inbox, key = { it.itemId }) { item ->
                    InboxCard(item) {
                        state.sessions.firstOrNull { it.sessionId == item.relaySessionId }
                            ?.let(model::openSession)
                    }
                }
                items(state.sessions, key = { it.sessionId }) { session ->
                    SessionCard(session, state, model)
                }
            }
        }
    }
    managing?.let { server ->
        var label by remember(server.id) { mutableStateOf(server.label) }
        AlertDialog(
            onDismissRequest = { managing = null },
            title = { Text("管理服务器") },
            text = {
                Column {
                    Text(server.baseUrl, style = MaterialTheme.typography.bodySmall)
                    Spacer(Modifier.height(8.dp))
                    OutlinedTextField(
                        value = label,
                        onValueChange = { label = it },
                        label = { Text("机器标签") },
                        singleLine = true,
                    )
                }
            },
            confirmButton = {
                TextButton(onClick = {
                    model.renameServer(server.id, label)
                    managing = null
                }) { Text("保存") }
            },
            dismissButton = {
                Row {
                    TextButton(onClick = {
                        managing = null
                        model.removeServer(server.id)
                    }) { Text("移除") }
                    TextButton(onClick = { managing = null }) { Text("取消") }
                }
            },
        )
    }
}

private fun usageLabel(usage: UsageInfo): String {
    val tokens = usage.inputTokens + usage.outputTokens +
        usage.cacheReadInputTokens + usage.cacheCreationInputTokens
    val cost = usage.estimatedCostUsd?.let { " · $${"%.4f".format(Locale.US, it)}" } ?: ""
    return "${tokens} tok$cost"
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun StartScreen(state: UiState, model: MscViewModel) {
    var projectMenu by remember { mutableStateOf(false) }
    val selected = state.startProjects.firstOrNull { it.id == state.startProjectId }
    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("发起任务") },
                navigationIcon = {
                    TextButton(onClick = model::backFromStart) { Text("返回") }
                },
                colors = TopAppBarDefaults.topAppBarColors(
                    containerColor = MaterialTheme.colorScheme.surface,
                ),
            )
        },
    ) { padding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding)
                .padding(16.dp),
        ) {
            Text(
                if (state.startEnabled) {
                    "仅白名单项目；权限模式固定 manual"
                } else {
                    "电脑端未启用手机发起任务"
                },
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Spacer(Modifier.height(12.dp))
            Box(modifier = Modifier.fillMaxWidth()) {
                Button(
                    onClick = { projectMenu = true },
                    enabled = state.startEnabled && state.startProjects.isNotEmpty(),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(
                        selected?.label ?: "选择项目",
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                DropdownMenu(
                    expanded = projectMenu,
                    onDismissRequest = { projectMenu = false },
                ) {
                    state.startProjects.forEach { project ->
                        DropdownMenuItem(
                            text = { Text(project.label) },
                            onClick = {
                                model.setStartProject(project.id)
                                projectMenu = false
                            },
                        )
                    }
                }
            }
            Spacer(Modifier.height(12.dp))
            OutlinedTextField(
                value = state.startGoal,
                onValueChange = model::setStartGoal,
                label = { Text("任务目标") },
                modifier = Modifier
                    .fillMaxWidth()
                    .height(160.dp),
                enabled = state.startEnabled,
            )
            Spacer(Modifier.height(12.dp))
            Button(
                onClick = model::submitStart,
                enabled = state.startEnabled && !state.startLoading
                    && state.startProjectId != null && state.startGoal.isNotBlank(),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Text(if (state.startLoading) "启动中…" else "启动")
            }
            state.error?.let {
                Spacer(Modifier.height(12.dp))
                Text(it, color = MaterialTheme.colorScheme.error)
            }
            Spacer(Modifier.height(8.dp))
            Text(state.status, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun HistoryScreen(state: UiState, model: MscViewModel) {
    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("历史") },
                navigationIcon = {
                    TextButton(onClick = model::backFromHistory) { Text("返回") }
                },
                colors = TopAppBarDefaults.topAppBarColors(
                    containerColor = MaterialTheme.colorScheme.surface,
                ),
            )
        },
    ) { padding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding)
                .padding(16.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                OutlinedTextField(
                    value = state.historyQuery,
                    onValueChange = model::setHistoryQuery,
                    modifier = Modifier.weight(1f),
                    singleLine = true,
                    label = { Text("搜索消息与决策") },
                )
                Spacer(Modifier.width(8.dp))
                Button(onClick = model::searchHistory, enabled = !state.historyLoading) {
                    Text("搜索")
                }
            }
            state.error?.let {
                Text(it, color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(top = 8.dp))
            }
            Spacer(Modifier.height(8.dp))
            if (state.historyLoading) Text("加载中")
            LazyColumn(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                items(state.historyItems, key = { it.sessionId }) { item ->
                    HistoryCard(item) { model.openHistoryItem(item) }
                }
            }
        }
    }
}

@Composable
private fun HistoryCard(item: HistoryItem, onClick: () -> Unit) {
    Card(
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier.padding(14.dp),
        ) {
            Text(
                item.name ?: item.providerLabel,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                (if (item.closed) "已结束" else (item.state ?: "运行中")) +
                    " · ${item.messageCount} 消息 · ${item.eventCount} 事件" +
                    (item.lastTurnStatus?.let { " · $it" } ?: ""),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                style = MaterialTheme.typography.bodySmall,
            )
            Text(
                usageLabel(item.usage),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                style = MaterialTheme.typography.bodySmall,
            )
            item.lastOutput?.takeIf { it.isNotBlank() }?.let {
                Text(it, maxLines = 2, overflow = TextOverflow.Ellipsis,
                    style = MaterialTheme.typography.bodySmall)
            }
            if (item.matchCount > 0) {
                Text("匹配 ${item.matchCount} 处", style = MaterialTheme.typography.bodySmall)
            }
            item.matches.forEach { match ->
                Text("· ${match.text}", style = MaterialTheme.typography.bodySmall)
            }
            TextButton(onClick = onClick) { Text("查看") }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun HistoryDetailScreen(state: UiState, model: MscViewModel) {
    val detail = state.historyDetail
    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("历史详情") },
                navigationIcon = {
                    TextButton(onClick = model::backToHistory) { Text("返回") }
                },
                colors = TopAppBarDefaults.topAppBarColors(
                    containerColor = MaterialTheme.colorScheme.surface,
                ),
            )
        },
    ) { padding ->
        if (detail == null) {
            Column(modifier = Modifier.padding(padding).padding(16.dp)) {
                Text(if (state.historyLoading) "加载中" else "无记录")
            }
        } else LazyColumn(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding)
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            item {
                Text(detail.session.name ?: detail.session.providerLabel,
                    fontWeight = FontWeight.SemiBold)
                Text(
                    (if (detail.session.closed) "已结束" else (detail.session.state ?: "运行中")) +
                        " · " + usageLabel(detail.session.usage),
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    style = MaterialTheme.typography.bodySmall,
                )
            }
            items(detail.messages, key = { "m-${it.seq}" }) { message ->
                Text("用户：${message.content}", style = MaterialTheme.typography.bodySmall)
            }
            items(detail.events, key = { "e-${it.seq}" }) { event ->
                val body = event.content ?: event.detail ?: event.error
                val head = when (event.type) {
                    "assistant-message" -> "回复"
                    "turn-end" -> "回合结束：${event.status ?: "unknown"}"
                    "request-status" -> "决策：${event.kind ?: ""} ${event.status ?: ""} " +
                        "${event.decision ?: ""} ${event.actor ?: ""}".trim()
                    "permission-request" -> "审批：${event.tool ?: ""}"
                    "question-request" -> "提问"
                    else -> event.type
                }
                Text("$head${body?.let { " · $it" } ?: ""}",
                    style = MaterialTheme.typography.bodySmall)
            }
        }
    }
}

@Composable
private fun ProviderPicker(state: UiState, model: MscViewModel) {
    var open by remember { mutableStateOf(false) }
    val selected = state.providers.firstOrNull { it.id == state.selectedProviderId }
    Row(verticalAlignment = Alignment.CenterVertically) {
        Box(modifier = Modifier.weight(1f)) {
            Button(
                onClick = { open = true },
                colors = ButtonDefaults.buttonColors(
                    containerColor = MaterialTheme.colorScheme.surfaceVariant,
                    contentColor = MaterialTheme.colorScheme.onSurface,
                ),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Text(
                    selected?.label ?: "选择 Provider",
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
                state.providers.filter { it.enabled }.forEach { provider ->
                    DropdownMenuItem(
                        text = { Text(provider.label, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                        onClick = {
                            model.selectProvider(provider.id)
                            open = false
                        },
                    )
                }
            }
        }
        Spacer(Modifier.width(8.dp))
        Button(
            onClick = model::createSession,
            enabled = !state.busy && state.selectedProviderId != null,
        ) {
            Text("新建")
        }
    }
}

private fun groupTriggerLabel(trigger: String?): String = when (trigger) {
    "parent_timeout" -> "父会话超时"
    "parent_unavailable" -> "父会话不可用"
    "parent_escalated" -> "父会话转交"
    "high_risk" -> "高风险"
    "group_burst" -> "组请求过载"
    else -> "组待决"
}

@Composable
private fun InboxCard(item: InboxItem, onClick: () -> Unit) {
    Card(colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.secondaryContainer)) {
        Row(
            modifier = Modifier.padding(14.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(modifier = Modifier.weight(1f)) {
                Text("需要我：${item.taskName}", fontWeight = FontWeight.SemiBold)
                Text(
                    item.risk?.let { "${item.kind} · $it" } ?: item.kind,
                    style = MaterialTheme.typography.bodySmall,
                )
                item.serverLabel?.let {
                    Text(it, style = MaterialTheme.typography.bodySmall)
                }
                if (item.groupId != null) {
                    Text(
                        "组 · ${item.childName ?: item.taskName} · "
                            + groupTriggerLabel(item.trigger),
                        style = MaterialTheme.typography.bodySmall,
                    )
                }
            }
            Button(onClick = onClick) { Text("查看") }
        }
    }
}

@Composable
private fun SessionCard(session: SessionInfo, state: UiState, model: MscViewModel) {
    val provider = state.providers.firstOrNull { it.id == session.providerId }
    Card(
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Row(
            modifier = Modifier.padding(14.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    session.name ?: provider?.label ?: session.providerId,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    (session.serverLabel?.let { "$it · " } ?: "") +
                        (session.profile ?: session.providerId) +
                        (session.state?.let { " · $it" } ?: "") +
                        (session.controlOwner?.let { " · $it" } ?: "") +
                        (session.groupRole?.let { " · 组:$it" } ?: "") +
                        " · ${session.eventCount} events" +
                        if (session.closed) " · 已关闭" else "",
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    style = MaterialTheme.typography.bodySmall,
                )
            }
            Button(onClick = { model.openSession(session) }, enabled = !session.closed) {
                Text("打开")
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ChatScreen(state: UiState, model: MscViewModel) {
    val context = LocalContext.current
    val recognizer = remember {
        if (Build.VERSION.SDK_INT >= 31
            && runCatching { SpeechRecognizer.isOnDeviceRecognitionAvailable(context) }
                .getOrDefault(false)
        ) {
            // Hard on-device factory: a device without the model returns null
            // and the button stays disabled. There is no implicit activity
            // launch and therefore no ActivityNotFoundException path.
            runCatching { SpeechRecognizer.createOnDeviceSpeechRecognizer(context) }
                .getOrNull()
        } else {
            null
        }
    }
    var speechUnavailable by remember { mutableStateOf(false) }
    var speechError by remember { mutableStateOf<String?>(null) }
    val offlineSpeech = recognizer != null && !speechUnavailable
    val recognitionListener = remember(recognizer) {
        object : RecognitionListener {
            override fun onResults(results: Bundle?) {
                speechError = null
                val text = results
                    ?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                    ?.firstOrNull()
                if (!text.isNullOrBlank()) model.appendInput(text)
            }
            override fun onError(error: Int) {
                when (error) {
                    SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED,
                    SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE -> {
                        speechUnavailable = true
                        speechError = "无离线语音（模型不可用）"
                    }
                    SpeechRecognizer.ERROR_NO_MATCH,
                    SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> speechError = "未识别到语音"
                    else -> speechError = "语音识别失败 ($error)"
                }
            }
            override fun onReadyForSpeech(params: Bundle?) {}
            override fun onBeginningOfSpeech() {}
            override fun onRmsChanged(rmsdB: Float) {}
            override fun onBufferReceived(buffer: ByteArray?) {}
            override fun onEndOfSpeech() {}
            override fun onPartialResults(partialResults: Bundle?) {}
            override fun onEvent(eventType: Int, params: Bundle?) {}
        }
    }
    LaunchedEffect(recognizer, recognitionListener) {
        recognizer?.setRecognitionListener(recognitionListener)
    }
    DisposableEffect(recognizer) {
        onDispose { recognizer?.destroy() }
    }
    val speechIntent = remember {
        Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(
                RecognizerIntent.EXTRA_LANGUAGE_MODEL,
                RecognizerIntent.LANGUAGE_MODEL_FREE_FORM,
            )
        }
    }
    val permissionLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        if (granted) recognizer?.startListening(speechIntent)
    }
    val startVoice: () -> Unit = {
        val active = recognizer
        if (active != null) {
            if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO)
                == PackageManager.PERMISSION_GRANTED
            ) {
                active.startListening(speechIntent)
            } else {
                permissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
            }
        }
    }
    val listState = rememberLazyListState()
    LaunchedEffect(state.events.size) {
        if (state.events.isNotEmpty()) listState.animateScrollToItem(state.events.size - 1)
    }
    Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    Column {
                        Text("对话", maxLines = 1)
                        Text(
                            state.status,
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                },
                navigationIcon = { TextButton(onClick = model::backToSessions) { Text("返回") } },
                actions = {
                    TextButton(onClick = model::stop) { Text("Stop") }
                    TextButton(onClick = model::close) { Text("关闭") }
                },
                colors = TopAppBarDefaults.topAppBarColors(
                    containerColor = MaterialTheme.colorScheme.surface,
                ),
            )
        },
        bottomBar = {
            Column(
                modifier = Modifier
                    .background(MaterialTheme.colorScheme.surface)
                    .padding(10.dp)
                    .imePadding(),
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    OutlinedTextField(
                        value = state.input,
                        onValueChange = model::setInput,
                        placeholder = { Text("输入消息") },
                        maxLines = 3,
                        modifier = Modifier.weight(1f),
                    )
                    Spacer(Modifier.width(8.dp))
                    TextButton(
                        onClick = startVoice,
                        enabled = offlineSpeech && !state.busy,
                    ) {
                        Text(if (offlineSpeech) "语音" else "无离线语音")
                    }
                    Button(onClick = model::send) { Text("发送") }
                }
                speechError?.let {
                    Text(
                        it,
                        color = MaterialTheme.colorScheme.error,
                        style = MaterialTheme.typography.bodySmall,
                        modifier = Modifier.padding(top = 4.dp),
                    )
                }
            }
        },
    ) { padding ->
        LazyColumn(
            state = listState,
            modifier = Modifier
                .fillMaxSize()
                .padding(padding)
                .padding(horizontal = 12.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            items(visibleChatEvents(state.events)) { event ->
                when (event.type) {
                    "local-user-message", "user-message" -> Bubble(event.content.orEmpty(), true)
                    "assistant-message" -> Bubble(event.content.orEmpty(), false)
                    "permission-request" -> ApprovalCard(event, state, model)
                    "question-request" -> QuestionCard(event, state, model)
                    "turn-end" -> Text(
                        "turn-end: ${event.status ?: "unknown"}${event.error?.let { " · $it" } ?: ""}",
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        style = MaterialTheme.typography.bodySmall,
                    )
                }
            }
        }
    }
}

@Composable
private fun Bubble(text: String, user: Boolean) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = if (user) Arrangement.End else Arrangement.Start,
    ) {
        Card(
            colors = CardDefaults.cardColors(
                containerColor = if (user) MaterialTheme.colorScheme.primary
                else MaterialTheme.colorScheme.surface,
            ),
            modifier = Modifier.fillMaxWidth(0.86f),
        ) {
            Text(
                text,
                color = if (user) MaterialTheme.colorScheme.onPrimary
                else MaterialTheme.colorScheme.onSurface,
                modifier = Modifier.padding(12.dp),
            )
        }
    }
}

private const val MAX_ACTION_DETAIL = 12000

private fun approvalActionSections(action: JSONObject?): List<Pair<String, String>> {
    if (action == null) return emptyList()
    val sections = mutableListOf<Pair<String, String>>()
    var total = 0
    var omitted = false
    fun add(label: String, value: String?) {
        if (value.isNullOrEmpty()) return
        val text = if (value.length > MAX_ACTION_DETAIL) {
            value.take(MAX_ACTION_DETAIL) + "\n…[已截断]"
        } else {
            value
        }
        if (sections.size >= 20 || total + text.length > 60000) {
            omitted = true
            return
        }
        if (sections.none { it.first == label && it.second == text }) {
            sections += label to text
            total += text.length
        }
    }
    add("命令", action.optString("command"))
    add("说明", action.optString("description"))
    for (key in listOf("file_path", "path", "notebook_path")) {
        add("路径", action.optString(key))
    }
    add("内容", action.optString("content"))
    add("旧内容", action.optString("old_string"))
    add("新内容", action.optString("new_string"))
    add("新源", action.optString("new_source"))
    val edits = action.optJSONArray("edits")
    if (edits != null) {
        for (index in 0 until edits.length()) {
            val edit = edits.optJSONObject(index) ?: continue
            add("编辑 ${index + 1} 旧内容", edit.optString("old_string"))
            add("编辑 ${index + 1} 新内容", edit.optString("new_string"))
        }
    }
    if (omitted) {
        sections += "提示" to "其余动作内容未显示（已达展示上限）"
    }
    return sections
}

@Composable
private fun ApprovalCard(event: MscEvent, state: UiState, model: MscViewModel) {
    val decided = event.requestId?.let { it in state.decidedRequests } == true
    val hasActions = event.allowedActions.isNotEmpty()
    val local = state.active?.localPresent == true
    val phonePinned = event.pinnedOwner == "phone"
    val waitingForParent = event.pinnedOwner == "parent"
    val canAllow = !decided && !waitingForParent
        && (!hasActions || "allow_once" in event.allowedActions)
    val canDeny = !decided && !waitingForParent
        && (!hasActions || "deny" in event.allowedActions)
    Card(colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface)) {
        Column(modifier = Modifier.padding(14.dp)) {
            Text("需要审批：${event.tool ?: "unknown"}", fontWeight = FontWeight.SemiBold)
            event.risk?.let {
                Spacer(Modifier.height(4.dp))
                Text("风险：$it", style = MaterialTheme.typography.bodySmall)
            }
            event.pinnedOwner?.let {
                Text("决策方：$it", style = MaterialTheme.typography.bodySmall)
            }
            if (waitingForParent) {
                Text("等待父会话处理", style = MaterialTheme.typography.bodySmall)
            } else if (local && !phonePinned) {
                Text("电脑接管中，手机只读", style = MaterialTheme.typography.bodySmall)
            } else if (local && phonePinned) {
                Text("此卡在电脑接管前已发给手机，仍可处理", style = MaterialTheme.typography.bodySmall)
            }
            event.detail?.let {
                Spacer(Modifier.height(8.dp))
                Text(it, style = MaterialTheme.typography.bodySmall)
            }
            val actionSections = approvalActionSections(event.action)
            if (actionSections.isNotEmpty()) {
                Spacer(Modifier.height(8.dp))
                Text(
                    if (actionSections.any { it.first == "提示" }) {
                        "完整动作（已截断）"
                    } else {
                        "完整动作"
                    },
                    fontWeight = FontWeight.SemiBold,
                    style = MaterialTheme.typography.bodySmall,
                )
                for ((label, value) in actionSections) {
                    Spacer(Modifier.height(6.dp))
                    Text(label, style = MaterialTheme.typography.labelSmall)
                    Text(
                        value,
                        fontFamily = FontFamily.Monospace,
                        style = MaterialTheme.typography.bodySmall,
                    )
                }
            }
            Spacer(Modifier.height(10.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(
                    onClick = { model.decide(event, "allow") },
                    enabled = canAllow,
                ) {
                    Text(
                        when {
                            decided -> "已处理"
                            canAllow -> "允许"
                            else -> "需电脑批准"
                        },
                    )
                }
                Button(
                    onClick = { model.decide(event, "deny") },
                    enabled = canDeny,
                    colors = ButtonDefaults.buttonColors(
                        containerColor = MaterialTheme.colorScheme.error,
                    ),
                ) { Text(if (canDeny) "拒绝" else "需电脑处理") }
            }
        }
    }
}

@Composable
private fun QuestionCard(event: MscEvent, state: UiState, model: MscViewModel) {
    val questions = event.questions ?: JSONArray()
    val decided = event.requestId?.let { it in state.decidedRequests } == true
    val waitingForParent = event.pinnedOwner == "parent"
    val canAnswer = !decided && !waitingForParent && event.pinnedOwner != "computer"
        && (event.allowedActions.isEmpty() || "answer" in event.allowedActions)
    Card(colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface)) {
        Column(modifier = Modifier.padding(14.dp)) {
            Text("需要回答", fontWeight = FontWeight.SemiBold)
            for (index in 0 until questions.length()) {
                val question = questions.optJSONObject(index) ?: continue
                val text = question.optString("question")
                val multi = question.optBoolean("multiSelect", false)
                Spacer(Modifier.height(8.dp))
                Text(text)
                val selected = state.questionSelections[text].orEmpty()
                val options = question.optJSONArray("options") ?: JSONArray()
                for (optionIndex in 0 until options.length()) {
                    val option = options.optJSONObject(optionIndex) ?: continue
                    val label = option.optString("label")
                    SelectedButton(
                        text = label,
                        selected = label in selected,
                        enabled = canAnswer,
                        onClick = { model.toggleQuestionOption(text, label, multi) },
                    )
                }
            }
            Spacer(Modifier.height(8.dp))
            if (waitingForParent) {
                Text("等待父会话处理", style = MaterialTheme.typography.bodySmall)
            }
            Button(onClick = { model.submitQuestion(event) }, enabled = canAnswer) {
                Text(
                    when {
                        decided -> "已提交"
                        waitingForParent -> "等待父会话"
                        else -> "提交回答"
                    },
                )
            }
        }
    }
}

@Composable
private fun SelectedButton(
    text: String,
    selected: Boolean,
    enabled: Boolean,
    onClick: () -> Unit,
) {
    Button(
        onClick = onClick,
        enabled = enabled,
        colors = ButtonDefaults.buttonColors(
            containerColor = if (selected) MaterialTheme.colorScheme.primary
            else MaterialTheme.colorScheme.surfaceVariant,
            contentColor = if (selected) MaterialTheme.colorScheme.onPrimary
            else MaterialTheme.colorScheme.onSurface,
        ),
        modifier = Modifier
            .fillMaxWidth()
            .padding(top = 4.dp),
    ) { Text(text) }
}
