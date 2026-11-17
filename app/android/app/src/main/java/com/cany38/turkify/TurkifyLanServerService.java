package com.cany38.turkify;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;

/**
 * Keeps the transfer server alive while the giving phone sits in a pocket.
 *
 * A plain background socket is not enough on Android: once the screen goes
 * off the process is a candidate for freezing, and Wi-Fi drops to a power
 * saving mode that stalls a long copy. A transfer is the receiver's work but
 * the giver has to stay answerable for all of it, so while sharing is on this
 * service holds a foreground notification, a partial wake lock and a Wi-Fi
 * lock - and the notification doubles as the honest signal that this phone is
 * currently reachable by another one.
 *
 * The socket's lifetime is tied to the service rather than kept separately:
 * whatever stops the service - the user, the system, a swipe - also closes
 * the listener in {@link #onDestroy()}, so sharing can never be silently on
 * with no notification to show for it.
 */
public final class TurkifyLanServerService extends Service {
    private static final String ACTION_START = "com.cany38.turkify.lan.START";
    private static final String ACTION_STOP = "com.cany38.turkify.lan.STOP";
    private static final String EXTRA_ADDRESS = "address";

    private static final String CHANNEL_ID = "turkify_lan_server";
    private static final int NOTIFICATION_ID = 42;

    private PowerManager.WakeLock wakeLock;
    private WifiManager.WifiLock wifiLock;

    /** Called after the listener is already bound, so the text can name the address. */
    static void start(Context context, String address) {
        if (context == null) return;
        Context app = context.getApplicationContext();
        Intent intent = new Intent(app, TurkifyLanServerService.class)
                .setAction(ACTION_START)
                .putExtra(EXTRA_ADDRESS, address == null ? "" : address);
        try {
            if (Build.VERSION.SDK_INT >= 26) app.startForegroundService(intent);
            else app.startService(intent);
        } catch (Exception error) {
            android.util.Log.e("TurkifyLanServerService", "Failed to start lan service: " + error.getMessage(), error);
        }
    }

    static void stop(Context context) {
        if (context == null) return;
        Context app = context.getApplicationContext();
        try {
            // stopService reaches the service under background restrictions too,
            // where a startService carrying ACTION_STOP can be refused.
            app.stopService(new Intent(app, TurkifyLanServerService.class));
        } catch (Exception error) {
            android.util.Log.e("TurkifyLanServerService", "Failed to stop lan service: " + error.getMessage(), error);
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        PowerManager power = (PowerManager) getSystemService(Context.POWER_SERVICE);
        if (power != null) {
            wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Turkify:lan-server");
            wakeLock.setReferenceCounted(false);
        }
        WifiManager wifi = (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
        if (wifi != null) {
            int mode = Build.VERSION.SDK_INT >= 29
                    ? WifiManager.WIFI_MODE_FULL_LOW_LATENCY
                    : WifiManager.WIFI_MODE_FULL_HIGH_PERF;
            wifiLock = wifi.createWifiLock(mode, "Turkify:lan-server");
            wifiLock.setReferenceCounted(false);
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent == null ? ACTION_START : intent.getAction();
        if (ACTION_STOP.equals(action)) {
            stopSelf();
            return START_NOT_STICKY;
        }

        String address = intent == null ? "" : intent.getStringExtra(EXTRA_ADDRESS);
        if (!publishNotification(address == null ? "" : address)) {
            // The service never reached foreground status; it has already asked
            // itself to stop, and there is nothing to hold locks for.
            return START_NOT_STICKY;
        }
        acquireLocks();
        // Not sticky on purpose: a restart by the system would bring the
        // notification back without the listener behind it.
        return START_NOT_STICKY;
    }

    private boolean publishNotification(String address) {
        Notification notification = buildNotification(address);
        try {
            if (Build.VERSION.SDK_INT >= 29) {
                startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
            return true;
        } catch (Exception error) {
            // A startForegroundService'd service that misses this call is killed
            // by the system within seconds; ending it here keeps the switch and
            // the notification from claiming a share that is not running.
            android.util.Log.e("TurkifyLanServerService", "Failed to startForeground: " + error.getMessage(), error);
            stopSelf();
            return false;
        }
    }

    private Notification buildNotification(String address) {
        ensureChannel();
        Intent open = new Intent(this, MainActivity.class)
                .setAction(Intent.ACTION_MAIN)
                .addCategory(Intent.CATEGORY_LAUNCHER);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 23) flags |= PendingIntent.FLAG_IMMUTABLE;

        Notification.Builder builder = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(this, CHANNEL_ID)
                : new Notification.Builder(this);
        builder.setSmallIcon(android.R.drawable.stat_sys_upload)
                .setContentTitle("Turkify paylaşımı açık")
                .setContentText(address.isEmpty()
                        ? "Diğer cihaz bu telefondan müzik çekebilir."
                        : address + " · diğer cihaz buradan çekebilir")
                .setContentIntent(PendingIntent.getActivity(this, 0, open, flags))
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .addAction(android.R.drawable.ic_menu_close_clear_cancel, "Kapat",
                        PendingIntent.getService(this, 1,
                                new Intent(this, TurkifyLanServerService.class).setAction(ACTION_STOP),
                                flags));
        if (Build.VERSION.SDK_INT >= 31) {
            builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE);
        }
        return builder.build();
    }

    private void ensureChannel() {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null || manager.getNotificationChannel(CHANNEL_ID) != null) return;
        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID, "Veri paylaşımı", NotificationManager.IMPORTANCE_LOW);
        channel.setDescription("Bu telefon başka bir cihaza müzik verirken görünür.");
        manager.createNotificationChannel(channel);
    }

    private void acquireLocks() {
        if (wakeLock != null && !wakeLock.isHeld()) {
            try {
                wakeLock.acquire();
            } catch (SecurityException ignored) {
                // Foreground status alone still keeps the socket answering.
            }
        }
        if (wifiLock != null && !wifiLock.isHeld()) {
            try {
                wifiLock.acquire();
            } catch (SecurityException ignored) {
                // Same: the copy is slower under power saving, not broken.
            }
        }
    }

    private void releaseLocks() {
        if (wakeLock != null && wakeLock.isHeld()) {
            try {
                wakeLock.release();
            } catch (RuntimeException ignored) {
                // Already released.
            }
        }
        if (wifiLock != null && wifiLock.isHeld()) {
            try {
                wifiLock.release();
            } catch (RuntimeException ignored) {
                // Already released.
            }
        }
    }

    @Override
    public void onDestroy() {
        // Whoever ended the service also ends the sharing: the switch in
        // settings reads the listener, so the two can never disagree.
        TurkifyLanServer.stop();
        releaseLocks();
        if (Build.VERSION.SDK_INT >= 24) stopForeground(STOP_FOREGROUND_REMOVE);
        else stopForeground(true);
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
