// Copyright 2026 AIVory, Inc.
// SPDX-License-Identifier: Apache-2.0
// Windows file association: .slaide → this exe (per-user, no admin).
// `slaide-view --register` / `--unregister`.

#[cfg(windows)]
pub fn register() -> std::io::Result<()> {
    use winreg::enums::*;
    use winreg::RegKey;

    let exe = std::env::current_exe()?;
    let exe = exe.to_string_lossy().to_string();
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let classes = hkcu.open_subkey_with_flags("Software\\Classes", KEY_WRITE)?;

    // .slaide -> ProgId
    let (ext, _) = classes.create_subkey(".slaide")?;
    ext.set_value("", &"Slaide.Deck")?;

    // .slaidec (compressed, self-contained deck bundle) -> same ProgId
    let (extc, _) = classes.create_subkey(".slaidec")?;
    extc.set_value("", &"Slaide.Deck")?;

    // ProgId description
    let (prog, _) = classes.create_subkey("Slaide.Deck")?;
    prog.set_value("", &"Slaide Presentation")?;

    let (icon, _) = classes.create_subkey("Slaide.Deck\\DefaultIcon")?;
    icon.set_value("", &format!("{exe},0"))?;

    let (cmd, _) = classes.create_subkey("Slaide.Deck\\shell\\open\\command")?;
    cmd.set_value("", &format!("\"{exe}\" \"%1\""))?;

    // "Open with → Slaide" for .pptx / .key. The Applications key only lists this exe as a
    // candidate; it never touches the .pptx / .key keys, so PowerPoint stays the default.
    if let Some(app) = app_key_name() {
        let (a, _) = classes.create_subkey(&app)?;
        a.set_value("FriendlyAppName", &"Slaide")?;
        let (types, _) = classes.create_subkey(format!("{app}\\SupportedTypes"))?;
        for t in [".slaide", ".slaidec", ".pptx", ".key"] {
            types.set_value(t, &"")?;
        }
        let (acmd, _) = classes.create_subkey(format!("{app}\\shell\\open\\command"))?;
        acmd.set_value("", &format!("\"{exe}\" \"%1\""))?;
    }

    notify_shell();
    Ok(())
}

/// `Applications\<exe file name>` — Windows keys "Open with" entries by the exe's file name.
#[cfg(windows)]
fn app_key_name() -> Option<String> {
    let exe = std::env::current_exe().ok()?;
    Some(format!("Applications\\{}", exe.file_name()?.to_str()?))
}

#[cfg(windows)]
pub fn unregister() -> std::io::Result<()> {
    use winreg::enums::*;
    use winreg::RegKey;
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    if let Ok(classes) = hkcu.open_subkey_with_flags("Software\\Classes", KEY_WRITE) {
        let _ = classes.delete_subkey_all("Slaide.Deck");
        let _ = classes.delete_subkey_all(".slaide");
        let _ = classes.delete_subkey_all(".slaidec");
        if let Some(app) = app_key_name() {
            let _ = classes.delete_subkey_all(app);
        }
    }
    notify_shell();
    Ok(())
}

#[cfg(windows)]
fn notify_shell() {
    // SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, 0, 0) so Explorer picks up the icon/assoc.
    #[link(name = "shell32")]
    extern "system" {
        fn SHChangeNotify(wEventId: i32, uFlags: u32, dwItem1: *const std::ffi::c_void, dwItem2: *const std::ffi::c_void);
    }
    unsafe { SHChangeNotify(0x0800_0000, 0x0000, std::ptr::null(), std::ptr::null()) };
}

#[cfg(not(windows))]
pub fn register() -> std::io::Result<()> {
    eprintln!("File association registration is implemented for Windows only.");
    Ok(())
}

#[cfg(not(windows))]
pub fn unregister() -> std::io::Result<()> {
    Ok(())
}
