//! Publish a completely written file in the approved directory. Creation
//! never clobbers a racing writer. Replacement verifies its preimage again
//! after writing the temporary file and just before the atomic rename.
use super::{CancellationToken, Edit, Metadata, Path, PinnedDirectory, EXISTS, UNAVAILABLE};
use std::{fs::File, io::Write};

const FAILED: &str =
    "Cannot apply file change. Check the directory permissions and available space.";

fn stage(file: &mut File, text: &str, _edit: &Edit) -> Result<(), &'static str> {
    file.write_all(text.as_bytes()).map_err(|_| FAILED)?;
    #[cfg(unix)]
    if let Some(source) = &_edit.before {
        use std::os::unix::fs::PermissionsExt;
        let mode = source.meta.permissions().mode() & 0o777;
        file.set_permissions(std::fs::Permissions::from_mode(mode))
            .map_err(|_| FAILED)?;
    }
    file.sync_all().map_err(|_| FAILED)
}

pub(super) use local::{commit, require_absent, same_file};

#[cfg(unix)]
mod local {
    use super::super::{split, CHANGED};
    use super::*;
    use rustix::fs::{linkat, openat, renameat, statat, unlinkat, AtFlags, Mode, OFlags};
    use std::os::unix::fs::MetadataExt;

    pub(crate) fn same_file(a: &Metadata, b: &Metadata) -> bool {
        a.dev() == b.dev() && a.ino() == b.ino() && a.mode() == b.mode()
    }

    pub(crate) fn require_absent(
        directory: &PinnedDirectory,
        _: &Path,
        path: &str,
    ) -> Result<(), &'static str> {
        match statat(directory.handle(), split(path).1, AtFlags::SYMLINK_NOFOLLOW) {
            Err(rustix::io::Errno::NOENT) => Ok(()),
            Err(_) => Err(UNAVAILABLE),
            Ok(_) => Err(EXISTS),
        }
    }

    struct Staged<'a> {
        directory: &'a File,
        name: String,
    }

    impl Drop for Staged<'_> {
        fn drop(&mut self) {
            let _ = unlinkat(self.directory, self.name.as_str(), AtFlags::empty());
        }
    }

    fn same_entry(parent: &File, name: &str, meta: &Metadata) -> Result<(), &'static str> {
        let stat = statat(parent, name, AtFlags::SYMLINK_NOFOLLOW).map_err(|_| CHANGED)?;
        if stat.st_dev as u64 != meta.dev()
            || stat.st_ino as u64 != meta.ino()
            || stat.st_nlink != 1
        {
            return Err(CHANGED);
        }
        Ok(())
    }

    pub(crate) fn commit(edit: &Edit, cancel: &CancellationToken) -> Result<(), &'static str> {
        let dir = edit.directory.handle();
        let name = split(&edit.path).1;
        let Some(text) = &edit.after else {
            same_entry(dir, name, &edit.before.as_ref().ok_or(FAILED)?.meta)?;
            return unlinkat(dir, name, AtFlags::empty()).map_err(|_| FAILED);
        };

        let tmp_name = format!(".ollie-edit-{}", uuid::Uuid::new_v4());
        let flags =
            OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC;
        let mut file = File::from(
            openat(dir, tmp_name.as_str(), flags, Mode::RUSR | Mode::WUSR).map_err(|_| FAILED)?,
        );
        let temp = Staged {
            directory: dir,
            name: tmp_name,
        };
        stage(&mut file, text, edit)?;
        edit.recheck(cancel)?;
        let source = temp.name.as_str();
        same_entry(dir, source, &file.metadata().map_err(|_| FAILED)?)?;
        if let Some(before) = &edit.before {
            same_entry(dir, name, &before.meta)?;
            renameat(dir, source, dir, name).map_err(|_| FAILED)
        } else {
            // Linking an unpublished inode is an atomic create-if-absent,
            // including when the conflicting entry is a dangling symlink.
            linkat(dir, source, dir, name, AtFlags::empty()).map_err(|err| {
                if err == rustix::io::Errno::EXIST {
                    EXISTS
                } else {
                    FAILED
                }
            })
        }
    }
}

#[cfg(windows)]
mod local {
    use super::*;
    use std::os::windows::fs::MetadataExt;

    pub(crate) fn same_file(a: &Metadata, b: &Metadata) -> bool {
        a.creation_time() == b.creation_time() && a.file_attributes() == b.file_attributes()
    }

    pub(crate) fn require_absent(
        _: &PinnedDirectory,
        root: &Path,
        path: &str,
    ) -> Result<(), &'static str> {
        match std::fs::symlink_metadata(root.join(path)) {
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(_) => Err(UNAVAILABLE),
            Ok(_) => Err(EXISTS),
        }
    }

    pub(crate) fn commit(edit: &Edit, cancel: &CancellationToken) -> Result<(), &'static str> {
        // edit.directory keeps the complete chain pinned against renames.
        let path = edit.root.join(&edit.path);
        let Some(text) = &edit.after else {
            return std::fs::remove_file(path).map_err(|_| FAILED);
        };
        let mut temp =
            tempfile::NamedTempFile::new_in(path.parent().ok_or(FAILED)?).map_err(|_| FAILED)?;
        stage(temp.as_file_mut(), text, edit)?;
        edit.recheck(cancel)?;
        if edit.before.is_some() {
            temp.persist(path).map_err(|_| FAILED)?;
        } else {
            temp.persist_noclobber(path).map_err(|err| {
                if err.error.kind() == std::io::ErrorKind::AlreadyExists {
                    EXISTS
                } else {
                    FAILED
                }
            })?;
        }
        Ok(())
    }
}
