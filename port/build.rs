//! Generates the embedded tokenizer data at build time (this crate is rebuilt per machine).
//!
//! - `$OUT_DIR/<encoding>.bin`: the ai-tokenizer vocabulary, read from the same encoding modules the
//!   JavaScript tokenizer loads. Each record is `u32 LE (rank | STRING_FLAG)`, `u16 LE len`, bytes.
//!   `STRING_FLAG` marks a token held in `stringEncoder`, the only table a whole-piece lookup reads.
//! - `$OUT_DIR/tables.rs`: Unicode general categories, from Perl's unicore inversion lists.

use std::collections::HashMap;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};

const STRING_FLAG: u32 = 1 << 31;

fn main() {
    napi_build::setup();
    let manifest = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let out = PathBuf::from(env::var("OUT_DIR").unwrap());
    let encodings = find_encodings(&manifest);
    println!("cargo:rerun-if-changed={}", encodings.display());
    for name in ["o200k_base", "claude"] {
        let file = find_prefixed(&encodings, &format!("{name}-"), ".cjs");
        println!("cargo:rerun-if-changed={}", file.display());
        let src = fs::read_to_string(&file).unwrap();
        fs::write(out.join(format!("{name}.bin")), vocab(&src)).unwrap();
    }
    let unicore = find_unicore();
    println!("cargo:rerun-if-changed={}", unicore.display());
    fs::write(out.join("tables.rs"), tables(&unicore)).unwrap();
    println!("cargo:rerun-if-changed=build.rs");
}

fn find_encodings(manifest: &Path) -> PathBuf {
    if let Ok(dir) = env::var("AI_TOKENIZER_ENCODINGS") {
        return PathBuf::from(dir);
    }
    for dir in manifest.ancestors() {
        let candidate = dir.join("node_modules/ai-tokenizer/dist/encoding");
        if candidate.is_dir() {
            return candidate;
        }
    }
    panic!("ai-tokenizer encodings not found above {}; set AI_TOKENIZER_ENCODINGS", manifest.display());
}

fn find_prefixed(dir: &Path, prefix: &str, suffix: &str) -> PathBuf {
    let mut hits: Vec<PathBuf> = fs::read_dir(dir)
        .unwrap()
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| {
            let n = p.file_name().unwrap().to_string_lossy();
            n.starts_with(prefix) && n.ends_with(suffix) && !n.ends_with(".d.cts")
        })
        .collect();
    hits.sort();
    hits.into_iter().next().unwrap_or_else(|| panic!("no {prefix}*{suffix} in {}", dir.display()))
}

fn find_unicore() -> PathBuf {
    if let Ok(dir) = env::var("UNICORE_GC_DIR") {
        return PathBuf::from(dir);
    }
    let mut dirs: Vec<PathBuf> = fs::read_dir("/usr/share/perl")
        .map(|r| r.filter_map(|e| e.ok().map(|e| e.path().join("unicore/lib/Gc"))).filter(|p| p.is_dir()).collect())
        .unwrap_or_default();
    dirs.sort();
    dirs.pop().expect("Perl unicore tables not found; set UNICORE_GC_DIR")
}

fn section<'a>(src: &'a str, start: &str, end: &str) -> &'a str {
    let a = src.find(start).unwrap_or_else(|| panic!("missing {start:?}")) + start.len();
    let b = a + src[a..].find(end).unwrap();
    &src[a..b]
}

/// A JavaScript numeric literal as the bundler prints integers (`7550`, `1e5`, `12e4`).
fn js_int(s: &str) -> u32 {
    let s = s.trim();
    let v: f64 = s.parse().unwrap_or_else(|_| panic!("bad number {s:?}"));
    assert!(v.fract() == 0.0 && (0.0..4294967295.0).contains(&v), "bad rank {s:?}");
    v as u32
}

/// `* - String tokens: 198,427` style counts from the generated module's header.
fn header_count(src: &str, label: &str) -> Option<usize> {
    let line = src.lines().take(40).find(|l| l.contains(label))?;
    line.split(':').nth(1)?.trim().replace(',', "").split_whitespace().next()?.parse().ok()
}

fn vocab(src: &str) -> Vec<u8> {
    let mut map: HashMap<Vec<u8>, u32> = HashMap::new();
    let mut strings = 0usize;
    for line in section(src, "\nconst decoder = {\n", "\n};\n").lines() {
        let line = line.trim_start_matches('\t');
        let Some(colon) = line.find(": \"") else { continue };
        let key = &line[..colon];
        if key.starts_with('"') || key.contains(' ') {
            panic!("unexpected decoder key {key:?}");
        }
        let rank = js_int(key);
        let lit = line[colon + 2..].trim_end_matches(',');
        assert!(map.insert(unescape(lit), rank | STRING_FLAG).is_none(), "duplicate string token {rank}");
        strings += 1;
    }
    let mut binaries = 0usize;
    let mut rest = section(src, "\nconst binaryEncoder = [\n", "\n];\n");
    while let Some(p) = rest.find("new Uint8Array([") {
        rest = &rest[p + 16..];
        let close = rest.find("])").unwrap();
        let bytes: Vec<u8> = rest[..close]
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.parse::<u8>().unwrap())
            .collect();
        rest = &rest[close + 2..];
        let comma = rest.find(',').unwrap();
        let end = rest.find(']').unwrap();
        let rank = js_int(&rest[comma + 1..end]);
        rest = &rest[end..];
        assert!(map.insert(bytes, rank).is_none(), "binary token {rank} collides");
        binaries += 1;
    }
    if let Some(n) = header_count(src, "String tokens:") {
        assert_eq!(strings, n, "string token count");
    }
    if let Some(n) = header_count(src, "Binary tokens:") {
        assert_eq!(binaries, n, "binary token count");
    }
    let mut entries: Vec<_> = map.into_iter().collect();
    entries.sort_by_key(|(_, r)| r & !STRING_FLAG);
    let mut out = Vec::new();
    for (bytes, rank) in entries {
        out.extend_from_slice(&rank.to_le_bytes());
        out.extend_from_slice(&(bytes.len() as u16).to_le_bytes());
        out.extend_from_slice(&bytes);
    }
    out
}

/// Decodes a double-quoted JavaScript string literal into UTF-8 bytes.
fn unescape(lit: &str) -> Vec<u8> {
    let body = lit
        .strip_prefix('"')
        .and_then(|s| s.strip_suffix('"'))
        .unwrap_or_else(|| panic!("bad literal {lit}"));
    let mut units: Vec<u16> = Vec::new();
    let mut chars = body.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '\\' {
            let mut buf = [0u16; 2];
            units.extend_from_slice(c.encode_utf16(&mut buf));
            continue;
        }
        let e = chars.next().unwrap();
        let unit: u32 = match e {
            'n' => 10,
            'r' => 13,
            't' => 9,
            'b' => 8,
            'v' => 11,
            'f' => 12,
            '0' => 0,
            'x' => {
                let h: String = (0..2).map(|_| chars.next().unwrap()).collect();
                u32::from_str_radix(&h, 16).unwrap()
            }
            'u' if chars.peek() == Some(&'{') => {
                chars.next();
                let h: String = chars.by_ref().take_while(|&c| c != '}').collect();
                let cp = u32::from_str_radix(&h, 16).unwrap();
                let mut buf = [0u16; 2];
                units.extend_from_slice(char::from_u32(cp).unwrap().encode_utf16(&mut buf));
                continue;
            }
            'u' => {
                let h: String = (0..4).map(|_| chars.next().unwrap()).collect();
                u32::from_str_radix(&h, 16).unwrap()
            }
            other => other as u32,
        };
        units.push(unit as u16);
    }
    String::from_utf16(&units).unwrap_or_else(|_| panic!("lone surrogate in {lit}")).into_bytes()
}

fn inversion(dir: &Path, name: &str) -> Vec<(u32, u32)> {
    let src = fs::read_to_string(dir.join(format!("{name}.pl"))).unwrap();
    let body = section(&src, "<<'END';\n", "\nEND");
    let mut lines = body.lines();
    assert!(lines.next().unwrap().starts_with('V'), "{name}: expected an inversion list");
    let mut nums: Vec<u32> = lines.flat_map(|l| l.split_whitespace().map(|t| t.parse::<u32>().unwrap()).collect::<Vec<_>>()).collect();
    if nums.len() % 2 == 1 {
        nums.push(0x110000);
    }
    nums.chunks(2).map(|p| (p[0], p[1])).collect()
}

/// Category codes: 0 other, 1 Lu, 2 Ll, 3 Lt, 4 Lm, 5 Lo, 6 M, 7 N. Lt is what L leaves over.
fn tables(dir: &Path) -> String {
    let mut cat = vec![0u8; 0x110001];
    for (name, code) in [("L", 3u8), ("Lu", 1), ("Ll", 2), ("Lm", 4), ("Lo", 5), ("M", 6), ("N", 7)] {
        for (a, b) in inversion(dir, name) {
            cat[a as usize..b as usize].fill(code);
        }
    }
    let mut ranges: Vec<(u32, u32, u8)> = Vec::new();
    let mut start = 0x80u32;
    for c in 0x81..=0x110000u32 {
        let prev = cat[(c - 1) as usize];
        if c == 0x110000 || cat[c as usize] != prev {
            if prev != 0 {
                ranges.push((start, c, prev));
            }
            start = c;
        }
    }
    let mut out = String::new();
    out.push_str("pub static ASCII: [u8; 128] = [");
    for code in &cat[..128] {
        out.push_str(&format!("{code},"));
    }
    out.push_str("];\n");
    out.push_str(&format!("pub static RANGES: [(u32, u32, u8); {}] = [\n", ranges.len()));
    for (a, b, c) in ranges {
        out.push_str(&format!("(0x{a:X},0x{b:X},{c}),\n"));
    }
    out.push_str("];\n");
    out
}
