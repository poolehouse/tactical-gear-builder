//! `data-ingest` CLI: CSV normalization → `catalog_seed.json` + `seed.sql`.

use clap::Parser;
use data_ingest::normalizer::normalize_catalog;
use data_ingest::sample_csvs::write_sample_csvs;
use data_ingest::sql_gen::generate_seed_sql;
use data_ingest::v5_seed_gen::{export_v5_seed_from_dir, DEFAULT_V5_SEED_REL_PATH};
use std::path::PathBuf;

/// Ingest the tactical gear Google Sheet CSVs and emit catalog seed files.
#[derive(Debug, Parser)]
#[command(name = "data-ingest", version, about)]
struct Cli {
    /// Directory containing the five raw Spec 04 CSV exports.
    #[arg(long, value_name = "PATH", default_value = ".")]
    input_dir: PathBuf,
    /// Directory to write Spec 04 `catalog_seed.json` and `seed.sql` into.
    #[arg(long, value_name = "PATH", default_value = ".")]
    output_dir: PathBuf,
    /// Write the five Spec 04 sample CSVs (Google Sheet records) into `--input-dir`
    /// first, so the pipeline can be tested self-contained.
    #[arg(long)]
    generate_sample_csvs: bool,
    /// Compile the canonical Spec 05 CSVs into the `CatalogV5` JSON seed artifact
    /// embedded by `core-engine::v5::default_v5_catalog()`.
    #[arg(long)]
    export_v5_seed: bool,
    /// Directory containing the four Spec 05 CSV files.
    #[arg(long, value_name = "PATH", default_value = "crates/data-ingest/data")]
    v5_data_dir: PathBuf,
    /// Output JSON path for `--export-v5-seed`.
    #[arg(long, value_name = "PATH", default_value = DEFAULT_V5_SEED_REL_PATH)]
    v5_output: PathBuf,
}

fn main() {
    let cli = Cli::parse();
    match run(&cli) {
        Ok(summary) => {
            println!("{summary}");
        }
        Err(err) => {
            eprintln!("error: {err}");
            std::process::exit(1);
        }
    }
}

fn run(cli: &Cli) -> Result<String, Box<dyn std::error::Error>> {
    if cli.export_v5_seed {
        let catalog = export_v5_seed_from_dir(&cli.v5_data_dir, &cli.v5_output)?;
        return Ok(format!(
            "exported Spec 05 CatalogV5 seed -> {} items, {} adapters, {} presets\n  {}",
            catalog.items.len(),
            catalog.adapters.len(),
            catalog.presets.len(),
            cli.v5_output.display()
        ));
    }

    if cli.generate_sample_csvs {
        write_sample_csvs(&cli.input_dir)?;
        eprintln!(
            "wrote 5 sample CSVs to {}",
            cli.input_dir.display()
        );
    }

    let report = normalize_catalog(&cli.input_dir)?;
    let catalog = &report.catalog;

    std::fs::create_dir_all(&cli.output_dir)?;
    let json_path = cli.output_dir.join("catalog_seed.json");
    let sql_path = cli.output_dir.join("seed.sql");

    std::fs::write(&json_path, serde_json::to_string_pretty(catalog)?)?;
    std::fs::write(&sql_path, generate_seed_sql(catalog))?;

    let rows: usize = report.rows_ingested.iter().map(|(_, n)| n).sum();
    Ok(format!(
        "ingested {} rows -> {} platforms, {} components, {} adapter bridges\n  {}\n  {}",
        rows,
        catalog.platforms.len(),
        catalog.components.len(),
        catalog.adapter_bridges.len(),
        json_path.display(),
        sql_path.display()
    ))
}
