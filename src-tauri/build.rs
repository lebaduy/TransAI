fn main() {
    #[cfg(windows)]
    if std::env::var_os("RC").is_none() {
        let kits_bin = std::path::Path::new(r"C:\Program Files (x86)\Windows Kits\10\bin");
        if let Ok(entries) = std::fs::read_dir(kits_bin) {
            let mut versions: Vec<String> = entries
                .filter_map(|e| e.ok())
                .filter_map(|e| e.file_name().into_string().ok())
                .collect();
            versions.sort();
            versions.reverse();
            for ver in versions {
                let candidate = kits_bin.join(&ver).join("x64").join("rc.exe");
                if candidate.is_file() {
                    std::env::set_var("RC", &candidate);
                    break;
                }
            }
        }
    }
    tauri_build::build();
}
