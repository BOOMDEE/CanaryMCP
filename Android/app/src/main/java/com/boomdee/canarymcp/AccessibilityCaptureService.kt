package com.boomdee.canarymcp

import android.accessibilityservice.AccessibilityService
import android.app.AlertDialog
import android.os.Handler
import android.os.Looper
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.view.WindowManager
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import java.util.ArrayDeque
import kotlin.coroutines.resume

class AccessibilityCaptureService : AccessibilityService() {
    private var pollingJob: Job? = null

    override fun onServiceConnected() {
        super.onServiceConnected()
        pollingJob?.cancel()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        pollingJob = scope.launch {
            while (isActive) {
                val settings = getSharedPreferences("canary_settings", MODE_PRIVATE)
                val enabled = settings.getBoolean("remote_screen_read", false) || settings.getBoolean("remote_screen_control", false)
                if (enabled && DeviceCollectors.isAccessibilityEnabled(this@AccessibilityCaptureService)) {
                    val workerUrl = settings.getString("worker_url", "").orEmpty()
                    val token = SecureTokenStore(this@AccessibilityCaptureService).readDeviceToken()
                    if (workerUrl.isNotBlank() && token != null) {
                        try {
                            RemoteActionCoordinator.processOne(
                                this@AccessibilityCaptureService,
                                CloudApi(workerUrl, token),
                                this@AccessibilityCaptureService,
                                allowedActions = RemoteActionCoordinator.ACCESSIBILITY_ACTIONS,
                            ) { request -> confirmRemoteAction(request) }
                        } catch (cancelled: CancellationException) {
                            throw cancelled
                        } catch (_: Exception) {
                            // Never log command arguments, screen text, or SMS content.
                        }
                    }
                }
                delay(POLL_INTERVAL_MILLIS)
            }
        }
    }

    override fun onDestroy() {
        pollingJob?.cancel()
        pollingJob = null
        super.onDestroy()
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        event ?: return
        if (event.eventType !in setOf(
                AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED,
                AccessibilityEvent.TYPE_WINDOWS_CHANGED,
                AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED,
            )
        ) return
        if (event.packageName?.toString() == packageName) return
        val preferences = getSharedPreferences(PREFERENCES, MODE_PRIVATE)
        if (!preferences.getBoolean(KEY_ARMED, false)) return
        val armedAt = preferences.getLong(KEY_ARMED_AT, 0L)
        if (armedAt <= 0L || System.currentTimeMillis() - armedAt > MAX_ARMED_MILLIS) {
            preferences.edit().remove(KEY_ARMED_AT).putBoolean(KEY_ARMED, false).apply()
            return
        }
        val root = rootInActiveWindow
        if (root == null) {
            preferences.edit().remove(KEY_ARMED_AT).putBoolean(KEY_ARMED, false).apply()
            return
        }
        val snapshot = buildSnapshot(root) ?: run {
            preferences.edit().remove(KEY_ARMED_AT).putBoolean(KEY_ARMED, false).apply()
            return
        }
        preferences.edit()
            .putString(KEY_LAST_SNAPSHOT, snapshot.toString())
            .remove(KEY_ARMED_AT)
            .putBoolean(KEY_ARMED, false)
            .apply()
    }

    fun captureActiveWindow(): JSONObject? = rootInActiveWindow?.let(::buildSnapshot)

    private fun buildSnapshot(root: AccessibilityNodeInfo): JSONObject? {
        val rootPackage = root.packageName?.toString()?.take(200) ?: "unknown"
        val nodes = JSONArray()
        data class PendingNode(val node: AccessibilityNodeInfo, val depth: Int, val sensitiveAncestor: Boolean)
        val queue = ArrayDeque<PendingNode>()
        queue.add(PendingNode(root, 0, false))
        var processed = 0
        while (queue.isNotEmpty() && processed < MAX_NODES) {
            val pending = queue.removeFirst()
            val node = pending.node
            try {
                processed += 1
                val sensitive = pending.sensitiveAncestor || node.isPassword || node.isEditable
                val bounds = android.graphics.Rect()
                node.getBoundsInScreen(bounds)
                val entry = JSONObject()
                    .put("className", node.className?.toString()?.take(100) ?: JSONObject.NULL)
                    .put("clickable", node.isClickable)
                    .put("enabled", node.isEnabled)
                    .put("bounds", JSONObject()
                        .put("left", bounds.left)
                        .put("top", bounds.top)
                        .put("right", bounds.right)
                        .put("bottom", bounds.bottom))
                if (!sensitive) {
                    val text = node.text?.toString()?.trim()?.take(MAX_TEXT_CHARS)
                    val description = node.contentDescription?.toString()?.trim()?.take(MAX_TEXT_CHARS)
                    if (!text.isNullOrBlank()) entry.put("text", text)
                    if (!description.isNullOrBlank()) entry.put("description", description)
                }
                nodes.put(entry)
                if (pending.depth < MAX_DEPTH) {
                    for (index in 0 until node.childCount) {
                        val child = runCatching { node.getChild(index) }.getOrNull() ?: continue
                        if (queue.size < MAX_NODES) queue.add(PendingNode(child, pending.depth + 1, sensitive))
                        else if (android.os.Build.VERSION.SDK_INT < 33) child.recycle()
                    }
                }
            } finally {
                if (android.os.Build.VERSION.SDK_INT < 33) node.recycle()
            }
        }
        val truncated = queue.isNotEmpty()
        while (queue.isNotEmpty()) {
            val pending = queue.removeFirst()
            if (android.os.Build.VERSION.SDK_INT < 33) pending.node.recycle()
        }
        return JSONObject()
            .put("packageName", rootPackage)
            .put("capturedAt", Instant.now().toString())
            .put("nodes", nodes)
            .put("truncated", truncated)
    }

    private suspend fun confirmRemoteAction(request: PendingPhoneAction): Boolean =
        suspendCancellableCoroutine { continuation ->
            val (title, message) = phoneActionConfirmation(request)
            Handler(Looper.getMainLooper()).post {
                if (!continuation.isActive) return@post
                val dialog = AlertDialog.Builder(this)
                    .setTitle(title)
                    .setMessage(message)
                    .setPositiveButton("确认执行") { _, _ -> if (continuation.isActive) continuation.resume(true) }
                    .setNegativeButton("拒绝") { _, _ -> if (continuation.isActive) continuation.resume(false) }
                    .create()
                dialog.setCancelable(false)
                dialog.setCanceledOnTouchOutside(false)
                dialog.window?.setType(WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY)
                continuation.invokeOnCancellation { Handler(Looper.getMainLooper()).post { dialog.dismiss() } }
                dialog.show()
            }
        }

    override fun onInterrupt() = Unit

    companion object {
        const val PREFERENCES = "canary_capture"
        const val KEY_ARMED = "capture_armed"
        const val KEY_ARMED_AT = "capture_armed_at"
        const val KEY_LAST_SNAPSHOT = "last_snapshot"
        private const val MAX_NODES = 100
        private const val MAX_DEPTH = 7
        private const val MAX_TEXT_CHARS = 160
        private const val MAX_ARMED_MILLIS = 2 * 60 * 1000L
        private const val POLL_INTERVAL_MILLIS = 1_500L
    }
}
