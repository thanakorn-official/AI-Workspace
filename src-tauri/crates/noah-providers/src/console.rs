//! Starts a program that the user works with in a console window of its own.

// The Windows API is C: these calls need `unsafe`.
#![cfg_attr(windows, allow(unsafe_code))]

use std::io;
use std::process::{Child, Command};

/// Starts a program. One for the console gets a window of its own, which it reads from and writes to; for any other
/// nothing is different.
///
/// Whoever started NOAH may have given it handles to read from and write to. A child would get those instead of its
/// window, and a shell whose input has ended closes at once. So they are set aside while it starts.
#[cfg(windows)]
pub fn start(command: &mut Command) -> io::Result<Child> {
    use std::os::windows::process::CommandExt;
    use std::sync::{Mutex, PoisonError};
    use windows_sys::Win32::System::Console::{
        GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, SetStdHandle,
    };
    use windows_sys::Win32::System::Threading::CREATE_NEW_CONSOLE;

    static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());
    let _only = ONE_AT_A_TIME.lock().unwrap_or_else(PoisonError::into_inner);
    command.creation_flags(CREATE_NEW_CONSOLE);
    let held = [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE].map(|which| {
        // SAFETY: these only read and replace a value of this process. Nothing is closed.
        let handle = unsafe { GetStdHandle(which) };
        unsafe { SetStdHandle(which, std::ptr::null_mut()) };
        (which, handle)
    });
    let started = command.spawn();
    for (which, handle) in held {
        // SAFETY: as above, with the value that was there before.
        unsafe { SetStdHandle(which, handle) };
    }
    started
}

#[cfg(not(windows))]
pub fn start(command: &mut Command) -> io::Result<Child> {
    command.spawn()
}
