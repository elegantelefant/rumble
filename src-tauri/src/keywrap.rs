//! ABOUTME: Seals a secret to this device under a non-exportable key: the Secure Enclave on macOS, the TPM on Windows.
//! ABOUTME: A software key in the OS keychain stands in only on explicit opt-in; a sealed secret opens only with the key that sealed it.
use age::secrecy::ExposeSecret;
use age::x25519;
use zeroize::Zeroizing;

/// Set to "1" to let a machine with no Secure Enclave or TPM seal with a software key. Off by default.
pub const SOFTWARE_KEYS_OPT_IN_ENV: &str = "RUMBLE_ALLOW_SOFTWARE_KEYS";
const MAGIC: &[u8; 4] = b"RKW1";
/// MAGIC, the protection tag, then the key reference's big-endian u16 length.
const HEADER_LEN: usize = MAGIC.len() + 1 + 2;

/// What a sealed secret is bound to, recorded in the sealed blob so it is only ever opened the same way.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Protection {
    SecureEnclave,
    Tpm,
    Software,
}

impl Protection {
    fn tag(self) -> u8 {
        match self {
            Protection::SecureEnclave => 1,
            Protection::Tpm => 2,
            Protection::Software => 3,
        }
    }

    fn from_tag(tag: u8) -> Option<Self> {
        [Protection::SecureEnclave, Protection::Tpm, Protection::Software]
            .into_iter()
            .find(|p| p.tag() == tag)
    }

    pub fn label(self) -> &'static str {
        match self {
            Protection::SecureEnclave => "Secure Enclave",
            Protection::Tpm => "TPM (Platform Crypto Provider)",
            Protection::Software => "Software key (not hardware-protected)",
        }
    }
}

pub fn software_keys_allowed() -> bool {
    std::env::var(SOFTWARE_KEYS_OPT_IN_ENV).as_deref() == Ok("1")
}

/// Seals `secret` under a new hardware key, or under the software key when no hardware key
/// can be made and `allow_software` is set. The TPM's RSA-2048 OAEP (SHA-256) takes at most 190 bytes.
pub fn seal(secret: &[u8], allow_software: bool) -> Result<(Protection, Vec<u8>), String> {
    let (protection, key_ref, ciphertext) = match hardware::seal(secret) {
        Ok(sealed) => sealed,
        Err(e) if allow_software => {
            log::warn!("[keywrap] no hardware key ({}); sealing with the opted-in software key", e);
            let (key_ref, ciphertext) = software::seal(secret)?;
            (Protection::Software, key_ref, ciphertext)
        }
        Err(e) => return Err(format!("no hardware key, and software keys are not enabled: {}", e)),
    };
    Ok((protection, frame(protection, &key_ref, &ciphertext)?))
}

/// Opens a blob from `seal` with the protection it records, and no other.
pub fn open(sealed: &[u8]) -> Result<(Protection, Zeroizing<Vec<u8>>), String> {
    let (protection, key_ref, ciphertext) = unframe(sealed)?;
    let secret = match protection {
        Protection::Software => software::open(ciphertext)?,
        hardware_protection => hardware::open(hardware_protection, key_ref, ciphertext)?,
    };
    Ok((protection, secret))
}

fn frame(protection: Protection, key_ref: &[u8], ciphertext: &[u8]) -> Result<Vec<u8>, String> {
    let key_ref_len = u16::try_from(key_ref.len()).map_err(|_| "key reference too long".to_string())?;
    let mut blob = Vec::with_capacity(HEADER_LEN + key_ref.len() + ciphertext.len());
    blob.extend_from_slice(MAGIC);
    blob.push(protection.tag());
    blob.extend_from_slice(&key_ref_len.to_be_bytes());
    blob.extend_from_slice(key_ref);
    blob.extend_from_slice(ciphertext);
    Ok(blob)
}

fn unframe(blob: &[u8]) -> Result<(Protection, &[u8], &[u8]), String> {
    let malformed = || "not a sealed key".to_string();
    let header = blob.get(..HEADER_LEN).filter(|h| h.starts_with(MAGIC)).ok_or_else(malformed)?;
    let protection = Protection::from_tag(header[MAGIC.len()]).ok_or_else(malformed)?;
    let key_ref_len = u16::from_be_bytes([header[MAGIC.len() + 1], header[MAGIC.len() + 2]]) as usize;
    let rest = &blob[HEADER_LEN..];
    if rest.len() <= key_ref_len {
        return Err(malformed());
    }
    let (key_ref, ciphertext) = rest.split_at(key_ref_len);
    Ok((protection, key_ref, ciphertext))
}

/// The opted-in fallback: an age key held in the OS keychain, which is software, not hardware.
mod software {
    use super::*;

    const ENTRY: &str = "software_wrap_key";

    pub fn seal(secret: &[u8]) -> Result<(Vec<u8>, Vec<u8>), String> {
        Ok((Vec::new(), seal_with(&identity(true)?, secret)?))
    }

    pub fn open(ciphertext: &[u8]) -> Result<Zeroizing<Vec<u8>>, String> {
        open_with(&identity(false)?, ciphertext)
    }

    pub fn seal_with(identity: &x25519::Identity, secret: &[u8]) -> Result<Vec<u8>, String> {
        age::encrypt(&identity.to_public(), secret).map_err(|e| format!("software seal failed: {}", e))
    }

    pub fn open_with(identity: &x25519::Identity, ciphertext: &[u8]) -> Result<Zeroizing<Vec<u8>>, String> {
        age::decrypt(identity, ciphertext)
            .map(Zeroizing::new)
            .map_err(|e| format!("software open failed: {}", e))
    }

    /// The keychain's software key, made on first seal; opening never makes one.
    fn identity(create: bool) -> Result<x25519::Identity, String> {
        let entry = crate::keyring_entry(ENTRY)?;
        match entry.get_password() {
            Ok(stored) => Zeroizing::new(stored).parse().map_err(|e: &str| format!("invalid software key: {}", e)),
            Err(keyring::Error::NoEntry) if create => {
                let identity = x25519::Identity::generate();
                entry
                    .set_password(identity.to_string().expose_secret())
                    .map_err(|e| e.to_string())?;
                Ok(identity)
            }
            Err(e) => Err(format!("software key unavailable: {}", e)),
        }
    }
}

#[cfg(target_os = "macos")]
mod hardware {
    use super::*;
    use core_foundation::base::{CFOptionFlags, CFType, TCFType};
    use core_foundation::data::CFData;
    use core_foundation::dictionary::CFMutableDictionary;
    use core_foundation::error::CFError;
    use core_foundation::string::CFString;
    use security_framework::access_control::{ProtectionMode, SecAccessControl};
    use security_framework::key::{Algorithm, GenerateKeyOptions, KeyType, SecKey, Token};
    use security_framework_sys::item::{
        kSecAttrKeyClass, kSecAttrKeyClassPrivate, kSecAttrKeyType, kSecAttrKeyTypeECSECPrimeRandom, kSecAttrTokenID,
        kSecAttrTokenIDSecureEnclave,
    };

    const ALGORITHM: Algorithm = Algorithm::ECIESEncryptionCofactorVariableIVX963SHA256AESGCM;
    /// kSecAccessControlPrivateKeyUsage: the private key can be used inside the Secure Enclave, never read out.
    const PRIVATE_KEY_USAGE: CFOptionFlags = 1 << 30;
    /// kSecAttrTokenOID: the key as the Secure Enclave wraps it, which only this Mac's Secure Enclave can use.
    const TOKEN_OID: &str = "toid";

    /// The key is never added to a keychain (that needs an entitlement and could sync): its
    /// device-bound wrapped form travels in the sealed blob instead.
    pub fn seal(secret: &[u8]) -> Result<(Protection, Vec<u8>, Vec<u8>), String> {
        let access = SecAccessControl::create_with_protection(
            Some(ProtectionMode::AccessibleAfterFirstUnlockThisDeviceOnly),
            PRIVATE_KEY_USAGE,
        )
        .map_err(|e| format!("Secure Enclave access control: {}", e))?;
        let mut options = GenerateKeyOptions::default();
        options
            .set_key_type(KeyType::ec_sec_prime_random())
            .set_size_in_bits(256)
            .set_token(Token::SecureEnclave)
            .set_access_control(access);
        let key = SecKey::new(&options).map_err(|e| format!("Secure Enclave key: {}", e))?;
        let attributes = key.attributes();
        let key_ref = attributes
            .find(CFString::new(TOKEN_OID).as_CFTypeRef())
            .and_then(|value| unsafe { CFType::wrap_under_get_rule(*value) }.downcast::<CFData>())
            .map(|data| data.to_vec())
            .ok_or("Secure Enclave key has no wrapped form")?;
        let ciphertext = key
            .public_key()
            .ok_or("Secure Enclave key has no public key")?
            .encrypt_data(ALGORITHM, secret)
            .map_err(|e| format!("Secure Enclave seal: {}", e))?;
        Ok((Protection::SecureEnclave, key_ref, ciphertext))
    }

    pub fn open(protection: Protection, key_ref: &[u8], ciphertext: &[u8]) -> Result<Zeroizing<Vec<u8>>, String> {
        if protection != Protection::SecureEnclave {
            return Err(format!("{} keys can't be opened on macOS", protection.label()));
        }
        restore(key_ref)?
            .decrypt_data(ALGORITHM, ciphertext)
            .map(Zeroizing::new)
            .map_err(|e| format!("Secure Enclave open: {}", e))
    }

    fn restore(key_ref: &[u8]) -> Result<SecKey, String> {
        let mut attributes = CFMutableDictionary::<CFType, CFType>::new();
        unsafe {
            for (name, value) in [
                (kSecAttrKeyType, kSecAttrKeyTypeECSECPrimeRandom),
                (kSecAttrKeyClass, kSecAttrKeyClassPrivate),
                (kSecAttrTokenID, kSecAttrTokenIDSecureEnclave),
            ] {
                attributes.set(CFString::wrap_under_get_rule(name).as_CFType(), CFString::wrap_under_get_rule(value).as_CFType());
            }
        }
        attributes.set(CFString::new(TOKEN_OID).as_CFType(), CFData::from_buffer(key_ref).as_CFType());
        let mut error = std::ptr::null_mut();
        let key = unsafe {
            security_framework_sys::key::SecKeyCreateWithData(
                CFData::from_buffer(&[]).as_concrete_TypeRef(),
                attributes.as_concrete_TypeRef() as _,
                &mut error,
            )
        };
        if key.is_null() {
            let reason = if error.is_null() {
                "unknown error".to_string()
            } else {
                unsafe { CFError::wrap_under_create_rule(error) }.to_string()
            };
            return Err(format!("Secure Enclave key restore: {}", reason));
        }
        Ok(unsafe { SecKey::wrap_under_create_rule(key) })
    }
}

#[cfg(windows)]
mod hardware {
    use super::*;
    use windows_sys::core::{HRESULT, PCWSTR};
    use windows_sys::Win32::Security::Cryptography::{
        NCryptCreatePersistedKey, NCryptDecrypt, NCryptDeleteKey, NCryptEncrypt, NCryptFinalizeKey, NCryptFreeObject,
        NCryptOpenKey, NCryptOpenStorageProvider, NCryptSetProperty, BCRYPT_OAEP_PADDING_INFO, BCRYPT_RSA_ALGORITHM,
        BCRYPT_SHA256_ALGORITHM, MS_PLATFORM_CRYPTO_PROVIDER, NCRYPT_EXPORT_POLICY_PROPERTY, NCRYPT_FLAGS,
        NCRYPT_KEY_HANDLE, NCRYPT_LENGTH_PROPERTY, NCRYPT_PAD_OAEP_FLAG, NCRYPT_SILENT_FLAG,
    };

    const KEY_BITS: u32 = 2048;
    /// No export flags: the private key never leaves the TPM.
    const NON_EXPORTABLE: u32 = 0;

    type Crypt = unsafe extern "system" fn(
        NCRYPT_KEY_HANDLE, *const u8, u32, *const core::ffi::c_void, *mut u8, u32, *mut u32, NCRYPT_FLAGS,
    ) -> HRESULT;

    struct Handle(usize);

    impl Drop for Handle {
        fn drop(&mut self) {
            if self.0 != 0 {
                unsafe { NCryptFreeObject(self.0) };
            }
        }
    }

    fn check(status: HRESULT, what: &str) -> Result<(), String> {
        if status == 0 {
            Ok(())
        } else {
            Err(format!("TPM {} failed: 0x{:08x}", what, status as u32))
        }
    }

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn provider() -> Result<Handle, String> {
        let mut provider = Handle(0);
        check(unsafe { NCryptOpenStorageProvider(&mut provider.0, MS_PLATFORM_CRYPTO_PROVIDER, 0) }, "provider")?;
        Ok(provider)
    }

    fn set_u32(key: &Handle, property: PCWSTR, value: u32) -> Result<(), String> {
        let bytes = value.to_le_bytes();
        check(unsafe { NCryptSetProperty(key.0, property, bytes.as_ptr(), 4, NCRYPT_SILENT_FLAG) }, "key property")
    }

    pub fn seal(secret: &[u8]) -> Result<(Protection, Vec<u8>, Vec<u8>), String> {
        let name = format!("elefant-rumble-{}", uuid::Uuid::new_v4().simple());
        let provider = provider()?;
        let mut key = Handle(0);
        let wide_name = wide(&name);
        check(
            unsafe { NCryptCreatePersistedKey(provider.0, &mut key.0, BCRYPT_RSA_ALGORITHM, wide_name.as_ptr(), 0, 0) },
            "key creation",
        )?;
        let made = set_u32(&key, NCRYPT_EXPORT_POLICY_PROPERTY, NON_EXPORTABLE)
            .and_then(|()| set_u32(&key, NCRYPT_LENGTH_PROPERTY, KEY_BITS))
            .and_then(|()| check(unsafe { NCryptFinalizeKey(key.0, NCRYPT_SILENT_FLAG) }, "key finalize"))
            .and_then(|()| crypt(NCryptEncrypt, &key, secret).map(|c| c.to_vec()));
        match made {
            Ok(ciphertext) => Ok((Protection::Tpm, name.into_bytes(), ciphertext)),
            Err(e) => {
                // A successful NCryptDeleteKey frees the handle too; otherwise Handle's drop frees it.
                if unsafe { NCryptDeleteKey(key.0, NCRYPT_SILENT_FLAG) } == 0 {
                    key.0 = 0;
                }
                Err(e)
            }
        }
    }

    pub fn open(protection: Protection, key_ref: &[u8], ciphertext: &[u8]) -> Result<Zeroizing<Vec<u8>>, String> {
        if protection != Protection::Tpm {
            return Err(format!("{} keys can't be opened on Windows", protection.label()));
        }
        let name = std::str::from_utf8(key_ref).map_err(|_| "invalid TPM key name".to_string())?;
        let provider = provider()?;
        let mut key = Handle(0);
        let wide_name = wide(name);
        check(
            unsafe { NCryptOpenKey(provider.0, &mut key.0, wide_name.as_ptr(), 0, NCRYPT_SILENT_FLAG) },
            "key open",
        )?;
        crypt(NCryptDecrypt, &key, ciphertext)
    }

    /// RSA-OAEP (SHA-256) through `f`, sizing the output first.
    fn crypt(f: Crypt, key: &Handle, input: &[u8]) -> Result<Zeroizing<Vec<u8>>, String> {
        let padding = BCRYPT_OAEP_PADDING_INFO {
            pszAlgId: BCRYPT_SHA256_ALGORITHM,
            pbLabel: std::ptr::null_mut(),
            cbLabel: 0,
        };
        let padding_ptr = &padding as *const _ as *const core::ffi::c_void;
        let flags = NCRYPT_PAD_OAEP_FLAG | NCRYPT_SILENT_FLAG;
        let mut size = 0u32;
        let input_len = u32::try_from(input.len()).map_err(|_| "TPM input too long".to_string())?;
        check(
            unsafe { f(key.0, input.as_ptr(), input_len, padding_ptr, std::ptr::null_mut(), 0, &mut size, flags) },
            "crypt size",
        )?;
        let mut output = Zeroizing::new(vec![0u8; size as usize]);
        check(
            unsafe { f(key.0, input.as_ptr(), input_len, padding_ptr, output.as_mut_ptr(), size, &mut size, flags) },
            "crypt",
        )?;
        output.truncate(size as usize);
        Ok(output)
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
mod hardware {
    use super::*;

    pub fn seal(_secret: &[u8]) -> Result<(Protection, Vec<u8>, Vec<u8>), String> {
        Err("no Secure Enclave or TPM support on this platform".into())
    }

    pub fn open(protection: Protection, _key_ref: &[u8], _ciphertext: &[u8]) -> Result<Zeroizing<Vec<u8>>, String> {
        Err(format!("{} keys can't be opened on this platform", protection.label()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SECRET: &[u8] = b"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    #[test]
    fn software_keys_are_off_unless_explicitly_opted_in() {
        // Single test touching the variable, so parallel tests can't race on it.
        std::env::remove_var(SOFTWARE_KEYS_OPT_IN_ENV);
        assert!(!software_keys_allowed());
        std::env::set_var(SOFTWARE_KEYS_OPT_IN_ENV, "true");
        assert!(!software_keys_allowed());
        std::env::set_var(SOFTWARE_KEYS_OPT_IN_ENV, "1");
        assert!(software_keys_allowed());
        std::env::remove_var(SOFTWARE_KEYS_OPT_IN_ENV);
    }

    #[test]
    fn a_frame_round_trips_its_protection_key_reference_and_ciphertext() {
        let blob = frame(Protection::Tpm, b"key-name", b"ciphertext").unwrap();
        assert_eq!(unframe(&blob).unwrap(), (Protection::Tpm, &b"key-name"[..], &b"ciphertext"[..]));
    }

    #[test]
    fn a_frame_records_each_protection_distinctly() {
        for protection in [Protection::SecureEnclave, Protection::Tpm, Protection::Software] {
            let blob = frame(protection, b"", b"c").unwrap();
            assert_eq!(unframe(&blob).unwrap().0, protection);
        }
    }

    #[test]
    fn unframe_refuses_an_unknown_protection_tag() {
        let mut blob = frame(Protection::Tpm, b"k", b"c").unwrap();
        blob[MAGIC.len()] = 0;
        assert_eq!(unframe(&blob).unwrap_err(), "not a sealed key");
    }

    #[test]
    fn unframe_refuses_bad_magic_truncation_and_missing_ciphertext() {
        let blob = frame(Protection::Tpm, b"key", b"c").unwrap();
        let mut bad_magic = blob.clone();
        bad_magic[0] = b'X';
        for bad in [&bad_magic[..], &blob[..HEADER_LEN - 1], &blob[..HEADER_LEN + 3], b""] {
            assert!(unframe(bad).is_err(), "accepted {:?}", bad);
        }
    }

    #[test]
    fn opening_never_falls_back_from_the_recorded_protection() {
        // A hardware blob whose key is gone must fail, never be retried as software.
        let blob = frame(Protection::Tpm, b"elefant-rumble-gone", b"ciphertext").unwrap();
        let err = open(&blob).unwrap_err();
        assert!(!err.contains("software"), "fell back to the software key: {}", err);
    }

    #[test]
    fn seal_without_hardware_or_opt_in_refuses() {
        if cfg!(any(target_os = "macos", windows)) {
            return; // these have a hardware path; this pins the platforms that don't
        }
        assert!(seal(SECRET, false).unwrap_err().contains("software keys are not enabled"));
    }

    #[test]
    fn the_software_key_opens_what_it_sealed() {
        let identity = x25519::Identity::generate();
        let sealed = software::seal_with(&identity, SECRET).unwrap();
        assert_eq!(&software::open_with(&identity, &sealed).unwrap()[..], SECRET);
    }

    #[test]
    fn another_software_key_cannot_open_it() {
        let sealed = software::seal_with(&x25519::Identity::generate(), SECRET).unwrap();
        assert!(software::open_with(&x25519::Identity::generate(), &sealed).is_err());
    }

    #[test]
    fn the_software_label_says_it_is_not_hardware_protected() {
        assert_eq!(Protection::Software.label(), "Software key (not hardware-protected)");
    }

    /// Every Apple Silicon Mac has a Secure Enclave.
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    #[test]
    fn the_secure_enclave_opens_what_it_sealed_and_nothing_else() {
        let (protection, blob) = seal(SECRET, false).unwrap();
        assert_eq!(protection, Protection::SecureEnclave);
        let (opened_with, secret) = open(&blob).unwrap();
        assert_eq!((opened_with, &secret[..]), (Protection::SecureEnclave, SECRET));

        let (_, other) = seal(SECRET, false).unwrap();
        let (_, other_key, _) = unframe(&other).unwrap();
        let (_, _, ciphertext) = unframe(&blob).unwrap();
        let swapped = frame(Protection::SecureEnclave, other_key, ciphertext).unwrap();
        assert!(open(&swapped).is_err(), "another Secure Enclave key opened the secret");
    }
}
