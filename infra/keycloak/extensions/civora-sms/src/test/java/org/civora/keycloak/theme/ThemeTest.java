package org.civora.keycloak.theme;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.IOException;
import java.io.InputStream;
import java.io.StringReader;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.HexFormat;
import java.util.List;
import java.util.Properties;
import java.util.Set;
import org.junit.jupiter.api.Test;

/** The sign-in theme (docs/phase-11/07): what it corrects stays corrected, and Keycloak's own templates have not moved. */
class ThemeTest {
    private static final List<String> TEMPLATES = List.of("template.ftl", "login-config-totp.ftl", "login-otp.ftl", "select-authenticator.ftl");

    private static byte[] read(String path) throws IOException {
        try (InputStream in = ThemeTest.class.getResourceAsStream(path)) {
            assertNotNull(in, path);
            return in.readAllBytes();
        }
    }

    private static String ours(String name) throws IOException {
        return new String(read("/theme/civora/login/" + name), StandardCharsets.UTF_8);
    }

    @Test
    void keycloaksTemplatesAreTheOnesOursWereMadeFrom() throws Exception {
        String recorded = new String(read("/keycloak-templates.sha256"), StandardCharsets.UTF_8);
        for (String name : TEMPLATES) {
            String sum = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(read("/theme/keycloak.v2/login/" + name)));
            assertTrue(recorded.contains(sum + "  " + name),
                "Keycloak changed " + name + ": compare it with theme/civora/login/" + name + ", carry its changes over, then record the new sum");
        }
    }

    @Test
    void everyFieldIsNamedAndEveryChoiceIsARealControl() throws IOException {
        for (String name : TEMPLATES) {
            String t = ours(name);
            assertFalse(t.contains("form-vertical-name"), name + ": a label that names no field");
            assertFalse(t.contains("role=\"button\""), name + ": a control the keyboard cannot press");
            assertFalse(t.contains("toggleOTP"), name + ": a choice only a mouse can make");
        }
        assertTrue(ours("login-config-totp.ftl").contains("for=\"totp\"") && ours("login-config-totp.ftl").contains("for=\"userLabel\""));
    }

    @Test
    void textsAreTheSameKeysInEveryLanguage() throws IOException {
        Set<Object> first = null;
        for (String lang : List.of("ar", "fr", "en")) {
            Properties p = new Properties();
            p.load(new StringReader(ours("messages/messages_" + lang + ".properties")));
            if (first == null) first = p.keySet();
            assertEquals(first, p.keySet(), lang);
            assertFalse(p.isEmpty());
        }
    }
}
