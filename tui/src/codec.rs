//! Small encoders the client needs and std lacks: query-string percent-encoding (the same set
//! JavaScript's `encodeURIComponent` keeps), and base64 for the simulator's history (URL-safe,
//! unpadded) and for OSC 52 clipboard writes (standard, padded).

const STANDARD: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const URL_SAFE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/// Percent-encode one query-string value, keeping what `encodeURIComponent` keeps.
pub fn percent_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        let keep = byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')');
        if keep {
            out.push(char::from(byte));
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// A query string from pairs, each value percent-encoded: `a=1&b=x%20y`.
pub fn query(pairs: &[(&str, &str)]) -> String {
    pairs.iter().map(|(key, value)| format!("{key}={}", percent_encode(value))).collect::<Vec<_>>().join("&")
}

fn encode(bytes: &[u8], alphabet: &[u8; 64], pad: bool) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        let chars = [(n >> 18) & 63, (n >> 12) & 63, (n >> 6) & 63, n & 63];
        let keep = chunk.len() + 1;
        for (index, value) in chars.iter().enumerate() {
            if index < keep {
                out.push(char::from(alphabet[*value as usize]));
            } else if pad {
                out.push('=');
            }
        }
    }
    out
}

/// Standard base64 with padding (RFC 4648 section 4).
pub fn base64(bytes: &[u8]) -> String {
    encode(bytes, STANDARD, true)
}

/// URL-safe base64 without padding (RFC 4648 section 5), as the simulator's `history` takes it.
pub fn base64url(bytes: &[u8]) -> String {
    encode(bytes, URL_SAFE, false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn percent_encodes_like_encode_uri_component() {
        assert_eq!(percent_encode("spec/notes/index.md"), "spec%2Fnotes%2Findex.md");
        assert_eq!(percent_encode("Story: Keep notes / A note"), "Story%3A%20Keep%20notes%20%2F%20A%20note");
        assert_eq!(percent_encode("a-b_c.d!e~f*g'h(i)"), "a-b_c.d!e~f*g'h(i)");
        assert_eq!(percent_encode("é&="), "%C3%A9%26%3D");
        assert_eq!(query(&[("repo", "demo notes"), ("agents", "claude,codex")]), "repo=demo%20notes&agents=claude%2Ccodex");
    }

    #[test]
    fn encodes_base64_both_ways() {
        assert_eq!(base64(b""), "");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
        assert_eq!(base64(b"foo"), "Zm9v");
        assert_eq!(base64(b"foobar"), "Zm9vYmFy");
        assert_eq!(base64url(b"f"), "Zg");
        assert_eq!(base64url(&[0xfb, 0xff]), "-_8");
        // The history the web console sends for add, add, archive(1).
        assert_eq!(base64url(br#"[["add"],["add"],["archive",1]]"#), "W1siYWRkIl0sWyJhZGQiXSxbImFyY2hpdmUiLDFdXQ");
    }
}
