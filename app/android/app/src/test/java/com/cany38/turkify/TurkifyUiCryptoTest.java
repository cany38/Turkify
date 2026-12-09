package com.cany38.turkify;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Base64;
import java.util.Map;

import javax.crypto.Cipher;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/** The Android vault decrypts only the exact production archive and check contract. */
public class TurkifyUiCryptoTest {
    private static final byte[] KEY = new byte[32];

    static {
        Arrays.fill(KEY, (byte) 7);
    }

    @Test
    public void correctKeyOpensTheArchiveAndWrongKeyIsRejected() throws Exception {
        byte[] encrypted = sealArchive(archive("<html>app</html>".getBytes(StandardCharsets.UTF_8)));
        TurkifyUiCrypto.Manifest manifest = manifest();
        assertTrue(TurkifyUiCrypto.verifyCheck(manifest, KEY));
        Map<String, byte[]> files = TurkifyUiCrypto.decryptArchive(encrypted, KEY);
        assertEquals("<html>app</html>", new String(files.get("index.html"), StandardCharsets.UTF_8));
        byte[] wrong = new byte[32];
        Arrays.fill(wrong, (byte) 9);
        assertFalse(TurkifyUiCrypto.verifyCheck(manifest, wrong));
        assertThrows(Exception.class, () -> TurkifyUiCrypto.decryptArchive(encrypted, wrong));
    }

    @Test
    public void aTamperedArchiveAndATraversalPathFailClosed() throws Exception {
        byte[] encrypted = sealArchive(archive("<html>app</html>".getBytes(StandardCharsets.UTF_8)));
        encrypted[encrypted.length - 1] ^= 1;
        assertThrows(Exception.class, () -> TurkifyUiCrypto.decryptArchive(encrypted, KEY));

        byte[] evil = archive("<html>app</html>".getBytes(StandardCharsets.UTF_8), "../escape.html");
        assertThrows(Exception.class, () -> TurkifyUiCrypto.decryptArchive(sealArchive(evil), KEY));
    }

    private static TurkifyUiCrypto.Manifest manifest() throws Exception {
        byte[] nonce = new byte[12];
        Arrays.fill(nonce, (byte) 3);
        byte[] check = seal("turkify-ui-check-v1".getBytes(StandardCharsets.UTF_8), "turkify-ui-check-v1", nonce);
        JSONObject value = new JSONObject()
                .put("format", 1)
                .put("version", "1.1.103")
                .put("saltEncBase64", Base64.getEncoder().encodeToString(new byte[16]))
                .put("iterations", 600000)
                .put("checkNonceBase64", Base64.getEncoder().encodeToString(nonce))
                .put("checkCipherBase64", Base64.getEncoder().encodeToString(check));
        return TurkifyUiCrypto.parseManifest(value.toString());
    }

    private static byte[] archive(byte[] html) throws Exception {
        return archive(html, "index.html");
    }

    private static byte[] archive(byte[] html, String name) throws Exception {
        JSONArray files = new JSONArray().put(new JSONObject().put("path", name).put("size", html.length));
        byte[] header = new JSONObject().put("version", "1.1.103").put("files", files)
                .toString().getBytes(StandardCharsets.UTF_8);
        byte[] magic = "TURKIFYUI1".getBytes(StandardCharsets.US_ASCII);
        byte[] result = new byte[10 + 4 + header.length + html.length];
        System.arraycopy(magic, 0, result, 0, 10);
        result[10] = (byte) (header.length >>> 24);
        result[11] = (byte) (header.length >>> 16);
        result[12] = (byte) (header.length >>> 8);
        result[13] = (byte) header.length;
        System.arraycopy(header, 0, result, 14, header.length);
        System.arraycopy(html, 0, result, 14 + header.length, html.length);
        return result;
    }

    private static byte[] sealArchive(byte[] plain) throws Exception {
        byte[] nonce = new byte[12];
        Arrays.fill(nonce, (byte) 3);
        byte[] ciphertext = seal(plain, "turkify-ui-archive-v1", nonce);
        byte[] sealed = new byte[12 + ciphertext.length];
        System.arraycopy(nonce, 0, sealed, 0, 12);
        System.arraycopy(ciphertext, 0, sealed, 12, ciphertext.length);
        return sealed;
    }

    private static byte[] seal(byte[] plain, String aad, byte[] nonce) throws Exception {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(KEY, "AES"), new GCMParameterSpec(128, nonce));
        cipher.updateAAD(aad.getBytes(StandardCharsets.UTF_8));
        return cipher.doFinal(plain);
    }
}
