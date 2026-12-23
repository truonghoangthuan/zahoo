use argon2::{Algorithm, Argon2, Params, Version};
use hkdf::Hkdf;
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use super::CryptoError;

const AUTH_SALT_PREFIX: &[u8] = b"privatetalk-auth-v1:";
const AUTH_INFO: &[u8] = b"supabase-auth";
const KEY_WRAP_INFO: &[u8] = b"key-wrapping";

pub const ARGON2_MEMORY_KIB: u32 = 65_536; // 64 MiB
pub const ARGON2_ITERATIONS: u32 = 3;
pub const ARGON2_PARALLELISM: u32 = 4;
pub const KDF_SALT_LEN: usize = 16;

/// Derives the deterministic 256-bit hex credential sent to Supabase Auth pre-login.
/// Uses SHA-256("privatetalk-auth-v1:" || lower(username))[0..16] as the HKDF salt so
/// Supabase Auth never sees the raw user password or the post-auth wrapping key.
pub fn derive_supabase_auth_password(username: &str, password: &str) -> Result<String, CryptoError> {
    let normalized = username.trim().to_ascii_lowercase();
    let mut hasher = Sha256::new();
    hasher.update(AUTH_SALT_PREFIX);
    hasher.update(normalized.as_bytes());
    let digest = hasher.finalize();

    let hk = Hkdf::<Sha256>::new(Some(&digest[..16]), password.as_bytes());
    let mut auth_bytes = Zeroizing::new([0u8; 32]);
    hk.expand(AUTH_INFO, &mut *auth_bytes)
        .map_err(|_| CryptoError::KeyDerivationFailed)?;

    Ok(hex::encode(&*auth_bytes))
}

/// Derives the 256-bit key wrapping key locally after authentication using
/// Argon2id (m=64 MiB, t=3, p=4) + HKDF-SHA256.
pub fn derive_key_wrapping_key(
    password: &str,
    kdf_salt: &[u8],
) -> Result<Zeroizing<[u8; 32]>, CryptoError> {
    if kdf_salt.len() != KDF_SALT_LEN {
        return Err(CryptoError::InvalidKeyLength);
    }

    let params = Params::new(
        ARGON2_MEMORY_KIB,
        ARGON2_ITERATIONS,
        ARGON2_PARALLELISM,
        Some(32),
    )
    .map_err(|_| CryptoError::KeyDerivationFailed)?;

    let argon2 = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let mut master = Zeroizing::new([0u8; 32]);
    argon2
        .hash_password_into(password.as_bytes(), kdf_salt, &mut *master)
        .map_err(|_| CryptoError::KeyDerivationFailed)?;

    let hk = Hkdf::<Sha256>::new(Some(kdf_salt), &*master);
    let mut wrapping_key = Zeroizing::new([0u8; 32]);
    hk.expand(KEY_WRAP_INFO, &mut *wrapping_key)
        .map_err(|_| CryptoError::KeyDerivationFailed)?;

    Ok(wrapping_key)
}

const RECOVERY_AUTH_SALT_PREFIX: &[u8] = b"privatetalk-recovery-auth-v1:";
const RECOVERY_AUTH_INFO: &[u8] = b"recovery-auth";
const RECOVERY_WRAP_INFO: &[u8] = b"recovery-key-wrap";
const CROCKFORD_ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";

pub fn generate_recovery_key() -> (Zeroizing<[u8; 20]>, Zeroizing<String>) {
    use rand_core::{OsRng, RngCore};
    let mut bytes = Zeroizing::new([0u8; 20]);
    OsRng.fill_bytes(&mut *bytes);

    let mut chars = String::with_capacity(39);
    let mut bit_buf: u16 = 0;
    let mut bits_in_buf: u8 = 0;
    let mut char_idx = 0usize;
    for &b in bytes.iter() {
        bit_buf = (bit_buf << 8) | u16::from(b);
        bits_in_buf += 8;
        while bits_in_buf >= 5 {
            bits_in_buf -= 5;
            let idx = ((bit_buf >> bits_in_buf) & 0x1F) as usize;
            if char_idx > 0 && char_idx % 4 == 0 {
                chars.push('-');
            }
            chars.push(CROCKFORD_ALPHABET[idx] as char);
            char_idx += 1;
        }
    }
    (bytes, Zeroizing::new(chars))
}

pub fn parse_recovery_key(input: &str) -> Result<Zeroizing<[u8; 20]>, CryptoError> {
    let mut values = [0u8; 32];
    let mut count = 0usize;
    for ch in input.chars() {
        if ch == '-' || ch.is_whitespace() {
            continue;
        }
        let upper = ch.to_ascii_uppercase();
        let norm = match upper {
            'O' => '0',
            'I' | 'L' => '1',
            other => other,
        };
        let pos = CROCKFORD_ALPHABET
            .iter()
            .position(|&c| c as char == norm)
            .ok_or(CryptoError::VerificationFailed)?;
        if count >= 32 {
            return Err(CryptoError::VerificationFailed);
        }
        values[count] = pos as u8;
        count += 1;
    }
    if count != 32 {
        return Err(CryptoError::VerificationFailed);
    }

    let mut out = Zeroizing::new([0u8; 20]);
    let mut bit_buf: u16 = 0;
    let mut bits_in_buf: u8 = 0;
    let mut out_idx = 0usize;
    for v in values {
        bit_buf = (bit_buf << 5) | u16::from(v);
        bits_in_buf += 5;
        if bits_in_buf >= 8 {
            bits_in_buf -= 8;
            out[out_idx] = (bit_buf >> bits_in_buf) as u8;
            out_idx += 1;
        }
    }
    Ok(out)
}

pub fn derive_recovery_auth_token(
    username: &str,
    recovery_bytes: &[u8; 20],
) -> Result<Zeroizing<String>, CryptoError> {
    let normalized = username.trim().to_ascii_lowercase();
    let mut hasher = Sha256::new();
    hasher.update(RECOVERY_AUTH_SALT_PREFIX);
    hasher.update(normalized.as_bytes());
    let digest = hasher.finalize();

    let hk = Hkdf::<Sha256>::new(Some(&digest[..16]), recovery_bytes);
    let mut token_bytes = Zeroizing::new([0u8; 32]);
    hk.expand(RECOVERY_AUTH_INFO, &mut *token_bytes)
        .map_err(|_| CryptoError::KeyDerivationFailed)?;

    Ok(Zeroizing::new(hex::encode(&*token_bytes)))
}

pub fn derive_recovery_wrapping_key(
    recovery_bytes: &[u8; 20],
    recovery_kdf_salt: &[u8],
) -> Result<Zeroizing<[u8; 32]>, CryptoError> {
    if recovery_kdf_salt.len() != KDF_SALT_LEN {
        return Err(CryptoError::InvalidKeyLength);
    }
    let hk = Hkdf::<Sha256>::new(Some(recovery_kdf_salt), recovery_bytes);
    let mut wrapping_key = Zeroizing::new([0u8; 32]);
    hk.expand(RECOVERY_WRAP_INFO, &mut *wrapping_key)
        .map_err(|_| CryptoError::KeyDerivationFailed)?;
    Ok(wrapping_key)
}
