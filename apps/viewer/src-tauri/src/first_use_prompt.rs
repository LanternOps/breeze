//! The native first-connection question (see `known_servers`).
//!
//! An OS dialog, not a page: nothing in a webview can answer it. Cancel is the
//! default button, so Return or Escape never connects. Only an explicit choice
//! of the connect button answers Allow; a dialog that cannot be shown answers
//! Cancel (the [`Answer`] is dropped).
//!
//! - macOS: `CFUserNotificationDisplayAlert`, shown by the system from a worker
//!   thread, so the app's own run loop is never nested.
//! - Windows: `MessageBoxW` on a worker thread, OK/Cancel with Cancel default.
//! - Linux: a non-modal GTK message dialog on the main thread, answered from
//!   its `response` signal through a worker thread (no nested main loop, no
//!   window built inside the signal handler).

use crate::known_servers::{prompt_text, Answer, ServerOrigin};

/// Asks the user about a first connection to `origin` and answers through
/// `answer`, possibly later and from another thread.
pub fn ask(app: &tauri::AppHandle, origin: &ServerOrigin, answer: Answer) {
    let (title, message) = prompt_text(origin);
    platform::ask(app, title, message, answer);
}

#[cfg(target_os = "macos")]
mod platform {
    use super::Answer;
    use std::ffi::c_void;

    type CFStringRef = *const c_void;
    const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
    const K_CF_USER_NOTIFICATION_CAUTION_ALERT_LEVEL: usize = 2;
    /// The response to the alternate button, which is "Connect" here.
    const K_CF_USER_NOTIFICATION_ALTERNATE_RESPONSE: usize = 1;

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFStringCreateWithBytes(
            alloc: *const c_void,
            bytes: *const u8,
            num_bytes: isize,
            encoding: u32,
            is_external_representation: u8,
        ) -> CFStringRef;
        fn CFRelease(cf: *const c_void);
        fn CFUserNotificationDisplayAlert(
            timeout: f64,
            flags: usize,
            icon_url: *const c_void,
            sound_url: *const c_void,
            localization_url: *const c_void,
            alert_header: CFStringRef,
            alert_message: CFStringRef,
            default_button_title: CFStringRef,
            alternate_button_title: CFStringRef,
            other_button_title: CFStringRef,
            response_flags: *mut usize,
        ) -> i32;
    }

    struct CfString(CFStringRef);

    impl CfString {
        fn new(text: &str) -> Option<Self> {
            // SAFETY: `text` is valid UTF-8 for its length; CF copies it.
            let raw = unsafe {
                CFStringCreateWithBytes(
                    std::ptr::null(),
                    text.as_ptr(),
                    text.len() as isize,
                    K_CF_STRING_ENCODING_UTF8,
                    0,
                )
            };
            (!raw.is_null()).then_some(Self(raw))
        }
    }

    impl Drop for CfString {
        fn drop(&mut self) {
            // SAFETY: created by CFStringCreateWithBytes, released once.
            unsafe { CFRelease(self.0) }
        }
    }

    /// Blocks until the user answers. `true` only for the Connect button.
    fn show(title: &str, message: &str) -> bool {
        let (Some(title), Some(message), Some(cancel), Some(connect)) = (
            CfString::new(title),
            CfString::new(message),
            CfString::new("Cancel"),
            CfString::new("Connect"),
        ) else {
            eprintln!("Could not build the first-connection question");
            return false;
        };
        let mut response: usize = usize::MAX;
        // SAFETY: every string outlives the call; the URLs may be null.
        let status = unsafe {
            CFUserNotificationDisplayAlert(
                0.0,
                K_CF_USER_NOTIFICATION_CAUTION_ALERT_LEVEL,
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null(),
                title.0,
                message.0,
                // The default button (Return) is Cancel.
                cancel.0,
                connect.0,
                std::ptr::null(),
                &mut response,
            )
        };
        if status != 0 {
            eprintln!("The first-connection question could not be shown ({status})");
            return false;
        }
        response & 0x3 == K_CF_USER_NOTIFICATION_ALTERNATE_RESPONSE
    }

    pub fn ask(_app: &tauri::AppHandle, title: String, message: String, answer: Answer) {
        let spawned = std::thread::Builder::new()
            .name("first-use-prompt".to_string())
            .spawn(move || answer.give(show(&title, &message)));
        if let Err(err) = spawned {
            // The answer moved into the closure and is dropped: Cancel.
            eprintln!("Could not ask about a first connection: {err}");
        }
    }
}

#[cfg(windows)]
mod platform {
    use super::Answer;
    use std::ffi::c_void;

    const MB_OKCANCEL: u32 = 0x0000_0001;
    const MB_ICONWARNING: u32 = 0x0000_0030;
    const MB_DEFBUTTON2: u32 = 0x0000_0100;
    const MB_SETFOREGROUND: u32 = 0x0001_0000;
    const MB_TOPMOST: u32 = 0x0004_0000;
    const IDOK: i32 = 1;

    #[link(name = "user32")]
    extern "system" {
        fn MessageBoxW(hwnd: *mut c_void, text: *const u16, caption: *const u16, utype: u32)
            -> i32;
    }

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    /// Blocks until the user answers. `true` only for OK.
    fn show(title: &str, message: &str) -> bool {
        let text = wide(&format!("{message}\n\nChoose OK to connect."));
        let caption = wide(title);
        // SAFETY: both buffers are NUL-terminated and outlive the call.
        let result = unsafe {
            MessageBoxW(
                std::ptr::null_mut(),
                text.as_ptr(),
                caption.as_ptr(),
                // Cancel (the second button) is the default.
                MB_OKCANCEL | MB_ICONWARNING | MB_DEFBUTTON2 | MB_SETFOREGROUND | MB_TOPMOST,
            )
        };
        result == IDOK
    }

    pub fn ask(_app: &tauri::AppHandle, title: String, message: String, answer: Answer) {
        let spawned = std::thread::Builder::new()
            .name("first-use-prompt".to_string())
            .spawn(move || answer.give(show(&title, &message)));
        if let Err(err) = spawned {
            eprintln!("Could not ask about a first connection: {err}");
        }
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use super::Answer;
    use gtk::prelude::*;
    use std::cell::RefCell;

    fn show(title: &str, message: &str, answer: Answer) {
        let dialog = gtk::MessageDialog::new(
            None::<&gtk::Window>,
            gtk::DialogFlags::empty(),
            gtk::MessageType::Warning,
            gtk::ButtonsType::None,
            title,
        );
        dialog.set_title(title);
        dialog.set_secondary_text(Some(message));
        dialog.add_button("Cancel", gtk::ResponseType::Cancel);
        dialog.add_button("Connect", gtk::ResponseType::Accept);
        dialog.set_default_response(gtk::ResponseType::Cancel);
        dialog.set_keep_above(true);
        dialog.set_position(gtk::WindowPosition::Center);
        let answer = RefCell::new(Some(answer));
        dialog.connect_response(move |dialog, response| {
            if let Some(answer) = answer.borrow_mut().take() {
                let allowed = response == gtk::ResponseType::Accept;
                // Answered from another thread, so opening the session window
                // is queued for a later main-loop tick instead of running
                // inside this signal handler.
                let spawned = std::thread::Builder::new()
                    .name("first-use-answer".to_string())
                    .spawn(move || answer.give(allowed));
                if let Err(err) = spawned {
                    // The answer is dropped with the closure: Cancel.
                    eprintln!("Could not act on the first-connection answer: {err}");
                }
            }
            // SAFETY: the dialog is ours and not used after this.
            unsafe { dialog.destroy() };
        });
        dialog.show_all();
        dialog.present();
    }

    pub fn ask(app: &tauri::AppHandle, title: String, message: String, answer: Answer) {
        // GTK only on the main thread. On a failure the closure, and the answer
        // in it, is dropped: Cancel.
        if let Err(err) = app.run_on_main_thread(move || show(&title, &message, answer)) {
            eprintln!("Could not ask about a first connection: {err}");
        }
    }
}

#[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
mod platform {
    use super::Answer;

    pub fn ask(_app: &tauri::AppHandle, _title: String, _message: String, answer: Answer) {
        eprintln!("No first-connection question on this platform; not connecting");
        drop(answer);
    }
}
