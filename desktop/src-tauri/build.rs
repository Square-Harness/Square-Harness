// Compile the DeepInfra model pinned by the Python package into the launcher, so the app can
// tell when a saved scoped token was minted for another model (tokens are model-restricted).
use std::path::Path;

fn main() {
    let source = Path::new("../../mathagent/deepinfra.py");
    println!("cargo:rerun-if-changed={}", source.display());
    let text = std::fs::read_to_string(source).expect("read mathagent/deepinfra.py");
    let model = text
        .lines()
        .find_map(|line| {
            line.strip_prefix("MODEL = '")
                .and_then(|rest| rest.strip_suffix('\''))
        })
        .expect("mathagent/deepinfra.py must define MODEL = '...' on one line");
    println!("cargo:rustc-env=SH_BUNDLED_MODEL={model}");
    tauri_build::build()
}
