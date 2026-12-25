//! Keeps each CLI's whole process tree together so NOAH can stop all of it, and so Windows stops it
//! for us if NOAH itself exits or crashes.
//!
//! On Windows this is a Job Object with "kill on close": the job handle lives in NOAH, so when the
//! handle closes (normally, or because NOAH died) every process in the job ends. Elsewhere the CLI
//! starts in its own process group, which is signalled as a whole.

#[cfg(windows)]
mod imp {
    // The Windows API is C: these calls need `unsafe`. This module is the only place in NOAH that
    // allows it, and each call is checked for failure.
    #![allow(unsafe_code)]

    use std::io;
    use std::os::windows::io::RawHandle;

    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
        SetInformationJobObject, TerminateJobObject,
    };

    pub struct ProcessTree {
        job: HANDLE,
    }

    // The handle is a kernel object reference; Windows allows using it from any thread.
    unsafe impl Send for ProcessTree {}
    unsafe impl Sync for ProcessTree {}

    impl ProcessTree {
        pub fn new() -> io::Result<Self> {
            // SAFETY: null attributes and name are allowed and create an unnamed job.
            let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
            if job.is_null() {
                return Err(io::Error::last_os_error());
            }
            let tree = Self { job };
            // SAFETY: a zeroed limit structure is valid; only LimitFlags is set below.
            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            // SAFETY: the pointer and size describe `limits`, which outlives the call.
            let ok = unsafe {
                SetInformationJobObject(
                    tree.job,
                    JobObjectExtendedLimitInformation,
                    (&raw const limits).cast(),
                    size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                )
            };
            if ok == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(tree)
        }

        /// Adds a started process. Its children join the job automatically from then on.
        pub fn add(&self, process: RawHandle) -> io::Result<()> {
            // SAFETY: `process` is the live handle of a child NOAH just started and still owns.
            let ok = unsafe { AssignProcessToJobObject(self.job, process as HANDLE) };
            if ok == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        }

        /// Ends every process in the tree at once.
        pub fn kill(&self) {
            // SAFETY: the job handle is valid until drop. A failure means the processes are gone.
            unsafe {
                TerminateJobObject(self.job, 1);
            }
        }
    }

    impl Drop for ProcessTree {
        fn drop(&mut self) {
            // SAFETY: closed exactly once. Closing ends any process still in the job.
            unsafe {
                CloseHandle(self.job);
            }
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use std::io;
    use std::sync::atomic::{AtomicU32, Ordering};

    pub struct ProcessTree {
        group: AtomicU32,
    }

    impl ProcessTree {
        pub fn new() -> io::Result<Self> {
            Ok(Self {
                group: AtomicU32::new(0),
            })
        }

        /// The child was started with `process_group(0)`, so its group id is its pid.
        pub fn add(&self, pid: u32) -> io::Result<()> {
            self.group.store(pid, Ordering::SeqCst);
            Ok(())
        }

        pub fn kill(&self) {
            let group = self.group.load(Ordering::SeqCst);
            if group > 0 {
                // `kill` with a negative pid signals the whole group; no unsafe code is needed.
                let _ = std::process::Command::new("kill")
                    .args(["-KILL", &format!("-{group}")])
                    .status();
            }
        }
    }

    impl Drop for ProcessTree {
        fn drop(&mut self) {
            self.kill();
        }
    }
}

pub use imp::ProcessTree;
