package com.cany38.turkify;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.Map;

import javax.crypto.Cipher;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/** AES-GCM and archive parsing shared by the Android UI vault and its tests. */
final class TurkifyUiCrypto {
    static final String CHECK_AAD = "turkify-ui-check-v1";
    static final String ARCHIVE_AAD = "turkify-ui-archive-v1";
    static final String CHECK_PLAIN = "turkify-ui-check-v1";
    private static final byte[] MAGIC = "TURKIFYUI1".getBytes(StandardCharsets.US_ASCII);

    static final class Manifest {
        final String version;
        final String saltEncBase64;
        final int iterations;
        final String checkNonceBase64;
        final String checkCipherBase64;
        final String archiveSha256;

        Manifest(JSONObject value) throws Exception {
            version = value.getString("version");
            saltEncBase64 = value.getString("saltEncBase64");
            iterations = value.getInt("iterations");
            checkNonceBase64 = value.getString("checkNonceBase64");
            checkCipherBase64 = value.getString("checkCipherBase64");
            archiveSha256 = value.optString("archiveSha256", "");
            if (version.isEmpty() || iterations < 100000 || saltEncBase64.isEmpty()) {
                throw new Exception("Şifreli arayüz bildirisi geçersiz.");
            }
        }
    }

    static Manifest parseManifest(String body) throws Exception {
        JSONObject value = new JSONObject(body);
        if (value.optInt("format", 0) != 1) throw new Exception("Şifreli arayüz sürümü desteklenmiyor.");
        return new Manifest(value);
    }

    static byte[] decodeKey(String text) throws Exception {
        byte[] key = Base64.getDecoder().decode(text.trim());
        if (key.length != 32) throw new Exception("Arayüz anahtarı geçersiz.");
        return key;
    }

    static boolean verifyCheck(Manifest manifest, byte[] key) {
        try {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, new SecretKeySpec(key, "AES"),
                    new GCMParameterSpec(128, Base64.getDecoder().decode(manifest.checkNonceBase64)));
            cipher.updateAAD(CHECK_AAD.getBytes(StandardCharsets.UTF_8));
            byte[] plain = cipher.doFinal(Base64.getDecoder().decode(manifest.checkCipherBase64));
            return CHECK_PLAIN.equals(new String(plain, StandardCharsets.UTF_8));
        } catch (Exception error) {
            return false;
        }
    }

    static Map<String, byte[]> decryptArchive(byte[] encrypted, byte[] key) throws Exception {
        if (encrypted.length < 28) throw new Exception("Şifreli arayüz paketi bozuk.");
        byte[] nonce = new byte[12];
        System.arraycopy(encrypted, 0, nonce, 0, 12);
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, new SecretKeySpec(key, "AES"), new GCMParameterSpec(128, nonce));
        cipher.updateAAD(ARCHIVE_AAD.getBytes(StandardCharsets.UTF_8));
        byte[] plain;
        try {
            plain = cipher.doFinal(encrypted, 12, encrypted.length - 12);
        } catch (Exception error) {
            throw new Exception("Şifreli arayüz paketi açılamadı; anahtar uymuyor.");
        }
        return parseArchive(plain);
    }

    private static Map<String, byte[]> parseArchive(byte[] plain) throws Exception {
        if (plain.length < 14) throw new Exception("Arayüz paketi biçimi geçersiz.");
        for (int i = 0; i < MAGIC.length; i++) {
            if (plain[i] != MAGIC[i]) throw new Exception("Arayüz paketi biçimi geçersiz.");
        }
        int headerLength = ((plain[10] & 0xff) << 24) | ((plain[11] & 0xff) << 16)
                | ((plain[12] & 0xff) << 8) | (plain[13] & 0xff);
        int headerEnd = 14 + headerLength;
        if (headerLength < 2 || headerEnd > plain.length) throw new Exception("Arayüz paketi başlığı kesik.");
        String headerText = new String(plain, 14, headerLength, StandardCharsets.UTF_8);
        JSONArray entries = new JSONObject(headerText).getJSONArray("files");
        Map<String, byte[]> files = new LinkedHashMap<>();
        int offset = headerEnd;
        for (int i = 0; i < entries.length(); i++) {
            JSONObject entry = entries.getJSONObject(i);
            String path = entry.getString("path");
            int size = entry.getInt("size");
            if (!safe(path) || size < 0 || offset + size > plain.length) {
                throw new Exception("Arayüz paketinde güvensiz dosya var.");
            }
            byte[] bytes = new byte[size];
            System.arraycopy(plain, offset, bytes, 0, size);
            files.put(path, bytes);
            offset += size;
        }
        if (offset != plain.length) throw new Exception("Arayüz paketinde artık veri var.");
        return files;
    }

    private static boolean safe(String path) {
        if (path.isEmpty() || path.startsWith("/") || path.contains("\\")) return false;
        for (String part : path.split("/")) {
            if (part.isEmpty() || part.equals("..")) return false;
        }
        return true;
    }

    static byte[] readAll(InputStream input) throws Exception {
        try (InputStream stream = input; java.io.ByteArrayOutputStream output = new java.io.ByteArrayOutputStream()) {
            byte[] buffer = new byte[32 * 1024];
            int count;
            while ((count = stream.read(buffer)) != -1) output.write(buffer, 0, count);
            return output.toByteArray();
        }
    }

    static void writeFiles(Map<String, byte[]> files, File directory) throws Exception {
        for (Map.Entry<String, byte[]> entry : files.entrySet()) {
            File target = new File(directory, entry.getKey());
            File parent = target.getParentFile();
            if (parent != null && !parent.isDirectory() && !parent.mkdirs()) {
                throw new Exception("Arayüz klasörü açılamadı.");
            }
            try (FileOutputStream output = new FileOutputStream(target)) {
                output.write(entry.getValue());
            }
        }
    }
}
