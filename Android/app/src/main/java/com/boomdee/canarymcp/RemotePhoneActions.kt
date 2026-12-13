package com.boomdee.canarymcp

import android.Manifest
import android.accessibilityservice.AccessibilityService
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.Path
import android.os.Handler
import android.os.Looper
import android.provider.Telephony
import android.telephony.SmsManager
import android.view.accessibility.AccessibilityNodeInfo
import android.accessibilityservice.GestureDescription
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import kotlin.coroutines.resume

internal data class PendingPhoneAction(
    val requestId: String,
    val action: String,
    val args: JSONObject,
    val expiresAt: Instant,
)

internal object RemoteActionCoordinator {
    private val mutex = Mutex()
    const val APPROVAL_MODE_KEY = "remote_approval_mode"
    const val APPROVAL_ALWAYS = "always"
    const val APPROVAL_AUTO_ALLOW = "auto_allow"
    val ACCESSIBILITY_ACTIONS = setOf("screen.read", "screen.tap", "screen.swipe", "screen.back", "screen.home", "screen.type", "sms.read", "sms.send")
    val INTERACTIVE_ACTIONS = setOf("file.read", "file.write", "camera.capture", "code.run")
    val ALL_ACTIONS = ACCESSIBILITY_ACTIONS + INTERACTIVE_ACTIONS

    suspend fun processOne(
        context: Context,
        api: CloudApi,
        service: AccessibilityCaptureService?,
        allowedActions: Set<String>? = null,
        executeInteractive: suspend (PendingPhoneAction) -> JSONObject? = { null },
        confirm: suspend (PendingPhoneAction) -> Boolean,
    ): Boolean = mutex.withLock {
        val request = api.nextDeviceAction(allowedActions) ?: return@withLock false
        if (!isAuthorized(context, request, service)) {
            api.completeDeviceAction(request.requestId, "failed", failureResult(request.action))
            return@withLock true
        }

        val remainingMs = request.expiresAt.toEpochMilli() - System.currentTimeMillis()
        if (remainingMs <= 0L) return@withLock true
        val approvalMode = context.getSharedPreferences("canary_settings", Context.MODE_PRIVATE)
            .getString(APPROVAL_MODE_KEY, APPROVAL_ALWAYS)
        val confirmed = if (approvalMode == APPROVAL_AUTO_ALLOW) true else
            withTimeoutOrNull(remainingMs.coerceAtMost(MAX_CONFIRMATION_MILLIS)) { confirm(request) } ?: false
        if (!confirmed) {
            if (!isRequestActive(request)) return@withLock true
            api.completeDeviceAction(request.requestId, "denied")
            return@withLock true
        }
        if (!isRequestActive(request)) return@withLock true
        if (!isAuthorized(context, request, service)) {
            api.completeDeviceAction(request.requestId, "failed", failureResult(request.action))
            return@withLock true
        }
        if (!isRequestActive(request)) return@withLock true
        if (!api.isDeviceActionPending(request.requestId, allowedActions)) return@withLock true

        try {
            val result = if (request.action in INTERACTIVE_ACTIONS) {
                executeInteractive(request) ?: run {
                    api.completeDeviceAction(request.requestId, "denied")
                    return@withLock true
                }
            } else execute(context, request, service)
            api.completeDeviceAction(request.requestId, "completed", result)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            api.completeDeviceAction(request.requestId, "failed", failureResult(request.action))
        }
        true
    }

    private fun isRequestActive(request: PendingPhoneAction): Boolean = request.expiresAt.isAfter(Instant.now())

    private fun isAuthorized(context: Context, request: PendingPhoneAction, service: AccessibilityCaptureService?): Boolean {
        val settings = context.getSharedPreferences("canary_settings", Context.MODE_PRIVATE)
        return when (request.action) {
            "screen.read" -> settings.getBoolean("remote_screen_read", false) && service != null && DeviceCollectors.isAccessibilityEnabled(context)
            "screen.tap", "screen.swipe", "screen.back", "screen.home", "screen.type" ->
                settings.getBoolean("remote_screen_control", false) && service != null && DeviceCollectors.isAccessibilityEnabled(context)
            "sms.read" -> settings.getBoolean("sms_read_enabled", false) &&
                hasPermission(context, Manifest.permission.READ_SMS) && DeviceCollectors.isSmsRoleHeld(context)
            "sms.send" -> settings.getBoolean("sms_send_enabled", false) &&
                hasPermission(context, Manifest.permission.SEND_SMS) &&
                context.packageManager.hasSystemFeature(PackageManager.FEATURE_TELEPHONY_MESSAGING)
            "file.read" -> settings.getBoolean("remote_file_read", false)
            "file.write" -> settings.getBoolean("remote_file_write", false)
            "camera.capture" -> settings.getBoolean("remote_camera_capture", false) &&
                context.packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)
            "code.run" -> settings.getBoolean("remote_code_run", false)
            else -> false
        }
    }

    private fun hasPermission(context: Context, permission: String): Boolean =
        ContextCompat.checkSelfPermission(context, permission) == PackageManager.PERMISSION_GRANTED

    private const val MAX_CONFIRMATION_MILLIS = 105_000L

    private fun failureResult(action: String): JSONObject? = when (action) {
        "sms.send" -> JSONObject().put("status", "failed")
        "sms.read" -> JSONObject().put("messages", JSONArray())
        "screen.read" -> JSONObject()
            .put("packageName", "unknown")
            .put("capturedAt", Instant.now().toString())
            .put("nodes", JSONArray())
            .put("truncated", false)
        "file.read", "file.write", "camera.capture", "code.run" -> null
        else -> JSONObject().put("ok", false)
    }

    private suspend fun execute(context: Context, request: PendingPhoneAction, service: AccessibilityCaptureService?): JSONObject = when (request.action) {
        "screen.read" -> service?.captureActiveWindow() ?: JSONObject()
        "screen.tap" -> JSONObject().put("ok", service?.tapNormalized(request.args.optInt("x"), request.args.optInt("y")) == true)
        "screen.swipe" -> JSONObject().put(
            "ok",
            service?.swipeNormalized(
                request.args.optInt("startX"), request.args.optInt("startY"),
                request.args.optInt("endX"), request.args.optInt("endY"), request.args.optInt("durationMs"),
            ) == true,
        )
        "screen.back" -> JSONObject().put("ok", service?.performGlobalAction(AccessibilityService.GLOBAL_ACTION_BACK) == true)
        "screen.home" -> JSONObject().put("ok", service?.performGlobalAction(AccessibilityService.GLOBAL_ACTION_HOME) == true)
        "screen.type" -> JSONObject().put("ok", service?.typeIntoFocusedField(request.args.optString("text")) == true)
        "sms.read" -> JSONObject().put("messages", readSms(context, request.args))
        "sms.send" -> JSONObject().put("status", sendSms(context, request.args))
        else -> JSONObject().put("ok", false)
    }

    private fun readSms(context: Context, args: JSONObject): JSONArray {
        if (!DeviceCollectors.isSmsRoleHeld(context) || !hasPermission(context, Manifest.permission.READ_SMS)) {
            throw SecurityException("SMS read is not authorized")
        }
        val limit = args.optInt("limit", 0).coerceIn(1, 20)
        val address = args.optString("address").takeIf { it.isNotBlank() }
        val selection = if (address == null) null else "address = ?"
        val selectionArgs = if (address == null) null else arrayOf(address)
        val messages = JSONArray()
        context.contentResolver.query(
            Telephony.Sms.CONTENT_URI,
            arrayOf(Telephony.Sms.ADDRESS, Telephony.Sms.BODY, Telephony.Sms.DATE, Telephony.Sms.TYPE),
            selection,
            selectionArgs,
            "${Telephony.Sms.DATE} DESC",
        )?.use { cursor ->
            val addressIndex = cursor.getColumnIndex(Telephony.Sms.ADDRESS)
            val bodyIndex = cursor.getColumnIndex(Telephony.Sms.BODY)
            val dateIndex = cursor.getColumnIndex(Telephony.Sms.DATE)
            val typeIndex = cursor.getColumnIndex(Telephony.Sms.TYPE)
            while (cursor.moveToNext() && messages.length() < limit) {
                val addressValue = if (addressIndex >= 0) cursor.getString(addressIndex).orEmpty().take(40) else ""
                val body = if (bodyIndex >= 0) cursor.getString(bodyIndex).orEmpty().take(1600) else ""
                val dateMillis = if (dateIndex >= 0) cursor.getLong(dateIndex) else 0L
                val type = if (typeIndex >= 0) cursor.getInt(typeIndex) else 0
                if (addressValue.isNotBlank() && type in 1..6) {
                    messages.put(JSONObject()
                        .put("address", addressValue)
                        .put("body", body)
                        .put("date", Instant.ofEpochMilli(dateMillis).toString())
                        .put("type", type))
                }
            }
        }
        return messages
    }

    private fun sendSms(context: Context, args: JSONObject): String {
        if (!hasPermission(context, Manifest.permission.SEND_SMS) ||
            !context.packageManager.hasSystemFeature(PackageManager.FEATURE_TELEPHONY_MESSAGING)) {
            throw SecurityException("SMS sending is not authorized or supported")
        }
        val address = args.optString("address")
        val text = args.optString("text")
        if (address.isBlank() || text.isBlank()) throw IllegalArgumentException("Invalid SMS")
        val manager = SmsManager.getDefault()
        val parts = manager.divideMessage(text)
        if (parts.size <= 1) {
            manager.sendTextMessage(address, null, text, null, null)
        } else {
            manager.sendMultipartTextMessage(address, null, parts, null, null)
        }
        // This means Android accepted the send request, not that the carrier delivered it.
        return "sent"
    }
}

internal fun phoneActionConfirmation(request: PendingPhoneAction): Pair<String, String> = when (request.action) {
    "screen.read" -> "读取当前屏幕？" to "将读取当前活动窗口的无障碍节点摘要（最多 100 个节点），并把结果发送到你配对的 Worker，再返回给 MCP 客户端。密码/可编辑节点及其子节点的文字不会采集；其他可见文字仍可能敏感。"
    "screen.tap" -> "确认点按？" to "目标坐标：屏幕宽度的 ${request.args.optInt("x")} / 10000、高度的 ${request.args.optInt("y")} / 10000。确认后会执行一次点按。"
    "screen.swipe" -> "确认滑动？" to "从 (${request.args.optInt("startX")}, ${request.args.optInt("startY")}) 滑动到 (${request.args.optInt("endX")}, ${request.args.optInt("endY")})，坐标范围为 0–10000；时长 ${request.args.optInt("durationMs")} 毫秒。"
    "screen.back" -> "确认返回？" to "确认后会在当前屏幕执行一次系统返回操作。"
    "screen.home" -> "确认回到桌面？" to "确认后会执行一次系统 Home 操作。"
    "screen.type" -> "确认输入文字？" to "目标文本（仅输入框焦点有效）：\n\n${request.args.optString("text")}\n\n密码字段会被拒绝。"
    "sms.read" -> "读取短信？" to "将读取最多 ${request.args.optInt("limit")} 条短信${request.args.optString("address").takeIf { it.isNotBlank() }?.let { "（号码筛选：$it）" }.orEmpty()}。短信可能包含验证码、金融或私人信息；内容会发送到配对的 Worker 并返回给 MCP 客户端。"
    "sms.send" -> "发送这条短信？" to "收件号码：\n${request.args.optString("address")}\n\n短信正文：\n${request.args.optString("text")}\n\n确认后立即交给 Android/运营商发送；运营商可能收费，长短信可能拆成多条计费。送达状态不会由本功能验证。"
    "file.read" -> "选择并读取一个文件？" to "接下来会打开 Android 系统文件选择器。你亲自选择单个文本文件后，最多 12 KiB 内容会发给配对 Worker/MCP；不会浏览目录或保存文件授权。"
    "file.write" -> "写入所选位置？" to "文件名：${request.args.optString("fileName")}\n\n将写入以下内容：\n${request.args.optString("content")}\n\n接下来会打开 Android 系统“另存为”选择器；你选择位置后才写入该文件。"
    "camera.capture" -> "打开系统相机？" to "Android 系统相机界面会打开。只有你在系统界面拍摄后才返回压缩缩略图给配对 Worker/MCP；本功能不保存原图。"
    "code.run" -> "在手机沙箱中运行 JavaScript？" to "代码会在本机受限沙箱执行，最多 4 KiB 输入/输出并限制指令数；不提供 Android/Java、文件、网络或原生桥接。代码：\n\n${request.args.optString("code")}"
    else -> "确认手机操作？" to "此动作未识别，将拒绝执行。"
}

internal fun hasAndroidPermission(context: Context, permission: String): Boolean =
    ContextCompat.checkSelfPermission(context, permission) == PackageManager.PERMISSION_GRANTED

internal suspend fun AccessibilityCaptureService.tapNormalized(x: Int, y: Int): Boolean {
    val metrics = resources.displayMetrics
    val targetX = (x.coerceIn(0, 10_000) * metrics.widthPixels / 10_000f).coerceIn(0f, (metrics.widthPixels - 1).coerceAtLeast(0).toFloat())
    val targetY = (y.coerceIn(0, 10_000) * metrics.heightPixels / 10_000f).coerceIn(0f, (metrics.heightPixels - 1).coerceAtLeast(0).toFloat())
    val path = Path().apply { moveTo(targetX, targetY); lineTo(targetX, targetY) }
    return dispatchConfirmedGesture(GestureDescription.Builder().addStroke(GestureDescription.StrokeDescription(path, 0, 100)).build())
}

internal suspend fun AccessibilityCaptureService.swipeNormalized(startX: Int, startY: Int, endX: Int, endY: Int, durationMs: Int): Boolean {
    val metrics = resources.displayMetrics
    fun screenX(value: Int) = (value.coerceIn(0, 10_000) * metrics.widthPixels / 10_000f).coerceIn(0f, (metrics.widthPixels - 1).coerceAtLeast(0).toFloat())
    fun screenY(value: Int) = (value.coerceIn(0, 10_000) * metrics.heightPixels / 10_000f).coerceIn(0f, (metrics.heightPixels - 1).coerceAtLeast(0).toFloat())
    val path = Path().apply { moveTo(screenX(startX), screenY(startY)); lineTo(screenX(endX), screenY(endY)) }
    val stroke = GestureDescription.StrokeDescription(path, 0, durationMs.coerceIn(100, 1500).toLong())
    return dispatchConfirmedGesture(GestureDescription.Builder().addStroke(stroke).build())
}

private suspend fun AccessibilityCaptureService.dispatchConfirmedGesture(gesture: GestureDescription): Boolean =
    suspendCancellableCoroutine { continuation ->
        val accepted = dispatchGesture(gesture, object : AccessibilityService.GestureResultCallback() {
            override fun onCompleted(gestureDescription: GestureDescription) {
                if (continuation.isActive) continuation.resume(true)
            }
            override fun onCancelled(gestureDescription: GestureDescription) {
                if (continuation.isActive) continuation.resume(false)
            }
        }, Handler(Looper.getMainLooper()))
        if (!accepted && continuation.isActive) continuation.resume(false)
    }

internal fun AccessibilityCaptureService.typeIntoFocusedField(text: String): Boolean {
    val node = findFocus(AccessibilityNodeInfo.FOCUS_INPUT) ?: return false
    return try {
        if (!node.isEditable || node.isPassword) return false
        val arguments = android.os.Bundle().apply {
            putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text)
        }
        node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, arguments)
    } finally {
        if (android.os.Build.VERSION.SDK_INT < 33) node.recycle()
    }
}
