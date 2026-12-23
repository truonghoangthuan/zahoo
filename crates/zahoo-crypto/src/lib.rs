pub mod aead;
pub mod emoji_catalog;
pub mod kdf;
pub mod keys;
pub mod phone_drop;

use thiserror::Error;

#[derive(Debug, Error)]
pub enum CryptoError {
    #[error("invalid key length")]
    InvalidKeyLength,
    #[error("key derivation failed")]
    KeyDerivationFailed,
    #[error("encryption failed")]
    EncryptionFailed,
    #[error("verification failed")]
    VerificationFailed,
    #[error("serialization error")]
    SerializationError,
}
