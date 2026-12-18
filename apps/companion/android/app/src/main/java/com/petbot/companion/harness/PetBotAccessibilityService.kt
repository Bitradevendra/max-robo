package com.petbot.companion.harness

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.graphics.Path
import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import com.artemis.helper.DisplayUtils
import com.artemis.helper.GestureController
import com.artemis.helper.HierarchyDumper
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.math.roundToInt
import org.json.JSONArray
import org.json.JSONObject

class PetBotAccessibilityService : AccessibilityService() {

    companion object {
        private const val MAX_DEPTH = 24
        private const val MAX_NODES = 300
        private const val MAX_VISIT = 1400
        private const val MAX_INTERACTIVE_ELEMENTS = 150
        private const val MAX_TEXT_SNIPPET = 280

        @Volatile
        var instance: PetBotAccessibilityService? = null
            private set
    }

    data class ArtemisElementBounds(
        val index: Int,
        val left: Int,
        val top: Int,
        val right: Int,
        val bottom: Int,
        val centerX: Int,
        val centerY: Int,
        val text: String,
        val contentDesc: String,
        val resourceId: String
    )

    @Volatile
    private var trackedPackageName: String = ""

    @Volatile
    private var trackedActivityName: String = ""

    @Volatile
    var lastScreenChangeMs: Long = 0L
        private set

    @Volatile
    private var lastArtemisElements: List<ArtemisElementBounds> = emptyList()

    @Volatile
    private var lastArtemisWidth: Int = 0

    @Volatile
    private var lastArtemisHeight: Int = 0

    @Volatile
    private var lastArtemisDisplayWidth: Int = 0

    @Volatile
    private var lastArtemisDisplayHeight: Int = 0

    fun getCurrentPackageName(): String {
        val tracked = trackedPackageName
        if (tracked.isNotEmpty()) return tracked
        return currentPackageName() ?: ""
    }

    fun getCurrentActivityName(): String = trackedActivityName

    fun getLastArtemisElements(): List<ArtemisElementBounds> = lastArtemisElements

    fun getLastArtemisScreenSize(): Pair<Int, Int> {
        val snapW = maxOf(lastArtemisWidth, lastArtemisDisplayWidth)
        val snapH = maxOf(lastArtemisHeight, lastArtemisDisplayHeight)
        if (snapW > 0 && snapH > 0) {
            return Pair(snapW, snapH)
        }
        val display = DisplayUtils.getDisplayInfo(this)
        val w = if (display.width > 0) display.width else 1080
        val h = if (display.height > 0) display.height else 2400
        return Pair(w.coerceAtLeast(1), h.coerceAtLeast(1))
    }

    fun waitForSettle(quietMs: Long = 350L, timeoutMs: Long = 2000L): Boolean {
        val deadline = System.currentTimeMillis() + timeoutMs.coerceIn(100L, 10000L)
        while (System.currentTimeMillis() < deadline) {
            val lastChange = lastScreenChangeMs
            if (lastChange > 0L && (System.currentTimeMillis() - lastChange) >= quietMs) {
                return true
            }
            try {
                Thread.sleep(60L)
            } catch (_: InterruptedException) {
                return false
            }
        }
        return false
    }

    override fun onServiceConnected() {
        super.onServiceConnected()
        instance = this
    }

    override fun onUnbind(intent: android.content.Intent?): Boolean {
        instance = null
        return super.onUnbind(intent)
    }

    override fun onDestroy() {
        instance = null
        super.onDestroy()
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (event == null) return
        when (event.eventType) {
            AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED -> {
                val pkg = event.packageName?.toString()?.trim()
                val cls = event.className?.toString()?.trim()
                if (!pkg.isNullOrEmpty()) trackedPackageName = pkg
                if (!cls.isNullOrEmpty()) trackedActivityName = cls
                lastScreenChangeMs = System.currentTimeMillis()
            }
            AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED -> {
                lastScreenChangeMs = System.currentTimeMillis()
            }
        }
    }

    override fun onInterrupt() {
        // Required override
    }

    fun dumpTreeJson(): JSObject? {
        val windowRoots = mutableListOf<AccessibilityNodeInfo>()
        val seenNodes = HashSet<AccessibilityNodeInfo>()
        val activeRoot = try { rootInActiveWindow } catch (_: Throwable) { null }
        val activePackageName = try {
            activeRoot?.packageName?.toString()?.takeIf { it.isNotEmpty() }
        } catch (_: Throwable) {
            null
        }

        try {
            val winList: List<AccessibilityWindowInfo>? = try { windows } catch (_: Throwable) { null }
            if (!winList.isNullOrEmpty()) {
                val sortedWindows = winList.sortedByDescending { it.layer }
                for (win in sortedWindows) {
                    val wRoot = try { win.root } catch (_: Throwable) { null } ?: continue
                    if (seenNodes.add(wRoot)) {
                        windowRoots.add(wRoot)
                    } else {
                        HierarchyDumper.safeRecycle(wRoot)
                    }
                }
            }
        } catch (_: Throwable) {
        }

        if (activeRoot != null) {
            if (seenNodes.add(activeRoot)) {
                windowRoots.add(0, activeRoot)
            } else {
                HierarchyDumper.safeRecycle(activeRoot)
            }
        }

        if (windowRoots.isEmpty()) return null

        try {
            val primaryRoot = windowRoots[0]
            val extraCount = windowRoots.size - 1
            val extraReserve = if (extraCount > 0) (extraCount * 60).coerceAtMost(120) else 0
            val primaryLimit = (MAX_NODES - extraReserve).coerceAtLeast(120)

            val counter = intArrayOf(0)
            val rootJson = serializeNode(primaryRoot, "n0", 0, counter, primaryLimit)

            if (extraCount > 0) {
                val childrenArr = rootJson.optJSONArray("children") ?: JSArray().also {
                    rootJson.put("children", it)
                }
                for (idx in 1 until windowRoots.size) {
                    if (counter[0] >= MAX_NODES) break
                    childrenArr.put(
                        serializeNode(windowRoots[idx], "w${idx}_n0", 0, counter, MAX_NODES)
                    )
                }
            }

            val interactiveArr = JSArray()
            val visited = intArrayOf(0)
            for (idx in windowRoots.indices) {
                if (visited[0] >= MAX_VISIT || interactiveArr.length() >= MAX_INTERACTIVE_ELEMENTS) break
                val prefix = if (idx == 0) "n0" else "w${idx}_n0"
                collectInteractiveElements(windowRoots[idx], prefix, 0, visited, interactiveArr)
            }

            val pkg = activePackageName
                ?: primaryRoot.packageName?.toString()?.takeIf { it.isNotEmpty() }
                ?: getCurrentPackageName()

            return JSObject().apply {
                put("packageName", pkg)
                put("timestamp", System.currentTimeMillis())
                put("root", rootJson)
                put("interactiveElements", interactiveArr)
                put("windowCount", windowRoots.size)
            }
        } finally {
            for (node in windowRoots) {
                HierarchyDumper.safeRecycle(node)
            }
        }
    }

    private fun collectInteractiveElements(
        node: AccessibilityNodeInfo,
        id: String,
        depth: Int,
        visited: IntArray,
        outArr: JSArray
    ) {
        if (visited[0] >= MAX_VISIT || outArr.length() >= MAX_INTERACTIVE_ELEMENTS || depth > MAX_DEPTH) return
        visited[0]++

        val text = node.text?.toString()?.trim()?.take(MAX_TEXT_SNIPPET) ?: ""
        val hint = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            node.hintText?.toString()?.trim()?.take(MAX_TEXT_SNIPPET) ?: ""
        } else {
            ""
        }
        val desc = node.contentDescription?.toString()?.trim()?.take(MAX_TEXT_SNIPPET) ?: ""
        val resId = node.viewIdResourceName ?: ""
        val rect = Rect()
        node.getBoundsInScreen(rect)
        val hasBounds = rect.width() > 2 && rect.height() > 2
        val effectiveText = if (text.isNotEmpty()) text else hint
        val isClickableOrAncestor = node.isClickable || hasClickableAncestor(node)
        val isActionable = isClickableOrAncestor || node.isEditable
        val meaningful = node.isVisibleToUser && hasBounds && (
            isActionable ||
            effectiveText.isNotEmpty() ||
            desc.isNotEmpty()
        )

        // Reserve final quarter of budget strictly for clickable/editable targets so passive chips cannot crowd out cards/buttons
        val canIncludePassiveText = outArr.length() < (MAX_INTERACTIVE_ELEMENTS - 20)
        if (meaningful && (isActionable || (canIncludePassiveText && (effectiveText.isNotEmpty() || desc.isNotEmpty())))) {
            outArr.put(JSObject().apply {
                put("nodeId", id)
                put("className", node.className?.toString() ?: "")
                if (effectiveText.isNotEmpty()) put("text", effectiveText)
                if (desc.isNotEmpty()) put("contentDescription", desc)
                if (resId.isNotEmpty()) put("resourceId", resId)
                put("isClickable", isClickableOrAncestor)
                put("isEditable", node.isEditable)
                put("isScrollable", node.isScrollable)
                put("bounds", JSObject().apply {
                    put("left", rect.left)
                    put("top", rect.top)
                    put("right", rect.right)
                    put("bottom", rect.bottom)
                    put("width", rect.width())
                    put("height", rect.height())
                    put("centerX", rect.centerX())
                    put("centerY", rect.centerY())
                })
            })
        }

        val childCount = node.childCount
        for (i in 0 until childCount) {
            if (visited[0] >= MAX_VISIT || outArr.length() >= MAX_INTERACTIVE_ELEMENTS) break
            val child = node.getChild(i) ?: continue
            collectInteractiveElements(child, "${id}_$i", depth + 1, visited, outArr)
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
                @Suppress("DEPRECATION")
                try { child.recycle() } catch (_: Throwable) {}
            }
        }
    }

    private fun hasClickableAncestor(node: AccessibilityNodeInfo): Boolean {
        var cur = node.parent
        var hops = 0
        while (cur != null && hops < 4) {
            if (cur.isClickable) return true
            cur = cur.parent
            hops++
        }
        return false
    }

    private fun serializeNode(
        node: AccessibilityNodeInfo,
        id: String,
        depth: Int,
        counter: IntArray,
        maxNodes: Int = MAX_NODES
    ): JSObject {
        counter[0]++
        val rect = Rect()
        node.getBoundsInScreen(rect)
        val bounds = JSObject().apply {
            put("left", rect.left)
            put("top", rect.top)
            put("right", rect.right)
            put("bottom", rect.bottom)
            put("width", rect.width())
            put("height", rect.height())
        }

        val childrenArr = JSArray()
        if (depth < 12 && counter[0] < maxNodes) {
            val childCount = node.childCount
            for (i in 0 until childCount) {
                if (counter[0] >= maxNodes) break
                val child = node.getChild(i) ?: continue
                try {
                    childrenArr.put(serializeNode(child, "${id}_$i", depth + 1, counter, maxNodes))
                } finally {
                    HierarchyDumper.safeRecycle(child)
                }
            }
        }

        return JSObject().apply {
            put("nodeId", id)
            put("className", node.className?.toString() ?: "")
            put("packageName", node.packageName?.toString() ?: "")
            node.text?.toString()?.let { put("text", it.take(160)) }
            node.contentDescription?.toString()?.let { put("contentDescription", it.take(160)) }
            node.viewIdResourceName?.let { put("resourceId", it) }
            put("isClickable", node.isClickable)
            put("isEditable", node.isEditable)
            put("isScrollable", node.isScrollable)
            put("isVisible", node.isVisibleToUser)
            put("bounds", bounds)
            put("children", childrenArr)
        }
    }

    fun dispatchTapAt(x: Int, y: Int): Boolean {
        if (x < 0 || y < 0) return false
        val path = Path().apply { moveTo(x.toFloat(), y.toFloat()) }
        val stroke = GestureDescription.StrokeDescription(path, 0L, 45L)
        val gesture = GestureDescription.Builder().addStroke(stroke).build()
        val latch = CountDownLatch(1)
        var ok = false
        val mainLooperHandler = Handler(Looper.getMainLooper())
        val dispatched = dispatchGesture(gesture, object : GestureResultCallback() {
            override fun onCompleted(gestureDescription: GestureDescription?) {
                ok = true
                latch.countDown()
            }
            override fun onCancelled(gestureDescription: GestureDescription?) {
                ok = false
                latch.countDown()
            }
        }, mainLooperHandler)
        if (!dispatched) return false
        if (Looper.myLooper() == Looper.getMainLooper()) return true
        try {
            latch.await(500, TimeUnit.MILLISECONDS)
        } catch (_: InterruptedException) {
        }
        return ok
    }

    fun performNodeAction(
        nodeId: String?,
        textMatch: String?,
        resourceId: String?,
        actionType: String,
        actionArg: String?
    ): Pair<Boolean, String> {
        val upper = actionType.uppercase()
        if (upper == "TAP_COORDS") {
            val parts = (actionArg ?: "").split(",")
            val x = parts.getOrNull(0)?.trim()?.toIntOrNull() ?: -1
            val y = parts.getOrNull(1)?.trim()?.toIntOrNull() ?: -1
            val ok = dispatchTapAt(x, y)
            return Pair(ok, if (ok) "Tapped ($x,$y)" else "Tap gesture cancelled at ($x,$y)")
        }

        var root = rootInActiveWindow
            ?: return Pair(false, "No active window root available from AccessibilityService")

        if (upper == "SCROLL_FORWARD" && nodeId.isNullOrEmpty() && textMatch.isNullOrEmpty() && resourceId.isNullOrEmpty()) {
            val scrollable = findScrollableNode(root, 0)
            val ok = (scrollable ?: root).performAction(AccessibilityNodeInfo.ACTION_SCROLL_FORWARD)
            return Pair(ok, if (ok) "Scrolled forward" else "View is not scrollable")
        }
        if (upper == "SCROLL_BACKWARD" && nodeId.isNullOrEmpty() && textMatch.isNullOrEmpty() && resourceId.isNullOrEmpty()) {
            val scrollable = findScrollableNode(root, 0)
            val ok = (scrollable ?: root).performAction(AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD)
            return Pair(ok, if (ok) "Scrolled backward" else "View is not scrollable")
        }

        var matched = findBestNode(root, nodeId, textMatch, resourceId)

        // Auto-scroll below the fold if target wasn't found via textMatch/resourceId (or if nodeId drifted)
        if (
            matched == null &&
            upper !in setOf("SCROLL_FORWARD", "SCROLL_BACKWARD") &&
            (!textMatch.isNullOrEmpty() || !resourceId.isNullOrEmpty())
        ) {
            for (attempt in 0 until 2) {
                val scrollable = findScrollableNode(root, 0) ?: break
                if (!scrollable.performAction(AccessibilityNodeInfo.ACTION_SCROLL_FORWARD)) break
                try {
                    Thread.sleep(220)
                } catch (_: InterruptedException) {
                    break
                }
                root = rootInActiveWindow ?: break
                matched = findBestNode(root, null, textMatch, resourceId)
                if (matched != null) break
            }
        }

        if (matched == null) {
            if (upper == "SET_TEXT") {
                val focused = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)
                if (focused != null) matched = focused
            }
            if (matched == null) {
                return Pair(false, "No matching UI element found")
            }
        }

        return when (upper) {
            "CLICK" -> {
                var target: AccessibilityNodeInfo? = matched
                while (target != null && !target.isClickable) {
                    target = target.parent
                }
                val clickNode = target ?: matched
                var ok = clickNode.performAction(AccessibilityNodeInfo.ACTION_CLICK)
                if (!ok) {
                    val rect = Rect()
                    matched.getBoundsInScreen(rect)
                    if (rect.width() <= 2 || rect.height() <= 2) {
                        clickNode.getBoundsInScreen(rect)
                    }
                    if (rect.width() > 2 && rect.height() > 2) {
                        ok = dispatchTapAt(rect.centerX(), rect.centerY())
                        if (ok) return Pair(true, "Tapped element via gesture at (${rect.centerX()},${rect.centerY()})")
                    }
                }
                Pair(ok, if (ok) "Clicked element" else "Click action rejected by target view")
            }

            "SET_TEXT" -> {
                val expected = actionArg ?: ""
                val inputTarget = findEditableTarget(matched, root) ?: matched
                inputTarget.performAction(AccessibilityNodeInfo.ACTION_CLICK)
                inputTarget.performAction(AccessibilityNodeInfo.ACTION_FOCUS)
                val args = Bundle().apply {
                    putCharSequence(
                        AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE,
                        expected
                    )
                }
                val ok = inputTarget.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
                if (!ok) {
                    return Pair(false, "Target view did not accept text input")
                }
                inputTarget.refresh()
                val readBack = inputTarget.text?.toString() ?: ""
                val verified = if (expected.isEmpty()) {
                    true
                } else if (inputTarget.isPassword) {
                    readBack.length == expected.length
                } else {
                    readBack == expected || readBack.contains(expected)
                }
                if (verified && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    inputTarget.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.id)
                }
                Pair(
                    verified,
                    if (verified) "Verified text & submitted" else "Text input rejected on read-back (observed length ${readBack.length})"
                )
            }

            "SCROLL_FORWARD" -> {
                var target: AccessibilityNodeInfo? = matched
                while (target != null && !target.isScrollable) {
                    target = target.parent
                }
                val ok = (target ?: findScrollableNode(root, 0) ?: root).performAction(AccessibilityNodeInfo.ACTION_SCROLL_FORWARD)
                Pair(ok, if (ok) "Scrolled forward" else "View is not scrollable")
            }

            "SCROLL_BACKWARD" -> {
                var target: AccessibilityNodeInfo? = matched
                while (target != null && !target.isScrollable) {
                    target = target.parent
                }
                val ok = (target ?: findScrollableNode(root, 0) ?: root).performAction(AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD)
                Pair(ok, if (ok) "Scrolled backward" else "View is not scrollable")
            }

            else -> Pair(false, "Unsupported accessibility action: $actionType")
        }
    }

    private fun findBestNode(
        root: AccessibilityNodeInfo,
        targetId: String?,
        textMatch: String?,
        resourceId: String?
    ): AccessibilityNodeInfo? {
        var bestNode: AccessibilityNodeInfo? = null
        var bestScore = Int.MIN_VALUE
        val needle = textMatch?.trim()?.lowercase() ?: ""
        val visited = intArrayOf(0)

        fun scan(node: AccessibilityNodeInfo, currentId: String, depth: Int) {
            if (visited[0] >= MAX_VISIT || depth > MAX_DEPTH) return
            visited[0]++

            var score = 0
            val t = node.text?.toString()?.trim()?.lowercase() ?: ""
            val h = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                node.hintText?.toString()?.trim()?.lowercase() ?: ""
            } else {
                ""
            }
            val cd = node.contentDescription?.toString()?.trim()?.lowercase() ?: ""
            val combinedText = "$t $h $cd"

            if (!targetId.isNullOrEmpty() && currentId == targetId) {
                // Only trust nodeId at top priority if textMatch also agrees (prevents stale RecyclerView misclicks)
                if (needle.isEmpty()) {
                    score = 10000
                } else {
                    val tokens = needle.split(Regex("\\s+")).filter { it.length >= 2 }
                    val confirmsText = combinedText.contains(needle) ||
                        (tokens.isNotEmpty() && tokens.any { tok -> combinedText.contains(tok) })
                    if (confirmsText) {
                        score = 10000
                    }
                }
            }
            if (score == 0 && !resourceId.isNullOrEmpty() && node.viewIdResourceName == resourceId) {
                score = 8000
            } else if (score == 0 && needle.isNotEmpty()) {
                if (t == needle || h == needle || cd == needle) {
                    score = 5000
                } else if (t.contains(needle) || h.contains(needle) || cd.contains(needle)) {
                    score = 2000
                } else {
                    val tokens = needle.split(Regex("\\s+")).filter { it.length >= 2 }
                    if (tokens.isNotEmpty() && tokens.all { tok -> combinedText.contains(tok) }) {
                        score = 1500
                    }
                }
            }

            if (score > 0) {
                if (!node.isVisibleToUser) {
                    score = 0
                } else {
                    if ((combinedText.contains("sponsored") || combinedText.contains("ad ")) &&
                        !needle.contains("sponsored") && !needle.contains("ad")
                    ) {
                        score -= 4000
                    }
                    val r = Rect()
                    node.getBoundsInScreen(r)
                    if (r.width() <= 2 || r.height() <= 2) {
                        score = 0
                    } else {
                        score += 250
                        if (node.isClickable || hasClickableAncestor(node)) score += 200
                        if (node.isEditable) score += 150
                    }
                }
                if (score > bestScore && score > 0) {
                    bestScore = score
                    bestNode = node
                }
            }

            for (i in 0 until node.childCount) {
                if (visited[0] >= MAX_VISIT) break
                val child = node.getChild(i) ?: continue
                scan(child, "${currentId}_$i", depth + 1)
            }
        }

        scan(root, "n0", 0)
        return bestNode
    }

    private fun findEditableTarget(
        node: AccessibilityNodeInfo?,
        root: AccessibilityNodeInfo?,
        depth: Int = 0
    ): AccessibilityNodeInfo? {
        if (node != null) {
            if (node.isEditable && node.isVisibleToUser) return node
            if (depth < 8) {
                for (i in 0 until node.childCount) {
                    val found = findEditableTarget(node.getChild(i), null, depth + 1)
                    if (found != null) return found
                }
            }
        }
        return root?.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)
    }

    private fun findScrollableNode(node: AccessibilityNodeInfo, depth: Int): AccessibilityNodeInfo? {
        if (node.isScrollable) return node
        if (depth >= MAX_DEPTH) return null
        for (i in 0 until node.childCount) {
            val child = node.getChild(i) ?: continue
            val found = findScrollableNode(child, depth + 1)
            if (found != null) return found
        }
        return null
    }

    fun currentPackageName(): String? {
        return try {
            rootInActiveWindow?.packageName?.toString() ?: trackedPackageName.ifEmpty { null }
        } catch (_: Exception) {
            trackedPackageName.ifEmpty { null }
        }
    }

    fun performGlobalNavigation(action: String): Boolean {
        val code = when (action.uppercase()) {
            "BACK" -> GLOBAL_ACTION_BACK
            "HOME" -> GLOBAL_ACTION_HOME
            "RECENTS" -> GLOBAL_ACTION_RECENTS
            "NOTIFICATIONS" -> GLOBAL_ACTION_NOTIFICATIONS
            else -> return false
        }
        return performGlobalAction(code)
    }

    // --- Artemis Native Accessibility Helper Execution Layer ---

    fun artemisCaptureSnapshot(includeScreenshot: Boolean, wantXml: Boolean): JSONObject {
        val opts = HierarchyDumper.DumpOptions.forDump().apply {
            this.wantElements = true
            this.wantXml = wantXml
            this.wantTree = false
        }
        val raw = if (includeScreenshot) {
            HierarchyDumper.dumpAtomicSnapshot(this, opts)
        } else {
            HierarchyDumper.dump(this, opts)
        }

        val imgW = raw.optInt("width", 1080).coerceAtLeast(1)
        val imgH = raw.optInt("height", 2400).coerceAtLeast(1)
        val dispW = raw.optInt("display_width", imgW).coerceAtLeast(1)
        val dispH = raw.optInt("display_height", imgH).coerceAtLeast(1)
        lastArtemisWidth = imgW
        lastArtemisHeight = imgH
        lastArtemisDisplayWidth = dispW
        lastArtemisDisplayHeight = dispH

        val elements = raw.optJSONArray("elements") ?: JSONArray()
        val cached = ArrayList<ArtemisElementBounds>(elements.length())
        for (i in 0 until elements.length()) {
            val elem = elements.optJSONObject(i) ?: continue
            val pb = elem.optJSONObject("parsed_bounds")
            val left = pb?.optInt("left", 0) ?: 0
            val top = pb?.optInt("top", 0) ?: 0
            val right = pb?.optInt("right", 0) ?: 0
            val bottom = pb?.optInt("bottom", 0) ?: 0
            val cx = (left + right) / 2
            val cy = (top + bottom) / 2

            val normW = maxOf(dispW, imgW)
            val normH = maxOf(dispH, imgH)
            val nLeft = ((left.toDouble() * 1000.0) / normW.toDouble()).roundToInt().coerceIn(0, 1000)
            val nTop = ((top.toDouble() * 1000.0) / normH.toDouble()).roundToInt().coerceIn(0, 1000)
            val nRight = ((right.toDouble() * 1000.0) / normW.toDouble()).roundToInt().coerceIn(0, 1000)
            val nBottom = ((bottom.toDouble() * 1000.0) / normH.toDouble()).roundToInt().coerceIn(0, 1000)

            elem.put("index", i)
            elem.put("centerX", cx)
            elem.put("centerY", cy)
            elem.put("normBounds", JSONArray().apply {
                put(nLeft)
                put(nTop)
                put(nRight)
                put(nBottom)
            })
            cached.add(
                ArtemisElementBounds(
                    index = i,
                    left = left,
                    top = top,
                    right = right,
                    bottom = bottom,
                    centerX = cx,
                    centerY = cy,
                    text = elem.optString("text", ""),
                    contentDesc = elem.optString("content-desc", ""),
                    resourceId = elem.optString("resource-id", "")
                )
            )
        }
        lastArtemisElements = cached
        if (raw.optString("package", "").isEmpty()) {
            raw.put("package", getCurrentPackageName())
        }
        if (raw.optString("activity", "").isEmpty()) {
            raw.put("activity", getCurrentActivityName())
        }
        return raw
    }

    fun artemisTapCoords(xPx: Float, yPx: Float): Boolean {
        if (xPx < 0f || yPx < 0f) return false
        return GestureController.tap(this, xPx, yPx, 2500L)
    }

    fun artemisLongPress(xPx: Float, yPx: Float, durationMs: Long): Boolean {
        if (xPx < 0f || yPx < 0f) return false
        return GestureController.longPress(this, xPx, yPx, durationMs, 2500L)
    }

    fun artemisSwipe(x1: Float, y1: Float, x2: Float, y2: Float, durationMs: Long): Boolean {
        return GestureController.swipe(this, x1, y1, x2, y2, durationMs, 2500L)
    }

    fun artemisTypeText(text: String, append: Boolean, submitEnter: Boolean): Boolean {
        var ok = GestureController.setText(this, text, append)
        if (!ok) {
            val focusNode = HierarchyDumper.findInputNode(this)
            if (focusNode != null) {
                try {
                    focusNode.performAction(AccessibilityNodeInfo.ACTION_CLICK)
                    focusNode.performAction(AccessibilityNodeInfo.ACTION_FOCUS)
                } catch (_: Throwable) {
                } finally {
                    HierarchyDumper.safeRecycle(focusNode)
                }
                ok = GestureController.setText(this, text, append)
            }
        }
        if (ok && submitEnter && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val inputNode = HierarchyDumper.findInputNode(this)
            if (inputNode != null) {
                try {
                    val supportsImeEnter = inputNode.actionList.any {
                        it.id == AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.id
                    }
                    if (supportsImeEnter) {
                        inputNode.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.id)
                    }
                } catch (_: Throwable) {
                } finally {
                    HierarchyDumper.safeRecycle(inputNode)
                }
            }
        }
        return ok
    }

    fun artemisGlobalAction(name: String): Boolean {
        return GestureController.performGlobalAction(this, name)
    }

    fun artemisClickNodeAt(xPx: Int, yPx: Int, longPress: Boolean = false): Boolean {
        val root = rootInActiveWindow ?: return false
        var bestNode: AccessibilityNodeInfo? = null
        var bestArea = Long.MAX_VALUE

        fun walk(node: AccessibilityNodeInfo, depth: Int) {
            if (depth > 36) return
            val rect = Rect()
            node.getBoundsInScreen(rect)
            val containsPoint = !rect.isEmpty && rect.contains(xPx, yPx)
            if (node.isVisibleToUser && containsPoint) {
                val actionable = if (longPress) node.isLongClickable else node.isClickable
                if (actionable) {
                    val area = rect.width().toLong() * rect.height().toLong()
                    if (area <= bestArea) {
                        if (bestNode != null && bestNode !== root) {
                            HierarchyDumper.safeRecycle(bestNode)
                        }
                        bestNode = node
                        bestArea = area
                    }
                }
            }
            val childCount = node.childCount
            for (i in 0 until childCount) {
                val child = node.getChild(i) ?: continue
                walk(child, depth + 1)
                if (child !== bestNode) {
                    HierarchyDumper.safeRecycle(child)
                }
            }
        }

        try {
            walk(root, 0)
            val target = bestNode ?: return false
            val action = if (longPress) {
                AccessibilityNodeInfo.ACTION_LONG_CLICK
            } else {
                AccessibilityNodeInfo.ACTION_CLICK
            }
            return target.performAction(action)
        } catch (_: Throwable) {
            return false
        } finally {
            if (bestNode != null && bestNode !== root) {
                HierarchyDumper.safeRecycle(bestNode)
            }
            HierarchyDumper.safeRecycle(root)
        }
    }
}
