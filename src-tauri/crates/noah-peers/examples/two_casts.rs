//! Stands in for Cast on two PCs in `pnpm e2e:pcs`: `two_casts <folder> <name> <folder> <name>`.
//! Each line on its input changes something: `allow 1` and `refuse 1` say whether the first PC lets the
//! second one use its projects, `close 1` ends Cast there. It ends when its input does.

#[path = "../tests/common/mod.rs"]
mod common;

use std::io::{BufRead, stdin};
use std::path::PathBuf;

use castnoah_share::key::Key;
use common::Cast;

fn main() {
    let told: Vec<String> = std::env::args().skip(1).collect();
    let [one, name_one, two, name_two] = &told[..] else {
        panic!("two_casts <folder> <name> <folder> <name>");
    };
    let key = Key::random().expect("Windows makes a key");
    let open = |folder: &str, number, name: &str, call| {
        Cast::open(&PathBuf::from(folder), number, name, &key, call).expect("Cast opens")
    };
    let first = open(one, 1, name_one, None);
    let second = open(two, 2, name_two, Some(first.port()));
    let mut casts = [Some(first), Some(second)];
    println!("open");
    for line in stdin().lock().lines().map_while(Result::ok) {
        let (what, number) = line.split_once(' ').expect("a word and a number");
        let number: u8 = number.trim().parse().expect("1 or 2");
        let cast = &mut casts[usize::from(number) - 1];
        match (what, &cast) {
            ("allow" | "refuse", Some(open)) => open.allow(3 - number, what == "allow"),
            ("close", _) => *cast = None,
            _ => panic!("nothing is called {what}"),
        }
        println!("{line}");
    }
}
