//! `cargo run --release -p noah-tokens --example count -- <database> <source>=<folder> ...` reads real logs
//! and prints sums only, to check the numbers and the speed.

use noah_tokens::{Home, Ledger, Source};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args().skip(1);
    let mut ledger = Ledger::open(args.next().ok_or("which database?")?.as_ref())?;
    let homes: Vec<Home> = args
        .filter_map(|arg| {
            let (name, folder) = arg.split_once('=')?;
            let source = (Source::ALL.into_iter())
                .find(|source| format!("{source:?}").eq_ignore_ascii_case(name))?;
            Some(Home {
                source,
                folder: folder.into(),
            })
        })
        .collect();
    let start = std::time::Instant::now();
    println!("{} logs in {:?}", ledger.scan(&homes)?, start.elapsed());
    let start = std::time::Instant::now();
    let report = ledger.report(None)?;
    println!(
        "report in {:?}, {} days",
        start.elapsed(),
        report.days.len()
    );
    for model in report.models {
        println!("{:?} {} {:?}", model.source, model.model, model.sum);
    }
    Ok(())
}
