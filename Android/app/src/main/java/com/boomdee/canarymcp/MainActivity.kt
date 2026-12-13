package com.boomdee.canarymcp

import android.Manifest
import android.app.role.RoleManager
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.provider.Telephony
import android.provider.OpenableColumns
import android.util.Base64
import android.widget.Toast
import java.io.ByteArrayOutputStream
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
import androidx.compose.foundation.clickable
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
import androidx.compose.material3.RadioButton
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
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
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
    var githubPat by remember { mutableStateOf("") }
    var oauthSessionId by rememberSaveable { mutableStateOf("") }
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
    var pendingReadPicker by remember { mutableStateOf<CompletableDeferred<Uri?>?>(null) }
    var pendingWritePicker by remember { mutableStateOf<CompletableDeferred<Uri?>?>(null) }
    var pendingCameraResult by remember { mutableStateOf<CompletableDeferred<Bitmap?>?>(null) }
    var phoneActionJob by remember { mutableStateOf<Job?>(null) }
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
    var remoteFileReadEnabled by rememberSaveable { mutableStateOf(settings.getBoolean("remote_file_read", false)) }
    var remoteFileWriteEnabled by rememberSaveable { mutableStateOf(settings.getBoolean("remote_file_write", false)) }
    var remoteCameraEnabled by rememberSaveable { mutableStateOf(settings.getBoolean("remote_camera_capture", false)) }
    var remoteCodeEnabled by rememberSaveable { mutableStateOf(settings.getBoolean("remote_code_run", false)) }
    var approvalMode by rememberSaveable {
        mutableStateOf(settings.getString(RemoteActionCoordinator.APPROVAL_MODE_KEY, RemoteActionCoordinator.APPROVAL_ALWAYS) ?: RemoteActionCoordinator.APPROVAL_ALWAYS)
    }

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

    val readFileLauncher = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        pendingReadPicker?.complete(uri)
        pendingReadPicker = null
    }
    val writeFileLauncher = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("text/plain")) { uri ->
        pendingWritePicker?.complete(uri)
        pendingWritePicker = null
    }
    val cameraPreviewLauncher = rememberLauncherForActivityResult(ActivityResultContracts.TakePicturePreview()) { bitmap ->
        pendingCameraResult?.complete(bitmap)
        pendingCameraResult = null
    }

    suspend fun chooseReadFile(): Uri? {
        val result = CompletableDeferred<Uri?>()
        pendingReadPicker = result
        try {
            readFileLauncher.launch(arrayOf("text/*", "application/json", "application/xml"))
            return result.await()
        } finally {
            if (pendingReadPicker === result) pendingReadPicker = null
        }
    }

    suspend fun chooseWriteFile(fileName: String): Uri? {
        val result = CompletableDeferred<Uri?>()
        pendingWritePicker = result
        try {
            writeFileLauncher.launch(fileName)
            return result.await()
        } finally {
            if (pendingWritePicker === result) pendingWritePicker = null
        }
    }

    suspend fun takeCameraPreview(): Bitmap? {
        val result = CompletableDeferred<Bitmap?>()
        pendingCameraResult = result
        try {
            cameraPreviewLauncher.launch(null)
            return result.await()
        } finally {
            if (pendingCameraResult === result) pendingCameraResult = null
        }
    }

    suspend fun executeInteractivePhoneAction(request: PendingPhoneAction): org.json.JSONObject? {
        return when (request.action) {
            "file.read" -> {
                val uri = chooseReadFile()
                if (uri == null) null else withContext(Dispatchers.IO) { readPickedTextDocument(context, uri) }
            }
            "file.write" -> {
                val fileName = request.args.optString("fileName")
                val uri = chooseWriteFile(fileName)
                if (uri == null) null else withContext(Dispatchers.IO) {
                    writePickedTextDocument(context, uri, request.args.optString("content"))
                }
            }
            "camera.capture" -> {
                val bitmap = takeCameraPreview()
                if (bitmap == null) null else encodeCameraPreview(bitmap)
            }
            "code.run" -> withContext(Dispatchers.Default) { SafeCodeExecutor.run(request.args.optString("code")) }
            else -> null
        }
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

    fun submitGitHubPat(
        mode: String,
        githubPatValue: String,
        pairingSecretValue: String? = null,
        existingDeviceToken: String? = null,
    ) {
        if (isBusy) return
        if (workerUrl.isBlank()) {
            scope.launch { snackbars.showSnackbar("请先填写 Worker HTTPS 地址。") }
            return
        }
        val pat = githubPatValue.trim()
        if (pat.isBlank()) {
            scope.launch { snackbars.showSnackbar("请先粘贴 GitHub PAT。") }
            return
        }
        val selectedDeviceId = deviceId.ifBlank { settings.getString("device_id", "").orEmpty() }
        if (mode != "pair" && selectedDeviceId.isBlank()) {
            scope.launch { snackbars.showSnackbar("设备 ID 不可用，请重新配对。") }
            return
        }
        githubPat = ""
        isBusy = true
        val worker = workerUrl
        val label = deviceLabel.ifBlank { "Android 手机" }
        scope.launch {
            try {
                val result = CloudApi(worker, existingDeviceToken).authorizeWithGitHubPat(
                    mode = mode,
                    githubPat = pat,
                    pairingSecret = pairingSecretValue,
                    label = if (mode == "pair") label else null,
                    deviceId = if (mode == "mcp") selectedDeviceId else null,
                    authenticateWithDeviceToken = mode != "pair",
                )
                if (result.status != "authorized" || result.purpose != mode) {
                    throw IllegalStateException("GitHub 验证未能完成，请重试。")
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
                        snackbars.showSnackbar("GitHub 账号 @$login 已验证，设备已安全配对。MCP 连接需再次粘贴 PAT 验证。")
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
                        snackbars.showSnackbar("旧设备已绑定 GitHub 账号 @$login；原设备令牌已轮换。请再次粘贴 PAT 登录 MCP。")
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
                    else -> throw IllegalStateException("未知 GitHub 验证模式。")
                }
                refreshCounter += 1
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                snackbars.showSnackbar(error.message ?: "GitHub PAT 验证失败，请检查网络后重试。")
            } finally {
                githubPat = ""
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
        if (!paired) {
            phoneActionJob?.cancel()
            phoneActionJob = null
            return@LaunchedEffect
        }
        val token = tokenStore.readDeviceToken() ?: return@LaunchedEffect
        while (isActive) {
            val isForeground = lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)
            if (isForeground && phoneActionJob?.isActive != true) {
                val remoteScreenEnabled = settings.getBoolean("remote_screen_read", false) || settings.getBoolean("remote_screen_control", false)
                val serviceOwnsPolling = remoteScreenEnabled && DeviceCollectors.isAccessibilityEnabled(context)
                val smsEnabled = settings.getBoolean("sms_read_enabled", false) || settings.getBoolean("sms_send_enabled", false)
                val interactiveEnabled = settings.getBoolean("remote_file_read", false) ||
                    settings.getBoolean("remote_file_write", false) || settings.getBoolean("remote_camera_capture", false) ||
                    settings.getBoolean("remote_code_run", false)
                if (serviceOwnsPolling || smsEnabled || interactiveEnabled) {
                    var launchedAction: Job? = null
                    launchedAction = scope.launch(start = CoroutineStart.LAZY) {
                        try {
                            RemoteActionCoordinator.processOne(
                                context = context,
                                api = CloudApi(workerUrl, token),
                                service = null,
                                allowedActions = if (serviceOwnsPolling) RemoteActionCoordinator.INTERACTIVE_ACTIONS else RemoteActionCoordinator.ALL_ACTIONS,
                                executeInteractive = { request ->
                                    if (!lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) null
                                    else executeInteractivePhoneAction(request)
                                },
                            ) { request ->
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
                        } finally {
                            if (phoneActionJob === launchedAction) phoneActionJob = null
                        }
                    }
                    phoneActionJob = launchedAction
                    launchedAction?.start()
                }
            }
            delay(1_500L)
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
            OutlinedTextField(
                value = githubPat,
                onValueChange = { githubPat = it },
                modifier = Modifier.fillMaxWidth(),
                enabled = !isBusy,
                label = { Text("GitHub PAT（本次验证使用）") },
                placeholder = { Text("ghp_… 或 github_pat_…") },
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
                visualTransformation = PasswordVisualTransformation(),
                singleLine = true,
                supportingText = {
                    Text("建议创建仅含 read:user 权限的 classic PAT。PAT 经 HTTPS 发给当前 Worker 核验后即丢弃；只向你信任的 Worker 粘贴。")
                },
            )
            TextButton(
                enabled = !isBusy,
                onClick = {
                    val tokensUrl = Uri.parse("https://github.com/settings/tokens/new?scopes=read:user&description=CanaryMCP%20Android")
                    runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, tokensUrl)) }
                        .onFailure { scope.launch { snackbars.showSnackbar("无法打开 GitHub PAT 创建页面。") } }
                },
            ) { Text("在 GitHub 创建 PAT（read:user）") }
            if (!paired) {
                OutlinedTextField(
                    value = pairingSecret,
                    onValueChange = { pairingSecret = it },
                    modifier = Modifier.fillMaxWidth(),
                    label = { Text("配对密钥") },
                    visualTransformation = PasswordVisualTransformation(),
                    singleLine = true,
                    supportingText = { Text("配对密钥与 GitHub PAT 都需要通过；Worker 会核对 GitHub 数值账号 ID。只向你信任的 Worker 地址发送密钥。") },
                )
                Button(
                    onClick = {
                        if (workerUrl.isBlank() || pairingSecret.isBlank()) {
                            scope.launch { snackbars.showSnackbar("请填写 Worker 地址和配对密钥。") }
                        } else {
                            submitGitHubPat("pair", githubPat, pairingSecretValue = pairingSecret)
                        }
                    },
                    enabled = !isBusy && githubPat.isNotBlank(),
                    modifier = Modifier.fillMaxWidth(),
                ) { Text(if (isBusy) "正在验证 PAT…" else "验证 PAT 并配对设备") }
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
                                    else submitGitHubPat("claim", githubPat, existingDeviceToken = token)
                                },
                                enabled = !isBusy && githubPat.isNotBlank(),
                                modifier = Modifier.fillMaxWidth(),
                            ) { Text(if (isBusy) "正在验证 PAT…" else "验证 PAT 并认领旧设备") }
                        } else {
                            Text("GitHub 已验证：@${githubLogin.ifBlank { "已绑定账号" }}", style = MaterialTheme.typography.bodySmall)
                            Button(
                                onClick = {
                                    val token = tokenStore.readDeviceToken()
                                    if (token == null) scope.launch { snackbars.showSnackbar("设备令牌不可用，请重新配对。") }
                                    else submitGitHubPat("mcp", githubPat, existingDeviceToken = token)
                                },
                                enabled = !isBusy && githubPat.isNotBlank(),
                                modifier = Modifier.fillMaxWidth(),
                            ) { Text(if (isBusy) "正在验证 PAT…" else if (mcpTokenValid) "验证 PAT 并轮换 MCP 令牌" else "验证 PAT 并生成 MCP 令牌") }
                            if (mcpTokenValid) {
                                Text("MCP 令牌有效至：$mcpTokenExpiresAt", style = MaterialTheme.typography.bodySmall)
                            } else {
                                Text("MCP 访问需再次验证此设备绑定账号的 GitHub PAT；新令牌有效期 30 天。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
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
                description = "独立授权 MCP 请求读取当前活动窗口的有限无障碍节点摘要。审批行为由上方本机模式决定：“始终审批”逐次确认，“自动允许”跳过 App 确认；结果经配对 Worker 返回 MCP。需要启用无障碍服务。",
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
                description = "独立授权 MCP 请求点按、滑动、返回、回到桌面或输入文字；审批行为由本机模式决定，“自动允许”会跳过逐次确认。输入文字不会用于密码字段。",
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
                description = "独立授权 MCP 请求读取最近最多 20 条短信，可按号码筛选；审批行为由本机模式决定，“自动允许”会跳过逐次确认。需要默认短信角色及 READ_SMS；内容会返回配对 Worker/MCP。",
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
                description = "独立授权 MCP 请求发送短信；“始终审批”会显示完整号码和正文等待确认，“自动允许”会跳过 App 确认。Android 发送权限仍须单独开启；运营商可能收费。",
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

            Card(Modifier.fillMaxWidth()) {
                Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("远程动作审批方式", style = MaterialTheme.typography.titleMedium)
                    Text("此设置只保存在手机本地，Worker/MCP 无权修改。新动作权限开关仍须单独开启。", style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    Row(
                        Modifier.fillMaxWidth().clickable {
                            approvalMode = RemoteActionCoordinator.APPROVAL_ALWAYS
                            settings.edit().putString(RemoteActionCoordinator.APPROVAL_MODE_KEY, approvalMode).apply()
                        },
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        RadioButton(
                            selected = approvalMode == RemoteActionCoordinator.APPROVAL_ALWAYS,
                            onClick = {
                                approvalMode = RemoteActionCoordinator.APPROVAL_ALWAYS
                                settings.edit().putString(RemoteActionCoordinator.APPROVAL_MODE_KEY, approvalMode).apply()
                            },
                        )
                        Column(Modifier.weight(1f)) {
                            Text("始终审批", style = MaterialTheme.typography.titleSmall)
                            Text("每个远程动作都先在手机显示详情并等待确认；默认选项。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                    }
                    Row(
                        Modifier.fillMaxWidth().clickable {
                            approvalMode = RemoteActionCoordinator.APPROVAL_AUTO_ALLOW
                            settings.edit().putString(RemoteActionCoordinator.APPROVAL_MODE_KEY, approvalMode).apply()
                        },
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        RadioButton(
                            selected = approvalMode == RemoteActionCoordinator.APPROVAL_AUTO_ALLOW,
                            onClick = {
                                approvalMode = RemoteActionCoordinator.APPROVAL_AUTO_ALLOW
                                settings.edit().putString(RemoteActionCoordinator.APPROVAL_MODE_KEY, approvalMode).apply()
                            },
                        )
                        Column(Modifier.weight(1f)) {
                            Text("自动允许（包括高风险操作）", style = MaterialTheme.typography.titleSmall, color = MaterialTheme.colorScheme.error)
                            Text("跳过 App 内逐次确认，可能自动读取屏幕/短信/所选文件、发送短信、写入所选文件或运行代码。仅在完全信任 MCP 客户端并控制好手机时使用。Android 文件选择器、相机界面、独立开关和系统权限不会被绕过。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
                        }
                    }
                }
            }

            ConsentCard(
                title = "远程读取文件",
                description = "默认关闭。每次请求都只允许你在 Android 系统文件选择器中亲自选取一个文本文件；最多读取 12 KiB，结果经配对 Worker 返回 MCP。只在本次请求中使用所选 URI，不申请目录/存储权限，也不保存授权。",
                checked = remoteFileReadEnabled,
                onCheckedChange = { enabled ->
                    remoteFileReadEnabled = enabled
                    saveConsent("remote_file_read", enabled)
                },
            )
            ConsentCard(
                title = "远程写入文件",
                description = "默认关闭。Android“另存为”选择器仍要求你选择保存位置；请求只能提供文件名与最多 4,000 UTF-8 字节文本，不能指定设备路径。取消选择则不写入。",
                checked = remoteFileWriteEnabled,
                onCheckedChange = { enabled ->
                    remoteFileWriteEnabled = enabled
                    saveConsent("remote_file_write", enabled)
                },
            )
            ConsentCard(
                title = "远程拍照预览",
                description = "默认关闭。请求会打开 Android 系统相机界面；你在相机界面拍摄后，只把最多 20 KiB 的压缩缩略图返回 MCP，不在 App 中保存原图。系统相机交互仍须完成。",
                checked = remoteCameraEnabled,
                onCheckedChange = { enabled ->
                    remoteCameraEnabled = enabled
                    saveConsent("remote_camera_capture", enabled)
                },
            )
            ConsentCard(
                title = "本机 JavaScript 沙箱",
                description = "默认关闭。只执行 MCP 请求中直接提供的最多 4,000 UTF-8 字节 JavaScript；不读取或执行手机文件。Rhino 不暴露 Java/Android、文件、网络或原生桥接，并限制指令数、运行时间和输出，但没有独立硬内存配额；只运行可信请求。",
                checked = remoteCodeEnabled,
                onCheckedChange = { enabled ->
                    remoteCodeEnabled = enabled
                    saveConsent("remote_code_run", enabled)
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

    if (showPrivacy) {
        AlertDialog(
            onDismissRequest = { showPrivacy = false },
            title = { Text("数据与权限") },
            text = {
                Column(Modifier.heightIn(max = 420.dp).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("七类设备上下文分别开关，默认关闭；不启用后台位置、通知、通讯录，也不读取 IMEI/Android ID 等系统标识。上下文只在你手动同步时上传。")
                    Text("位置、使用情况与无障碍能力只在你分别授权后使用。远程屏幕读取与屏幕操作分开开关；逐次确认行为由本机审批模式决定。无障碍快照仍须你主动武装一次；密码/可编辑节点及其子节点文字会跳过。")
                    Text("文件读取、文件写入、相机缩略图和 JavaScript 沙箱各有独立的默认关闭开关。文件只通过 Android 系统选择器逐次选取单个文本文件/保存位置，不申请全盘权限或保存 URI；读取最多 12 KiB，写入最多 4,000 UTF-8 字节。相机由系统相机界面操作，只返回最多 20 KiB 的压缩缩略图。代码仅运行 MCP 请求中直接提供的最多 4,000 UTF-8 字节脚本，不读取或执行手机文件，且沙箱无 Java/Android、文件或网络桥接并限制指令数、时间和输出；Rhino 没有独立硬内存配额，只运行可信请求。")
                    Text("审批方式默认是“始终审批”。切换为“自动允许（包括高风险操作）”会跳过 App 内逐次确认，可能在已开启的能力范围内自动读取屏幕/短信/所选文件、发送短信、写入所选文件或运行代码；文件读取/写入仍要你在系统选择器选文件或目标，相机仍需你在系统界面拍摄，系统权限和独立开关也不会被绕过。该设置仅存在本机，MCP 无法更改。")
                    Text("启用远程屏幕能力且系统无障碍服务已开启时，服务每 1.5 秒轮询 Worker；“始终审批”下逐次显示确认，“自动允许”下会在已授权范围直接执行。文件、相机和代码动作只由前台 App 接收；离线或 App 未运行时请求会过期。")
                    Text("短信读取和发送分别开关；“始终审批”下逐次确认，“自动允许”下无需 App 确认。短信正文会经配对 Worker 返回给 MCP。读取需要默认短信角色和 READ_SMS（系统可能拒绝；CanaryMCP 不是完整短信/MMS 客户端）；发送可能产生运营商费用。")
                    Text("设备摘要不含系统唯一标识；网络摘要不含 SSID/IP/MAC；存储空间按 64 MiB 粗略取整。上传仅由“同步已授权数据”触发；D1 每类只保留最新快照并在七天后清理。")
                    Text("Webhook 默认关闭。启用后，AI 只能向你明确配置的 HTTPS 目标发送短文本，不能选择目标或读取配置密钥，也不会自动附带设备上下文；你可停用并删除目标与投递历史。")
                    Text("Android 配对和 MCP 访问分别要求 GitHub 登录；Worker 只允许配置的 GitHub 数值账号 ID，并且不会把 GitHub access token 发给 App 或 MCP。设备令牌与 30 天 MCP 令牌分开保存，均由 Android Keystore 加密；MCP 只能排队有限动作，实际执行始终受本机开关、系统选择器/权限和审批模式约束。撤销设备会清空本机授权开关并请求删除云端设备数据。")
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
                            remoteFileReadEnabled = false
                            remoteFileWriteEnabled = false
                            remoteCameraEnabled = false
                            remoteCodeEnabled = false
                            approvalMode = RemoteActionCoordinator.APPROVAL_ALWAYS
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
                                .putBoolean("remote_file_read", false)
                                .putBoolean("remote_file_write", false)
                                .putBoolean("remote_camera_capture", false)
                                .putBoolean("remote_code_run", false)
                                .putString(RemoteActionCoordinator.APPROVAL_MODE_KEY, RemoteActionCoordinator.APPROVAL_ALWAYS)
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


private const val MAX_SELECTED_FILE_BYTES = 12 * 1024
private const val MAX_WRITTEN_FILE_BYTES = 4_000
private const val MAX_CAMERA_PREVIEW_BYTES = 20 * 1024

private fun readPickedTextDocument(context: Context, uri: Uri): org.json.JSONObject {
    val resolver = context.contentResolver
    val mimeType = resolver.getType(uri)?.take(120) ?: "text/plain"
    require(mimeType.startsWith("text/") || mimeType in setOf("application/json", "application/xml")) {
        "Only selected text documents can be read."
    }
    val displayName = resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
        if (cursor.moveToFirst()) cursor.getString(0) else null
    }.orEmpty()
        .filter { it.code >= 0x20 && it.code != 0x7f }
        .take(255)
        .ifBlank { "selected.txt" }

    val buffer = ByteArray(MAX_SELECTED_FILE_BYTES + 1)
    var length = 0
    resolver.openInputStream(uri)?.use { input ->
        while (length < buffer.size) {
            val count = input.read(buffer, length, buffer.size - length)
            if (count <= 0) break
            length += count
        }
    } ?: throw IllegalStateException("The selected document could not be opened.")
    val truncated = length > MAX_SELECTED_FILE_BYTES
    val content = String(buffer, 0, length.coerceAtMost(MAX_SELECTED_FILE_BYTES), Charsets.UTF_8)
        .replace("\r\n", "\n")
        .replace('\r', '\n')
    require(content.none { it.code in 0..8 || it.code == 11 || it.code == 12 || it.code in 14..31 || it.code == 127 }) {
        "The selected document is not supported plain text."
    }
    return org.json.JSONObject()
        .put("fileName", displayName)
        .put("mimeType", mimeType)
        .put("content", content)
        .put("truncated", truncated)
}

private fun writePickedTextDocument(context: Context, uri: Uri, content: String): org.json.JSONObject {
    val bytes = content.toByteArray(Charsets.UTF_8)
    require(bytes.size <= MAX_WRITTEN_FILE_BYTES) { "The requested file is larger than 4,000 bytes." }
    val output = context.contentResolver.openOutputStream(uri, "wt")
        ?: throw IllegalStateException("The selected destination could not be opened.")
    output.use {
        it.write(bytes)
        it.flush()
    }
    return org.json.JSONObject().put("ok", true).put("bytesWritten", bytes.size)
}

private fun encodeCameraPreview(source: Bitmap): org.json.JSONObject {
    var scale = minOf(1f, 320f / maxOf(source.width, source.height).coerceAtLeast(1))
    while (scale >= 0.1f) {
        val width = (source.width * scale).toInt().coerceAtLeast(1)
        val height = (source.height * scale).toInt().coerceAtLeast(1)
        val preview = if (width == source.width && height == source.height) source else Bitmap.createScaledBitmap(source, width, height, true)
        for (quality in listOf(60, 45, 30)) {
            val stream = ByteArrayOutputStream()
            if (!preview.compress(Bitmap.CompressFormat.JPEG, quality, stream)) continue
            val bytes = stream.toByteArray()
            if (bytes.size <= MAX_CAMERA_PREVIEW_BYTES) {
                return org.json.JSONObject()
                    .put("mimeType", "image/jpeg")
                    .put("dataBase64", Base64.encodeToString(bytes, Base64.NO_WRAP))
                    .put("width", width)
                    .put("height", height)
            }
        }
        if (preview !== source) preview.recycle()
        scale *= 0.8f
    }
    throw IllegalStateException("The camera preview could not be compressed to the allowed size.")
}
