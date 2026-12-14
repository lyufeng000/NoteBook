mod cli;
mod commands;
mod error;
mod markdown;
mod output;

use std::process::ExitCode;

use clap::Parser;

use crate::cli::{Cli, Command};
use crate::error::{CliError, CliResult, EXIT_OK};

fn main() -> ExitCode {
    let raw_args: Vec<String> = std::env::args().collect();
    let wants_json = raw_args.iter().any(|a| a == "--json");
    let cli = match Cli::try_parse() {
        Ok(c) => c,
        Err(err) => {
            use clap::error::ErrorKind;
            if matches!(
                err.kind(),
                ErrorKind::DisplayHelp | ErrorKind::DisplayVersion
            ) {
                err.exit();
            }
            if wants_json {
                let cli_err = CliError::Validation(err.to_string().trim().to_string());
                let payload = cli_err.to_payload();
                match serde_json::to_string(&payload) {
                    Ok(s) => eprintln!("{s}"),
                    Err(_) => eprintln!("{{\"code\":\"VALIDATION_ERROR\",\"message\":\"Invalid CLI arguments\"}}"),
                }
                return ExitCode::from(cli_err.exit_code() as u8);
            }
            err.exit();
        }
    };
    let json = cli.json;

    match dispatch(&cli) {
        Ok(()) => ExitCode::from(EXIT_OK as u8),
        Err(err) => {
            if json {
                let payload = err.to_payload();
                match serde_json::to_string(&payload) {
                    Ok(s) => eprintln!("{s}"),
                    Err(_) => eprintln!("{{\"code\":\"INTERNAL_ERROR\",\"message\":\"{}\"}}", err),
                }
            } else {
                eprintln!("{}", err.format_human());
            }
            ExitCode::from(err.exit_code() as u8)
        }
    }
}

fn dispatch(cli: &Cli) -> CliResult<()> {
    cli.validate_db_overrides().map_err(CliError::Validation)?;
    let base_dir = cli.base_dir.clone();
    let json = cli.json;

    match &cli.command {
        Command::Tree(args) => commands::browse::run_tree(
            args,
            cli.resolved_db_file(args.db_override.file.as_ref()),
            base_dir,
            json,
        ),
        Command::Ls(args) => commands::browse::run_ls(
            args,
            cli.resolved_db_file(args.db_override.file.as_ref()),
            base_dir,
            json,
        ),
        Command::Search(args) => commands::browse::run_search(
            args,
            cli.resolved_db_file(args.db_override.file.as_ref()),
            base_dir,
            json,
        ),
        Command::Group(cmd) => commands::page::run_group(
            cmd,
            cli.resolved_db_file(cmd.db_override.file.as_ref()),
            base_dir,
            json,
        ),
        Command::Page(cmd) => commands::page::run_page(
            cmd,
            cli.resolved_db_file(cmd.db_override.file.as_ref()),
            base_dir,
            json,
        ),
        Command::Block(cmd) => commands::block::run_block(
            cmd,
            cli.resolved_db_file(cmd.db_override.file.as_ref()),
            base_dir,
            json,
        ),
        Command::Html(cmd) => commands::html::run_html(
            cmd,
            cli.resolved_db_file(None),
            base_dir,
            json,
        ),
        Command::Config(cmd) => commands::maintenance::run_config(
            cmd,
            cli.resolved_db_file(cmd.db_override.file.as_ref()),
            base_dir,
            json,
        ),
        Command::Vacuum(args) => commands::maintenance::run_vacuum(
            args,
            cli.resolved_db_file(args.db_override.file.as_ref()),
            base_dir,
            json,
        ),
        Command::Trash(cmd) => commands::maintenance::run_trash(
            cmd,
            cli.resolved_db_file(cmd.db_override.file.as_ref()),
            base_dir,
            json,
        ),
        Command::Export(cmd) => commands::transfer::run_export(
            cmd,
            cli.resolved_db_file(cmd.db_override.file.as_ref()),
            base_dir,
            json,
        ),
        Command::Import(cmd) => commands::transfer::run_import(
            cmd,
            cli.resolved_db_file(cmd.db_override.file.as_ref()),
            base_dir,
            json,
        ),
    }
}
