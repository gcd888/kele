package android.util;

/** 桌面测试桩：仅实现 Qingguoduanju 用到的 Base64 语义（NO_WRAP=标准无换行）。 */
public class Base64 {
    public static final int DEFAULT = 0;
    public static final int NO_WRAP = 2;
    /** Android Base64.URL_SAFE = 8（2026-11-24 v5 medusa processNonce 需要 URL-safe 无填充）。 */
    public static final int URL_SAFE = 8;

    public static byte[] decode(String str, int flags) {
        return java.util.Base64.getMimeDecoder().decode(str.replace('-', '+').replace('_', '/'));
    }

    public static String encodeToString(byte[] input, int flags) {
        return (flags & URL_SAFE) != 0
                ? java.util.Base64.getUrlEncoder().encodeToString(input)
                : java.util.Base64.getEncoder().encodeToString(input);
    }
}
