package io.github.goofery2735.applemusicremote

import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.graphics.Color
import android.media.AudioManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.util.Log
import android.view.KeyEvent
import android.view.View
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.view.WindowManager
import android.window.OnBackInvokedCallback
import android.window.OnBackInvokedDispatcher
import android.webkit.ConsoleMessage
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import org.json.JSONArray
import org.json.JSONObject
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetSocketAddress
import java.net.SocketTimeoutException

class MainActivity : Activity() {

    private lateinit var web: WebView
    private var lastKeyboard = -1f
    private var backCallback: OnBackInvokedCallback? = null

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.statusBarColor = Color.BLACK
        window.navigationBarColor = Color.BLACK

        web = WebView(this)
        web.setBackgroundColor(Color.BLACK)
        web.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false)
        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            // file:///android_asset still loads with this off; it only blocks
            // the page from reading other files on the phone.
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
            mediaPlaybackRequiresUserGesture = false
            cacheMode = WebSettings.LOAD_DEFAULT
        }
        if (isDebuggable()) {
            WebView.setWebContentsDebuggingEnabled(true)
            Log.d("AMR", "web contents debugging enabled")
        }
        web.addJavascriptInterface(Bridge(), "Android")
        web.setOnLongClickListener {
            web.hitTestResult.type != WebView.HitTestResult.EDIT_TEXT_TYPE
        }
        web.webChromeClient = object : WebChromeClient() {
            override fun onConsoleMessage(message: ConsoleMessage): Boolean {
                Log.d(
                    "AMR",
                    "console ${message.messageLevel()} ${message.sourceId()}:${message.lineNumber()} ${message.message()}"
                )
                return true
            }
        }
        web.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                val url = request?.url ?: return false
                // The Android bridge hands out the pairing token, so only the
                // bundled page may ever run inside this WebView. Web links open
                // in the real browser instead.
                if (url.scheme == "file") return false
                return try {
                    startActivity(Intent(Intent.ACTION_VIEW, url))
                    true
                } catch (e: Exception) {
                    Log.w("AMR", "could not open external link", e)
                    true
                }
            }

            override fun onRenderProcessGone(view: WebView?, detail: android.webkit.RenderProcessGoneDetail?): Boolean {
                Log.w(
                    "AMR",
                    "renderer gone (crashed=${detail?.didCrash()}, priority=${detail?.rendererPriorityAtExit()}), recreating activity"
                )
                recreate()
                return true
            }
        }
        // Android hands the same link over again when it rebuilds the app or it is reopened from
        // the recent apps list; only a link that was opened just now is a new pairing.
        val reopened = (intent?.flags ?: 0) and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0
        if (savedInstanceState == null && !reopened) handlePairIntent(intent)
        web.loadUrl("file:///android_asset/index.html")
        web.fitsSystemWindows = false
        web.setPadding(0, 0, 0, 0)
        // vivo's resource manager runs apps at 60 frames a second unless one of their
        // drawing surfaces asks for more (that is how games get 120). A 1 px surface that
        // asks for 120 lifts the whole window, and with it the web page, to 120.
        val root = android.widget.FrameLayout(this)
        root.addView(web, android.widget.FrameLayout.LayoutParams(-1, -1))
        val booster = android.view.SurfaceView(this)
        booster.setZOrderOnTop(false)
        booster.holder.addCallback(object : android.view.SurfaceHolder.Callback {
            override fun surfaceCreated(holder: android.view.SurfaceHolder) { askForHighRate(holder) }
            override fun surfaceChanged(holder: android.view.SurfaceHolder, format: Int, width: Int, height: Int) { askForHighRate(holder) }
            override fun surfaceDestroyed(holder: android.view.SurfaceHolder) {}
        })
        root.addView(booster, android.widget.FrameLayout.LayoutParams(1, 1))
        setContentView(root)
        // Full-screen (decor not fitting system windows) means Android never shrinks the page
        // for the keyboard, so the page could not lift its tab bar. Tell it the height instead.
        if (Build.VERSION.SDK_INT >= 30) {
            root.setOnApplyWindowInsetsListener { _, insets ->
                val ime = insets.getInsets(WindowInsets.Type.ime()).bottom / resources.displayMetrics.density
                if (ime != lastKeyboard) {
                    lastKeyboard = ime
                    web.evaluateJavascript("window.__amrKeyboard && window.__amrKeyboard($ime)", null)
                }
                insets
            }
        }
        if (Build.VERSION.SDK_INT >= 33) {
            val callback = OnBackInvokedCallback { handleBack() }
            backCallback = callback
            onBackInvokedDispatcher.registerOnBackInvokedCallback(
                OnBackInvokedDispatcher.PRIORITY_DEFAULT,
                callback
            )
        }
        enterImmersive()
        requestHighRefreshRate()
        if (Build.VERSION.SDK_INT >= 35) {
            // An explicit rate: some phones map the HIGH category to only 90 Hz.
            web.setRequestedFrameRate(120f)
            window.setFrameRatePowerSavingsBalanced(false)
        }
    }

    override fun onNewIntent(intent: Intent?) {
        super.onNewIntent(intent)
        if (intent != null) {
            setIntent(intent)
            handlePairIntent(intent)
        }
    }

    private fun isDebuggable(): Boolean =
        (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0

    private fun handlePairIntent(intent: Intent?) {
        if (intent?.action != Intent.ACTION_VIEW) return
        val data = intent.data ?: return
        if (data.scheme != "amr") return

        val host = data.getQueryParameter("host")?.trim().orEmpty()
        val token = data.getQueryParameter("token")?.trim().orEmpty()
        // New QR codes carry a one-time pairing code instead of the permanent key;
        // the page trades it for the key and then calls setTarget.
        val code = data.getQueryParameter("code")?.trim().orEmpty().takeIf { Regex("^[0-9]{6}$").matches(it) }.orEmpty()
        if (host.isEmpty() && token.isEmpty() && code.isEmpty()) {
            Log.w("AMR", "pair intent had no host/token: $data")
            return
        }

        // Any web page or app can fire an amr:// link, so never save it unasked.
        AlertDialog.Builder(this)
            .setTitle("Pair with this PC?")
            .setMessage("Connect the remote to ${host.ifEmpty { "(current address)" }} ?")
            .setPositiveButton("Pair") { _, _ ->
                val prefs = getSharedPreferences(PREFS, MODE_PRIVATE)
                val savedHost = prefs.getString("host", null)?.trim().orEmpty()
                prefs
                    .edit()
                    .apply {
                        if (host.isNotEmpty()) putString("host", host)
                        // The saved key belongs to the saved PC. A link that only names a new
                        // address must not send that key there: it has to pair with a code.
                        if (host.isNotEmpty() && host != savedHost && token.isEmpty()) remove("token")
                        if (token.isNotEmpty()) putString("token", token)
                        if (code.isNotEmpty()) putString("code", code) else remove("code")
                    }
                    .apply()
                Log.i("AMR", "pair intent stored host=$host token=${if (token.isEmpty()) "(none)" else "***"}")
                if (::web.isInitialized && web.url != null) {
                    web.reload()
                }
            }
            .setNegativeButton("Cancel", null)
            .show()
    }

    private fun askForHighRate(holder: android.view.SurfaceHolder) {
        if (Build.VERSION.SDK_INT < 31) return
        try {
            val rate = windowManager.defaultDisplay.supportedModes.maxOf { it.refreshRate }
            holder.surface.setFrameRate(
                rate,
                // Measured on the vivo V2514: DEFAULT lifts the window from 60 to 90;
                // FIXED_SOURCE left it at 60.
                android.view.Surface.FRAME_RATE_COMPATIBILITY_DEFAULT,
                android.view.Surface.CHANGE_FRAME_RATE_ALWAYS
            )
            Log.i("AMR", "booster surface asked for $rate fps")
        } catch (e: Exception) {
            Log.w("AMR", "booster surface rate failed", e)
        }
    }

    private fun requestHighRefreshRate() {
        try {
            val display = windowManager.defaultDisplay
            val current = display.mode
            val modes = display.supportedModes
            val target = modes
                .filter { it.physicalWidth == current.physicalWidth && it.physicalHeight == current.physicalHeight }
                .maxByOrNull { it.refreshRate }
                ?: modes.maxByOrNull { it.refreshRate }
                ?: return
            window.attributes = window.attributes.apply {
                preferredDisplayModeId = target.modeId
                preferredRefreshRate = target.refreshRate
            }
            Log.i(
                "AMR",
                "display ${current.modeId}@${current.refreshRate} -> ${target.modeId}@${target.refreshRate}"
            )
        } catch (e: Exception) {
            Log.w("AMR", "refresh failed", e)
        }
    }

    private fun enterImmersive() {
        window.addFlags(WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS)
        window.decorView.fitsSystemWindows = false
        if (Build.VERSION.SDK_INT >= 28) {
            window.attributes = window.attributes.apply {
                layoutInDisplayCutoutMode =
                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
            }
        }
        if (Build.VERSION.SDK_INT >= 30) {
            window.setDecorFitsSystemWindows(false)
            window.insetsController?.let { controller ->
                controller.hide(WindowInsets.Type.systemBars())
                controller.systemBarsBehavior =
                    WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            }
        } else {
            @Suppress("DEPRECATION")
            window.decorView.systemUiVisibility = (
                View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                    or View.SYSTEM_UI_FLAG_FULLSCREEN
                    or View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                    or View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                    or View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                    or View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                )
            @Suppress("DEPRECATION")
            window.statusBarColor = Color.TRANSPARENT
            @Suppress("DEPRECATION")
            window.navigationBarColor = Color.TRANSPARENT
        }
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) enterImmersive()
    }

    private var lastVolumeStepAt = 0L

    // The volume buttons change the PC's volume while the remote is open and
    // connected. Not connected, they fall back to the phone's own volume.
    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        val direction = when (event.keyCode) {
            KeyEvent.KEYCODE_VOLUME_UP -> 1
            KeyEvent.KEYCODE_VOLUME_DOWN -> -1
            else -> return super.dispatchKeyEvent(event)
        }
        if (!::web.isInitialized) return super.dispatchKeyEvent(event)
        // Swallow the release too, or the phone would also show its volume panel.
        if (event.action != KeyEvent.ACTION_DOWN) return true
        // Holding a button repeats every ~50 ms; that would race from 0 to 100.
        val now = SystemClock.uptimeMillis()
        if (event.repeatCount > 0 && now - lastVolumeStepAt < VOLUME_REPEAT_MS) return true
        lastVolumeStepAt = now
        val js = "window.__amrVolumeStep ? window.__amrVolumeStep(${direction * VOLUME_STEP}) : false"
        web.evaluateJavascript(js) { result ->
            if (result?.trim()?.trim('"') != "true") {
                val audio = getSystemService(AUDIO_SERVICE) as? AudioManager ?: return@evaluateJavascript
                audio.adjustSuggestedStreamVolume(
                    if (direction > 0) AudioManager.ADJUST_RAISE else AudioManager.ADJUST_LOWER,
                    AudioManager.USE_DEFAULT_STREAM_TYPE,
                    AudioManager.FLAG_SHOW_UI
                )
            }
        }
        return true
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        handleBack()
    }

    private fun handleBack() {
        if (!::web.isInitialized) {
            finish()
            return
        }
        web.evaluateJavascript("window.__amrBack ? window.__amrBack() : false") { result ->
            val handled = result?.trim()?.trim('"') == "true"
            if (!handled) {
                if (web.canGoBack()) web.goBack() else finish()
            }
        }
    }

    override fun onDestroy() {
        if (Build.VERSION.SDK_INT >= 33) {
            backCallback?.let { onBackInvokedDispatcher.unregisterOnBackInvokedCallback(it) }
        }
        backCallback = null
        web.destroy()
        super.onDestroy()
    }

    // Crisp system haptics (the phone's own tuned click and tick) where the motor supports them,
    // timed buzzes on older phones. "click" = bite point / skip, "tick" = edge or backing off.
    private fun hapticEffect(vibrator: Vibrator, kind: String, extra: Float = 0f): VibrationEffect {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {

            // One hit per moment, each kind with its own texture so they can be told apart blind
            // (user tried click + rumble tails and chose plain single clicks, 2026-12-04):
            // tap = tiny crisp tick, press = firmer click (play/pause), toggle = click then a
            // faint echo, snap = full sharp click (a swipe's bite point), unsnap = dull low tick
            // (backed off), reveal = soft low bump (row button fully out), edge = deep thud
            // (slider hits an end), confirm = rise into a click (lyrics resync).
            val steps: List<Triple<Int, Float, Int>> = when (kind) {
                "tap" -> listOf(Triple(VibrationEffect.Composition.PRIMITIVE_TICK, 0.5f, 0))
                "press" -> listOf(Triple(VibrationEffect.Composition.PRIMITIVE_CLICK, 0.6f, 0))
                "toggle" -> listOf(Triple(VibrationEffect.Composition.PRIMITIVE_CLICK, 0.5f, 0), Triple(VibrationEffect.Composition.PRIMITIVE_TICK, 0.35f, 55))
                "snap", "click", "heavy" -> listOf(Triple(VibrationEffect.Composition.PRIMITIVE_CLICK, 1f, 0))
                "unsnap", "tick" -> listOf(Triple(VibrationEffect.Composition.PRIMITIVE_LOW_TICK, 0.7f, 0))
                "reveal" -> listOf(Triple(VibrationEffect.Composition.PRIMITIVE_LOW_TICK, 1f, 0))
                // Normal hit = thud 0.6. A faster slam (extra > 0) deepens the thud and, past
                // a quarter, lands a hard click on top so it reads as a knock.
                "edge" -> buildList {
                    add(Triple(VibrationEffect.Composition.PRIMITIVE_THUD, 0.6f + 0.4f * extra, 0))
                    if (extra > 0.25f) add(Triple(VibrationEffect.Composition.PRIMITIVE_CLICK, 0.3f + 0.7f * extra, 0))
                }
                "confirm", "medium" -> listOf(Triple(VibrationEffect.Composition.PRIMITIVE_QUICK_RISE, 0.4f, 0), Triple(VibrationEffect.Composition.PRIMITIVE_CLICK, 0.9f, 0))
                else -> listOf(Triple(VibrationEffect.Composition.PRIMITIVE_TICK, 0.5f, 0))
            }
            if (vibrator.areAllPrimitivesSupported(*steps.map { it.first }.toIntArray())) {
                val comp = VibrationEffect.startComposition()
                for ((primitive, scale, delay) in steps) comp.addPrimitive(primitive, scale, delay)
                return comp.compose()
            }
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            return VibrationEffect.createPredefined(when (kind) {
                "heavy", "edge" -> VibrationEffect.EFFECT_HEAVY_CLICK
                "snap", "click", "press", "confirm", "medium" -> VibrationEffect.EFFECT_CLICK
                "toggle" -> VibrationEffect.EFFECT_DOUBLE_CLICK
                else -> VibrationEffect.EFFECT_TICK
            })
        }
        return when (kind) {
            "heavy", "edge" -> VibrationEffect.createOneShot(24L, 190)
            "snap", "click", "press", "confirm", "medium" -> VibrationEffect.createOneShot(14L, 120)
            else -> VibrationEffect.createOneShot(7L, 65)
        }
    }

    // vivo's own built-in effects (what its home screen and settings play) are an
    // android.os.vibrator.ExtPrebakedSegment inside a VibrationEffect.Composed. Apps can't call
    // those constructors, so this writes the same bytes vivo's own writeToParcel produces and
    // lets the public VibrationEffect.CREATOR rebuild it. Layout read from the phone's framework.
    private var vivoOk = Build.MANUFACTURER.equals("vivo", ignoreCase = true)

    // One part of a composed buzz: an Android primitive (thud, click...) or a vivo built-in effect.
    private sealed class Part {
        class Primitive(val id: Int, val scale: Float) : Part()
        class Vivo(val id: Int, val strength: Int) : Part()
    }

    private fun vivoPrebaked(id: Int, strength: Int) = vivoComposed(listOf(Part.Vivo(id, strength)))

    // Parts play back to back as one buzz. Same bytes the framework's own writeToParcel
    // produces for these segments (layouts read from the phone's framework.jar).
    private fun vivoComposed(parts: List<Part>): VibrationEffect {
        val p = android.os.Parcel.obtain()
        try {
            p.writeInt(1)                     // VibrationEffect token: Composed
            p.writeInt(parts.size)            // segment list size
            for (part in parts) {
                p.writeInt(4)                 // Parcel VAL_PARCELABLE
                val lenAt = p.dataPosition()
                p.writeInt(0)                 // item length, filled in below
                val start = p.dataPosition()
                when (part) {
                    is Part.Primitive -> {
                        p.writeString("android.os.vibrator.PrimitiveSegment")
                        p.writeInt(2)         // segment token: Primitive
                        p.writeInt(part.id)
                        p.writeFloat(part.scale)
                        p.writeInt(0)         // delay ms
                        p.writeInt(0)         // delay type: pause
                    }
                    is Part.Vivo -> {
                        p.writeString("android.os.vibrator.ExtPrebakedSegment")
                        p.writeInt(10)        // segment token: ExtPrebaked
                        p.writeInt(part.id)
                        p.writeByte(0)        // fallback: no
                        p.writeInt(part.strength) // 0 light, 1 medium, 2 strong
                        p.writeByte(0)        // fixed strength: no
                        p.writeByte(0)        // follow sound: no
                        p.writeLong(-1L)      // start time
                    }
                }
                val end = p.dataPosition()
                p.setDataPosition(lenAt); p.writeInt(end - start); p.setDataPosition(end)
            }
            p.writeInt(-1)                    // repeat index: play once
            p.setDataPosition(0)
            return VibrationEffect.CREATOR.createFromParcel(p)
        } finally {
            p.recycle()
        }
    }

    // Bar ends by hit speed (extra 0..1): always vivo's swipe effect 134, light for a normal
    // hit, medium when faster, strong for a real slam (user's choice, 2026-12-04).
    private fun edgeBlend(w: Float): List<Part> = listOf(Part.Vivo(134, when {
        w <= 0.25f -> 0
        w <= 0.7f -> 1
        else -> 2
    }))

    inner class Bridge {
        @JavascriptInterface
        fun haptic(kind: String) = hapticExtra(kind, 0.0)

        @JavascriptInterface
        fun hapticExtra(kind: String, extra: Double) {
            try {
                val vibrator = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    (getSystemService(VIBRATOR_MANAGER_SERVICE) as? VibratorManager)?.defaultVibrator
                } else {
                    @Suppress("DEPRECATION")
                    getSystemService(VIBRATOR_SERVICE) as? Vibrator
                } ?: return
                if (!vibrator.hasVibrator()) return
                // Bite points use vivo's own effect 134 (medium), the one its home screen plays
                // when a swipe up reaches the recent-apps screen (user's pick, 2026-12-04).
                val weight = extra.toFloat().coerceIn(0f, 1f)
                val vivoParts = when (kind) {
                    "snap" -> listOf(Part.Vivo(134, 1))
                    "edge" -> edgeBlend(weight)
                    else -> null
                }
                if (vivoParts != null && vivoOk) {
                    try { vibrator.vibrate(vivoComposed(vivoParts)); return } catch (_: Throwable) { vivoOk = false }
                }
                vibrator.vibrate(hapticEffect(vibrator, kind, weight))
            } catch (_: Exception) {
            }
        }

        @JavascriptInterface
        fun setTarget(host: String, token: String) {
            getSharedPreferences(PREFS, MODE_PRIVATE)
                .edit()
                .putString("host", host)
                .putString("token", token)
                .remove("code")
                .apply()
        }

        @JavascriptInterface
        fun getTarget(): String {
            val prefs = getSharedPreferences(PREFS, MODE_PRIVATE)
            val host = prefs.getString("host", null)?.trim().orEmpty()
            val token = prefs.getString("token", null)?.trim().orEmpty()
            val code = prefs.getString("code", null)?.trim().orEmpty()
            // A pairing code is used once: a failed or expired one must not retry on every launch.
            if (code.isNotEmpty()) prefs.edit().remove("code").apply()
            if (host.isEmpty() && token.isEmpty() && code.isEmpty()) return "{}"
            return JSONObject().apply {
                put("host", host)
                put("token", token)
                if (code.isNotEmpty()) put("code", code)
            }.toString()
        }

        @JavascriptInterface
        fun clearTarget() {
            getSharedPreferences(PREFS, MODE_PRIVATE).edit().clear().apply()
            Log.i("AMR", "target cleared")
        }

        @JavascriptInterface
        fun isWifi(): Boolean {
            val connectivity = getSystemService(ConnectivityManager::class.java) ?: return false
            for (network in connectivity.allNetworks) {
                val capabilities = connectivity.getNetworkCapabilities(network) ?: continue
                // A VPN counts too, so Tailscale keeps working away from home Wi-Fi.
                if (capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
                    capabilities.hasTransport(NetworkCapabilities.TRANSPORT_VPN)
                ) return true
            }
            return false
        }

        @JavascriptInterface
        fun discover() {
            Thread {
                val found = JSONArray()
                try {
                    DatagramSocket(null).use { socket ->
                        socket.reuseAddress = true
                        socket.bind(InetSocketAddress(8788))
                        socket.soTimeout = 900
                        val buffer = ByteArray(1024)
                        val deadline = System.currentTimeMillis() + 3500
                        while (System.currentTimeMillis() < deadline) {
                            try {
                                val packet = DatagramPacket(buffer, buffer.size)
                                socket.receive(packet)
                                val text = String(packet.data, 0, packet.length)
                                Log.i("AMR", "discovery received: $text from ${packet.address}")
                                val parts = text.split("|")
                                // Newer PCs add a fifth part: a signature the page checks
                                // before it follows the PC to a new address.
                                if (parts.size >= 4 && parts[0] == "AMR1") {
                                    var exists = false
                                    for (i in 0 until found.length()) {
                                        if (found.getJSONObject(i).optString("ip") == parts[2]) exists = true
                                    }
                                    if (!exists) {
                                        found.put(JSONObject().apply {
                                            put("name", parts[1])
                                            put("ip", parts[2])
                                            put("port", parts[3].toIntOrNull() ?: 8787)
                                            put("msg", parts.take(4).joinToString("|"))
                                            if (parts.size >= 5) put("sig", parts[4])
                                        })
                                    }
                                }
                            } catch (ignored: SocketTimeoutException) {
                            }
                        }
                    }
                } catch (e: Exception) {
                    Log.w("AMR", "discovery failed", e)
                }

                runOnUiThread {
                    val js = "window.onHostsDiscovered && window.onHostsDiscovered(${JSONObject.quote(found.toString())})"
                    web.evaluateJavascript(js, null)
                }
            }.start()
        }
    }

    companion object {
        private const val PREFS = "amr"
        // Percent of Windows volume per press.
        private const val VOLUME_STEP = 5
        private const val VOLUME_REPEAT_MS = 120L
    }
}
