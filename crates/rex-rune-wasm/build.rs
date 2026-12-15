// In a stripped release the linker can drop unused instruction padding.
// Preserve debug builds' instruction offsets for the debugger.
fn main() {
    if std::env::var("TARGET").as_deref() == Ok("wasm32-unknown-unknown")
        && std::env::var("PROFILE").as_deref() == Ok("release")
    {
        println!("cargo:rustc-link-arg-cdylib=--compress-relocations");
    }
}
