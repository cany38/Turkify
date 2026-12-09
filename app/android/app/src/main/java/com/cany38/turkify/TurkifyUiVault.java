package com.cany38.turkify;

import android.content.Context;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;

import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.security.KeyStore;
import java.util.Base64;
import java.util.Map;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/** Decrypts the app UI into private storage and wraps its key with Android Keystore. */
final class TurkifyUiVault {
    private static final String ALIAS = "turkify-ui-key-v1";
    private static final String ASSET_MANIFEST = "public/ui.manifest.json";
    private static final String ASSET_ARCHIVE = "public/ui.enc";
    private static final String WRAPPED = "wrapped.key";
    private static final String MARKER = ".ok";

    private TurkifyUiVault() {}

    static String status(Context context) {
        JSONObject value = new JSONObject();
        try {
            TurkifyUiCrypto.Manifest manifest = manifest(context);
            value.put("locked", unlockedPath(context) == null);
            value.put("version", manifest.version);
            value.put("saltEncBase64", manifest.saltEncBase64);
            value.put("iterations", manifest.iterations);
            value.put("checkNonceBase64", manifest.checkNonceBase64);
            value.put("checkCipherBase64", manifest.checkCipherBase64);
        } catch (Exception error) {
            value = new JSONObject();
            try {
                value.put("locked", true);
                value.put("error", error.getMessage() == null ? "Şifreli arayüz paketi okunamadı." : error.getMessage());
            } catch (Exception ignored) {}
        }
        return value.toString();
    }

    /** Called before the first page load: returns the decrypted root, or null for the loader. */
    static String unlockedPath(Context context) {
        try {
            TurkifyUiCrypto.Manifest manifest = manifest(context);
            File directory = unlockedDir(context, manifest);
            if (directory != null) {
                byte[] existing = loadKey(context);
                if (existing != null && TurkifyUiCrypto.verifyCheck(manifest, existing)) return directory.getAbsolutePath();
                deleteTree(directory);
            }
            byte[] key = loadKey(context);
            if (key == null || !TurkifyUiCrypto.verifyCheck(manifest, key)) return null;
            return decryptInto(context, manifest, key).getAbsolutePath();
        } catch (Exception error) {
            return null;
        }
    }

    static String unlock(Context context, String keyBase64) throws Exception {
        TurkifyUiCrypto.Manifest manifest = manifest(context);
        byte[] key = TurkifyUiCrypto.decodeKey(keyBase64);
        if (!TurkifyUiCrypto.verifyCheck(manifest, key)) throw new WrongPassword();
        storeKey(context, key);
        return decryptInto(context, manifest, key).getAbsolutePath();
    }

    private static File decryptInto(Context context, TurkifyUiCrypto.Manifest manifest, byte[] key) throws Exception {
        try (InputStream input = context.getAssets().open(ASSET_ARCHIVE)) {
            Map<String, byte[]> files = TurkifyUiCrypto.decryptArchive(TurkifyUiCrypto.readAll(input), key);
            File base = new File(context.getFilesDir(), "ui");
            File target = new File(base, directoryName(manifest));
            File temp = new File(base, directoryName(manifest) + ".tmp-" + System.nanoTime());
            if (temp.exists() && !deleteTree(temp)) throw new Exception("Eski arayüz klasörü silinemedi.");
            if (!temp.mkdirs()) throw new Exception("Arayüz klasörü açılamadı.");
            TurkifyUiCrypto.writeFiles(files, temp);
            if (!new File(temp, MARKER).createNewFile()) throw new Exception("Arayüz işareti yazılamadı.");
            if (target.exists() && !deleteTree(target)) throw new Exception("Eski arayüz silinemedi.");
            if (!temp.renameTo(target)) throw new Exception("Arayüz klasörü taşınamadı.");
            return target;
        }
    }

    static void clear(Context context) {
        try {
            TurkifyUiCrypto.Manifest manifest = manifest(context);
            deleteTree(new File(new File(context.getFilesDir(), "ui"), directoryName(manifest)));
        } catch (Exception ignored) {}
        deleteTree(new File(context.getFilesDir(), "ui"));
        try {
            KeyStore store = KeyStore.getInstance("AndroidKeyStore");
            store.load(null);
            if (store.containsAlias(ALIAS)) store.deleteEntry(ALIAS);
        } catch (Exception ignored) {}
    }

    private static TurkifyUiCrypto.Manifest manifest(Context context) throws Exception {
        try (InputStream input = context.getAssets().open(ASSET_MANIFEST)) {
            return TurkifyUiCrypto.parseManifest(new String(TurkifyUiCrypto.readAll(input), java.nio.charset.StandardCharsets.UTF_8));
        }
    }

    private static String directoryName(TurkifyUiCrypto.Manifest manifest) {
        String hash = manifest.archiveSha256;
        return manifest.version + "-" + (hash.length() >= 12 ? hash.substring(0, 12) : "archive");
    }

    private static File unlockedDir(Context context, TurkifyUiCrypto.Manifest manifest) {
        File directory = new File(new File(context.getFilesDir(), "ui"), directoryName(manifest));
        File wrapped = new File(context.getFilesDir(), "ui/" + WRAPPED);
        return new File(directory, MARKER).isFile() && wrapped.isFile() ? directory : null;
    }

    private static SecretKey keystoreKey() throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        if (store.containsAlias(ALIAS)) return (SecretKey) store.getKey(ALIAS, null);
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build());
        return generator.generateKey();
    }

    private static void storeKey(Context context, byte[] key) throws Exception {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, keystoreKey());
        byte[] iv = cipher.getIV();
        byte[] wrapped = cipher.doFinal(key);
        File target = new File(context.getFilesDir(), "ui/" + WRAPPED);
        File parent = target.getParentFile();
        if (parent != null && !parent.isDirectory() && !parent.mkdirs()) throw new Exception("Anahtar klasörü açılamadı.");
        try (FileOutputStream output = new FileOutputStream(target)) {
            output.write(iv);
            output.write(wrapped);
        }
    }

    private static byte[] loadKey(Context context) {
        try {
            File file = new File(context.getFilesDir(), "ui/" + WRAPPED);
            if (!file.isFile()) return null;
            byte[] wrapped = java.nio.file.Files.readAllBytes(file.toPath());
            if (wrapped.length < 29) return null;
            byte[] iv = new byte[12];
            System.arraycopy(wrapped, 0, iv, 0, 12);
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, keystoreKey(), new GCMParameterSpec(128, iv));
            return cipher.doFinal(wrapped, 12, wrapped.length - 12);
        } catch (Exception error) {
            return null;
        }
    }

    private static boolean deleteTree(File file) {
        if (!file.exists()) return true;
        if (file.isDirectory()) {
            File[] children = file.listFiles();
            if (children != null) for (File child : children) if (!deleteTree(child)) return false;
        }
        return file.delete();
    }

    static final class WrongPassword extends Exception {
        WrongPassword() { super("Şifre yanlış."); }
    }
}
