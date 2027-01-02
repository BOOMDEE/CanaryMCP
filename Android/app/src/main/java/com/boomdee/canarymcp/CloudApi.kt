package com.boomdee.canarymcp

import android.content.Context
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.net.URI
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.time.Instant

private object DeviceMutationLock {
    val mutex = Mutex()
}

data class SyncResult(
    val uploaded: List<String>,
    val failed: List<String>,
    val skipped: List<String>,
)

class CloudApi(private val baseUrl: String, private val token: String? = null) {
    /** Opens the Worker-owned OIDC entry; the Worker performs discovery, PKCE and callback validation. */
    fun voidNexusOidcAuthorizationUri(sessionId: String): URI {
        require(Regex("^[0-9a-f-]{36}$", RegexOption.IGNORE_CASE).matches(sessionId)) { "OAuth 会话 ID 无效。" }
        val root = baseUrl.trim().trimEnd('/')
        val parsed = URI(root)
        require(parsed.scheme == "https" && parsed.userInfo == null && parsed.query == null && parsed.fragment == null && parsed.path.orEmpty() in setOf("", "/")) { "Worker 地址必须使用 HTTPS。" }
        return URI("$root/oauth/oidc/start?session_id=$sessionId")
    }

    data class GitHubAuthResult(
        val status: String,
        val purpose: String?,
        val deviceId: String?,
        val deviceToken: String?,
        val mcpToken: String?,
        val expiresAt: String?,
        val githubLogin: String?,
    )

    suspend fun authorizeWithGitHubPat(
        mode: String,
        githubPat: String,
        pairingSecret: String? = null,
        label: String? = null,
        deviceId: String? = null,
        authenticateWithDeviceToken: Boolean = false,
    ): GitHubAuthResult = withContext(Dispatchers.IO) {
        val body = JSONObject()
            .put("mode", mode)
            .put("githubPat", githubPat)
        pairingSecret?.let { body.put("pairingSecret", it) }
        label?.let { body.put("label", it) }
        deviceId?.let { body.put("deviceId", it) }
        val response = request(
            method = "POST",
            path = "/v1/auth/github/pat",
            body = body,
            authenticated = authenticateWithDeviceToken,
            requireHttps = true,
        )
        GitHubAuthResult(
            status = response.optString("status", ""),
            purpose = response.optString("purpose").takeIf { it.isNotBlank() },
            deviceId = response.optString("deviceId").takeIf { it.isNotBlank() },
            deviceToken = response.optString("deviceToken").takeIf { it.isNotBlank() },
            mcpToken = response.optString("mcpToken").takeIf { it.isNotBlank() },
            expiresAt = response.optString("expiresAt").takeIf { it.isNotBlank() },
            githubLogin = response.optJSONObject("githubUser")?.optString("login")?.takeIf { it.isNotBlank() },
        )
    }

    suspend fun approveOAuthSession(sessionId: String) = withContext(Dispatchers.IO) {
        require(Regex("^[0-9a-f-]{36}$", RegexOption.IGNORE_CASE).matches(sessionId)) { "OAuth 会话 ID 无效。" }
        request(
            method = "POST",
            path = "/oauth/device-approve",
            body = JSONObject().put("sessionId", sessionId),
            authenticated = true,
        )
    }

    suspend fun upload(category: String, capturedAt: String, payload: JSONObject) = withContext(Dispatchers.IO) {
        request(
            method = "POST",
            path = "/v1/context",
            body = JSONObject()
                .put("category", category)
                .put("capturedAt", capturedAt)
                .put("payload", payload),
            authenticated = true,
        )
    }

    suspend fun deleteCategory(category: String, shouldDelete: () -> Boolean = { true }): Boolean = withContext(Dispatchers.IO) {
        DeviceMutationLock.mutex.withLock {
            if (!shouldDelete()) false else {
                request(method = "DELETE", path = "/v1/context/$category", authenticated = true)
                true
            }
        }
    }

    suspend fun deleteAllContext() = withContext(Dispatchers.IO) {
        DeviceMutationLock.mutex.withLock {
            request(method = "DELETE", path = "/v1/context", authenticated = true)
        }
    }

    suspend fun revokeDevice() = withContext(Dispatchers.IO) {
        DeviceMutationLock.mutex.withLock {
            request(method = "DELETE", path = "/v1/device", authenticated = true)
        }
    }

    suspend fun configureWebhook(url: String, signingSecret: String, enabled: Boolean) = withContext(Dispatchers.IO) {
        validateWebhookTarget(url)
        request(
            method = "PUT",
            path = "/v1/webhook",
            body = JSONObject().put("url", url).put("signingSecret", signingSecret).put("enabled", enabled),
            authenticated = true,
        )
    }

    suspend fun webhookStatus() = withContext(Dispatchers.IO) {
        request(method = "GET", path = "/v1/webhook", authenticated = true)
    }

    suspend fun deleteWebhook() = withContext(Dispatchers.IO) {
        request(method = "DELETE", path = "/v1/webhook", authenticated = true)
    }

    internal suspend fun nextDeviceAction(allowedActions: Set<String>? = null): PendingPhoneAction? = withContext(Dispatchers.IO) {
        val response = request(method = "GET", path = deviceActionPath(allowedActions), authenticated = true)
        val pending = response.optJSONObject("request") ?: return@withContext null
        val requestId = pending.optString("requestId")
        val action = pending.optString("action")
        val expiresAt = runCatching { Instant.parse(pending.optString("expiresAt")) }.getOrNull() ?: return@withContext null
        if (requestId.isBlank() || action.isBlank()) return@withContext null
        PendingPhoneAction(requestId, action, pending.optJSONObject("args") ?: org.json.JSONObject(), expiresAt)
    }

    internal suspend fun isDeviceActionPending(requestId: String, allowedActions: Set<String>? = null): Boolean = withContext(Dispatchers.IO) {
        request(method = "GET", path = deviceActionPath(allowedActions), authenticated = true)
            .optJSONObject("request")?.optString("requestId") == requestId
    }

    private fun deviceActionPath(allowedActions: Set<String>?): String {
        if (allowedActions == null) return "/v1/device/actions/next"
        if (allowedActions.isEmpty()) return "/v1/device/actions/next?actions="
        val encoded = allowedActions.sorted().joinToString(",") { URLEncoder.encode(it, Charsets.UTF_8.name()) }
        return "/v1/device/actions/next?actions=$encoded"
    }

    internal suspend fun completeDeviceAction(requestId: String, status: String, result: org.json.JSONObject? = null) = withContext(Dispatchers.IO) {
        val body = org.json.JSONObject().put("status", status)
        if (result != null) body.put("result", result)
        request(
            method = "POST",
            path = "/v1/device/actions/$requestId/result",
            body = body,
            authenticated = true,
        )
    }

    suspend fun sync(context: Context, preferences: android.content.SharedPreferences): SyncResult = withContext(Dispatchers.IO) {
        DeviceMutationLock.mutex.withLock {
            val uploaded = mutableListOf<String>()
            val failed = mutableListOf<String>()
            val skipped = mutableListOf<String>()

            suspend fun uploadIfEnabled(
                category: String,
                enabled: Boolean,
                afterUpload: () -> Unit = {},
                collect: () -> JSONObject?,
            ) {
                if (!enabled) return
                try {
                    val snapshot = collect()
                    if (snapshot == null) {
                        skipped += category
                        return
                    }
                    val capturedAt = snapshot.optString("capturedAt", java.time.Instant.now().toString())
                    upload(category, capturedAt, snapshot)
                    afterUpload()
                    uploaded += category
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    failed += category
                }
            }

            uploadIfEnabled("battery", preferences.getBoolean("share_battery", false)) {
                DeviceCollectors.battery(context)
            }
            uploadIfEnabled(
                "location",
                preferences.getBoolean("share_location", false),
                collect = { DeviceCollectors.location(context, preferences.getBoolean("precise_location", false)) },
                afterUpload = { preferences.edit().putBoolean("location_redaction_pending", false).apply() },
            )
            uploadIfEnabled("usage", preferences.getBoolean("share_usage", false)) {
                DeviceCollectors.usage(context)
            }
            uploadIfEnabled(
                "accessibility",
                preferences.getBoolean("share_accessibility", false) && DeviceCollectors.isAccessibilityEnabled(context),
            ) {
                DeviceCollectors.savedAccessibilitySnapshot(context)
            }
            uploadIfEnabled("device", preferences.getBoolean("share_device", false)) {
                DeviceCollectors.device(context)
            }
            uploadIfEnabled("network", preferences.getBoolean("share_network", false)) {
                DeviceCollectors.network(context)
            }
            uploadIfEnabled("storage", preferences.getBoolean("share_storage", false)) {
                DeviceCollectors.storage()
            }
            SyncResult(uploaded, failed, skipped)
        }
    }

    private fun request(
        method: String,
        path: String,
        body: JSONObject? = null,
        authenticated: Boolean = false,
        requireHttps: Boolean = false,
    ): JSONObject {
        if (authenticated && token.isNullOrBlank()) throw IllegalStateException("请先配对设备。")
        val root = baseUrl.trim().trimEnd('/')
        val parsed = runCatching { URL(root) }.getOrElse { throw IllegalArgumentException("Worker 地址无效。") }
        val localDebugHost = !requireHttps && BuildConfig.DEBUG && parsed.host.lowercase() in setOf("localhost", "127.0.0.1", "10.0.2.2")
        if (parsed.protocol != "https" && !(localDebugHost && parsed.protocol == "http")) {
            throw IllegalArgumentException("Worker 地址必须使用 HTTPS。")
        }
        if (parsed.userInfo != null || parsed.query != null || parsed.ref != null || parsed.path !in setOf("", "/") || (parsed.port != -1 && parsed.port != 443 && !localDebugHost)) {
            throw IllegalArgumentException("Worker 地址不能包含用户名、查询参数或片段。")
        }
        val connection = (URL(root + path).openConnection() as HttpURLConnection).apply {
            requestMethod = method
            connectTimeout = 12_000
            readTimeout = 15_000
            useCaches = false
            setRequestProperty("Accept", "application/json")
            setRequestProperty("Cache-Control", "no-store")
            if (authenticated) setRequestProperty("Authorization", "Bearer $token")
            if (body != null) {
                doOutput = true
                setRequestProperty("Content-Type", "application/json; charset=utf-8")
                outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
            }
        }
        return try {
            val status = connection.responseCode
            val stream = if (status in 200..299) connection.inputStream else connection.errorStream
            val text = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }.orEmpty()
            if (status !in 200..299) {
                val errorCode = runCatching { JSONObject(text).optString("error") }.getOrDefault("")
                val message = when (errorCode) {
                    "invalid_credentials", "unauthorized" -> "配对密钥或令牌无效，请检查连接设置。"
                    "github_login_required" -> "Worker 已要求 GitHub 登录；请更新 CanaryMCP App。"
                    "github_auth_not_configured" -> "Worker 尚未配置有效的配对密钥。"
                    "github_pat_invalid" -> "GitHub PAT 无效、已过期，或缺少读取账号资料的权限。"
                    "github_identity_unavailable" -> "暂时无法向 GitHub 验证账号，请稍后重试。"
                    "invalid_label" -> "设备标签无效，请使用 1–80 个普通字符。"
                    "github_device_flow_disabled" -> "GitHub OAuth App 尚未启用 Device Flow。"
                    "github_authorization_denied" -> "你拒绝了 GitHub 登录授权。"
                    "github_session_expired" -> "GitHub 登录码已过期，请重新开始。"
                    "github_session_not_found" -> "GitHub 登录会话已失效，请重新开始。"
                    "device_already_linked" -> "此设备已绑定 GitHub 账号；无需重复认领。"
                    "device_not_found" -> "找不到此 GitHub 账号绑定的设备。"
                    "device_identity_mismatch" -> "GitHub 账号与设备绑定不一致，未签发 MCP 令牌。"
                    "poll_too_soon" -> "正在按 GitHub 的安全间隔检查授权，请稍候。"
                    "rate_limited" -> "GitHub 登录请求过于频繁，请稍后再试。"
                    "body_too_large" -> "快照过大，未上传。"
                    "invalid_webhook_config" -> "Webhook 地址或签名密钥无效；请检查 HTTPS 地址及签名密钥长度。"
                    "webhook_not_configured" -> "Worker 尚未设置 Webhook 加密密钥。"
                    else -> "Worker 请求失败（HTTP $status）。"
                }
                throw ApiException(message)
            }
            if (text.isBlank()) JSONObject() else JSONObject(text)
        } finally {
            connection.disconnect()
        }
    }

    private fun validateWebhookTarget(value: String) {
        val parsed = runCatching { URI(value) }.getOrElse { throw IllegalArgumentException("Webhook 目标必须是 HTTPS 公网域名。") }
        val hostname = parsed.host?.lowercase()?.removeSuffix(".")
        val validDnsName = hostname != null && Regex("^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}$").matches(hostname)
        val blockedSuffixes = listOf(".localhost", ".local", ".internal", ".test", ".invalid", ".example", ".onion")
        if (
            parsed.scheme != "https" || !validDnsName ||
            parsed.rawUserInfo != null || (parsed.port != -1 && parsed.port != 443) || parsed.rawFragment != null ||
            blockedSuffixes.any { hostname!!.endsWith(it) } || hostname == "home.arpa"
        ) throw IllegalArgumentException("Webhook 目标必须是 HTTPS / 443 公网域名，不能包含用户名或片段。")
    }

    class ApiException(message: String) : Exception(message)
}
