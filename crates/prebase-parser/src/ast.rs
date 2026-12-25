use prebase_core::model::RelationshipKind;
use tree_sitter::{Node, Parser};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedImport {
    pub specifier: String,
    pub line: usize,
    pub column: usize,
    pub relationship_kind: RelationshipKind,
    pub is_type_only: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExtractedSymbol {
    pub name: String,
    pub kind: &'static str,
    pub start_line: u32,
    pub end_line: u32,
    pub is_exported: bool,
}

/// First parser recovery span, using one-based source coordinates.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParseLocation {
    pub line: usize,
    pub column: usize,
    pub end_line: usize,
    pub end_column: usize,
}

pub struct SourceParser {
    ts_parser: Parser,
    tsx_parser: Parser,
    js_parser: Parser,
    rs_parser: Parser,
    py_parser: Parser,
}

impl Default for SourceParser {
    fn default() -> Self {
        Self::new()
    }
}

impl SourceParser {
    pub fn new() -> Self {
        let mut ts_parser = Parser::new();
        ts_parser
            .set_language(&tree_sitter_typescript::language_typescript())
            .expect("Failed to load TypeScript language grammar");

        let mut tsx_parser = Parser::new();
        tsx_parser
            .set_language(&tree_sitter_typescript::language_tsx())
            .expect("Failed to load TSX language grammar");

        let mut js_parser = Parser::new();
        js_parser
            .set_language(&tree_sitter_javascript::language())
            .expect("Failed to load JavaScript language grammar");

        let mut rs_parser = Parser::new();
        rs_parser
            .set_language(&tree_sitter_rust::language())
            .expect("Failed to load Rust language grammar");

        let mut py_parser = Parser::new();
        py_parser
            .set_language(&tree_sitter_python::language())
            .expect("Failed to load Python language grammar");

        Self {
            ts_parser,
            tsx_parser,
            js_parser,
            rs_parser,
            py_parser,
        }
    }

    pub fn parse_file(
        &mut self,
        extension: &str,
        source_code: &str,
    ) -> Result<Vec<ParsedImport>, String> {
        self.parse_file_with_diagnostics(extension, source_code)
            .map(|(imps, _)| imps)
    }

    pub fn parse_file_with_diagnostics(
        &mut self,
        extension: &str,
        source_code: &str,
    ) -> Result<(Vec<ParsedImport>, bool), String> {
        self.parse_file_with_location(extension, source_code)
            .map(|(imports, location)| (imports, location.is_some()))
    }

    pub fn parse_file_with_location(
        &mut self,
        extension: &str,
        source_code: &str,
    ) -> Result<(Vec<ParsedImport>, Option<ParseLocation>), String> {
        let (tree, is_rust, is_python) = match extension {
            ".tsx" | ".jsx" => (
                self.tsx_parser
                    .parse(source_code, None)
                    .ok_or_else(|| "Tree-sitter failed to parse TSX/JSX".to_string())?,
                false,
                false,
            ),
            ".ts" | ".mts" | ".cts" => (
                self.ts_parser
                    .parse(source_code, None)
                    .ok_or_else(|| "Tree-sitter failed to parse TS".to_string())?,
                false,
                false,
            ),
            ".rs" => (
                self.rs_parser
                    .parse(source_code, None)
                    .ok_or_else(|| "Tree-sitter failed to parse Rust".to_string())?,
                true,
                false,
            ),
            ".py" | ".pyi" => (
                self.py_parser
                    .parse(source_code, None)
                    .ok_or_else(|| "Tree-sitter failed to parse Python".to_string())?,
                false,
                true,
            ),
            _ => (
                self.js_parser
                    .parse(source_code, None)
                    .ok_or_else(|| "Tree-sitter failed to parse JS".to_string())?,
                false,
                false,
            ),
        };

        let mut location = None;
        let mut pending = vec![tree.root_node()];
        while let Some(node) = pending.pop() {
            if node.is_error() || node.is_missing() {
                let start = node.start_position();
                let end = node.end_position();
                location = Some(ParseLocation {
                    line: start.row + 1,
                    column: start.column + 1,
                    end_line: end.row + 1,
                    end_column: end.column + 1,
                });
                break;
            }
            if node.has_error() {
                let mut cursor = node.walk();
                // Reverse so diagnostics identify the first error in source order.
                let children: Vec<_> = node.children(&mut cursor).collect();
                pending.extend(children.into_iter().rev());
            }
        }
        let mut imports = Vec::new();
        if is_rust {
            self.traverse_rust_node(tree.root_node(), source_code.as_bytes(), &mut imports);
        } else if is_python {
            self.traverse_python_node(
                tree.root_node(),
                source_code.as_bytes(),
                false,
                &mut imports,
            );
        } else {
            self.traverse_node(tree.root_node(), source_code.as_bytes(), &mut imports);
        }
        Ok((imports, location))
    }

    fn traverse_node(&self, node: Node, source: &[u8], imports: &mut Vec<ParsedImport>) {
        match node.kind() {
            "import_statement" => {
                if let Some(imp) = self.extract_import_statement(node, source) {
                    imports.push(imp);
                }
            }
            "export_statement" => {
                if let Some(exp) = self.extract_export_statement(node, source) {
                    imports.push(exp);
                }
            }
            "call_expression" => {
                if let Some(call) = self.extract_call_expression(node, source) {
                    imports.push(call);
                }
            }
            _ => {}
        }

        let mut cursor = node.walk();
        for child in node.children(&mut cursor) {
            self.traverse_node(child, source, imports);
        }
    }

    fn sanitize_specifier(raw: &str) -> String {
        let cleaned: String = raw.chars().filter(|c| !c.is_control()).collect();
        if cleaned.len() <= 512 {
            cleaned
        } else {
            let mut end = 512;
            while !cleaned.is_char_boundary(end) {
                end -= 1;
            }
            cleaned[..end].to_string()
        }
    }

    fn has_inline_all_type_specifiers(
        clause_parent: Node,
        source: &[u8],
        clause_kind: &str,
        spec_kind: &str,
    ) -> bool {
        let mut cursor = clause_parent.walk();
        for child in clause_parent.children(&mut cursor) {
            if child.kind() == "export_clause" && clause_kind == "export_clause" {
                return Self::all_specifiers_are_type(child, source, spec_kind);
            } else if child.kind() == clause_kind {
                // If there is a default or namespace import alongside named_imports, it is mixed (not type-only)
                let mut c_cur = child.walk();
                let mut named_node = None;
                for sub in child.children(&mut c_cur) {
                    if sub.kind() == "named_imports" {
                        named_node = Some(sub);
                    } else if sub.kind() == "identifier" || sub.kind() == "namespace_import" {
                        return false;
                    }
                }
                if let Some(named) = named_node {
                    return Self::all_specifiers_are_type(named, source, spec_kind);
                }
            }
        }
        false
    }

    fn all_specifiers_are_type(container: Node, source: &[u8], spec_kind: &str) -> bool {
        let mut cursor = container.walk();
        let mut count = 0usize;
        for child in container.children(&mut cursor) {
            if child.kind() == spec_kind {
                count += 1;
                let mut s_cur = child.walk();
                let has_type = child.children(&mut s_cur).any(|sc| {
                    sc.kind() == "type"
                        || sc.utf8_text(source).map(|t| t == "type").unwrap_or(false)
                });
                if !has_type {
                    return false;
                }
            }
        }
        count > 0
    }

    fn extract_import_statement(&self, node: Node, source: &[u8]) -> Option<ParsedImport> {
        let source_node = node
            .child_by_field_name("source")
            .or_else(|| self.find_first_child_of_kind(node, "string"))?;

        let specifier =
            Self::sanitize_specifier(&self.strip_quotes(source_node.utf8_text(source).ok()?));
        if specifier.is_empty() {
            return None;
        }

        let node_text = node.utf8_text(source).ok()?;
        let is_type_only = node_text.starts_with("import type")
            || self.has_child_with_kind_and_text(node, source, "type")
            || Self::has_inline_all_type_specifiers(
                node,
                source,
                "import_clause",
                "import_specifier",
            );

        let relationship_kind = if is_type_only {
            RelationshipKind::TypeOnly
        } else {
            RelationshipKind::Import
        };

        let start_pos = node.start_position();

        Some(ParsedImport {
            specifier,
            line: start_pos.row + 1,
            column: start_pos.column + 1,
            relationship_kind,
            is_type_only,
        })
    }

    fn extract_export_statement(&self, node: Node, source: &[u8]) -> Option<ParsedImport> {
        // Only re-exports with a `source` field (`export ... from '...'`) are module references;
        // `export default './literal'` has no `source` field and must not be extracted.
        let source_node = node.child_by_field_name("source")?;

        let specifier =
            Self::sanitize_specifier(&self.strip_quotes(source_node.utf8_text(source).ok()?));
        if specifier.is_empty() {
            return None;
        }

        let node_text = node.utf8_text(source).ok()?;
        let is_type_only = node_text.starts_with("export type")
            || Self::has_inline_all_type_specifiers(
                node,
                source,
                "export_clause",
                "export_specifier",
            );
        let relationship_kind = RelationshipKind::Export;

        let start_pos = node.start_position();

        Some(ParsedImport {
            specifier,
            line: start_pos.row + 1,
            column: start_pos.column + 1,
            relationship_kind,
            is_type_only,
        })
    }

    fn extract_call_expression(&self, node: Node, source: &[u8]) -> Option<ParsedImport> {
        let func_node = node.child_by_field_name("function")?;
        let func_text = func_node.utf8_text(source).ok()?;

        let (relationship_kind, _) = if func_text == "require" {
            (RelationshipKind::Import, false)
        } else if func_text == "import" || func_node.kind() == "import" {
            (RelationshipKind::DynamicImport, true)
        } else {
            return None;
        };

        let args_node = node.child_by_field_name("arguments")?;
        // Inspect ONLY the first argument so require(dynamicVar, './fake') is not misextracted
        let mut args_cursor = args_node.walk();
        let first_arg = args_node.named_children(&mut args_cursor).next()?;

        let raw_spec = if first_arg.kind() == "string" {
            self.strip_quotes(first_arg.utf8_text(source).ok()?)
        } else if first_arg.kind() == "template_string" {
            // Only accept no-substitution template literals
            let mut t_cur = first_arg.walk();
            let has_subst = first_arg
                .children(&mut t_cur)
                .any(|c| c.kind() == "template_substitution");
            if has_subst {
                return None;
            }
            self.strip_quotes(first_arg.utf8_text(source).ok()?)
        } else {
            return None;
        };

        let specifier = Self::sanitize_specifier(&raw_spec);
        if specifier.is_empty() {
            return None;
        }

        let start_pos = node.start_position();

        Some(ParsedImport {
            specifier,
            line: start_pos.row + 1,
            column: start_pos.column + 1,
            relationship_kind,
            is_type_only: false,
        })
    }

    fn traverse_rust_node(&self, node: Node, source: &[u8], imports: &mut Vec<ParsedImport>) {
        match node.kind() {
            "mod_item" => {
                // If it has a body (e.g. mod tests { ... }), it's an inline module definition,
                // NOT an external file module declaration!
                if node.child_by_field_name("body").is_none() {
                    if let Some(name_node) = node.child_by_field_name("name") {
                        if let Ok(name) = name_node.utf8_text(source) {
                            let mut cursor = node.walk();
                            let is_pub = node
                                .children(&mut cursor)
                                .any(|c| c.kind() == "visibility_modifier");

                            // Check ONLY immediately preceding #[path = "..."] attribute siblings
                            let mut path_attr = None;
                            let mut prev = node.prev_sibling();
                            while let Some(sib) = prev {
                                if sib.kind() == "attribute_item" {
                                    if let Ok(attr_text) = sib.utf8_text(source) {
                                        if attr_text.contains("path") {
                                            if let Some(start) = attr_text.find('"') {
                                                if let Some(end) = attr_text[start + 1..].find('"')
                                                {
                                                    path_attr = Some(
                                                        attr_text[start + 1..start + 1 + end]
                                                            .to_string(),
                                                    );
                                                }
                                            }
                                        }
                                    }
                                    prev = sib.prev_sibling();
                                } else if sib.kind() == "line_comment"
                                    || sib.kind() == "block_comment"
                                {
                                    prev = sib.prev_sibling();
                                } else {
                                    break;
                                }
                            }

                            let specifier = if let Some(p) = path_attr {
                                format!("mod {name}#[path={p}]")
                            } else {
                                format!("mod {name}")
                            };

                            let start = node.start_position();
                            imports.push(ParsedImport {
                                specifier,
                                line: start.row + 1,
                                column: start.column + 1,
                                relationship_kind: if is_pub {
                                    RelationshipKind::Export
                                } else {
                                    RelationshipKind::Import
                                },
                                is_type_only: false,
                            });
                        }
                    }
                }
            }
            "use_declaration" => {
                let mut cursor = node.walk();
                let is_pub = node
                    .children(&mut cursor)
                    .any(|c| c.kind() == "visibility_modifier");
                if let Some(arg) = node.child_by_field_name("argument") {
                    self.extract_rust_use_nodes(arg, source, "", is_pub, imports);
                }
            }
            _ => {
                let mut cursor = node.walk();
                for child in node.children(&mut cursor) {
                    self.traverse_rust_node(child, source, imports);
                }
            }
        }
    }

    fn extract_rust_use_nodes(
        &self,
        node: Node,
        source: &[u8],
        prefix: &str,
        is_pub: bool,
        imports: &mut Vec<ParsedImport>,
    ) {
        match node.kind() {
            "use_as_clause" => {
                if let Some(path_node) = node.child_by_field_name("path") {
                    self.extract_rust_use_nodes(path_node, source, prefix, is_pub, imports);
                }
            }
            "scoped_use_list" => {
                let base_path = node
                    .child_by_field_name("path")
                    .and_then(|p| p.utf8_text(source).ok())
                    .unwrap_or("");
                let new_prefix = if prefix.is_empty() {
                    format!("{base_path}::")
                } else {
                    format!("{prefix}{base_path}::")
                };
                if let Some(list_node) = node.child_by_field_name("list") {
                    self.extract_rust_use_nodes(list_node, source, &new_prefix, is_pub, imports);
                }
            }
            "use_list" => {
                let mut cursor = node.walk();
                for child in node.children(&mut cursor) {
                    if child.kind() != "{" && child.kind() != "}" && child.kind() != "," {
                        self.extract_rust_use_nodes(child, source, prefix, is_pub, imports);
                    }
                }
            }
            "scoped_identifier" | "identifier" | "use_wildcard" => {
                if let Ok(text) = node.utf8_text(source) {
                    let full_spec = format!("{prefix}{text}");
                    let start = node.start_position();
                    imports.push(ParsedImport {
                        specifier: full_spec,
                        line: start.row + 1,
                        column: start.column + 1,
                        relationship_kind: if is_pub {
                            RelationshipKind::Export
                        } else {
                            RelationshipKind::Import
                        },
                        is_type_only: false,
                    });
                }
            }
            _ => {
                let mut cursor = node.walk();
                for child in node.children(&mut cursor) {
                    self.extract_rust_use_nodes(child, source, prefix, is_pub, imports);
                }
            }
        }
    }

    fn traverse_python_node(
        &self,
        node: Node,
        source: &[u8],
        is_type_checking: bool,
        imports: &mut Vec<ParsedImport>,
    ) {
        match node.kind() {
            "if_statement" => {
                let cond_text = node
                    .child_by_field_name("condition")
                    .and_then(|c| c.utf8_text(source).ok())
                    .unwrap_or("");
                let is_tc = is_type_checking
                    || cond_text == "TYPE_CHECKING"
                    || cond_text.ends_with(".TYPE_CHECKING");

                if let Some(consequence) = node.child_by_field_name("consequence") {
                    self.traverse_python_node(consequence, source, is_tc, imports);
                }
                if let Some(alternative) = node.child_by_field_name("alternative") {
                    self.traverse_python_node(alternative, source, is_type_checking, imports);
                }
            }
            "import_statement" => {
                let mut cursor = node.walk();
                for child in node.children(&mut cursor) {
                    let (spec_opt, pos) = match child.kind() {
                        "dotted_name" => (
                            child.utf8_text(source).ok().map(|s| s.to_string()),
                            child.start_position(),
                        ),
                        "aliased_import" => {
                            let name_node = child.child_by_field_name("name");
                            (
                                name_node
                                    .and_then(|n| n.utf8_text(source).ok())
                                    .map(|s| s.to_string()),
                                child.start_position(),
                            )
                        }
                        _ => (None, child.start_position()),
                    };
                    if let Some(spec) = spec_opt {
                        if !spec.is_empty() {
                            imports.push(ParsedImport {
                                specifier: spec,
                                line: pos.row + 1,
                                column: pos.column + 1,
                                relationship_kind: if is_type_checking {
                                    RelationshipKind::TypeOnly
                                } else {
                                    RelationshipKind::Import
                                },
                                is_type_only: is_type_checking,
                            });
                        }
                    }
                }
            }
            "import_from_statement" => {
                let start_pos = node.start_position();
                let mut prefix = String::new();
                let mut module_name = String::new();

                let mut cursor = node.walk();
                for child in node.children(&mut cursor) {
                    if child.kind() == "relative_import" {
                        if let Ok(rel_text) = child.utf8_text(source) {
                            prefix = rel_text.to_string();
                        }
                    } else if child.kind() == "dotted_name"
                        && module_name.is_empty()
                        && prefix.is_empty()
                    {
                        if let Ok(name_text) = child.utf8_text(source) {
                            module_name = name_text.to_string();
                        }
                    }
                }

                let base_specifier = if !prefix.is_empty() {
                    prefix
                } else {
                    module_name
                };

                if !base_specifier.is_empty() {
                    let mut imported_names = Vec::new();
                    let mut cursor2 = node.walk();
                    let mut found_import_kw = false;
                    for child in node.children(&mut cursor2) {
                        if child.kind() == "import" {
                            found_import_kw = true;
                            continue;
                        }
                        if found_import_kw {
                            match child.kind() {
                                "dotted_name" => {
                                    if let Ok(t) = child.utf8_text(source) {
                                        imported_names.push(t.to_string());
                                    }
                                }
                                "aliased_import" => {
                                    if let Some(n) = child.child_by_field_name("name") {
                                        if let Ok(t) = n.utf8_text(source) {
                                            imported_names.push(t.to_string());
                                        }
                                    }
                                }
                                "identifier" => {
                                    if let Ok(t) = child.utf8_text(source) {
                                        imported_names.push(t.to_string());
                                    }
                                }
                                _ => {}
                            }
                        }
                    }

                    if imported_names.is_empty() {
                        imports.push(ParsedImport {
                            specifier: base_specifier,
                            line: start_pos.row + 1,
                            column: start_pos.column + 1,
                            relationship_kind: if is_type_checking {
                                RelationshipKind::TypeOnly
                            } else {
                                RelationshipKind::Import
                            },
                            is_type_only: is_type_checking,
                        });
                    } else {
                        for sym in imported_names {
                            let combined = if base_specifier == "." || base_specifier == ".." {
                                format!("{base_specifier}{sym}")
                            } else {
                                format!("{base_specifier}:{sym}")
                            };
                            imports.push(ParsedImport {
                                specifier: combined,
                                line: start_pos.row + 1,
                                column: start_pos.column + 1,
                                relationship_kind: if is_type_checking {
                                    RelationshipKind::TypeOnly
                                } else {
                                    RelationshipKind::Import
                                },
                                is_type_only: is_type_checking,
                            });
                        }
                    }
                }
            }
            _ => {
                let mut cursor = node.walk();
                for child in node.children(&mut cursor) {
                    self.traverse_python_node(child, source, is_type_checking, imports);
                }
            }
        }
    }

    fn strip_quotes(&self, raw: &str) -> String {
        let trimmed = raw.trim();
        if (trimmed.starts_with('"') && trimmed.ends_with('"'))
            || (trimmed.starts_with('\'') && trimmed.ends_with('\''))
            || (trimmed.starts_with('`') && trimmed.ends_with('`'))
        {
            if trimmed.len() >= 2 {
                trimmed[1..trimmed.len() - 1].to_string()
            } else {
                String::new()
            }
        } else {
            trimmed.to_string()
        }
    }

    fn find_first_child_of_kind<'a>(&self, node: Node<'a>, kind: &str) -> Option<Node<'a>> {
        let mut cursor = node.walk();
        let hit = node
            .children(&mut cursor)
            .find(|&child| child.kind() == kind);
        hit
    }

    fn has_child_with_kind_and_text(&self, node: Node, source: &[u8], text: &str) -> bool {
        let mut cursor = node.walk();
        for child in node.children(&mut cursor) {
            if let Ok(t) = child.utf8_text(source) {
                if t == text {
                    return true;
                }
            }
        }
        false
    }

    /// Bounded, on-demand symbol span extraction for a single supported source file.
    /// Uses an iterative TreeCursor with depth/node limits and a 250ms parse timeout.
    pub fn extract_file_symbols(
        &mut self,
        extension: &str,
        source_code: &str,
        max_symbols: usize,
    ) -> Result<(Vec<ExtractedSymbol>, bool), String> {
        #[derive(Clone, Copy)]
        enum LangFamily {
            TsJs,
            Rust,
            Python,
        }

        let (parser, family) = match extension {
            ".tsx" | ".jsx" => (&mut self.tsx_parser, LangFamily::TsJs),
            ".ts" | ".mts" | ".cts" => (&mut self.ts_parser, LangFamily::TsJs),
            ".js" | ".mjs" | ".cjs" => (&mut self.js_parser, LangFamily::TsJs),
            ".rs" => (&mut self.rs_parser, LangFamily::Rust),
            ".py" | ".pyi" => (&mut self.py_parser, LangFamily::Python),
            _ => return Ok((Vec::new(), false)),
        };

        parser.set_timeout_micros(250_000);
        let parse_res = parser.parse(source_code, None);
        parser.set_timeout_micros(0);

        let tree = parse_res.ok_or_else(|| "Tree-sitter parse timed out or failed".to_string())?;
        let has_syntax_errors = tree.root_node().has_error();
        let mut symbols = Vec::new();
        let max_symbols = max_symbols.clamp(1, 32);

        let mut cursor = tree.walk();
        let mut depth: usize = 0;
        let mut visited: usize = 0;
        const MAX_DEPTH: usize = 10;
        const MAX_VISITED: usize = 4_000;

        loop {
            visited += 1;
            if visited > MAX_VISITED || symbols.len() >= max_symbols {
                break;
            }

            let node = cursor.node();
            let kind = node.kind();

            let extracted = match family {
                LangFamily::TsJs => extract_ts_js_symbol(node, kind, source_code),
                LangFamily::Rust => extract_rust_symbol(node, kind, source_code),
                LangFamily::Python => extract_python_symbol(node, kind, source_code),
            };
            if let Some(sym) = extracted {
                symbols.push(sym);
                if symbols.len() >= max_symbols {
                    break;
                }
            }

            if depth < MAX_DEPTH && cursor.goto_first_child() {
                depth += 1;
                continue;
            }
            while !cursor.goto_next_sibling() {
                if !cursor.goto_parent() || depth == 0 {
                    return Ok((symbols, has_syntax_errors));
                }
                depth -= 1;
            }
        }

        Ok((symbols, has_syntax_errors))
    }
}

fn safe_node_text<'a>(node: Node, source: &'a str) -> Option<&'a str> {
    let start = node.start_byte();
    let end = node.end_byte();
    if start <= end && source.is_char_boundary(start) && source.is_char_boundary(end) {
        source.get(start..end)
    } else {
        None
    }
}

fn bounded_ident(raw: &str) -> Option<String> {
    let clean: String = raw.chars().filter(|c| !c.is_control()).take(96).collect();
    let trimmed = clean.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn extract_ts_js_symbol(node: Node, kind: &str, source: &str) -> Option<ExtractedSymbol> {
    let parent_is_export = node
        .parent()
        .is_some_and(|p| p.kind() == "export_statement");
    let grandparent_is_export = node
        .parent()
        .and_then(|p| p.parent())
        .is_some_and(|gp| gp.kind() == "export_statement");

    let (sym_kind, name_node, is_exported) = match kind {
        "function_declaration" => (
            "function",
            node.child_by_field_name("name")?,
            parent_is_export,
        ),
        "class_declaration" => ("class", node.child_by_field_name("name")?, parent_is_export),
        "interface_declaration" => (
            "interface",
            node.child_by_field_name("name")?,
            parent_is_export,
        ),
        "type_alias_declaration" => ("type", node.child_by_field_name("name")?, parent_is_export),
        "enum_declaration" => ("enum", node.child_by_field_name("name")?, parent_is_export),
        "method_definition" => ("method", node.child_by_field_name("name")?, false),
        "variable_declarator" if grandparent_is_export => {
            ("const", node.child_by_field_name("name")?, true)
        }
        _ => return None,
    };

    let name = bounded_ident(safe_node_text(name_node, source)?)?;
    Some(ExtractedSymbol {
        name,
        kind: sym_kind,
        start_line: node.start_position().row as u32 + 1,
        end_line: node.end_position().row as u32 + 1,
        is_exported,
    })
}

fn extract_rust_symbol(node: Node, kind: &str, source: &str) -> Option<ExtractedSymbol> {
    let is_pub = {
        let mut w = node.walk();
        let found = node
            .children(&mut w)
            .any(|c| c.kind() == "visibility_modifier");
        found
    };
    let (sym_kind, name_node) = match kind {
        "function_item" => ("fn", node.child_by_field_name("name")?),
        "struct_item" => ("struct", node.child_by_field_name("name")?),
        "enum_item" => ("enum", node.child_by_field_name("name")?),
        "trait_item" => ("trait", node.child_by_field_name("name")?),
        "type_item" => ("type", node.child_by_field_name("name")?),
        "mod_item" => ("mod", node.child_by_field_name("name")?),
        "impl_item" => ("impl", node.child_by_field_name("type")?),
        _ => return None,
    };

    let name = bounded_ident(safe_node_text(name_node, source)?)?;
    Some(ExtractedSymbol {
        name,
        kind: sym_kind,
        start_line: node.start_position().row as u32 + 1,
        end_line: node.end_position().row as u32 + 1,
        is_exported: is_pub,
    })
}

fn extract_python_symbol(node: Node, kind: &str, source: &str) -> Option<ExtractedSymbol> {
    let sym_kind = match kind {
        "function_definition" => {
            let in_class = node
                .parent()
                .and_then(|p| p.parent())
                .is_some_and(|gp| gp.kind() == "class_definition");
            if in_class {
                "method"
            } else {
                "def"
            }
        }
        "class_definition" => "class",
        _ => return None,
    };
    let name_node = node.child_by_field_name("name")?;
    let name = bounded_ident(safe_node_text(name_node, source)?)?;
    let is_exported = !name.starts_with('_');
    Some(ExtractedSymbol {
        name,
        kind: sym_kind,
        start_line: node.start_position().row as u32 + 1,
        end_line: node.end_position().row as u32 + 1,
        is_exported,
    })
}

#[cfg(test)]
mod tests {
    use super::SourceParser;

    #[test]
    fn test_extract_file_symbols_ts_exported_after_line_100() {
        let mut src = String::new();
        for i in 1..=105 {
            src.push_str(&format!("// filler line {i}\n"));
        }
        src.push_str("function internalHelper(x: number): number { return x + 1; }\n");
        src.push_str("export function lateExportedHandler(id: string): string {\n");
        src.push_str("  return id.trim();\n");
        src.push_str("}\n");

        let mut parser = SourceParser::new();
        let (syms, has_errors) = parser
            .extract_file_symbols(".ts", &src, 16)
            .expect("TS parse should succeed");
        assert!(!has_errors);

        let late = syms
            .iter()
            .find(|s| s.name == "lateExportedHandler")
            .expect("should extract exported TS function after line 100");
        assert_eq!(late.kind, "function");
        assert!(late.is_exported);
        assert!(
            late.start_line > 100,
            "expected start_line > 100, got {}",
            late.start_line
        );
        assert!(late.end_line >= late.start_line);

        let helper = syms
            .iter()
            .find(|s| s.name == "internalHelper")
            .expect("should extract non-exported TS helper");
        assert_eq!(helper.kind, "function");
        assert!(!helper.is_exported);
    }

    #[test]
    fn test_extract_file_symbols_rust_struct_impl_fn() {
        let src = r#"
pub struct Engine {
    pub id: u64,
}

impl Engine {
    pub fn run(&self) -> bool {
        true
    }
}

fn private_helper() {}
"#;
        let mut parser = SourceParser::new();
        let (syms, has_errors) = parser
            .extract_file_symbols(".rs", src, 16)
            .expect("Rust parse should succeed");
        assert!(!has_errors);

        assert!(syms
            .iter()
            .any(|s| s.name == "Engine" && s.kind == "struct" && s.is_exported));
        assert!(syms.iter().any(|s| s.name == "Engine" && s.kind == "impl"));
        assert!(syms
            .iter()
            .any(|s| s.name == "run" && s.kind == "fn" && s.is_exported));
        assert!(syms
            .iter()
            .any(|s| s.name == "private_helper" && s.kind == "fn" && !s.is_exported));
    }

    #[test]
    fn test_extract_file_symbols_python_class_method_crlf() {
        let src = "class PipelineRunner:\r\n    def execute(self):\r\n        return 1\r\n    def _internal(self):\r\n        pass\r\n\r\ndef top_level_fn():\r\n    pass\r\n";
        let mut parser = SourceParser::new();
        let (syms, has_errors) = parser
            .extract_file_symbols(".py", src, 16)
            .expect("Python CRLF parse should succeed");
        assert!(!has_errors);

        let cls = syms
            .iter()
            .find(|s| s.name == "PipelineRunner")
            .expect("should extract Python class");
        assert_eq!(cls.kind, "class");
        assert!(cls.is_exported);
        assert_eq!(cls.start_line, 1);

        let exec_m = syms
            .iter()
            .find(|s| s.name == "execute")
            .expect("should extract public Python method");
        assert_eq!(exec_m.kind, "method");
        assert!(exec_m.is_exported);
        assert_eq!(exec_m.start_line, 2);

        let priv_m = syms
            .iter()
            .find(|s| s.name == "_internal")
            .expect("should extract private Python method");
        assert_eq!(priv_m.kind, "method");
        assert!(!priv_m.is_exported);
        assert_eq!(priv_m.start_line, 4);

        let top_fn = syms
            .iter()
            .find(|s| s.name == "top_level_fn")
            .expect("should extract top-level Python def");
        assert_eq!(top_fn.kind, "def");
        assert!(top_fn.is_exported);
        assert_eq!(top_fn.start_line, 7);
    }

    #[test]
    fn test_extract_file_symbols_syntax_error_partial_parse_no_panic() {
        let src = "export function validBeforeError(): number {\n  return 1;\n}\nexport function broken( { [ \n";
        let mut parser = SourceParser::new();
        let (syms, has_errors) = parser
            .extract_file_symbols(".ts", src, 16)
            .expect("syntax error should still yield partial parse without panic");
        assert!(has_errors);
        assert!(
            syms.iter()
                .any(|s| s.name == "validBeforeError" && s.is_exported),
            "expected valid symbol before syntax error to be extracted, got: {syms:?}"
        );
    }
}

#[cfg(test)]
mod recovery_location_tests {
    use super::*;
    #[test]
    fn jsx_ampersand_grammar_limitation_is_reported_without_losing_imports() {
        let mut parser = SourceParser::new();
        let raw = "import { x } from './x';\nexport const View = () => <span>Capabilities & Intent</span>;";
        let (imports, location) = parser.parse_file_with_location(".tsx", raw).unwrap();
        assert_eq!(imports.len(), 1);
        assert_eq!(imports[0].specifier, "./x");
        assert_eq!(imports[0].line, 1);
        let location = location.expect("Pinned TSX grammar does not accept raw ampersands");
        assert_eq!(location.line, 2);
        assert!(location.column > 1);
        let escaped = raw.replace(" & ", " &amp; ");
        let (escaped_imports, location) =
            parser.parse_file_with_location(".tsx", &escaped).unwrap();
        assert!(location.is_none());
        assert_eq!(imports, escaped_imports);
        let (symbols, errors) = parser.extract_file_symbols(".tsx", &escaped, 100).unwrap();
        assert!(!errors);
        assert!(symbols.iter().any(|symbol| symbol.name == "View"));
    }
    #[test]
    fn malformed_source_keeps_partial_status_and_one_based_location() {
        let mut parser = SourceParser::new();
        let (imports, location) = parser
            .parse_file_with_location(".tsx", "import './safe';\nconst broken = <div>{")
            .unwrap();
        assert_eq!(imports[0].specifier, "./safe");
        let location = location.unwrap();
        assert!(location.line >= 1 && location.column >= 1);
        assert!(location.end_line >= location.line);
    }
}
