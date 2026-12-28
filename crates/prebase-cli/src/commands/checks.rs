use std::path::Path;

use prebase_core::checks::query_related_checks;
use prebase_parser::RepositoryAnalyzer;

pub fn run_checks(
    canonical_root: &Path,
    target_arg: &str,
    depth: usize,
    limit: usize,
    json: bool,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let clean_target = target_arg.trim().replace('\\', "/");
    let trimmed = clean_target.trim_start_matches("./");

    let analyzer = RepositoryAnalyzer::default();
    let result = analyzer
        .analyze_path(canonical_root)
        .map_err(|e| format!("Repository analysis failed: {e}"))?;

    let resolved_id = match result.index.resolve_exact_or_unique_file(trimmed) {
        Ok(id) => id,
        Err(matches) if matches.is_empty() => {
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&serde_json::json!({
                        "error": "not_found",
                        "query": target_arg,
                        "message": format!("File '{target_arg}' not found in repository index.")
                    }))?
                );
            } else {
                eprintln!("Error: File '{target_arg}' not found in repository index.");
            }
            std::process::exit(1);
        }
        Err(matches) => {
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&serde_json::json!({
                        "error": "ambiguous_file",
                        "query": target_arg,
                        "candidates": matches
                    }))?
                );
            } else {
                eprintln!("Error: Ambiguous file query '{target_arg}'. Matches:");
                for m in &matches {
                    eprintln!("  • {m}");
                }
            }
            std::process::exit(1);
        }
    };

    let response = query_related_checks(&result.index, "working_tree", &resolved_id, depth, limit)
        .ok_or_else(|| format!("File '{resolved_id}' not found in graph index"))?;

    if json {
        println!("{}", serde_json::to_string_pretty(&response)?);
        return Ok(());
    }

    println!("Related Checks: {}", response.query.file);
    println!(
        "  Snapshot: {} (rev {}) · Operational indexed: {}",
        response.snapshot.kind, response.snapshot.revision, response.coverage.operational_available
    );
    if !response.inline_tests.is_empty() {
        println!("  Inline tests ({}):", response.inline_tests.len());
        for t in &response.inline_tests {
            println!("    • {} ({}) line {}", t.name, t.kind, t.line);
        }
    }
    println!(
        "  Direct test references ({}):",
        response.direct_references.len()
    );
    for d in &response.direct_references {
        println!(
            "    • {} [{} via {}]",
            d.test_file, d.classification, d.mechanism
        );
    }
    if !response.possible_impact.is_empty() {
        println!(
            "  Possible indirect impact ({}):",
            response.possible_impact.len()
        );
        for p in &response.possible_impact {
            println!(
                "    • {} (depth {}, path: {})",
                p.test_file,
                p.depth,
                p.path.join(" -> ")
            );
        }
    }
    if !response.check_invocations.is_empty() {
        println!(
            "  Declared CI/script invocations ({}):",
            response.check_invocations.len()
        );
        for inv in &response.check_invocations {
            let job = inv.job_id.as_deref().unwrap_or("-");
            println!(
                "    • {} (job: {}) -> {}",
                inv.owner_file, job, inv.target_file
            );
        }
    }
    if !response.suggested_commands.is_empty() {
        println!("  Suggested check candidates (not run; review before executing):");
        for cmd in &response.suggested_commands {
            let quoted_argv: Vec<String> = cmd.argv.iter().map(|a| shell_quote_arg(a)).collect();
            println!(
                "    • [{}] (cd {} && {})",
                cmd.classification,
                shell_quote_arg(&cmd.working_directory),
                quoted_argv.join(" ")
            );
        }
    }
    Ok(())
}

fn shell_quote_arg(arg: &str) -> String {
    if !arg.is_empty()
        && arg.bytes().all(|b| {
            b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'/' | b':' | b'=')
        })
    {
        arg.to_string()
    } else {
        format!("'{}'", arg.replace('\'', "'\\''"))
    }
}
