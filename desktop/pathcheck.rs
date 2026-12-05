use std::path::Path;
fn main() {
    println!("cwd={:?}", std::env::current_dir().unwrap());
    let path = Path::new("../.release-test/faz5f-fixtures/spotify-search-tarkan/upstream-2.json");
    println!("relative={} exists={}", path.display(), path.is_file());
    println!("canonical={:?}", path.canonicalize());
}
