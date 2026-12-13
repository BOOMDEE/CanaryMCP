package com.boomdee.canarymcp

import android.Manifest
import android.app.role.RoleManager
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.provider.Telephony
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.dynamicDarkColorScheme
import androidx.compose.material3.dynamicLightColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.security.MessageDigest
import java.time.Instant

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent { CanaryTheme { CanaryHome() } }
    }
}

@Composable
private fun CanaryTheme(content: @Composable () -> Unit) {
    val context = LocalContext.current
    val dark = androidx.compose.foundation.isSystemInDarkTheme()
    val scheme = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        if (dark) dynamicDarkColorScheme(context) else dynamicLightColorScheme(context)
    } else if (dark) {
        darkColorScheme()
    } else {
        lightColorScheme()
    }
    MaterialTheme(colorScheme = scheme, content = content)
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun CanaryHome() {
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val scope = rememberCoroutineScope()
    val settings = remember { context.getSharedPreferences("canary_settings", Context.MODE_PRIVATE) }
    val tokenStore = remember { SecureTokenStore(context) }
    val snackbars = remember { SnackbarHostState() }

    var workerUrl by rememberSaveable {
        mutableStateOf(settings.getString("worker_url", "https://canarymcp.boomdee.dpdns.org") ?: "")
    }
    var pairingSecret by rememberSaveable { mutableStateOf("") }
    var paired by remember { mutableStateOf(tokenStore.readDeviceToken() != null) }
    var deviceLabel by rememberSaveable { mutableStateOf(settings.getString("device_label", "Android 手机") ?: "Android 手机") }
    var deviceId by rememberSaveable { mutableStateOf(settings.getString("device_id", "") ?: "") }
    var githubLinked by remember { mutableStateOf(settings.getBoolean("github_linked", false)) }
    var githubLogin by rememberSaveable { mutableStateOf(settings.getString("github_login", "") ?: "") }
    var mcpTokenExpiresAt by rememberSaveable { mutableStateOf(settings.getString("mcp_token_expires_at", "") ?: "") }
    var githubChallenge by remember { mutableStateOf<CloudApi.GitHubChallenge?>(null) }
    var oauthSessionId by rememberSaveable { mutableStateOf("") }
    var githubAuthJob by remember { mutableStateOf<Job?>(null) }
    var isBusy by remember { mutableStateOf(false) }
    var askRevoke by remember { mutableStateOf(false) }
    var showPrivacy by remember { mutableStateOf(false) }
    var refreshCounter by remember { mutableIntStateOf(0) }
    var usagePending by rememberSaveable { mutableStateOf(false) }
    var accessibilityPending by rememberSaveable { mutableStateOf(false) }
    var remoteAccessibilityPending by rememberSaveable { mutableStateOf("") }
    var smsReadPermissionPending by rememberSaveable { mutableStateOf(false) }
    var smsSendPermissionPending by rememberSaveable { mutableStateOf(false) }
    var showSmsRoleDisclosure by remember { mutableStateOf(false) }
    var pendingPhoneAction by remember { mutableStateOf<PendingPhoneAction?>(null) }
    var phoneActionDecision by remember { mutableStateOf<CompletableDeferred<Boolean>?>(null) }
    var webhookUrl by remember { mutableStateOf(tokenStore.readWebhookUrl().orEmpty()) }
    var webhookSigningSecret by remember { mutableStateOf(tokenStore.readWebhookSigningSecret().orEmpty()) }
    var webhookConfigured by remember { mutableStateOf(settings.getBoolean("webhook_configured", false)) }
    var webhookEnabled by remember { mutableStateOf(settings.getBoolean("webhook_enabled", false)) }
    var webhookStatusKnown by remember { mutableStateOf(false) }
    var revealWebhookUrl by remember { mutableStateOf(false) }
    val mcpTokenValid = tokenStore.readMcpToken() != null &&
        runCatching { Instant.parse(mcpTokenExpiresAt).isAfter(Instant.now()) }.getOrDefault(false)

    var batteryEnabled by rememberSaveable { mutableStateOf(settings.getBoolean("share_battery", false)) }
    var locationEnabled by rememberSaveable { mutableStateOf(settings.getBoolean("share_location", false)) }
    var preciseLocation by rememberSaveable { mutableStateOf(settings.getBoolean("precise_location", false)) }
    var usageEnabled by rememberSaveable { mutableStateOf(settings.getBoolean("share_usage", false)) }
    var accessibilityEnabled by rememberSaveable { mutableStateOf(settings.getBoolean("share_accessibility", false)) }
    var deviceEnabled by rememberSaveable { mutableStateOf(settings.getBoolean("share_device", false)) }
    var networkEnabled by rememberSaveable { mutableStateOf(settings.getBoolean("share_network", false)) }
    var storageEnabled by rememberSaveable { mutableStateOf(settings.getBoolean("share_storage", false)) }
    var remoteScreenReadEnabled by rememberSaveable { mutableStateOf(settings.getBoolean("remote_screen_read", false)) }
    var remoteScreenControlEnabled by rememberSaveable { mutableStateOf(settings.getBoolean("remote_screen_control", false)) }
    var smsReadEnabled by rememberSaveable { mutableStateOf(settings.getBoolean("sms_read_enabled", false)) }
    var smsSendEnabled by rememberSaveable { mutableStateOf(settings.getBoolean("sms_send_enabled", false)) }

    DisposableEffect(lifecycleOwner) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) refreshCounter += 1
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }

    val usageSettingsLauncher = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) {
        val granted = DeviceCollectors.hasUsageAccess(context)
        if (usagePending && granted) {
            usageEnabled = true
            settings.edit().putBoolean("share_usage", true).apply()
            usagePending = false
        } else if (usagePending) {
            usagePending = false
            scope.launch { snackbars.showSnackbar("未开启使用情况访问；该类别保持关闭。") }
        }
        refreshCounter += 1
    }
    val accessibilitySettingsLauncher = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) {
        val enabledInSystem = DeviceCollectors.isAccessibilityEnabled(context)
        if (accessibilityPending && enabledInSystem) {
            accessibilityEnabled = true
            settings.edit().putBoolean("share_accessibility", true).apply()
            accessibilityPending = false
        } else if (accessibilityPending) {
            accessibilityPending = false
            scope.launch { snackbars.showSnackbar("无障碍服务未开启；快照分享保持关闭。") }
        }
        if (remoteAccessibilityPending.isNotBlank()) {
            val capability = remoteAccessibilityPending
            remoteAccessibilityPending = ""
            if (enabledInSystem) {
                if (capability == "read") {
                    remoteScreenReadEnabled = true
                    settings.edit().putBoolean("remote_screen_read", true).apply()
                } else if (capability == "control") {
                    remoteScreenControlEnabled = true
                    settings.edit().putBoolean("remote_screen_control", true).apply()
                }
            } else {
                scope.launch { snackbars.showSnackbar("无障碍服务未开启；远程屏幕能力保持关闭。") }
            }
        }
        refreshCounter += 1
    }
    val smsRoleLauncher = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) {
        refreshCounter += 1
        scope.launch {
            snackbars.showSnackbar(if (DeviceCollectors.isSmsRoleHeld(context)) "已成为默认短信应用；读取权限仍需单独开启。" else "系统未授予默认短信角色。")
        }
    }
    val smsReadPermissionLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        smsReadPermissionPending = false
        if (granted && DeviceCollectors.isSmsRoleHeld(context)) {
            smsReadEnabled = true
            settings.edit().putBoolean("sms_read_enabled", true).apply()
        } else {
            smsReadEnabled = false
            settings.edit().putBoolean("sms_read_enabled", false).apply()
            scope.launch { snackbars.showSnackbar("短信读取未授权；该能力保持关闭。READ_SMS 可能受系统安装来源限制。") }
        }
        refreshCounter += 1
    }
    val smsSendPermissionLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        smsSendPermissionPending = false
        smsSendEnabled = granted
        settings.edit().putBoolean("sms_send_enabled", granted).apply()
        if (!granted) scope.launch { snackbars.showSnackbar("未授予短信发送权限；该能力保持关闭。") }
        refreshCounter += 1
    }
    val coarseLocationLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted || hasAnyLocationPermission(context)) {
            locationEnabled = true
            settings.edit().putBoolean("share_location", true).apply()
        } else {
            locationEnabled = false
            settings.edit().putBoolean("share_location", false).apply()
            scope.launch { snackbars.showSnackbar("未授予位置权限；位置分享保持关闭。") }
        }
        refreshCounter += 1
    }
    val fineLocationLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { result ->
        val fineGranted = result[Manifest.permission.ACCESS_FINE_LOCATION] == true
        val coarseGranted = result[Manifest.permission.ACCESS_COARSE_LOCATION] == true || hasAnyLocationPermission(context)
        if (coarseGranted) {
            locationEnabled = true
            settings.edit().putBoolean("share_location", true).apply()
        }
        preciseLocation = fineGranted
        settings.edit().putBoolean("precise_location", fineGranted).apply()
        if (!fineGranted) scope.launch { snackbars.showSnackbar("精确位置未授予，仍可继续使用大致位置。") }
        refreshCounter += 1
    }

    fun requestSmsRole() {
        try {
            val intent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val roleManager = context.getSystemService(RoleManager::class.java)
                if (roleManager?.isRoleAvailable(RoleManager.ROLE_SMS) != true) {
                    scope.launch { snackbars.showSnackbar("此设备没有可申请的默认短信角色。") }
                    return
                }
                roleManager.createRequestRoleIntent(RoleManager.ROLE_SMS)
            } else {
                Intent(Telephony.Sms.Intents.ACTION_CHANGE_DEFAULT)
                    .putExtra(Telephony.Sms.Intents.EXTRA_PACKAGE_NAME, context.packageName)
            }
            smsRoleLauncher.launch(intent)
        } catch (_: Exception) {
            scope.launch { snackbars.showSnackbar("无法打开系统短信角色申请。") }
        }
    }

    fun removeRemoteSnapshot(category: String) {
        val settingKey = when (category) {
            "battery" -> "share_battery"
            "location" -> "share_location"
            "usage" -> "share_usage"
            "accessibility" -> "share_accessibility"
            "device" -> "share_device"
            "network" -> "share_network"
            "storage" -> "share_storage"
            else -> return
        }
        val token = tokenStore.readDeviceToken() ?: return
        val baseUrl = workerUrl
        scope.launch {
            try {
                val deleted = CloudApi(baseUrl, token).deleteCategory(category) {
                    (category == "location" && settings.getBoolean("location_redaction_pending", false)) ||
                        !settings.getBoolean(settingKey, false)
                }
                if (category == "location" && deleted) settings.edit().putBoolean("location_redaction_pending", false).apply()
            } catch (_: Exception) {
                snackbars.showSnackbar("云端$category 快照删除失败；联网后请重试。")
            }
        }
    }

    LaunchedEffect(refreshCounter, paired) {
        if (locationEnabled && !hasAnyLocationPermission(context)) {
            locationEnabled = false
            settings.edit().putBoolean("share_location", false).apply()
            removeRemoteSnapshot("location")
        }
        if (usageEnabled && !DeviceCollectors.hasUsageAccess(context)) {
            usageEnabled = false
            settings.edit().putBoolean("share_usage", false).apply()
            removeRemoteSnapshot("usage")
        }
        if (accessibilityEnabled && !DeviceCollectors.isAccessibilityEnabled(context)) {
            accessibilityEnabled = false
            settings.edit().putBoolean("share_accessibility", false).apply()
            context.getSharedPreferences(AccessibilityCaptureService.PREFERENCES, Context.MODE_PRIVATE)
                .edit().remove(AccessibilityCaptureService.KEY_LAST_SNAPSHOT)
                .putBoolean(AccessibilityCaptureService.KEY_ARMED, false).apply()
            removeRemoteSnapshot("accessibility")
        }
        if ((remoteScreenReadEnabled || remoteScreenControlEnabled) && !DeviceCollectors.isAccessibilityEnabled(context)) {
            remoteScreenReadEnabled = false
            remoteScreenControlEnabled = false
            settings.edit().putBoolean("remote_screen_read", false).putBoolean("remote_screen_control", false).apply()
            scope.launch { snackbars.showSnackbar("系统无障碍服务已撤销；远程屏幕读取与操作均已关闭。") }
        }
        if (smsReadEnabled && (!hasAndroidPermission(context, Manifest.permission.READ_SMS) || !DeviceCollectors.isSmsRoleHeld(context))) {
            smsReadEnabled = false
            settings.edit().putBoolean("sms_read_enabled", false).apply()
            scope.launch { snackbars.showSnackbar("短信读取权限或默认短信角色已撤销；读取能力已关闭。") }
        }
        if (smsSendEnabled && !hasAndroidPermission(context, Manifest.permission.SEND_SMS)) {
            smsSendEnabled = false
            settings.edit().putBoolean("sms_send_enabled", false).apply()
            scope.launch { snackbars.showSnackbar("短信发送权限已撤销；发送能力已关闭。") }
        }
        if (!hasFineLocationPermission(context) && preciseLocation) {
            preciseLocation = false
            settings.edit().putBoolean("precise_location", false).putBoolean("location_redaction_pending", true).apply()
        }
        if (settings.getBoolean("location_redaction_pending", false)) removeRemoteSnapshot("location")
        if (paired) {
            val readToken = tokenStore.readMcpToken()
            if (readToken != null) {
                try {
                    val remote = CloudApi(workerUrl, readToken).webhookStatus()
                    webhookConfigured = remote.optBoolean("configured", false)
                    webhookEnabled = remote.optBoolean("enabled", false)
                    webhookStatusKnown = true
                    settings.edit()
                        .putBoolean("webhook_configured", webhookConfigured)
                        .putBoolean("webhook_enabled", webhookEnabled)
                        .apply()
                    if (!webhookConfigured) {
                        tokenStore.clearWebhookConfiguration()
                        webhookUrl = ""
                        webhookSigningSecret = ""
                    }
                } catch (_: Exception) {
                    webhookStatusKnown = false
                }
            } else {
                webhookStatusKnown = false
            }
        }
    }

    fun saveConsent(key: String, value: Boolean) {
        settings.edit().putBoolean(key, value).apply()
    }

    fun startGitHubLogin(mode: String, pairingSecretValue: String? = null, existingDeviceToken: String? = null) {
        if (isBusy) return
        if (workerUrl.isBlank()) {
            scope.launch { snackbars.showSnackbar("请先填写 Worker HTTPS 地址。") }
            return
        }
        val selectedDeviceId = deviceId.ifBlank { settings.getString("device_id", "").orEmpty() }
        if (mode != "pair" && selectedDeviceId.isBlank()) {
            scope.launch { snackbars.showSnackbar("设备 ID 不可用，请重新配对。") }
            return
        }
        isBusy = true
        val worker = workerUrl
        val label = deviceLabel.ifBlank { "Android 手机" }
        githubAuthJob = scope.launch {
            try {
                val api = CloudApi(worker, existingDeviceToken)
                val challenge = api.startGitHubLogin(
                    mode = mode,
                    pairingSecret = pairingSecretValue,
                    label = if (mode == "pair") label else null,
                    deviceId = if (mode == "mcp") selectedDeviceId else null,
                    authenticateWithDeviceToken = mode == "claim",
                )
                githubChallenge = challenge
                val deadline = System.currentTimeMillis() + challenge.expiresIn * 1000L
                var intervalSeconds = challenge.intervalSeconds.coerceIn(1, 60)
                var completed = false
                while (isActive && System.currentTimeMillis() < deadline) {
                    delay(intervalSeconds * 1000L)
                    val result = api.pollGitHubLogin(challenge.sessionId)
                    if (result.status == "pending") {
                        intervalSeconds = result.intervalSeconds.coerceIn(intervalSeconds, 60)
                        continue
                    }
                    if (result.status != "authorized" || result.purpose != mode) {
                        throw IllegalStateException("GitHub 登录未能完成，请重新开始。")
                    }
                    val login = result.githubLogin.orEmpty()
                    when (mode) {
                        "pair" -> {
                            val newDeviceToken = result.deviceToken ?: throw IllegalStateException("Worker 未返回设备令牌。")
                            val newDeviceId = result.deviceId ?: throw IllegalStateException("Worker 未返回设备 ID。")
                            tokenStore.saveDeviceToken(newDeviceToken)
                            tokenStore.clearMcpToken()
                            deviceId = newDeviceId
                            githubLinked = true
                            githubLogin = login
                            mcpTokenExpiresAt = ""
                            settings.edit()
                                .putString("device_id", newDeviceId)
                                .putString("github_login", login)
                                .putBoolean("github_linked", true)
                                .remove("mcp_token_expires_at")
                                .apply()
                            paired = true
                            webhookStatusKnown = false
                            pairingSecret = ""
                            snackbars.showSnackbar("GitHub 账号 @$login 已验证，设备已安全配对。MCP 连接需再完成一次 GitHub 登录。")
                        }
                        "claim" -> {
                            val rotatedDeviceToken = result.deviceToken ?: throw IllegalStateException("Worker 未返回轮换后的设备令牌。")
                            tokenStore.saveDeviceToken(rotatedDeviceToken)
                            tokenStore.clearMcpToken()
                            githubLinked = true
                            githubLogin = login
                            mcpTokenExpiresAt = ""
                            settings.edit()
                                .putString("github_login", login)
                                .putBoolean("github_linked", true)
                                .remove("mcp_token_expires_at")
                                .apply()
                            snackbars.showSnackbar("旧设备已绑定 GitHub 账号 @$login；原设备令牌已失效。请重新登录 MCP。")
                        }
                        "mcp" -> {
                            val newMcpToken = result.mcpToken ?: throw IllegalStateException("Worker 未返回 MCP 令牌。")
                            val expiry = result.expiresAt ?: throw IllegalStateException("Worker 未返回 MCP 令牌有效期。")
                            tokenStore.saveMcpToken(newMcpToken)
                            mcpTokenExpiresAt = expiry
                            githubLogin = login
                            settings.edit().putString("github_login", login).putString("mcp_token_expires_at", expiry).apply()
                            snackbars.showSnackbar("GitHub 账号 @$login 已验证，MCP 令牌已签发，有效期 30 天。")
                        }
                    }
                    completed = true
                    refreshCounter += 1
                    break
                }
                if (!completed && isActive) snackbars.showSnackbar("GitHub 登录码已过期，请重新开始。")
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                snackbars.showSnackbar(error.message ?: "GitHub 登录失败，请检查网络后重试。")
            } finally {
                githubChallenge = null
                githubAuthJob = null
                isBusy = false
            }
        }
    }

    fun approveOAuthSession() {
        val session = oauthSessionId.trim()
        val token = tokenStore.readDeviceToken()
        if (token == null || !Regex("^[0-9a-f-]{36}$", RegexOption.IGNORE_CASE).matches(session)) {
            scope.launch { snackbars.showSnackbar("请输入浏览器显示的有效 OAuth 会话 ID；不会发送设备令牌给 ChatGPT。") }
            return
        }
        scope.launch {
            try {
                CloudApi(workerUrl, token).approveOAuthSession(session)
                oauthSessionId = ""
                snackbars.showSnackbar("已批准该 OAuth 会话；浏览器将继续完成 GitHub 授权。")
            } catch (_: Exception) {
                snackbars.showSnackbar("OAuth 会话批准失败或已过期。")
            }
        }
    }

    LaunchedEffect(lifecycleOwner, paired, workerUrl) {
        if (!paired) return@LaunchedEffect
        val token = tokenStore.readDeviceToken() ?: return@LaunchedEffect
        lifecycleOwner.lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            while (isActive) {
                val remoteScreenEnabled = settings.getBoolean("remote_screen_read", false) || settings.getBoolean("remote_screen_control", false)
                val serviceOwnsPolling = remoteScreenEnabled && DeviceCollectors.isAccessibilityEnabled(context)
                val smsEnabled = settings.getBoolean("sms_read_enabled", false) || settings.getBoolean("sms_send_enabled", false)
                if (!serviceOwnsPolling && smsEnabled) {
                    try {
                        RemoteActionCoordinator.processOne(context, CloudApi(workerUrl, token), null) { request ->
                            val decision = CompletableDeferred<Boolean>()
                            pendingPhoneAction = request
                            phoneActionDecision = decision
                            try {
                                decision.await()
                            } finally {
                                if (pendingPhoneAction?.requestId == request.requestId) {
                                    pendingPhoneAction = null
                                    phoneActionDecision = null
                                }
                            }
                        }
                    } catch (cancelled: CancellationException) {
                        throw cancelled
                    } catch (_: Exception) {
                        // Keep phone action data out of logs and UI error text.
                    }
                }
                delay(1_500L)
            }
        }
    }

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Column {
                    Text("CanaryMCP")
                    Text("设备上下文 · 逐项授权", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                } },
                actions = { TextButton(onClick = { showPrivacy = true }) { Text("隐私说明") } },
            )
        },
        snackbarHost = { SnackbarHost(snackbars) },
    ) { insets ->
        Column(
            modifier = Modifier.fillMaxSize().padding(insets).verticalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text("连接 Worker", style = MaterialTheme.typography.titleLarge)
            OutlinedTextField(
                value = workerUrl,
                onValueChange = { workerUrl = it; settings.edit().putString("worker_url", it).apply() },
                modifier = Modifier.fillMaxWidth(),
                enabled = !paired,
                label = { Text("Worker HTTPS 地址") },
                placeholder = { Text("https://canary-mcp.<你的账号>.workers.dev") },
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
                singleLine = true,
                supportingText = {
                    Text(
                        if (paired) "请先撤销设备配对后再更换 Worker。"
                        else "设备 API 使用此域名下的 /v1 接口；MCP 客户端地址：https://canarymcp.boomdee.dpdns.org/mcp"
                    )
                },
            )
            OutlinedTextField(
                value = deviceLabel,
                onValueChange = { deviceLabel = it.take(80); settings.edit().putString("device_label", it.take(80)).apply() },
                modifier = Modifier.fillMaxWidth(),
                enabled = !paired,
                label = { Text("设备标签") },
                singleLine = true,
            )
            if (!paired) {
                OutlinedTextField(
                    value = pairingSecret,
                    onValueChange = { pairingSecret = it },
                    modifier = Modifier.fillMaxWidth(),
                    label = { Text("配对密钥") },
                    visualTransformation = PasswordVisualTransformation(),
                    singleLine = true,
                    supportingText = { Text("配对密钥与 GitHub 登录都需要通过；Worker 会核对 GitHub 数值账号 ID。只向你信任的 Worker 地址发送密钥。") },
                )
                Button(
                    onClick = {
                        if (workerUrl.isBlank() || pairingSecret.isBlank()) {
                            scope.launch { snackbars.showSnackbar("请填写 Worker 地址和配对密钥。") }
                        } else {
                            startGitHubLogin("pair", pairingSecretValue = pairingSecret)
                        }
                    },
                    enabled = !isBusy,
                    modifier = Modifier.fillMaxWidth(),
                ) { Text(if (isBusy) "等待 GitHub 确认…" else "GitHub 登录并配对设备") }
            } else {
                Card(Modifier.fillMaxWidth()) {
                    Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text("已配对", style = MaterialTheme.typography.titleMedium, color = MaterialTheme.colorScheme.primary)
                        Text("设备：${deviceLabel.ifBlank { "Android 手机" }}")
                        if (deviceId.isNotBlank()) {
                            Text("设备 ID：${deviceId.take(8)}…", style = MaterialTheme.typography.bodySmall)
                            OutlinedButton(onClick = {
                                val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                                clipboard.setPrimaryClip(ClipData.newPlainText("CanaryMCP device ID", deviceId))
                                Toast.makeText(context, "设备 ID 已复制；它不是访问令牌。", Toast.LENGTH_SHORT).show()
                            }) { Text("复制完整设备 ID") }
                        }
                        Text("MCP 地址：${workerUrl.trimEnd('/')}/mcp", style = MaterialTheme.typography.bodySmall)
                        OutlinedTextField(
                            value = oauthSessionId,
                            onValueChange = { oauthSessionId = it.take(64) },
                            modifier = Modifier.fillMaxWidth(),
                            label = { Text("ChatGPT OAuth 会话 ID（可选）") },
                            supportingText = { Text("从浏览器授权页复制会话 ID 后批准；不会把设备访问令牌交给 ChatGPT。") },
                            singleLine = true,
                        )
                        OutlinedButton(onClick = { approveOAuthSession() }, enabled = !isBusy && oauthSessionId.isNotBlank(), modifier = Modifier.fillMaxWidth()) {
                            Text("批准 ChatGPT OAuth 会话")
                        }
                        if (!githubLinked) {
                            Text("此设备来自旧版配对；GitHub 绑定前，云端访问会保持关闭。认领成功后旧设备令牌立即轮换。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
                            OutlinedButton(
                                onClick = {
                                    val token = tokenStore.readDeviceToken()
                                    if (token == null) scope.launch { snackbars.showSnackbar("设备令牌不可用，请重新配对。") }
                                    else startGitHubLogin("claim", existingDeviceToken = token)
                                },
                                enabled = !isBusy,
                                modifier = Modifier.fillMaxWidth(),
                            ) { Text(if (isBusy) "等待 GitHub 确认…" else "GitHub 登录并认领旧设备") }
                        } else {
                            Text("GitHub 已验证：@${githubLogin.ifBlank { "已绑定账号" }}", style = MaterialTheme.typography.bodySmall)
                            Button(
                                onClick = { startGitHubLogin("mcp") },
                                enabled = !isBusy,
                                modifier = Modifier.fillMaxWidth(),
                            ) { Text(if (isBusy) "等待 GitHub 确认…" else if (mcpTokenValid) "重新 GitHub 登录并轮换 MCP 令牌" else "GitHub 登录并生成 MCP 令牌") }
                            if (mcpTokenValid) {
                                Text("MCP 令牌有效至：$mcpTokenExpiresAt", style = MaterialTheme.typography.bodySmall)
                            } else {
                                Text("MCP 访问需要单独 GitHub 登录；新令牌有效期 30 天。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                        }
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            OutlinedButton(enabled = mcpTokenValid, onClick = {
                                val token = tokenStore.readMcpToken()
                                if (token == null) {
                                    scope.launch { snackbars.showSnackbar("请先完成 MCP GitHub 登录。") }
                                } else {
                                    val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                                    clipboard.setPrimaryClip(ClipData.newPlainText("CanaryMCP MCP bearer token", token))
                                    val copiedFingerprint = sha256Fingerprint(token)
                                    Handler(Looper.getMainLooper()).postDelayed({
                                        val currentText = runCatching {
                                            clipboard.primaryClip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.coerceToText(context)?.toString()
                                        }.getOrNull()
                                        if (currentText != null && sha256Fingerprint(currentText) == copiedFingerprint) {
                                            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) clipboard.clearPrimaryClip()
                                            else clipboard.setPrimaryClip(ClipData.newPlainText("", ""))
                                        }
                                    }, 60_000)
                                    Toast.makeText(context, "MCP 令牌已复制，1 分钟后尝试自动清除；请勿分享给不受信任的服务。", Toast.LENGTH_LONG).show()
                                }
                            }) { Text("复制 MCP 令牌") }
                            OutlinedButton(onClick = { askRevoke = true }) { Text("撤销设备") }
                        }
                    }
                }
            }

            Spacer(Modifier.height(4.dp))
            Text("按类别授权", style = MaterialTheme.typography.titleLarge)
            Text("默认全部关闭。每次上传都由你手动触发；关闭类别会请求删除云端该类快照。", style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)

            ConsentCard(
                title = "电量状态",
                description = "电量百分比与充电状态。无需系统权限；仅在手动同步时读取。",
                checked = batteryEnabled,
                onCheckedChange = { enabled ->
                    batteryEnabled = enabled
                    saveConsent("share_battery", enabled)
                    if (!enabled) removeRemoteSnapshot("battery")
                },
            )
            ConsentCard(
                title = "位置",
                description = "位置权限只在打开本项后请求；仅上传最新坐标，不记录轨迹。大致位置会网格化，精确位置需额外开启。",
                checked = locationEnabled,
                onCheckedChange = { enabled ->
                    if (!enabled) {
                        locationEnabled = false
                        saveConsent("share_location", false)
                        removeRemoteSnapshot("location")
                    } else if (hasAnyLocationPermission(context)) {
                        locationEnabled = true
                        saveConsent("share_location", true)
                    } else {
                        coarseLocationLauncher.launch(Manifest.permission.ACCESS_COARSE_LOCATION)
                    }
                },
                secondary = {
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                        Column(Modifier.weight(1f)) {
                            Text("精确位置", style = MaterialTheme.typography.titleSmall)
                            Text("额外请求精确位置权限；关闭后仅用大致坐标。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                        Switch(
                            checked = preciseLocation,
                            enabled = locationEnabled,
                            onCheckedChange = { enabled ->
                                if (!enabled) {
                                    preciseLocation = false
                                    settings.edit().putBoolean("precise_location", false).putBoolean("location_redaction_pending", true).apply()
                                    removeRemoteSnapshot("location")
                                } else if (hasFineLocationPermission(context)) {
                                    preciseLocation = true
                                    saveConsent("precise_location", true)
                                } else {
                                    fineLocationLauncher.launch(arrayOf(Manifest.permission.ACCESS_COARSE_LOCATION, Manifest.permission.ACCESS_FINE_LOCATION))
                                }
                            },
                        )
                    }
                },
            )
            ConsentCard(
                title = "应用使用情况",
                description = "最近 24 小时内前 15 个活跃应用的包名、前台时长和最近使用时间。需要你去系统设置单独授权。",
                checked = usageEnabled,
                onCheckedChange = { enabled ->
                    if (!enabled) {
                        usageEnabled = false
                        saveConsent("share_usage", false)
                        removeRemoteSnapshot("usage")
                    } else if (DeviceCollectors.hasUsageAccess(context)) {
                        usageEnabled = true
                        saveConsent("share_usage", true)
                    } else {
                        usagePending = true
                        usageSettingsLauncher.launch(Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS))
                    }
                },
                secondary = {
                    TextButton(onClick = { usagePending = true; usageSettingsLauncher.launch(Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS)) }) {
                        Text(if (DeviceCollectors.hasUsageAccess(context)) "系统授权已开启" else "打开使用情况访问设置")
                    }
                },
            )
            ConsentCard(
                title = "无障碍树快照（实验性）",
                description = "需要在系统设置中启用服务。只在你点按一次性采集按钮后，抓取下一次切换到的单个窗口；密码节点文本会过滤，但其他屏幕文字仍可能敏感。",
                checked = accessibilityEnabled,
                onCheckedChange = { enabled ->
                    if (!enabled) {
                        accessibilityEnabled = false
                        saveConsent("share_accessibility", false)
                        context.getSharedPreferences(AccessibilityCaptureService.PREFERENCES, Context.MODE_PRIVATE)
                            .edit().remove(AccessibilityCaptureService.KEY_LAST_SNAPSHOT)
                            .putBoolean(AccessibilityCaptureService.KEY_ARMED, false).apply()
                        removeRemoteSnapshot("accessibility")
                    } else if (DeviceCollectors.isAccessibilityEnabled(context)) {
                        accessibilityEnabled = true
                        saveConsent("share_accessibility", true)
                    } else {
                        accessibilityPending = true
                        accessibilitySettingsLauncher.launch(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
                    }
                },
                secondary = {
                    TextButton(onClick = {
                        accessibilityPending = true
                        accessibilitySettingsLauncher.launch(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
                    }) { Text(if (DeviceCollectors.isAccessibilityEnabled(context)) "系统服务已开启" else "打开无障碍设置") }
                    if (accessibilityEnabled && DeviceCollectors.isAccessibilityEnabled(context)) {
                        OutlinedButton(onClick = {
                            DeviceCollectors.armAccessibilitySnapshot(context)
                            scope.launch { snackbars.showSnackbar("已武装一次性快照；请在 2 分钟内切换到目标应用，超时自动取消。") }
                        }) { Text("采集下一屏（一次）") }
                    }
                },
            )

            ConsentCard(
                title = "远程屏幕读取",
                description = "独立授权 MCP 请求读取当前活动窗口的有限无障碍节点摘要。每次请求都会在手机显示用途并等你确认；结果会经过配对 Worker 返回给 MCP。需要先在系统设置启用 CanaryMCP 无障碍服务。",
                checked = remoteScreenReadEnabled,
                onCheckedChange = { enabled ->
                    if (!enabled) {
                        remoteScreenReadEnabled = false
                        saveConsent("remote_screen_read", false)
                    } else if (DeviceCollectors.isAccessibilityEnabled(context)) {
                        remoteScreenReadEnabled = true
                        saveConsent("remote_screen_read", true)
                    } else {
                        remoteAccessibilityPending = "read"
                        accessibilitySettingsLauncher.launch(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
                    }
                },
                secondary = {
                    Text("屏幕文字仍可能包含验证码或私人信息；密码/可编辑节点及其子节点文本会过滤。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                },
            )
            ConsentCard(
                title = "远程屏幕操作",
                description = "独立授权 MCP 请求点按、滑动、返回、回到桌面或输入文字；每个动作在手机逐次显示具体动作并确认后才执行。输入文字不会用于密码字段。",
                checked = remoteScreenControlEnabled,
                onCheckedChange = { enabled ->
                    if (!enabled) {
                        remoteScreenControlEnabled = false
                        saveConsent("remote_screen_control", false)
                    } else if (DeviceCollectors.isAccessibilityEnabled(context)) {
                        remoteScreenControlEnabled = true
                        saveConsent("remote_screen_control", true)
                    } else {
                        remoteAccessibilityPending = "control"
                        accessibilitySettingsLauncher.launch(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
                    }
                },
                secondary = {
                    Text("手势操作可能中断当前触摸；无需逐次确认的动作不会执行。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                },
            )
            ConsentCard(
                title = "短信读取",
                description = "独立授权 MCP 请求读取最近最多 20 条短信，可按号码筛选；每次读取前在手机确认。需要默认短信应用角色及 READ_SMS。验证码和私人消息会返回到配对 Worker/MCP。",
                checked = smsReadEnabled,
                onCheckedChange = { enabled ->
                    if (!enabled) {
                        smsReadEnabled = false
                        saveConsent("sms_read_enabled", false)
                    } else if (!DeviceCollectors.isSmsRoleHeld(context)) {
                        scope.launch { snackbars.showSnackbar("请先查看并申请默认短信应用角色，再单独开启读取权限。") }
                    } else if (hasAndroidPermission(context, Manifest.permission.READ_SMS)) {
                        smsReadEnabled = true
                        saveConsent("sms_read_enabled", true)
                    } else {
                        smsReadPermissionPending = true
                        smsReadPermissionLauncher.launch(Manifest.permission.READ_SMS)
                    }
                },
                secondary = {
                    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text("默认短信角色：${if (DeviceCollectors.isSmsRoleHeld(context)) "已启用" else "未启用"}。READ_SMS 受 Android 安装器限制，部分安装方式无法授予。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        TextButton(onClick = { showSmsRoleDisclosure = true }) { Text(if (DeviceCollectors.isSmsRoleHeld(context)) "检查默认短信角色" else "申请默认短信应用角色") }
                    }
                },
            )
            ConsentCard(
                title = "短信发送",
                description = "独立授权 MCP 请求发送短信。每一条都会先在手机展示完整收件号码和正文，由你确认后才交给 Android 发送；运营商可能收费，长短信可能拆分计费。",
                checked = smsSendEnabled,
                onCheckedChange = { enabled ->
                    if (!enabled) {
                        smsSendEnabled = false
                        saveConsent("sms_send_enabled", false)
                    } else if (hasAndroidPermission(context, Manifest.permission.SEND_SMS)) {
                        smsSendEnabled = true
                        saveConsent("sms_send_enabled", true)
                    } else {
                        smsSendPermissionPending = true
                        smsSendPermissionLauncher.launch(Manifest.permission.SEND_SMS)
                    }
                },
                secondary = {
                    Text("只有 Android 接受发送请求才会回报“已交给系统”；本功能不验证对方是否收到。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                },
            )

            ConsentCard(
                title = "设备摘要",
                description = "设备厂商/型号、Android 与 App 版本、系统语言和时区；不读取 IMEI、Android ID 或广告标识。",
                checked = deviceEnabled,
                onCheckedChange = { enabled ->
                    deviceEnabled = enabled
                    saveConsent("share_device", enabled)
                    if (!enabled) removeRemoteSnapshot("device")
                },
            )
            ConsentCard(
                title = "网络状态",
                description = "当前连接类型、互联网可用/验证状态和是否计费；不读取 SSID、IP、MAC 地址或浏览记录。",
                checked = networkEnabled,
                onCheckedChange = { enabled ->
                    networkEnabled = enabled
                    saveConsent("share_network", enabled)
                    if (!enabled) removeRemoteSnapshot("network")
                },
            )
            ConsentCard(
                title = "存储空间",
                description = "设备内部存储总量与可用量按 64 MiB 粗略取整，并标记是否低于 1 GiB；不读取文件名或内容。",
                checked = storageEnabled,
                onCheckedChange = { enabled ->
                    storageEnabled = enabled
                    saveConsent("share_storage", enabled)
                    if (!enabled) removeRemoteSnapshot("storage")
                },
            )

            if (paired) {
                Card(Modifier.fillMaxWidth()) {
                    Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text("AI Webhook 消息", style = MaterialTheme.typography.titleMedium)
                        Text(
                            when {
                                !webhookStatusKnown -> "尚未从 Worker 核实状态；本地显示仅为缓存，离线时不代表 Webhook 仍然可用。"
                                webhookEnabled -> "已启用：MCP 客户端可在你明确要求时发送短文本到此目标。目标与签名密钥已通过 Android Keystore 加密保存在本机。"
                                else -> "默认关闭。启用后，MCP 只能向你在此填写的单一 HTTPS 目标发送短文本；不会附带设备上下文，也不能自行选择目标。"
                            },
                            style = MaterialTheme.typography.bodyMedium,
                        )
                        OutlinedTextField(
                            value = webhookUrl,
                            onValueChange = { webhookUrl = it },
                            modifier = Modifier.fillMaxWidth(),
                            enabled = !isBusy,
                            label = { Text("Webhook HTTPS URL") },
                            placeholder = { Text("https://example.net/webhook/…") },
                            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
                            visualTransformation = if (revealWebhookUrl) VisualTransformation.None else PasswordVisualTransformation(),
                            trailingIcon = {
                                TextButton(onClick = { revealWebhookUrl = !revealWebhookUrl }) {
                                    Text(if (revealWebhookUrl) "隐藏" else "显示")
                                }
                            },
                            singleLine = true,
                            supportingText = { Text("仅允许 HTTPS / 443 端口；保存后服务器会加密保存目标。URL 可能自带访问凭证，请勿粘贴到聊天中。") },
                        )
                        OutlinedTextField(
                            value = webhookSigningSecret,
                            onValueChange = { webhookSigningSecret = it },
                            modifier = Modifier.fillMaxWidth(),
                            enabled = !isBusy,
                            label = { Text("签名密钥（可选）") },
                            visualTransformation = PasswordVisualTransformation(),
                            singleLine = true,
                            supportingText = { Text("填写后以 HMAC-SHA256 发送 X-CanaryMCP-Signature；至少 32 个字符。") },
                        )
                        Button(
                            onClick = {
                                val token = tokenStore.readDeviceToken()
                                if (token == null || webhookUrl.isBlank()) {
                                    scope.launch { snackbars.showSnackbar("请先配对，并填写 HTTPS Webhook 地址。") }
                                } else {
                                    isBusy = true
                                    scope.launch {
                                        try {
                                            CloudApi(workerUrl, token).configureWebhook(webhookUrl.trim(), webhookSigningSecret, true)
                                            tokenStore.saveWebhookConfiguration(webhookUrl.trim(), webhookSigningSecret)
                                            webhookConfigured = true
                                            webhookEnabled = true
                                            webhookStatusKnown = true
                                            settings.edit().putBoolean("webhook_configured", true).putBoolean("webhook_enabled", true).apply()
                                            snackbars.showSnackbar("Webhook 已启用。MCP 仅可在用户明确要求时向此目标发送文字。")
                                        } catch (error: Exception) {
                                            snackbars.showSnackbar(error.message ?: "Webhook 设置失败；服务器未回显目标地址或密钥。")
                                        } finally { isBusy = false }
                                    }
                                }
                            },
                            enabled = !isBusy,
                            modifier = Modifier.fillMaxWidth(),
                        ) { Text(if (webhookEnabled) "保存并更新目标" else "保存并启用 Webhook") }
                        if (webhookConfigured || webhookEnabled) {
                            OutlinedButton(
                                onClick = {
                                    val token = tokenStore.readDeviceToken()
                                    if (token == null) scope.launch { snackbars.showSnackbar("设备令牌不可用，请重新配对。") }
                                    else {
                                        isBusy = true
                                        scope.launch {
                                            try {
                                                CloudApi(workerUrl, token).deleteWebhook()
                                                tokenStore.clearWebhookConfiguration()
                                                webhookUrl = ""
                                                webhookSigningSecret = ""
                                                webhookConfigured = false
                                                webhookEnabled = false
                                                webhookStatusKnown = true
                                                settings.edit().putBoolean("webhook_configured", false).putBoolean("webhook_enabled", false).apply()
                                                snackbars.showSnackbar("Webhook 已停用，目标、密钥和投递历史已删除。")
                                            } catch (error: Exception) {
                                                snackbars.showSnackbar(error.message ?: "停用 Webhook 失败。")
                                            } finally { isBusy = false }
                                        }
                                    }
                                },
                                enabled = !isBusy,
                                modifier = Modifier.fillMaxWidth(),
                            ) { Text("停用并删除 Webhook 配置") }
                        }
                    }
                }
            }

            Card(Modifier.fillMaxWidth()) {
                Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("手动同步", style = MaterialTheme.typography.titleMedium)
                    Text("仅上传已开启类别的当前快照。服务端每类只保留最新一份，最长七天；MCP 读取仅限本设备。", style = MaterialTheme.typography.bodyMedium)
                    Button(
                        onClick = {
                            val token = tokenStore.readDeviceToken()
                            if (token == null) {
                                scope.launch { snackbars.showSnackbar("请先配对设备。") }
                            } else {
                                isBusy = true
                                scope.launch {
                                    try {
                                        val result = CloudApi(workerUrl, token).sync(context, settings)
                                        val message = when {
                                            result.failed.isNotEmpty() -> "同步完成：成功 ${result.uploaded.size} 类；失败 ${result.failed.joinToString()}。"
                                            result.uploaded.isEmpty() && result.skipped.isNotEmpty() -> "没有新快照；未能采集：${result.skipped.joinToString()}。"
                                            result.uploaded.isEmpty() -> "没有可上传的快照；请检查授权状态或先采集一屏。"
                                            result.skipped.isNotEmpty() -> "已同步 ${result.uploaded.size} 类；未能采集：${result.skipped.joinToString()}。"
                                            else -> "已同步 ${result.uploaded.size} 个类别。"
                                        }
                                        snackbars.showSnackbar(message)
                                    } catch (error: Exception) {
                                        snackbars.showSnackbar(error.message ?: "同步失败；未输出敏感数据到日志。")
                                    } finally { isBusy = false }
                                }
                            }
                        },
                        enabled = paired && !isBusy,
                        modifier = Modifier.fillMaxWidth(),
                    ) { Text(if (isBusy) "正在同步…" else "同步已授权数据") }
                    OutlinedButton(
                        onClick = {
                            val token = tokenStore.readDeviceToken()
                            if (token == null) scope.launch { snackbars.showSnackbar("请先配对设备。") }
                            else {
                                isBusy = true
                                scope.launch {
                                    try {
                                        CloudApi(workerUrl, token).deleteAllContext()
                                        context.getSharedPreferences(AccessibilityCaptureService.PREFERENCES, Context.MODE_PRIVATE)
                                            .edit().remove(AccessibilityCaptureService.KEY_LAST_SNAPSHOT).putBoolean(AccessibilityCaptureService.KEY_ARMED, false).apply()
                                        snackbars.showSnackbar("云端快照和本地无障碍快照已删除。")
                                    } catch (error: Exception) { snackbars.showSnackbar(error.message ?: "删除失败。") }
                                    finally { isBusy = false }
                                }
                            }
                        },
                        enabled = paired && !isBusy,
                        modifier = Modifier.fillMaxWidth(),
                    ) { Text("删除所有快照") }
                }
            }
            Spacer(Modifier.height(16.dp))
        }
    }

    githubChallenge?.let { challenge ->
        val purposeText = when (challenge.purpose) {
            "pair" -> "Android 设备配对"
            "claim" -> "旧设备 GitHub 认领"
            "mcp" -> "MCP 访问令牌签发"
            else -> "CanaryMCP 登录"
        }
        AlertDialog(
            onDismissRequest = {
                githubAuthJob?.cancel()
                githubChallenge = null
            },
            title = { Text("GitHub 登录验证") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("用途：$purposeText")
                    Text("在 GitHub 页面输入此验证码：")
                    Text(challenge.userCode, style = MaterialTheme.typography.headlineMedium, color = MaterialTheme.colorScheme.primary)
                    Text("授权链接：${challenge.verificationUri}", style = MaterialTheme.typography.bodySmall)
                    Text("请使用 Worker 配置允许的 GitHub 账号。只请求 read:user；Worker 只短暂使用 GitHub access token 验证账号，不会发给 App 或 MCP。验证码约 ${challenge.expiresIn / 60} 分钟过期。")
                    Text("等待 GitHub 确认中…", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            },
            confirmButton = {
                TextButton(onClick = {
                    val verificationUri = Uri.parse(challenge.verificationUri)
                    if (verificationUri.scheme == "https" && verificationUri.host == "github.com" && verificationUri.path == "/login/device") {
                        runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, verificationUri)) }
                            .onFailure { scope.launch { snackbars.showSnackbar("无法打开浏览器，请手动访问 ${challenge.verificationUri}。") } }
                    } else {
                        scope.launch { snackbars.showSnackbar("GitHub 验证链接无效。") }
                    }
                }) { Text("打开 GitHub") }
            },
            dismissButton = {
                TextButton(onClick = {
                    githubAuthJob?.cancel()
                    githubChallenge = null
                }) { Text("取消登录") }
            },
        )
    }

    if (showPrivacy) {
        AlertDialog(
            onDismissRequest = { showPrivacy = false },
            title = { Text("数据与权限") },
            text = {
                Column(Modifier.heightIn(max = 420.dp).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("七类设备上下文分别开关，默认关闭；不启用后台位置、通知、通讯录，也不读取 IMEI/Android ID 等系统标识。上下文只在你手动同步时上传。")
                    Text("位置、使用情况与无障碍能力只在你分别授权后使用。远程屏幕读取与屏幕操作分开开关；每次请求均须在手机确认。无障碍快照仍须你主动武装一次；密码/可编辑节点及其子节点文字会跳过。")
                    Text("启用远程屏幕能力且系统无障碍服务已开启时，服务每 1.5 秒轮询 Worker；只有你逐次确认后才读取/操作屏幕。仅启用短信时，App 需保持前台轮询；离线/后台请求会过期。")
                    Text("短信读取和发送分别开关；每次读取/发送均须在手机确认，短信正文会经配对 Worker 返回给 MCP。读取需要默认短信角色和 READ_SMS（系统可能拒绝；CanaryMCP 不是完整短信/MMS 客户端）；发送可能产生运营商费用。")
                    Text("设备摘要不含系统唯一标识；网络摘要不含 SSID/IP/MAC；存储空间按 64 MiB 粗略取整。上传仅由“同步已授权数据”触发；D1 每类只保留最新快照并在七天后清理。")
                    Text("Webhook 默认关闭。启用后，AI 只能向你明确配置的 HTTPS 目标发送短文本，不能选择目标或读取配置密钥，也不会自动附带设备上下文；你可停用并删除目标与投递历史。")
                    Text("Android 配对和 MCP 访问分别要求 GitHub 登录；Worker 只允许配置的 GitHub 数值账号 ID，并且不会把 GitHub access token 发给 App 或 MCP。设备令牌与 30 天 MCP 令牌分开保存，均由 Android Keystore 加密；MCP 令牌只能访问已绑定设备并排队有限动作，不能绕过逐次手机确认。撤销设备会清空本机授权开关并请求删除云端设备数据。")
                    Text("无障碍服务使用涉及敏感屏幕内容和手势；短信权限与默认短信角色也受系统/应用商店政策限制。CanaryMCP 不是完整短信/MMS 客户端，公开分发资格尚未确定。")
                }
            },
            confirmButton = { TextButton(onClick = { showPrivacy = false }) { Text("知道了") } },
        )
    }

    if (showSmsRoleDisclosure) {
        AlertDialog(
            onDismissRequest = { showSmsRoleDisclosure = false },
            title = { Text("申请默认短信应用角色？") },
            text = {
                Text("成为默认短信应用会改变系统接收短信的处理方式，并授予此角色相关能力。CanaryMCP 目前提供远程短信读取/发送，不是完整的短信与 MMS 客户端；Android 可能因组件资格或安装来源拒绝角色/READ_SMS。若继续，下一步才会打开系统角色确认；你可之后在系统“默认应用”设置中改回。")
            },
            confirmButton = {
                TextButton(onClick = { showSmsRoleDisclosure = false; requestSmsRole() }) { Text("继续到系统确认") }
            },
            dismissButton = { TextButton(onClick = { showSmsRoleDisclosure = false }) { Text("暂不申请") } },
        )
    }

    pendingPhoneAction?.let { request ->
        val (title, message) = phoneActionConfirmation(request)
        AlertDialog(
            onDismissRequest = { phoneActionDecision?.complete(false) },
            title = { Text(title) },
            text = {
                Column(Modifier.heightIn(max = 360.dp).verticalScroll(rememberScrollState())) {
                    Text(message, style = MaterialTheme.typography.bodyMedium)
                }
            },
            confirmButton = {
                TextButton(onClick = { phoneActionDecision?.complete(true) }) { Text("确认执行") }
            },
            dismissButton = {
                TextButton(onClick = { phoneActionDecision?.complete(false) }) { Text("拒绝") }
            },
        )
    }

    if (askRevoke) {
        AlertDialog(
            onDismissRequest = { askRevoke = false },
            title = { Text("撤销设备配对？") },
            text = { Text("这会删除云端本设备的快照并立即撤销令牌；之后需重新配对。") },
            confirmButton = {
                TextButton(onClick = {
                    askRevoke = false
                    val token = tokenStore.readDeviceToken()
                    scope.launch {
                        isBusy = true
                        try {
                            if (token != null) CloudApi(workerUrl, token).revokeDevice()
                            tokenStore.clear()
                            context.getSharedPreferences(AccessibilityCaptureService.PREFERENCES, Context.MODE_PRIVATE)
                                .edit().clear().apply()
                            batteryEnabled = false
                            locationEnabled = false
                            preciseLocation = false
                            usageEnabled = false
                            accessibilityEnabled = false
                            deviceEnabled = false
                            networkEnabled = false
                            storageEnabled = false
                            remoteScreenReadEnabled = false
                            remoteScreenControlEnabled = false
                            smsReadEnabled = false
                            smsSendEnabled = false
                            settings.edit()
                                .remove("device_id")
                                .remove("github_login")
                                .remove("mcp_token_expires_at")
                                .putBoolean("github_linked", false)
                                .putBoolean("share_battery", false)
                                .putBoolean("share_location", false)
                                .putBoolean("precise_location", false)
                                .putBoolean("share_usage", false)
                                .putBoolean("share_accessibility", false)
                                .putBoolean("share_device", false)
                                .putBoolean("share_network", false)
                                .putBoolean("share_storage", false)
                                .putBoolean("remote_screen_read", false)
                                .putBoolean("remote_screen_control", false)
                                .putBoolean("sms_read_enabled", false)
                                .putBoolean("sms_send_enabled", false)
                                .putBoolean("location_redaction_pending", false)
                                .putBoolean("webhook_configured", false)
                                .putBoolean("webhook_enabled", false)
                                .apply()
                            deviceId = ""
                            githubLinked = false
                            githubLogin = ""
                            mcpTokenExpiresAt = ""
                            webhookUrl = ""
                            webhookSigningSecret = ""
                            webhookConfigured = false
                            webhookEnabled = false
                            webhookStatusKnown = false
                            paired = false
                            snackbars.showSnackbar("设备已撤销；云端快照与 Webhook 配置已请求删除。")
                        } catch (error: Exception) {
                            snackbars.showSnackbar(error.message ?: "撤销失败；请检查网络后重试。")
                        } finally { isBusy = false }
                    }
                }) { Text("撤销") }
            },
            dismissButton = { TextButton(onClick = { askRevoke = false }) { Text("取消") } },
        )
    }
}

@Composable
private fun ConsentCard(
    title: String,
    description: String,
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit,
    secondary: @Composable (() -> Unit)? = null,
) {
    Card(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                Text(title, style = MaterialTheme.typography.titleMedium, modifier = Modifier.weight(1f))
                Switch(checked = checked, onCheckedChange = onCheckedChange)
            }
            Text(description, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            secondary?.invoke()
        }
    }
}

private fun hasAnyLocationPermission(context: Context): Boolean =
    ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED ||
        ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED

private fun hasFineLocationPermission(context: Context): Boolean =
    ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED

private fun sha256Fingerprint(value: String): String = MessageDigest.getInstance("SHA-256")
    .digest(value.toByteArray(Charsets.UTF_8))
    .joinToString("") { byte -> (byte.toInt() and 0xff).toString(16).padStart(2, '0') }
