package com.boomdee.canarymcp

import org.json.JSONObject
import org.mozilla.javascript.ClassShutter
import org.mozilla.javascript.Context
import org.mozilla.javascript.ContextFactory
import org.mozilla.javascript.EvaluatorException
import org.mozilla.javascript.ScriptableObject
import org.mozilla.javascript.Undefined
import java.nio.charset.StandardCharsets

internal object SafeCodeExecutor {
    private const val MAX_SOURCE_BYTES = 4_000
    private const val MAX_RESULT_BYTES = 4_000
    private const val MAX_INSTRUCTIONS = 100_000
    private const val MAX_RUNTIME_NANOS = 2_000_000_000L

    fun run(source: String): JSONObject {
        if (source.isBlank() || source.toByteArray(StandardCharsets.UTF_8).size > MAX_SOURCE_BYTES) {
            return JSONObject().put("ok", false).put("output", "Source is empty or exceeds 4,000 bytes.")
        }

        var instructions = 0
        val startedAt = System.nanoTime()
        val factory = object : ContextFactory() {
            override fun makeContext(): Context = super.makeContext().apply {
                optimizationLevel = -1
                languageVersion = Context.VERSION_ES6
                instructionObserverThreshold = 1_000
                setClassShutter(ClassShutter { false })
            }

            override fun observeInstructionCount(cx: Context, instructionCount: Int) {
                instructions += instructionCount
                if (instructions > MAX_INSTRUCTIONS || System.nanoTime() - startedAt > MAX_RUNTIME_NANOS) {
                    throw EvaluatorException("Execution limit exceeded")
                }
            }
        }

        return try {
            val output = factory.call { cx ->
                val scope = cx.initSafeStandardObjects()
                listOf("Packages", "java", "javax", "org", "com", "JavaAdapter", "JavaImporter", "load", "readFile", "runCommand", "quit")
                    .forEach { ScriptableObject.deleteProperty(scope, it) }
                val result = cx.evaluateString(scope, source, "CanaryMCP snippet", 1, null)
                if (result === Undefined.instance) "" else Context.toString(result)
            }
            if (output.toByteArray(StandardCharsets.UTF_8).size > MAX_RESULT_BYTES) {
                JSONObject().put("ok", false).put("output", "Result exceeds 4,000 bytes.")
            } else {
                JSONObject().put("ok", true).put("output", output)
            }
        } catch (error: Exception) {
            val message = if (error.message?.contains("Execution limit exceeded") == true) {
                "Execution stopped: instruction or time limit exceeded."
            } else {
                "Execution failed; detailed errors are not returned."
            }
            JSONObject().put("ok", false).put("output", message)
        }
    }
}
