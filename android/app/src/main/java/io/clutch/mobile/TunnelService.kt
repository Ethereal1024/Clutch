package io.clutch.mobile

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.os.Build
import android.os.FileObserver
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.util.Log
import java.io.File

/**
 * N5 (M3): the foreground service that keeps the Node engine — and with it
 * the SSH tunnel and the loopback bridge — alive when the activity is
 * backgrounded or destroyed. targetSdk 34 freezes/caches background
 * processes aggressively. The declared type is `specialUse` (D6): what this
 * service keeps alive is an agent turn in flight, not a file sync, and
 * dataSync's ~6h-per-24h budget would stop a long turn mid-stream. dataSync
 * remains only for the pre-34 branch in startForegroundCompat below, where
 * specialUse does not exist yet — a platform branch, not a second policy.
 *
 * Responsibilities are deliberately tiny:
 *   1. paint the mandatory notification (channel "tunnel"),
 *   2. boot the engine via NodeEngine.ensureStarted (idempotent — a sticky
 *      restart after the system killed the process re-boots it the same way
 *      MainActivity's first call did),
 *   3. M4/P5-2: hold the CPU awake while — and only while — the engine's own
 *      marker files under HOME say something needs it: `tunnel.state` = "wanted"
 *      while the user has a standing tunnel intent, `run.state` = "busy" while
 *      a turn is actually being driven on this device,
 * and nothing else: every tunnel decision stays in the JS host (docs/android/
 * 02 §3 — the native shell is a stage, not a second brain). The markers are that
 * rule applied to the one thing a service can do and the engine cannot: the
 * engine writes them (android/host/android-host.js — "wanted"/"idle" off the
 * reconnect ladder's own state, "busy"/"idle" off the run loop's busy edges) and
 * this service only ever READS them. A service that guessed "up" from "an engine
 * is running" would pin the CPU for a phone that never connected to anything.
 *
 * Two things the words cannot carry on their own, and this class now takes from the
 * party that has them:
 *
 *   - WHEN. A file is state, so a reader that wants the edge has to sample it, and
 *     this one sampled every 2s: a turn shorter than the grid held nothing at all,
 *     and every real edge gained or lost its lock up to 2s late. The engine's write
 *     is an event the kernel can deliver (FileObserver, on the two names in filesDir
 *     — the same directory, and the same names, the engine writes), so the lock now
 *     follows the write itself.
 *   - WHETHER. A word is true only while the process that wrote it is running, and a
 *     marker has no liveness of its own: a turn killed mid-step left "busy" forever,
 *     and a phone held its CPU awake for a loop that no longer existed until the app
 *     was relaunched. The engine's thread reports its exit (NodeEngine.onExit) — the
 *     process owner, not a timeout — and while it is not running the words decide
 *     nothing.
 */
class TunnelService : Service() {

    private lateinit var power: PowerManager
    private lateinit var marker: File
    private lateinit var runMarker: File
    private var wakeLock: PowerManager.WakeLock? = null
    private val audioKeepAlive = AudioKeepAlive()
    private val handler = Handler(Looper.getMainLooper())

    // Is the engine running? Asked of NodeEngine, which answers from the thread that
    // runs node — not "did we ever start it". Every write happens on the main looper
    // (onStartCommand, or the exit listener posted there), so the field has one owner
    // and needs no lock.
    private var engineAlive = false

    // The watch: "the engine wrote one of these two names", delivered by the kernel
    // when the engine's own write closes. onEvent arrives on the observer's own
    // thread, so the work is handed to the main looper where the rest of the state
    // lives.
    private var markerWatch: FileObserver? = null
    private val onMarkerWrite = object : Runnable {
        override fun run() {
            applyWakeState(wakeReason())
        }
    }

    // …and one slow look a minute, for the day the events never arrive: a channel that
    // has nothing to say and a channel that is broken look identical from here, and
    // the cost of guessing wrong is a phone that never holds the CPU again. It reads
    // the same two words through the same wakeReason, so this is the "nobody answered"
    // exit and not a second classifier — the shape ui/tunnel-ladder.js's hopLandedFor
    // keeps its budget for.
    private val reconcile = object : Runnable {
        override fun run() {
            applyWakeState(wakeReason())
            handler.postDelayed(this, RECONCILE_MS)
        }
    }

    // The two names the engine writes, watched in the one directory it writes them to.
    // CLOSE_WRITE is the write itself (writeFileSync opens, writes, closes); MOVED_TO
    // is the same fact through a rename; DELETE is the word going away, which the
    // engine's own boot does on purpose ("a marker from a previous life is not this
    // one's promise") and which has to release a lock exactly like an "idle" would.
    @Suppress("DEPRECATION") // the File constructor needs API 29; minSdk is 24
    private fun markerWatcher(): FileObserver? = try {
        object : FileObserver(
            filesDir.absolutePath,
            FileObserver.CLOSE_WRITE or FileObserver.MOVED_TO or FileObserver.DELETE
        ) {
            override fun onEvent(event: Int, path: String?) {
                if (path != STATE_MARKER && path != RUN_STATE_MARKER) return
                handler.removeCallbacks(onMarkerWrite)
                handler.post(onMarkerWrite)
            }
        }
    } catch (e: Exception) {
        // a platform that refuses the watch: the reconcile above is then the only
        // channel left, which is exactly why it is still here
        Log.w(TAG, "[wake] cannot watch the markers: ${e.message}")
        null
    }

    override fun onCreate() {
        super.onCreate()
        power = getSystemService(Context.POWER_SERVICE) as PowerManager
        marker = File(filesDir, STATE_MARKER) // filesDir == HOME on the engine side (N2)
        runMarker = File(filesDir, RUN_STATE_MARKER) // same HOME, same rule
        if (Build.VERSION.SDK_INT >= 26) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                getString(R.string.app_name),
                NotificationManager.IMPORTANCE_MIN, // silent presence, no heads-up
            )
            channel.setDescription("SSH tunnel and coding engine status")
            (getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager)
                .createNotificationChannel(channel)
        }
        // the watch starts with the service and lives as long as it does; a
        // platform that refuses it leaves null, and the reconcile below then
        // carries the channel alone
        markerWatch = markerWatcher()
        markerWatch?.startWatching()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        startForegroundCompat()
        // who answers "is the engine still there": the thread that runs it. The
        // callback is set before the boot below so the first exit cannot slip past
        // it, and it is posted to the main looper because every other write of
        // engineAlive happens there.
        NodeEngine.onExit = { code ->
            Log.w(TAG, "[wake] engine exited (code=$code), so no word it left can still want the CPU")
            handler.post {
                engineAlive = false
                // not a delete and not an "idle": the native side writes neither
                // marker, and the stale word is cleared by the next boot's own
                // unlinkSync (android-host.js start()). All this owes is to stop
                // believing it
                applyWakeState(null)
            }
        }
        // engine next, same seam MainActivity uses; the service may also be
        // entered cold via a sticky restart with no activity in the task
        NodeEngine.ensureStarted(applicationContext)
        // asked, not assumed: ensureStarted is idempotent and may return on an
        // engine that is already running, so the answer comes from the thread
        engineAlive = NodeEngine.isRunning()
        // one reconcile chain, however many times this command arrives (a sticky
        // restart is a second call): removeCallbacks + post is the idempotent form
        handler.removeCallbacks(reconcile)
        handler.post(reconcile)
        // and one look right now: a marker written while no service was up (the
        // engine can outlive a stop) must not wait a minute for the first grid
        handler.removeCallbacks(onMarkerWrite)
        handler.post(onMarkerWrite)
        // START_STICKY: restart when the system reclaims us mid-tunnel
        return START_STICKY
    }

    /**
     * The engine's own answer, written by android-host.js off the reconnect
     * ladder's state: "wanted" = the user has a standing tunnel intent (a connect
     * that succeeded and was not cancelled since), anything else / no file / an
     * unreadable file = nothing is wanted. The word is "wanted" and not "up"
     * because "up" is the hop's own answer (ui/tunnel-ladder.js tunnelStatus().
     * active, and this service's own wakeReason reasons): the marker carries the
     * INTENT to have a tunnel, which is exactly what the ladder's redial needs a
     * phone held awake for, and which says nothing about whether the hop is
     * currently established. The marker can therefore only ever ADD a reason to
     * stay awake — never a reason to dial: nothing here knows how to connect to
     * anything, which keeps the "nothing dials behind the user's back" rule true
     * even with a service in the middle of it.
     */
    private fun wantsTunnel(): Boolean = try {
        marker.isFile && marker.readText().trim() == "wanted"
    } catch (e: Exception) {
        false
    }

    /**
     * The second reason, and a different fact (P5-2): "a turn is being driven on
     * this device, now". Written by the engine's run loop off its own busy edges
     * (ui/run-session.js onBusy → android/host/android-host.js writeRunMarker), so
     * "busy" means a loop is between entry and return — not merely that a turn is
     * OPEN. An open turn waits for the user's next message and nobody is stepping
     * it, which can be hours: holding the CPU for that is a flat battery. Same
     * rule as above otherwise — this can only ADD a reason to stay awake, never a
     * reason to dial. Anything that is not "busy" (no file, an unreadable file, a
     * word this build does not know) reads as idle.
     */
    private fun runBusy(): Boolean = try {
        runMarker.isFile && runMarker.readText().trim() == "busy"
    } catch (e: Exception) {
        false
    }

    /**
     * Which reason holds the CPU, or null for "neither". Returning the reason
     * rather than a boolean keeps the log honest: a bugreport has to be able to
     * tell "awake for the tunnel" from "awake for a turn", because those two
     * want different fixes when a user reports the battery.
     */
    private fun wakeReason(): String? {
        // a word from a process that is gone is a leftover, not a promise. The
        // engine clears both markers at its own boot, so this is not bookkeeping
        // the service could do better — it is the one thing a file cannot say and
        // NodeEngine can
        if (!engineAlive) return null
        val tunnel = wantsTunnel()
        val turn = runBusy()
        return when {
            tunnel && turn -> "a tunnel is wanted and a turn is running"
            tunnel -> "a tunnel is wanted, so the ladder may have to redial with the screen off"
            turn -> "a turn is running on this device, and its loop must not be frozen mid-step"
            else -> null
        }
    }

    private fun applyWakeState(reason: String?) {
        if (reason != null) {
            acquireWakeLocks(reason)
            audioKeepAlive.start(reason)
        } else {
            releaseWakeLocks()
            audioKeepAlive.stop()
        }
    }

    private fun acquireWakeLocks(why: String) {
        if (wakeLock == null) {
            val wl = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, WAKE_TAG)
            // non-reference-counted: this class acquires and releases once per
            // wanted/unwanted edge, so a miscounted reference could only leak
            wl.setReferenceCounted(false)
            wakeLock = wl
        }
        wakeLock?.let { wl ->
            if (!wl.isHeld) {
                // PARTIAL_WAKE_LOCK: the screen may go off, the processor may not —
                // the ladder's timers are the whole point, and a timer parked on a
                // suspended CPU fires whenever the phone next wakes for something
                // else, which is exactly the reported "it reconnects when I open
                // the app" symptom. Held for as long as a marker says it is
                // wanted and released the moment none does (there is no timeout
                // to leak).
                //
                // Doze suspends network access and ignores wake locks, so this lock
                // only holds while the device is not idle — the battery-optimization
                // exemption MainActivity asks for is what lifts that, and it is why
                // the two ship together.
                wl.acquire()
                Log.i(TAG, "[wake] CPU held: $why")
            }
        }
    }

    private fun releaseWakeLocks() {
        val held = wakeLock?.isHeld == true
        wakeLock?.let { if (it.isHeld) it.release() }
        if (held) Log.i(TAG, "[wake] CPU released: neither a tunnel nor a running turn wants it")
    }

    private fun startForegroundCompat() {
        val builder = if (Build.VERSION.SDK_INT >= 26) {
            Notification.Builder(this, CHANNEL_ID)
        } else {
            @Suppress("DEPRECATION") // pre-26 path, minSdk 24
            Notification.Builder(this)
        }
        builder.setContentTitle(getString(R.string.app_name))
            .setContentText(getString(R.string.tunnel_notification_text))
            .setSmallIcon(R.drawable.ic_stat_clutch)
            .setOngoing(true)
        val notification = builder.build()

        if (Build.VERSION.SDK_INT >= 34) {
            // D6: specialUse is the type that matches "a turn is running". The
            // platform reads the subtype property from the manifest; the call
            // states the type so the API-34 FGS permission check passes.
            // mediaPlayback accompanies it because the service holds a
            // continuous, effectively silent non-zero AudioTrack while a tunnel
            // or turn is wanted: platform power managers that pause zero-data
            // audio after screen-off still see a live media stream.
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE or
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
            )
        } else if (Build.VERSION.SDK_INT >= 29) {
            // pre-34 platforms have no specialUse; dataSync is the type the
            // manifest has always declared for them (a platform branch, not a
            // second policy). The 6h budget only exists from 34 on, which is
            // exactly the branch that no longer uses it.
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC or
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
            )
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    override fun onDestroy() {
        // the service going away is the one moment a lock MUST be let go: a wake
        // lock that outlives its holder is a flat battery, and a sticky restart
        // re-asks the marker from scratch anyway
        handler.removeCallbacks(onMarkerWrite)
        handler.removeCallbacks(reconcile)
        markerWatch?.stopWatching()
        markerWatch = null
        // the engine may well outlive the service; a listener aimed at a dead
        // service would only point at a handler nobody drains
        NodeEngine.onExit = null
        audioKeepAlive.stop()
        releaseWakeLocks()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    /**
     * A continuous, effectively silent media stream held only while a marker
     * asks for background life. Platform power managers distinguish real audio
     * from zero/muted "fake" audio: zero PCM or volume 0 gets paused after
     * about a minute of screen-off, while non-zero PCM at non-zero gain keeps
     * the UID on the "active audio" path and stops the process being frozen.
     * The PCM here is low-amplitude and the track gain is 0.001 (-60 dB), so
     * the tone is not audible, and no audio focus is requested, so it does not
     * interrupt other apps' music. It starts and stops with the same
     * tunnel/turn markers as the CPU wake lock — never as a permanent daemon.
     */
    private inner class AudioKeepAlive {
        @Volatile private var running = false
        @Volatile private var track: AudioTrack? = null
        private var thread: Thread? = null

        fun start(why: String) {
            if (running) return
            val attrs = AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                .build()
            val fmt = AudioFormat.Builder()
                .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                .setSampleRate(AUDIO_RATE)
                .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                .build()
            val minBuf = AudioTrack.getMinBufferSize(
                AUDIO_RATE,
                AudioFormat.CHANNEL_OUT_MONO,
                AudioFormat.ENCODING_PCM_16BIT
            )
            val bufBytes = maxOf(minBuf, AUDIO_RATE * 2 / 1000 * AUDIO_CHUNK_MS * 4)
            try {
                val t = AudioTrack.Builder()
                    .setAudioAttributes(attrs)
                    .setAudioFormat(fmt)
                    .setBufferSizeInBytes(bufBytes)
                    .setTransferMode(AudioTrack.MODE_STREAM)
                    .build()
                if (t.state != AudioTrack.STATE_INITIALIZED) {
                    try { t.release() } catch (_: Exception) {}
                    Log.w(TAG, "[wake] audio keepalive track did not initialise")
                    return
                }
                t.setVolume(AUDIO_TRACK_VOLUME)
                t.play()
                track = t
                running = true
                thread = Thread({ loop(t) }, "clutch-audio-keepalive").also { it.start() }
                Log.i(TAG, "[wake] audio keepalive on: $why")
            } catch (e: Exception) {
                stop()
                Log.w(TAG, "[wake] audio keepalive unavailable: ${e.message}")
            }
        }

        fun stop() {
            if (!running && track == null) return
            running = false
            val t = track
            track = null
            try { t?.pause() } catch (_: Exception) {}
            try { t?.flush() } catch (_: Exception) {}
            try { t?.release() } catch (_: Exception) {}
            thread?.interrupt()
            thread = null
            Log.i(TAG, "[wake] audio keepalive off")
        }

        private fun loop(t: AudioTrack) {
            val samples = AUDIO_RATE / 1000 * AUDIO_CHUNK_MS
            val buf = ShortArray(samples)
            val dphase = 2.0 * Math.PI * AUDIO_TONE_HZ / AUDIO_RATE
            var phase = 0.0
            while (running && track === t) {
                for (i in 0 until samples) {
                    buf[i] = (Math.sin(phase) * Short.MAX_VALUE * AUDIO_AMPLITUDE).toInt().toShort()
                    phase += dphase
                    if (phase > 2.0 * Math.PI) phase -= 2.0 * Math.PI
                }
                try {
                    val written = t.write(buf, 0, samples, AudioTrack.WRITE_BLOCKING)
                    if (written < 0) Thread.sleep(100)
                } catch (_: IllegalStateException) {
                    break
                } catch (_: InterruptedException) {
                    break
                }
            }
        }
    }

    private companion object {
        const val TAG = "TunnelService"
        const val CHANNEL_ID = "tunnel"
        const val NOTIFICATION_ID = 1
        // written by the engine (android/host/android-host.js), read here
        const val STATE_MARKER = "tunnel.state"
        // ditto for P5-2: "busy" while the run loop is between entry and return
        const val RUN_STATE_MARKER = "run.state"
        // the tag a bugreport's dumpsys shows as ours
        const val WAKE_TAG = "clutch:tunnel"
        // The exit for a channel that never answered. It is NOT the sample rate any
        // more (the FileObserver above is the edge), only the "no event ever arrived
        // and the locks were then never asked again" floor — the same shape
        // ui/tunnel-ladder.js keeps its hopLandedFor budget in.
        const val RECONCILE_MS = 60_000L
        // Keepalive stream: low-rate mono PCM whose samples are non-zero while
        // its gain is tiny enough to be inaudible (-96 dBFS at peak).
        const val AUDIO_RATE = 16_000
        const val AUDIO_CHUNK_MS = 20
        const val AUDIO_TONE_HZ = 440.0
        const val AUDIO_AMPLITUDE = 0.02
        const val AUDIO_TRACK_VOLUME = 0.001f
    }
}
