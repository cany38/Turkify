package com.cany38.turkify;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.media.AudioDeviceCallback;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.view.KeyEvent;

import androidx.core.content.ContextCompat;

/**
 * Native control plane for the WebView audio player.
 *
 * The WebView still decodes audio, while this service gives Android a real
 * media session, headset controls, lock-screen metadata and a
 * foreground lifetime. Transport commands are sent back to MainActivity as a
 * package-scoped broadcast and then dispatched to the existing React player.
 */
public final class TurkifyPlaybackService extends Service {
    private static final String ACTION_SHOW = "com.cany38.turkify.playback.SHOW";
    private static final String ACTION_UPDATE_PAUSED = "com.cany38.turkify.playback.UPDATE_PAUSED";
    private static final String ACTION_STOP = "com.cany38.turkify.playback.STOP";
    private static final String EXTRA_TITLE = "title";
    private static final String EXTRA_ARTIST = "artist";
    private static final String EXTRA_COVER_PATH = "coverPath";
    static final String EXTRA_LIKED = "liked";
    static final String EXTRA_POSITION_MS = "positionMs";
    private static final String EXTRA_DURATION_MS = "durationMs";
    private static final String EXTRA_PLAYBACK_RATE = "playbackRate";

    private static final String CHANNEL_ID = "turkify_playback";
    private static final int NOTIFICATION_ID = 41;
    /** Notification and lock-screen art is downsampled to at most this size. */
    private static final int MAX_ART_DIMENSION = 512;

    private PowerManager.WakeLock wakeLock;
    private MediaSession mediaSession;
    private boolean playing;
    private boolean liked;
    private String title = "Turkify";
    private String artist = "";
    private String artPath;
    private Bitmap art;
    private long positionMs;
    private long durationMs;
    private float playbackRate = 1f;
    /** Guards transport double-delivery: same play/pause twice within this window is one tap. */
    private static final long TRANSPORT_DEBOUNCE_MS = 400;
    private String lastTransportCommand;
    private long lastTransportAt;
    /** How long after an output connects its PLAY/PAUSE keys are taken literally. */
    private static final long OUTPUT_CONNECT_WINDOW_MS = 3000;
    private long outputConnectedAt = Long.MIN_VALUE / 2;

    private AudioManager audioManager;
    private boolean noisyReceiverRegistered;
    /** Fires when Android moves playback off a headset onto the speaker. */
    private final BroadcastReceiver noisyReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (intent != null && AudioManager.ACTION_AUDIO_BECOMING_NOISY.equals(intent.getAction())) {
                pauseForLostOutput();
            }
        }
    };
    /**
     * Covers what BECOMING_NOISY skips: a headset dropping while another one
     * stays connected, so playback would carry on from the remaining device.
     */
    private final AudioDeviceCallback outputCallback = new AudioDeviceCallback() {
        /** Registration reports every present device as added; that is not a connect. */
        private boolean snapshotSeen;

        @Override
        public void onAudioDevicesAdded(AudioDeviceInfo[] added) {
            if (!snapshotSeen) {
                snapshotSeen = true;
                return;
            }
            if (hasDetachableOutput(added)) outputConnectedAt = SystemClock.uptimeMillis();
        }

        @Override
        public void onAudioDevicesRemoved(AudioDeviceInfo[] removed) {
            if (hasDetachableOutput(removed)) pauseForLostOutput();
        }
    };

    public static void show(Context context, String title, String artist, String coverPath,
            long positionMs, long durationMs, float playbackRate, boolean liked) {
        start(context, ACTION_SHOW, title, artist, coverPath, true,
                positionMs, durationMs, playbackRate, liked);
    }

    /** Keep the paused media session addressable by headset/lock-screen play. */
    public static void pause(Context context, String title, String artist, String coverPath,
            long positionMs, long durationMs, float playbackRate, boolean liked) {
        start(context, ACTION_UPDATE_PAUSED, title, artist, coverPath, false,
                positionMs, durationMs, playbackRate, liked);
    }

    public static void stop(Context context) {
        Context app = context.getApplicationContext();
        app.startService(new Intent(app, TurkifyPlaybackService.class).setAction(ACTION_STOP));
    }

    private static void start(Context context, String action, String title, String artist,
            String coverPath, boolean foreground, long positionMs, long durationMs,
            float playbackRate, boolean liked) {
        Context app = context.getApplicationContext();
        Intent intent = new Intent(app, TurkifyPlaybackService.class).setAction(action);
        if (title != null) intent.putExtra(EXTRA_TITLE, title);
        if (artist != null) intent.putExtra(EXTRA_ARTIST, artist);
        if (coverPath != null) intent.putExtra(EXTRA_COVER_PATH, coverPath);
        intent.putExtra(EXTRA_POSITION_MS, positionMs);
        intent.putExtra(EXTRA_DURATION_MS, durationMs);
        intent.putExtra(EXTRA_PLAYBACK_RATE, playbackRate);
        intent.putExtra(EXTRA_LIKED, liked);
        if (foreground && Build.VERSION.SDK_INT >= 26) app.startForegroundService(intent);
        else app.startService(intent);
    }

    @Override
    public void onCreate() {
        super.onCreate();
        PowerManager power = (PowerManager) getSystemService(Context.POWER_SERVICE);
        wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Turkify:playback");
        wakeLock.setReferenceCounted(false);

        mediaSession = new MediaSession(this, "TurkifyPlayback");
        mediaSession.setFlags(MediaSession.FLAG_HANDLES_MEDIA_BUTTONS
                | MediaSession.FLAG_HANDLES_TRANSPORT_CONTROLS);
        mediaSession.setCallback(new MediaSession.Callback() {
            /**
             * Bluetooth headsets send an explicit PLAY or PAUSE key based on
             * their own idea of the state, which drifts from ours (e.g. while
             * WebView still holds an output stream after pause). A physical
             * tap is always meant as a toggle, so resolve it against the real
             * state instead of trusting the key.
             */
            @Override
            public boolean onMediaButtonEvent(Intent mediaButtonIntent) {
                KeyEvent event = mediaButtonIntent == null
                        ? null
                        : mediaButtonIntent.getParcelableExtra(Intent.EXTRA_KEY_EVENT);
                if (event != null && (event.getKeyCode() == KeyEvent.KEYCODE_MEDIA_PLAY
                        || event.getKeyCode() == KeyEvent.KEYCODE_MEDIA_PAUSE)) {
                    if (event.getAction() == KeyEvent.ACTION_DOWN && event.getRepeatCount() == 0) {
                        String command = TurkifyPlaybackContract.mediaKeyCommand(
                                event.getKeyCode() == KeyEvent.KEYCODE_MEDIA_PLAY,
                                playing,
                                SystemClock.uptimeMillis() - outputConnectedAt < OUTPUT_CONNECT_WINDOW_MS);
                        if (command != null) handleTransportCommand(command);
                    }
                    return true;
                }
                return super.onMediaButtonEvent(mediaButtonIntent);
            }

            @Override public void onPlay() { handleTransportCommand(TurkifyPlaybackContract.COMMAND_PLAY); }
            @Override public void onPause() { handleTransportCommand(TurkifyPlaybackContract.COMMAND_PAUSE); }
            @Override public void onSkipToNext() { handleTransportCommand(TurkifyPlaybackContract.COMMAND_NEXT); }
            @Override public void onSkipToPrevious() { handleTransportCommand(TurkifyPlaybackContract.COMMAND_PREVIOUS); }
            @Override public void onStop() { handleTransportCommand(TurkifyPlaybackContract.COMMAND_PAUSE); }
            @Override public void onSeekTo(long position) {
                positionMs = TurkifyPlaybackContract.clampPlaybackPosition(position, durationMs);
                publishPlaybackState();
                publishNotification();
                sendWebSeek(positionMs);
            }
        });

        audioManager = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
        if (audioManager != null) {
            audioManager.registerAudioDeviceCallback(outputCallback, new Handler(Looper.getMainLooper()));
        }
        ContextCompat.registerReceiver(
                this,
                noisyReceiver,
                new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY),
                ContextCompat.RECEIVER_NOT_EXPORTED);
        noisyReceiverRegistered = true;
    }

    private static boolean hasDetachableOutput(AudioDeviceInfo[] devices) {
        if (devices == null) return false;
        for (AudioDeviceInfo device : devices) {
            if (device != null && device.isSink()
                    && TurkifyPlaybackContract.isDetachableOutput(device.getType())) {
                return true;
            }
        }
        return false;
    }

    /**
     * A headset or speaker went away. Only a playing session pauses; the
     * BECOMING_NOISY broadcast and the device callback both arrive for one
     * unplug, and the second finds playback already paused.
     */
    private void pauseForLostOutput() {
        if (!playing || mediaSession == null) return;
        handleTransportCommand(TurkifyPlaybackContract.COMMAND_PAUSE);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent == null ? ACTION_STOP : intent.getAction();
        String command = TurkifyPlaybackContract.commandForServiceAction(action);
        if (command != null) {
            handleTransportCommand(command);
            return START_NOT_STICKY;
        }
        if (TurkifyPlaybackContract.ACTION_NOTIFICATION_DISMISSED.equals(action)) {
            // Android 14+ may let the user dismiss an ongoing foreground
            // notification. Re-post it without touching MediaSession or the
            // WebView command path, so playback never pauses as a side effect.
            if (TurkifyPlaybackContract.shouldRestoreNotificationAfterDismissal(playing)) {
                publishNotification();
            }
            return START_NOT_STICKY;
        }
        if (ACTION_STOP.equals(action)) {
            shutdownPlayback();
            stopSelf();
            return START_NOT_STICKY;
        }

        if (intent != null) {
            durationMs = Math.max(0L, intent.getLongExtra(EXTRA_DURATION_MS, durationMs));
            liked = intent.getBooleanExtra(EXTRA_LIKED, liked);
            positionMs = TurkifyPlaybackContract.clampPlaybackPosition(
                    intent.getLongExtra(EXTRA_POSITION_MS, positionMs), durationMs);
            float nextRate = intent.getFloatExtra(EXTRA_PLAYBACK_RATE, playbackRate);
            if (Float.isFinite(nextRate) && nextRate > 0f) playbackRate = nextRate;
        }

        String nextTitle = intent == null ? null : intent.getStringExtra(EXTRA_TITLE);
        String nextArtist = intent == null ? null : intent.getStringExtra(EXTRA_ARTIST);
        if (nextTitle != null && !nextTitle.isEmpty()) title = nextTitle;
        artist = nextArtist == null ? "" : nextArtist;
        String nextCover = intent == null ? null : intent.getStringExtra(EXTRA_COVER_PATH);
        if (nextCover == null ? artPath != null : !nextCover.equals(artPath)) {
            releaseArt();
            artPath = nextCover;
            art = decodeArt(artPath);
        }
        playing = ACTION_SHOW.equals(action);
        mediaSession.setActive(true);
        publishMetadata();
        publishPlaybackState();
        if (playing) {
            acquireLock();
        } else {
            releaseLock();
        }
        publishNotification();
        return START_NOT_STICKY;
    }

    private void handleTransportCommand(String rawCommand) {
        String command = TurkifyPlaybackContract.cleanCommand(rawCommand);
        if (command == null) return;
        if ((TurkifyPlaybackContract.COMMAND_PLAY.equals(command)
                || TurkifyPlaybackContract.COMMAND_PAUSE.equals(command))
                && command.equals(lastTransportCommand)
                && SystemClock.uptimeMillis() - lastTransportAt < TRANSPORT_DEBOUNCE_MS) {
            return;
        }
        lastTransportCommand = command;
        lastTransportAt = SystemClock.uptimeMillis();
        if (TurkifyPlaybackContract.COMMAND_PLAY.equals(command)) {
            playing = true;
            acquireLock();
        } else if (TurkifyPlaybackContract.COMMAND_PAUSE.equals(command)) {
            playing = false;
            releaseLock();
        }
        publishPlaybackState();
        publishNotification();
        sendWebCommand(command);
    }

    private void sendWebCommand(String command) {
        Intent intent = new Intent(TurkifyPlaybackContract.BROADCAST_COMMAND)
                .setPackage(getPackageName())
                .putExtra(TurkifyPlaybackContract.EXTRA_COMMAND, command);
        sendBroadcast(intent);
    }

    private void sendWebSeek(long position) {
        Intent intent = new Intent(TurkifyPlaybackContract.BROADCAST_COMMAND)
                .setPackage(getPackageName())
                .putExtra(TurkifyPlaybackContract.EXTRA_COMMAND, TurkifyPlaybackContract.COMMAND_SEEK)
                .putExtra(EXTRA_POSITION_MS, position);
        sendBroadcast(intent);
    }

    private void publishMetadata() {
        MediaMetadata.Builder meta = new MediaMetadata.Builder()
                .putString(MediaMetadata.METADATA_KEY_TITLE, title)
                .putString(MediaMetadata.METADATA_KEY_ARTIST, artist);
        if (durationMs > 0L) {
            meta.putLong(MediaMetadata.METADATA_KEY_DURATION, durationMs);
        }
        if (art != null) {
            meta.putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, art);
            meta.putBitmap(MediaMetadata.METADATA_KEY_ART, art);
        }
        mediaSession.setMetadata(meta.build());
    }

    /** Decodes cover art downsampled for system surfaces; null when unusable. */
    private static Bitmap decodeArt(String path) {
        if (path == null || path.isEmpty()) return null;
        try {
            BitmapFactory.Options bounds = new BitmapFactory.Options();
            bounds.inJustDecodeBounds = true;
            BitmapFactory.decodeFile(path, bounds);
            if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null;
            int sample = 1;
            while (bounds.outWidth / sample > MAX_ART_DIMENSION
                    || bounds.outHeight / sample > MAX_ART_DIMENSION) {
                sample *= 2;
            }
            BitmapFactory.Options options = new BitmapFactory.Options();
            options.inSampleSize = sample;
            return BitmapFactory.decodeFile(path, options);
        } catch (Exception | OutOfMemoryError ignored) {
            return null;
        }
    }

    private void releaseArt() {
        if (art != null) {
            try {
                art.recycle();
            } catch (RuntimeException ignored) {
                // Already recycled; the reference is dropped below either way.
            }
            art = null;
        }
    }

    private void publishPlaybackState() {
        long actions = PlaybackState.ACTION_PLAY
                | PlaybackState.ACTION_PAUSE
                | PlaybackState.ACTION_PLAY_PAUSE
                | PlaybackState.ACTION_SKIP_TO_NEXT
                | PlaybackState.ACTION_SKIP_TO_PREVIOUS
                | PlaybackState.ACTION_SEEK_TO
                | PlaybackState.ACTION_STOP;
        long safePosition = TurkifyPlaybackContract.clampPlaybackPosition(positionMs, durationMs);
        mediaSession.setPlaybackState(new PlaybackState.Builder()
                .setActions(actions)
                .setState(
                        playing ? PlaybackState.STATE_PLAYING : PlaybackState.STATE_PAUSED,
                        safePosition,
                        playing ? playbackRate : 0f,
                        SystemClock.elapsedRealtime())
                .build());
    }

    private void publishNotification() {
        Notification notification = buildNotification();
        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(NOTIFICATION_ID, notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
        } else {
            startForeground(NOTIFICATION_ID, notification);
        }
    }

    private Notification buildNotification() {
        ensureChannel();
        Intent open = new Intent(this, MainActivity.class)
                .setAction(Intent.ACTION_MAIN)
                .addCategory(Intent.CATEGORY_LAUNCHER);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 23) flags |= PendingIntent.FLAG_IMMUTABLE;
        PendingIntent content = PendingIntent.getActivity(this, 0, open, flags);

        Notification.Builder builder = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(this, CHANNEL_ID)
                : new Notification.Builder(this);
        builder.setSmallIcon(android.R.drawable.ic_media_play)
                .setContentTitle(title)
                .setContentText(artist)
                .setContentIntent(content);
        if (art != null) builder.setLargeIcon(art);
        builder.setCategory(Notification.CATEGORY_TRANSPORT)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .setOngoing(playing)
                .setDeleteIntent(playing
                        ? serviceAction(4, TurkifyPlaybackContract.ACTION_NOTIFICATION_DISMISSED)
                        : null)
                .setOnlyAlertOnce(true)
                .addAction(com.cany38.turkify.R.drawable.ic_like,
                        liked ? "Beğeniyi kaldır" : "Beğen",
                        serviceAction(0, TurkifyPlaybackContract.ACTION_LIKE))
                .addAction(android.R.drawable.ic_media_previous, "Previous",
                        serviceAction(1, TurkifyPlaybackContract.ACTION_PREVIOUS))
                .addAction(
                        playing ? android.R.drawable.ic_media_pause : android.R.drawable.ic_media_play,
                        playing ? "Pause" : "Play",
                        serviceAction(2, playing
                                ? TurkifyPlaybackContract.ACTION_PAUSE
                                : TurkifyPlaybackContract.ACTION_PLAY))
                .addAction(android.R.drawable.ic_media_next, "Next",
                        serviceAction(3, TurkifyPlaybackContract.ACTION_NEXT))
                .setStyle(new Notification.MediaStyle()
                        .setMediaSession(mediaSession.getSessionToken())
                        .setShowActionsInCompactView(0, 1, 2));
        if (Build.VERSION.SDK_INT >= 31) {
            builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE);
        }
        return builder.build();
    }

    private PendingIntent serviceAction(int requestCode, String action) {
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 23) flags |= PendingIntent.FLAG_IMMUTABLE;
        return PendingIntent.getService(
                this,
                requestCode,
                new Intent(this, TurkifyPlaybackService.class).setAction(action),
                flags);
    }

    private void acquireLock() {
        if (wakeLock == null || wakeLock.isHeld()) return;
        try { wakeLock.acquire(); } catch (SecurityException ignored) { /* foreground still helps */ }
    }

    private void releaseLock() {
        if (wakeLock == null || !wakeLock.isHeld()) return;
        try { wakeLock.release(); } catch (RuntimeException ignored) { /* already released */ }
    }

    /**
     * Ends playback but keeps the session object.
     *
     * Only {@code setActive(false)} here, never {@code release()}: after an
     * ACTION_STOP the service is torn down asynchronously, and a SHOW or
     * UPDATE_PAUSED intent that is already queued - a delayed cover replaying
     * the last state, a headset's play key - is handled on this same instance
     * first. Releasing here left {@code mediaSession} null for that command to
     * dereference, which is an uncaught NPE on the main thread and takes the
     * app down with it. An inactive session is not addressable by media buttons
     * any more, so the stop still means stop; {@link #releaseSession()} lets go
     * of it in {@code onDestroy}.
     */
    private void shutdownPlayback() {
        playing = false;
        releaseLock();
        releaseArt();
        artPath = null;
        positionMs = 0L;
        durationMs = 0L;
        playbackRate = 1f;
        if (mediaSession != null) {
            mediaSession.setActive(false);
        }
        stopForegroundCompat();
    }

    /** Releases the session; only ever called from {@link #onDestroy()}. */
    private void releaseSession() {
        if (mediaSession == null) return;
        try {
            mediaSession.release();
        } finally {
            mediaSession = null;
        }
    }

    private void stopForegroundCompat() {
        if (Build.VERSION.SDK_INT >= 24) stopForeground(STOP_FOREGROUND_REMOVE);
        else stopForeground(true);
    }

    private void ensureChannel() {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null || manager.getNotificationChannel(CHANNEL_ID) != null) return;
        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID, "Playback", NotificationManager.IMPORTANCE_LOW);
        channel.setDescription("Media controls while Turkify is playing.");
        manager.createNotificationChannel(channel);
    }

    @Override
    public void onDestroy() {
        if (audioManager != null) audioManager.unregisterAudioDeviceCallback(outputCallback);
        if (noisyReceiverRegistered) {
            unregisterReceiver(noisyReceiver);
            noisyReceiverRegistered = false;
        }
        shutdownPlayback();
        releaseSession();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
