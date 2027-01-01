//! This computer (#13240 W02, spec §3.6): the facts a person reads out to a
//! help desk, read on the computer itself so the tab works with no
//! connection. Nothing here leaves the device except through the person's
//! own "Copy" press; no token, no server identifier.

use std::net::IpAddr;
use std::time::Duration;

use serde::Serialize;

use crate::OsAccount;

/// One fixed disk.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Volume {
    pub mount: String,
    pub total_bytes: u64,
    pub free_bytes: u64,
}

/// What `get_this_computer` returns (`apps/helper/src/computer/useThisComputer.ts`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThisComputer {
    pub name: String,
    pub account: OsAccount,
    /// Non-loopback, non-link-local; IPv4 first.
    pub ip_addresses: Vec<String>,
    pub os_name: String,
    pub os_version: String,
    pub model: Option<String>,
    /// Read where a normal account may (macOS); else None and Assist uses the
    /// server's record.
    pub serial: Option<String>,
    /// RFC 3339, UTC.
    pub last_restart: Option<String>,
    /// Fixed disks only.
    pub storage: Vec<Volume>,
    pub memory_total_bytes: u64,
}

/// Longest model or serial kept (code points); longer ones are dropped.
const MAX_FACT: usize = 100;

/// The addresses a technician can reach or recognise: no loopback, no
/// link-local, no unspecified; duplicates dropped; IPv4 first, then IPv6, each
/// in the order the OS listed them.
pub fn filter_ip_addresses(addrs: impl IntoIterator<Item = IpAddr>) -> Vec<String> {
    let mut v4 = Vec::new();
    let mut v6 = Vec::new();
    for addr in addrs {
        if addr.is_loopback() || addr.is_unspecified() {
            continue;
        }
        match addr {
            IpAddr::V4(a) if !a.is_link_local() => v4.push(a.to_string()),
            // fe80::/10
            IpAddr::V6(a) if (a.segments()[0] & 0xffc0) != 0xfe80 => v6.push(a.to_string()),
            _ => continue,
        }
    }
    let mut out: Vec<String> = Vec::new();
    for a in v4.into_iter().chain(v6) {
        if !out.contains(&a) {
            out.push(a);
        }
    }
    out
}

/// Plain single-line text of at most [`MAX_FACT`] code points, trimmed.
fn plain_fact(s: &str) -> Option<String> {
    let s = s.trim();
    let bad = |c: char| {
        c.is_control()
            || matches!(c, '\u{00AD}' | '\u{061C}' | '\u{180E}' | '\u{200B}'..='\u{200F}' | '\u{2028}'..='\u{202E}' | '\u{2060}'..='\u{2069}' | '\u{FEFF}')
    };
    (!s.is_empty() && s.chars().count() <= MAX_FACT && !s.chars().any(bad)).then(|| s.to_string())
}

/// `IOPlatformSerialNumber` from `ioreg -rd1 -c IOPlatformExpertDevice`.
pub fn parse_ioreg_serial(out: &str) -> Option<String> {
    let line = out.lines().find(|l| l.contains("\"IOPlatformSerialNumber\""))?;
    let value = line.split_once('=')?.1.trim();
    plain_fact(value.strip_prefix('"')?.strip_suffix('"')?)
}

/// A network or remote file system (a share, not a disk in this computer).
/// Case-insensitive; FUSE mounts count when their driver reaches another
/// machine.
pub fn is_network_fs(file_system: &str) -> bool {
    const NETWORK_FS: &[&str] = &[
        // macOS
        "smbfs", "afpfs", "nfs", "webdav", "ftp", "macfuse", "osxfuse",
        // Linux (and the Windows names sysinfo may report)
        "cifs", "smb", "smb2", "smb3", "nfs4", "9p", "davfs", "glusterfs", "ceph", "afs", "lustre", "gfs2", "ocfs2",
        "ncpfs", "coda", "beegfs", "gpfs",
        // Remote FUSE drivers
        "fuse.sshfs", "sshfs", "fuse.rclone", "fuse.s3fs", "fuse.gcsfuse", "fuse.goofys", "fuse.davfs2",
        "fuse.gvfsd-fuse", "fuse.glusterfs", "fuse.cephfs", "fuse.juicefs", "fuse.curlftpfs",
    ];
    let fs = file_system.to_ascii_lowercase();
    NETWORK_FS.contains(&fs.as_str())
}

/// Whether a mounted volume is one of this computer's fixed disks, as a
/// person would name them: no removable media, no network shares or remote
/// FUSE mounts, no system or virtual mounts.
pub fn keep_volume(os: &str, mount: &str, file_system: &str, removable: bool) -> bool {
    if removable || is_network_fs(file_system) {
        return false;
    }
    match os {
        // APFS lists the system's own volumes (Data, VM, Preboot, ...) beside
        // "/"; they share its container, so only "/" and /Volumes/* count.
        "macos" => mount == "/" || mount.starts_with("/Volumes/"),
        "linux" => {
            const VIRTUAL_FS: &[&str] =
                &["tmpfs", "devtmpfs", "squashfs", "overlay", "proc", "sysfs", "ramfs", "efivarfs", "autofs", "fuse.snapfuse"];
            const SYSTEM_MOUNTS: &[&str] = &["/boot", "/snap", "/run", "/sys", "/proc", "/dev", "/var/lib/docker", "/var/snap"];
            !VIRTUAL_FS.contains(&file_system)
                && !SYSTEM_MOUNTS.iter().any(|m| mount == *m || mount.starts_with(&format!("{m}/")))
        }
        _ => true,
    }
}

fn os_key() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else {
        "linux"
    }
}

/// How long a fact command may run before it is killed.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const COMMAND_TIMEOUT: Duration = Duration::from_secs(3);
/// The most stdout kept from a fact command (the rest is read and dropped).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const COMMAND_OUTPUT_CAP: usize = 64 * 1024;

/// Run a fixed command (absolute path, fixed arguments) and return its stdout
/// when it succeeds within `timeout`, keeping at most `cap` bytes. A command
/// still running at the timeout is killed and gives None.
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
fn run_bounded(cmd: &str, args: &[&str], timeout: Duration, cap: usize) -> Option<String> {
    use std::io::Read;
    use std::process::{Command, Stdio};
    use std::time::Instant;

    let mut child =
        Command::new(cmd).args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
    let mut stdout = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut kept = Vec::new();
        let _ = (&mut stdout).take(cap as u64).read_to_end(&mut kept);
        // Drain the rest so the command is never blocked on a full pipe.
        let _ = std::io::copy(&mut stdout, &mut std::io::sink());
        kept
    });
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let kept = reader.join().ok()?;
                return status.success().then(|| String::from_utf8_lossy(&kept).into_owned());
            }
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                // The reader ends with the pipe; it is not waited for.
                return None;
            }
        }
    }
}

/// Model and serial, where a normal account can read them.
fn model_and_serial() -> (Option<String>, Option<String>) {
    #[cfg(target_os = "macos")]
    {
        let run = |cmd: &str, args: &[&str]| run_bounded(cmd, args, COMMAND_TIMEOUT, COMMAND_OUTPUT_CAP);
        let model = run("/usr/sbin/sysctl", &["-n", "hw.model"]).and_then(|m| plain_fact(&m));
        let serial =
            run("/usr/sbin/ioreg", &["-rd1", "-c", "IOPlatformExpertDevice"]).and_then(|o| parse_ioreg_serial(&o));
        (model, serial)
    }
    #[cfg(target_os = "windows")]
    {
        (windows_bios_product_name().and_then(|m| plain_fact(&m)), None)
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let model = std::fs::read_to_string("/sys/class/dmi/id/product_name").ok().and_then(|m| plain_fact(&m));
        (model, None)
    }
}

/// `HKLM\HARDWARE\DESCRIPTION\System\BIOS\SystemProductName` (readable by any account).
#[cfg(target_os = "windows")]
fn windows_bios_product_name() -> Option<String> {
    use windows::core::w;
    use windows::Win32::System::Registry::{RegGetValueW, HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ};

    let mut buf = [0u16; 256];
    let mut len = (buf.len() * std::mem::size_of::<u16>()) as u32;
    // SAFETY: `buf` outlives the call and `len` is its size in bytes;
    // RRF_RT_REG_SZ makes the API null-terminate the string it writes.
    let status = unsafe {
        RegGetValueW(
            HKEY_LOCAL_MACHINE,
            w!("HARDWARE\\DESCRIPTION\\System\\BIOS"),
            w!("SystemProductName"),
            RRF_RT_REG_SZ,
            None,
            Some(buf.as_mut_ptr().cast()),
            Some(&mut len as *mut u32),
        )
    };
    if status.is_err() {
        return None;
    }
    let chars = (len as usize / std::mem::size_of::<u16>()).min(buf.len());
    let s = String::from_utf16_lossy(&buf[..chars]);
    Some(s.trim_end_matches('\0').to_string())
}

/// The system as shown: name, then version. Windows Server reports the version
/// numbers of the desktop Windows of its time (Server 2022 is 10.0, Server 2025
/// counts as 11), so a server goes by its product name (#13772). Other systems
/// keep `name` and `version`.
fn shown_os(name: Option<String>, version: Option<String>, product: Option<String>) -> (String, String) {
    let name = name.and_then(|n| plain_fact(&n)).unwrap_or_default();
    let version = version.and_then(|v| plain_fact(&v)).unwrap_or_default();
    match product.and_then(|p| plain_fact(&p)) {
        Some(product) if name == "Windows" && product.starts_with("Windows Server") => {
            // `10 (20348)`: only the build says something here.
            let build = version.find('(').map(|at| version[at..].to_string()).unwrap_or_default();
            (product, build)
        }
        _ => (name, version),
    }
}

fn read_this_computer() -> ThisComputer {
    use sysinfo::{Disks, Networks, System};

    let mut sys = System::new();
    sys.refresh_memory();

    let networks = Networks::new_with_refreshed_list();
    let ip_addresses =
        filter_ip_addresses(networks.iter().flat_map(|(_, data)| data.ip_networks().iter().map(|n| n.addr)));

    let os = os_key();
    let disks = Disks::new_with_refreshed_list();
    let mut storage: Vec<Volume> = disks
        .iter()
        .filter(|d| {
            keep_volume(os, &d.mount_point().to_string_lossy(), &d.file_system().to_string_lossy(), d.is_removable())
        })
        .map(|d| Volume {
            mount: d.mount_point().to_string_lossy().into_owned(),
            total_bytes: d.total_space(),
            free_bytes: d.available_space(),
        })
        .filter(|v| v.total_bytes > 0)
        .collect();
    storage.sort_by(|a, b| a.mount.cmp(&b.mount));
    storage.dedup_by(|a, b| a.mount == b.mount);

    let boot = System::boot_time();
    let last_restart =
        if boot > 0 { i64::try_from(boot).ok().and_then(crate::timestamp::rfc3339_secs_z_from_unix) } else { None };

    let (model, serial) = model_and_serial();
    let (os_name, os_version) = shown_os(System::name(), System::os_version(), System::long_os_version());

    ThisComputer {
        name: System::host_name().and_then(|n| plain_fact(&n)).unwrap_or_default(),
        account: crate::current_os_account(),
        ip_addresses,
        os_name,
        os_version,
        model,
        serial,
        last_restart,
        storage,
        memory_total_bytes: sys.total_memory(),
    }
}

/// The local facts for This computer and Home's computer card. Refused to
/// `message-*` windows. Read off the main thread (it starts `ioreg` and
/// `sysctl` on macOS); nothing is sent anywhere.
#[tauri::command]
pub async fn get_this_computer(window: tauri::WebviewWindow) -> Result<ThisComputer, String> {
    crate::ipc::message::deny_message_window(window.label())?;
    tauri::async_runtime::spawn_blocking(read_this_computer)
        .await
        .map_err(|e| format!("could not read this computer's details: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_windows_server_is_shown_by_its_product_name() {
        let shown = |name: &str, version: &str, product: Option<&str>| {
            let (name, version) = shown_os(Some(name.into()), Some(version.into()), product.map(Into::into));
            format!("{name} {version}").trim().to_string()
        };
        // Windows Server 2022, then 2025, whose build counts as Windows 11.
        assert_eq!(
            shown("Windows", "10 (20348)", Some("Windows Server 2022 Standard")),
            "Windows Server 2022 Standard (20348)"
        );
        assert_eq!(
            shown("Windows", "11 (26100)", Some("Windows Server 2025 Datacenter")),
            "Windows Server 2025 Datacenter (26100)"
        );
        // Desktop Windows and the other systems as before.
        assert_eq!(shown("Windows", "11 (26200)", Some("Windows 11 Pro")), "Windows 11 (26200)");
        assert_eq!(shown("Windows", "10 (19045)", None), "Windows 10 (19045)");
        assert_eq!(shown("Ubuntu", "24.04", Some("Linux (Ubuntu 24.04)")), "Ubuntu 24.04");
        assert_eq!(shown_os(None, None, Some("Windows Server 2022 Standard".into())), (String::new(), String::new()));
    }

    #[test]
    fn ip_addresses_skip_loopback_and_link_local() {
        let addrs: Vec<IpAddr> = ["127.0.0.1", "169.254.3.4", "fe80::1", "10.0.4.23", "2001:db8::5"]
            .iter()
            .map(|a| a.parse().unwrap())
            .collect();
        assert_eq!(filter_ip_addresses(addrs), vec!["10.0.4.23", "2001:db8::5"]);
    }

    #[test]
    fn ip_addresses_put_ipv4_first_and_drop_duplicates_and_unspecified() {
        let addrs: Vec<IpAddr> = ["2001:db8::5", "::1", "0.0.0.0", "192.168.1.7", "::", "192.168.1.7", "fe80::abcd:1"]
            .iter()
            .map(|a| a.parse().unwrap())
            .collect();
        assert_eq!(filter_ip_addresses(addrs), vec!["192.168.1.7", "2001:db8::5"]);
    }

    const IOREG: &str = r#"+-o J314sAP  <class IOPlatformExpertDevice, id 0x100000253, registered, matched, active, busy 0 (122 ms), retain 39>
    {
      "IOPlatformUUID" = "4C4C4544-0000-1111-2222-333344445555"
      "IOPlatformSerialNumber" = "C02XK0AAJGH5"
      "manufacturer" = <"Apple Inc.">
      "model" = <"MacBookPro18,3">
    }
"#;

    #[test]
    fn parse_ioreg_serial() {
        assert_eq!(super::parse_ioreg_serial(IOREG).as_deref(), Some("C02XK0AAJGH5"));
        assert_eq!(super::parse_ioreg_serial("no serial here"), None);
        assert_eq!(super::parse_ioreg_serial(r#""IOPlatformSerialNumber" = """#), None, "empty is unknown");
        assert_eq!(
            super::parse_ioreg_serial("\"IOPlatformSerialNumber\" = \"AB\u{202E}CD\""),
            None,
            "a value with control or bidi characters is not shown"
        );
    }

    #[test]
    fn fixed_volumes_only() {
        assert!(keep_volume("windows", "C:\\", "NTFS", false));
        assert!(!keep_volume("windows", "E:\\", "FAT32", true), "removable");
        assert!(keep_volume("macos", "/", "apfs", false));
        assert!(!keep_volume("macos", "/System/Volumes/Data", "apfs", false), "the system's own APFS volumes");
        assert!(!keep_volume("macos", "/System/Volumes/VM", "apfs", false));
        assert!(keep_volume("macos", "/Volumes/Work", "apfs", false));
        assert!(keep_volume("linux", "/", "ext4", false));
        assert!(keep_volume("linux", "/home", "xfs", false));
        assert!(!keep_volume("linux", "/boot/efi", "vfat", false));
        assert!(!keep_volume("linux", "/snap/core/1", "squashfs", false));
        assert!(!keep_volume("linux", "/run/user/1000", "tmpfs", false));
        assert!(!keep_volume("linux", "/var/lib/docker/overlay2/x", "overlay", false));
    }

    /// A network share or remote FUSE mount is not one of this computer's
    /// fixed disks (and reading it can stall on a dead server).
    #[test]
    fn network_and_remote_mounts_are_not_fixed_disks() {
        let cases: &[(&str, &str, &str)] = &[
            ("macos", "/Volumes/Share", "smbfs"),
            ("macos", "/Volumes/Old", "afpfs"),
            ("macos", "/Volumes/Exports", "nfs"),
            ("macos", "/Volumes/dav.example.test", "webdav"),
            ("macos", "/Volumes/ftp.example.test", "ftp"),
            ("macos", "/Volumes/Remote", "macfuse"),
            ("macos", "/Volumes/Remote", "osxfuse"),
            ("linux", "/mnt/share", "cifs"),
            ("linux", "/mnt/share", "smb3"),
            ("linux", "/mnt/share", "smbfs"),
            ("linux", "/mnt/nfs", "nfs"),
            ("linux", "/mnt/nfs", "nfs4"),
            ("linux", "/home/me/remote", "fuse.sshfs"),
            ("linux", "/mnt/host", "9p"),
            ("linux", "/mnt/cloud", "fuse.rclone"),
            ("linux", "/mnt/bucket", "fuse.s3fs"),
            ("linux", "/mnt/dav", "davfs"),
            ("linux", "/mnt/gluster", "glusterfs"),
            ("linux", "/mnt/ceph", "ceph"),
            ("linux", "/mnt/afs", "afs"),
            ("linux", "/run/user/1000/gvfs", "fuse.gvfsd-fuse"),
            ("windows", "Z:\\", "SMB"),
        ];
        for (os, mount, fs) in cases {
            assert!(!keep_volume(os, mount, fs, false), "{os} {mount} {fs} is a network mount");
            assert!(is_network_fs(fs), "{fs}");
        }
        // Local file systems stay.
        for fs in ["apfs", "hfs", "ext4", "xfs", "btrfs", "NTFS", "exfat", "fuse.ntfs-3g"] {
            assert!(!is_network_fs(fs), "{fs} is local");
        }
        assert!(keep_volume("macos", "/Volumes/Backup", "exfat", false));
        assert!(keep_volume("linux", "/data", "btrfs", false));
    }

    #[cfg(unix)]
    #[test]
    fn bounded_command_times_out_and_caps_output() {
        use std::time::{Duration, Instant};
        assert_eq!(run_bounded("/bin/echo", &["hi"], Duration::from_secs(3), 1024).as_deref(), Some("hi\n"));
        // A wedged command is killed at the timeout.
        let started = Instant::now();
        assert_eq!(run_bounded("/bin/sleep", &["10"], Duration::from_millis(200), 1024), None);
        assert!(started.elapsed() < Duration::from_secs(3), "killed, not waited for");
        // Output past the cap is dropped (the command still runs to its end).
        let out = run_bounded("/usr/bin/seq", &["1", "100000"], Duration::from_secs(3), 1024).expect("seq");
        assert_eq!(out.len(), 1024);
        assert!(out.starts_with("1\n2\n"));
        // A failing command is None.
        assert_eq!(run_bounded("/usr/bin/false", &[], Duration::from_secs(3), 1024), None);
    }

    /// The command refuses `message-*` windows (technician-authored content)
    /// like every other privileged command (lib.rs
    /// `privileged_commands_refuse_message_card_windows` checks the same).
    /// Reading this computer never surfaces a window and never reaches the
    /// network: it is OS calls and fixed local paths only.
    #[test]
    fn this_computer_never_opens_a_window_or_fetches() {
        let prod = include_str!("this_computer.rs").split("\nmod tests {").next().unwrap();
        for forbidden in [
            "\"main\"",
            "show_window(",
            ".show()",
            "set_focus",
            "unminimize",
            "show_message_window",
            "WebviewWindowBuilder",
            "reqwest",
            "http://",
            "https://",
            "TcpStream",
        ] {
            assert!(!prod.contains(forbidden), "this_computer.rs contains {forbidden}");
        }
    }

    #[test]
    fn get_this_computer_is_denied_to_message_windows() {
        let src = include_str!("this_computer.rs");
        let src = src.split("\nmod tests {").next().unwrap();
        let start = src.find("pub async fn get_this_computer(").expect("command");
        let body = &src[start..start + src[start..].find("\n}\n").unwrap()];
        let guard = body.find("deny_message_window(window.label())?").expect("the guard");
        assert!(guard < body.find("spawn_blocking").expect("the read"), "the guard runs before anything is read");
        assert!(crate::ipc::message::deny_message_window("message-1").is_err());
        assert!(crate::ipc::message::deny_message_window("main").is_ok());
        let lib = include_str!("lib.rs");
        assert!(lib.contains("            this_computer::get_this_computer,\n"), "registered");
    }

    #[test]
    fn this_computer_wire_keys() {
        let c = ThisComputer {
            name: "DANA-LT-042".into(),
            account: crate::os_account_from("dlopez".into(), Some("Dana Lopez".into())),
            ip_addresses: vec!["10.0.4.23".into()],
            os_name: "Windows".into(),
            os_version: "11 23H2".into(),
            model: None,
            serial: None,
            last_restart: Some("2026-12-01T08:14:00Z".into()),
            storage: vec![Volume { mount: "C:\\".into(), total_bytes: 2, free_bytes: 1 }],
            memory_total_bytes: 16,
        };
        let v = serde_json::to_value(&c).unwrap();
        let mut keys: Vec<&str> = v.as_object().unwrap().keys().map(String::as_str).collect();
        keys.sort();
        assert_eq!(
            keys,
            ["account", "ipAddresses", "lastRestart", "memoryTotalBytes", "model", "name", "osName", "osVersion", "serial", "storage"]
        );
        assert_eq!(v["storage"][0], serde_json::json!({ "mount": "C:\\", "totalBytes": 2, "freeBytes": 1 }));
        assert_eq!(v["account"]["realName"], "Dana Lopez");

        // The webview's contract (`useThisComputer.ts` `ThisComputer`) has the same keys.
        let ts = include_str!("../../src/computer/useThisComputer.ts");
        let start = ts.find("export interface ThisComputer {").expect("TS interface");
        let body = &ts[start..start + ts[start..].find("\n}\n").unwrap()];
        let mut ts_keys: Vec<&str> = body
            .lines()
            .filter(|l| l.starts_with("  ") && !l.starts_with("   "))
            .filter_map(|l| l.trim().split_once(':').map(|(k, _)| k))
            .collect();
        ts_keys.sort();
        assert_eq!(ts_keys, keys, "ThisComputer vs useThisComputer.ts");
    }
}
