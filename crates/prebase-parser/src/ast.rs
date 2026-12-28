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

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedNamedBinding {
    pub local_name: String,
    pub original_name: String,
    pub specifier: String,
    pub line: usize,
    pub column: usize,
    pub is_type_only: bool,
    pub is_reexport: bool,
    pub is_namespace: bool,
    pub is_glob: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedReference {
    pub name: String,
    pub qualifier: Option<String>,
    pub line: usize,
    pub column: usize,
    pub is_call: bool,
    pub is_type: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedResourceLiteral {
    pub mechanism: String,
    pub literal: String,
    pub line: usize,
    pub column: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ParsedArtifactSignalKind {
    RustEmbedFolder,
    ViteOutDir,
    UnsupportedMacro,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedArtifactSignal {
    pub kind: ParsedArtifactSignalKind,
    pub literal: String,
    pub line: usize,
    pub column: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedApiEndpoint {
    pub framework: String,
    pub router_var: Option<String>,
    pub function_name: Option<String>,
    pub http_method: String,
    pub raw_path: String,
    pub handler_symbol: Option<String>,
    pub line: usize,
    pub column: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedApiMount {
    pub framework: String,
    pub parent_router: Option<String>,
    pub parent_function: Option<String>,
    pub prefix: String,
    pub child_target: String,
    pub mount_kind: String,
    pub line: usize,
    pub column: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedApiCall {
    pub framework: String,
    pub http_method: String,
    pub raw_url: String,
    pub is_dynamic_only: bool,
    pub is_external_url: bool,
    pub wrapper_name: Option<String>,
    pub line: usize,
    pub column: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedInlineTest {
    pub name: String,
    pub kind: String,
    pub line: usize,
    pub column: usize,
}

#[derive(Debug, Clone, Default)]
pub struct ParsedFileFacts {
    pub imports: Vec<ParsedImport>,
    pub parse_location: Option<ParseLocation>,
    pub definitions: Vec<ExtractedSymbol>,
    pub bindings: Vec<ParsedNamedBinding>,
    pub references: Vec<ParsedReference>,
    pub resource_literals: Vec<ParsedResourceLiteral>,
    pub artifact_signals: Vec<ParsedArtifactSignal>,
    pub api_endpoints: Vec<ParsedApiEndpoint>,
    pub api_mounts: Vec<ParsedApiMount>,
    pub api_calls: Vec<ParsedApiCall>,
    pub inline_tests: Vec<ParsedInlineTest>,
    pub has_test_framework_import: bool,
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
        let facts = self.parse_file_facts(extension, source_code)?;
        Ok((facts.imports, facts.parse_location))
    }

    /// Single-parse extraction of imports, syntax recovery location, symbol definitions,
    /// named import/re-export bindings, and bounded non-shadowed references.
    pub fn parse_file_facts(
        &mut self,
        extension: &str,
        source_code: &str,
    ) -> Result<ParsedFileFacts, String> {
        let (tree, family_tag) = match extension {
            ".tsx" | ".jsx" => (
                self.tsx_parser
                    .parse(source_code, None)
                    .ok_or_else(|| "Tree-sitter failed to parse TSX/JSX".to_string())?,
                0u8,
            ),
            ".ts" | ".mts" | ".cts" => (
                self.ts_parser
                    .parse(source_code, None)
                    .ok_or_else(|| "Tree-sitter failed to parse TS".to_string())?,
                0u8,
            ),
            ".rs" => (
                self.rs_parser
                    .parse(source_code, None)
                    .ok_or_else(|| "Tree-sitter failed to parse Rust".to_string())?,
                1u8,
            ),
            ".py" | ".pyi" => (
                self.py_parser
                    .parse(source_code, None)
                    .ok_or_else(|| "Tree-sitter failed to parse Python".to_string())?,
                2u8,
            ),
            _ => (
                self.js_parser
                    .parse(source_code, None)
                    .ok_or_else(|| "Tree-sitter failed to parse JS".to_string())?,
                0u8,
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
        let mut bindings = Vec::new();
        let mut references = Vec::new();
        let mut resource_literals = Vec::new();
        let mut artifact_signals = Vec::new();
        let mut api_endpoints = Vec::new();
        let mut api_mounts = Vec::new();
        let mut api_calls = Vec::new();
        let mut inline_tests = Vec::new();
        let mut shadows = std::collections::HashSet::new();
        let src_bytes = source_code.as_bytes();
        if family_tag == 1 {
            self.traverse_rust_node(tree.root_node(), src_bytes, &mut imports);
            self.collect_rust_bindings_and_refs(
                tree.root_node(),
                src_bytes,
                &mut bindings,
                &mut references,
                &mut shadows,
                0,
            );
            self.collect_rust_resource_facts(
                tree.root_node(),
                src_bytes,
                &mut resource_literals,
                &mut artifact_signals,
                0,
            );
            self.collect_rust_api_facts(
                tree.root_node(),
                src_bytes,
                &mut api_endpoints,
                &mut api_mounts,
                None,
                None,
                0,
            );
            self.collect_rust_inline_tests(tree.root_node(), src_bytes, &mut inline_tests, 0);
        } else if family_tag == 2 {
            self.traverse_python_node(tree.root_node(), src_bytes, false, &mut imports);
            self.collect_python_bindings_and_refs(
                tree.root_node(),
                src_bytes,
                false,
                &mut bindings,
                &mut references,
                &mut shadows,
                0,
            );
            self.collect_python_api_facts(
                tree.root_node(),
                src_bytes,
                &mut api_endpoints,
                &mut api_mounts,
                &mut api_calls,
                &mut std::collections::HashMap::new(),
                0,
            );
            self.collect_python_inline_tests(tree.root_node(), src_bytes, &mut inline_tests, 0);
        } else {
            self.traverse_node(tree.root_node(), src_bytes, &mut imports);
            self.collect_ts_js_bindings_and_refs(
                tree.root_node(),
                src_bytes,
                &mut bindings,
                &mut references,
                &mut shadows,
                0,
            );
            self.collect_ts_js_resource_facts(
                tree.root_node(),
                src_bytes,
                &mut resource_literals,
                &mut artifact_signals,
                0,
            );
            let mut api_shadows = std::collections::HashSet::new();
            self.collect_ts_js_api_facts(
                tree.root_node(),
                src_bytes,
                &mut api_calls,
                &mut api_shadows,
                0,
            );
            self.collect_ts_js_inline_tests(tree.root_node(), src_bytes, &mut inline_tests, 0);
        }
        let has_test_framework_import = imports.iter().any(|imp| {
            matches!(
                imp.specifier.as_str(),
                "vitest" | "@playwright/test" | "jest" | "pytest" | "unittest"
            ) || imp.specifier.starts_with("vitest/")
                || imp.specifier.starts_with("pytest.")
        });
        let definitions = extract_symbols_from_tree(&tree, family_tag, source_code, 256);
        // Unqualified shadow filtering is applied lexically during AST traversal.
        bindings.truncate(512);
        references.truncate(512);
        resource_literals.truncate(256);
        artifact_signals.truncate(64);
        api_endpoints.truncate(256);
        api_mounts.truncate(128);
        api_calls.truncate(256);
        inline_tests.truncate(128);
        Ok(ParsedFileFacts {
            imports,
            parse_location: location,
            definitions,
            bindings,
            references,
            resource_literals,
            artifact_signals,
            api_endpoints,
            api_mounts,
            api_calls,
            inline_tests,
            has_test_framework_import,
        })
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
        let family_tag = match family {
            LangFamily::TsJs => 0u8,
            LangFamily::Rust => 1u8,
            LangFamily::Python => 2u8,
        };
        let symbols =
            extract_symbols_from_tree(&tree, family_tag, source_code, max_symbols.clamp(1, 32));
        Ok((symbols, has_syntax_errors))
    }

    fn collect_rust_bindings_and_refs(
        &self,
        node: Node,
        source: &[u8],
        bindings: &mut Vec<ParsedNamedBinding>,
        refs: &mut Vec<ParsedReference>,
        shadows: &mut std::collections::HashSet<String>,
        depth: usize,
    ) {
        if depth > 64 {
            return;
        }
        let mut cursor = node.walk();
        match node.kind() {
            "use_declaration" if bindings.len() < 512 => {
                let is_pub = node
                    .children(&mut cursor)
                    .any(|c| c.kind() == "visibility_modifier");
                if let Some(arg) = node.child_by_field_name("argument") {
                    self.collect_rust_use_bindings(arg, source, "", is_pub, bindings);
                }
                return;
            }
            "parameter" => {
                if let Some(pat) = node.child_by_field_name("pattern") {
                    if pat.kind() == "identifier" {
                        if let Ok(t) = pat.utf8_text(source) {
                            shadows.insert(t.to_string());
                        }
                    }
                }
            }
            "let_declaration" => {
                if let Some(pat) = node.child_by_field_name("pattern") {
                    if pat.kind() == "identifier" {
                        if let Ok(t) = pat.utf8_text(source) {
                            shadows.insert(t.to_string());
                        }
                    }
                }
            }
            "call_expression" if refs.len() < 512 => {
                if let Some(fn_node) = node.child_by_field_name("function") {
                    let pos = fn_node.start_position();
                    if fn_node.kind() == "identifier" {
                        if let Ok(name) = fn_node.utf8_text(source) {
                            if let Some(clean) = bounded_ident(name) {
                                if !shadows.contains(&clean) {
                                    refs.push(ParsedReference {
                                        name: clean,
                                        qualifier: None,
                                        line: pos.row + 1,
                                        column: pos.column + 1,
                                        is_call: true,
                                        is_type: false,
                                    });
                                }
                            }
                        }
                    } else if fn_node.kind() == "scoped_identifier" {
                        if let (Some(path_n), Some(name_n)) = (
                            fn_node.child_by_field_name("path"),
                            fn_node.child_by_field_name("name"),
                        ) {
                            if let (Ok(q), Ok(n)) =
                                (path_n.utf8_text(source), name_n.utf8_text(source))
                            {
                                if let (Some(cq), Some(cn)) = (bounded_ident(q), bounded_ident(n)) {
                                    if !shadows.contains(&cq) {
                                        refs.push(ParsedReference {
                                            name: cn,
                                            qualifier: Some(cq),
                                            line: pos.row + 1,
                                            column: pos.column + 1,
                                            is_call: true,
                                            is_type: false,
                                        });
                                    }
                                }
                            }
                        }
                    }
                }
            }
            "type_identifier" if refs.len() < 512 => {
                if let Ok(name) = node.utf8_text(source) {
                    if let Some(clean) = bounded_ident(name) {
                        if !shadows.contains(&clean) {
                            let pos = node.start_position();
                            refs.push(ParsedReference {
                                name: clean,
                                qualifier: None,
                                line: pos.row + 1,
                                column: pos.column + 1,
                                is_call: false,
                                is_type: true,
                            });
                        }
                    }
                }
            }
            _ => {}
        }
        let mut c2 = node.walk();
        if matches!(
            node.kind(),
            "function_item" | "closure_expression" | "block"
        ) {
            let mut inner_shadows = shadows.clone();
            for child in node.children(&mut c2) {
                self.collect_rust_bindings_and_refs(
                    child,
                    source,
                    bindings,
                    refs,
                    &mut inner_shadows,
                    depth + 1,
                );
            }
        } else {
            for child in node.children(&mut c2) {
                self.collect_rust_bindings_and_refs(
                    child,
                    source,
                    bindings,
                    refs,
                    shadows,
                    depth + 1,
                );
            }
        }
    }

    fn collect_rust_use_bindings(
        &self,
        node: Node,
        source: &[u8],
        prefix: &str,
        is_pub: bool,
        bindings: &mut Vec<ParsedNamedBinding>,
    ) {
        match node.kind() {
            "use_as_clause" => {
                let path_node = node.child_by_field_name("path");
                let alias_node = node.child_by_field_name("alias");
                if let (Some(p), Some(a)) = (path_node, alias_node) {
                    if let (Ok(p_txt), Ok(a_txt)) = (p.utf8_text(source), a.utf8_text(source)) {
                        let full_spec = format!("{prefix}{p_txt}");
                        let orig = p_txt.rsplit("::").next().unwrap_or(p_txt);
                        if a_txt != "_" {
                            let pos = node.start_position();
                            bindings.push(ParsedNamedBinding {
                                local_name: a_txt.to_string(),
                                original_name: orig.to_string(),
                                specifier: full_spec,
                                line: pos.row + 1,
                                column: pos.column + 1,
                                is_type_only: false,
                                is_reexport: is_pub,
                                is_namespace: false,
                                is_glob: false,
                            });
                        }
                    }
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
                    self.collect_rust_use_bindings(
                        list_node,
                        source,
                        &new_prefix,
                        is_pub,
                        bindings,
                    );
                }
            }
            "use_list" => {
                let mut cursor = node.walk();
                for child in node.children(&mut cursor) {
                    if child.kind() != "{" && child.kind() != "}" && child.kind() != "," {
                        self.collect_rust_use_bindings(child, source, prefix, is_pub, bindings);
                    }
                }
            }
            "scoped_identifier" | "identifier" | "use_wildcard" | "self" => {
                if let Ok(text) = node.utf8_text(source) {
                    let is_glob =
                        node.kind() == "use_wildcard" || text.ends_with("::*") || text == "*";
                    let full_spec = if text == "self" {
                        prefix.trim_end_matches("::").to_string()
                    } else {
                        format!("{prefix}{text}")
                    };
                    let orig = full_spec
                        .rsplit("::")
                        .next()
                        .unwrap_or(&full_spec)
                        .to_string();
                    let pos = node.start_position();
                    bindings.push(ParsedNamedBinding {
                        local_name: orig.clone(),
                        original_name: orig,
                        specifier: full_spec,
                        line: pos.row + 1,
                        column: pos.column + 1,
                        is_type_only: false,
                        is_reexport: is_pub,
                        is_namespace: false,
                        is_glob,
                    });
                }
            }
            _ => {
                let mut cursor = node.walk();
                for child in node.children(&mut cursor) {
                    self.collect_rust_use_bindings(child, source, prefix, is_pub, bindings);
                }
            }
        }
    }

    fn collect_ts_js_bindings_and_refs(
        &self,
        node: Node,
        source: &[u8],
        bindings: &mut Vec<ParsedNamedBinding>,
        refs: &mut Vec<ParsedReference>,
        shadows: &mut std::collections::HashSet<String>,
        depth: usize,
    ) {
        if depth > 64 {
            return;
        }
        match node.kind() {
            "import_statement" if bindings.len() < 512 => {
                if let Some(src_n) = node
                    .child_by_field_name("source")
                    .or_else(|| self.find_first_child_of_kind(node, "string"))
                {
                    let spec = Self::sanitize_specifier(
                        &self.strip_quotes(src_n.utf8_text(source).unwrap_or("")),
                    );
                    if !spec.is_empty() {
                        let stmt_type = node
                            .utf8_text(source)
                            .is_ok_and(|t| t.starts_with("import type"))
                            || self.has_child_with_kind_and_text(node, source, "type");
                        let mut c = node.walk();
                        for child in node.children(&mut c) {
                            if child.kind() == "import_clause" {
                                let mut cc = child.walk();
                                for sub in child.children(&mut cc) {
                                    if sub.kind() == "identifier" {
                                        if let Ok(name) = sub.utf8_text(source) {
                                            let pos = sub.start_position();
                                            bindings.push(ParsedNamedBinding {
                                                local_name: name.to_string(),
                                                original_name: "default".to_string(),
                                                specifier: spec.clone(),
                                                line: pos.row + 1,
                                                column: pos.column + 1,
                                                is_type_only: stmt_type,
                                                is_reexport: false,
                                                is_namespace: false,
                                                is_glob: false,
                                            });
                                        }
                                    } else if sub.kind() == "namespace_import" {
                                        let id_opt = {
                                            let mut nc = sub.walk();
                                            let x = sub
                                                .children(&mut nc)
                                                .find(|n| n.kind() == "identifier");
                                            x
                                        };
                                        if let Some(id_n) = id_opt {
                                            if let Ok(name) = id_n.utf8_text(source) {
                                                let pos = id_n.start_position();
                                                bindings.push(ParsedNamedBinding {
                                                    local_name: name.to_string(),
                                                    original_name: "*".to_string(),
                                                    specifier: spec.clone(),
                                                    line: pos.row + 1,
                                                    column: pos.column + 1,
                                                    is_type_only: stmt_type,
                                                    is_reexport: false,
                                                    is_namespace: true,
                                                    is_glob: false,
                                                });
                                            }
                                        }
                                    } else if sub.kind() == "named_imports" {
                                        let mut nc = sub.walk();
                                        for ispec in sub.children(&mut nc) {
                                            if ispec.kind() == "import_specifier" {
                                                let orig = ispec
                                                    .child_by_field_name("name")
                                                    .and_then(|n| n.utf8_text(source).ok())
                                                    .unwrap_or("");
                                                let alias = ispec
                                                    .child_by_field_name("alias")
                                                    .and_then(|n| n.utf8_text(source).ok())
                                                    .unwrap_or(orig);
                                                let mut sc = ispec.walk();
                                                let spec_type = stmt_type
                                                    || ispec.children(&mut sc).any(|k| {
                                                        k.kind() == "type"
                                                            || k.utf8_text(source)
                                                                .is_ok_and(|t| t == "type")
                                                    });
                                                if !alias.is_empty() && !orig.is_empty() {
                                                    let pos = ispec.start_position();
                                                    bindings.push(ParsedNamedBinding {
                                                        local_name: alias.to_string(),
                                                        original_name: orig.to_string(),
                                                        specifier: spec.clone(),
                                                        line: pos.row + 1,
                                                        column: pos.column + 1,
                                                        is_type_only: spec_type,
                                                        is_reexport: false,
                                                        is_namespace: false,
                                                        is_glob: false,
                                                    });
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                return;
            }
            "export_statement" => {
                if let Some(src_n) = node.child_by_field_name("source") {
                    let spec = Self::sanitize_specifier(
                        &self.strip_quotes(src_n.utf8_text(source).unwrap_or("")),
                    );
                    if !spec.is_empty() {
                        let stmt_type = node
                            .utf8_text(source)
                            .is_ok_and(|t| t.starts_with("export type"));
                        let mut c = node.walk();
                        let mut has_clause = false;
                        for child in node.children(&mut c) {
                            if child.kind() == "export_clause" {
                                has_clause = true;
                                let mut ec = child.walk();
                                for espec in child.children(&mut ec) {
                                    if espec.kind() == "export_specifier" {
                                        let orig = espec
                                            .child_by_field_name("name")
                                            .and_then(|n| n.utf8_text(source).ok())
                                            .unwrap_or("");
                                        let alias = espec
                                            .child_by_field_name("alias")
                                            .and_then(|n| n.utf8_text(source).ok())
                                            .unwrap_or(orig);
                                        let mut sc = espec.walk();
                                        let spec_type = stmt_type
                                            || espec.children(&mut sc).any(|k| {
                                                k.kind() == "type"
                                                    || k.utf8_text(source)
                                                        .is_ok_and(|t| t == "type")
                                            });
                                        if !alias.is_empty() && !orig.is_empty() {
                                            let pos = espec.start_position();
                                            bindings.push(ParsedNamedBinding {
                                                local_name: alias.to_string(),
                                                original_name: orig.to_string(),
                                                specifier: spec.clone(),
                                                line: pos.row + 1,
                                                column: pos.column + 1,
                                                is_type_only: spec_type,
                                                is_reexport: true,
                                                is_namespace: false,
                                                is_glob: false,
                                            });
                                        }
                                    }
                                }
                            } else if child.kind() == "*" {
                                has_clause = true;
                                let pos = child.start_position();
                                bindings.push(ParsedNamedBinding {
                                    local_name: "*".to_string(),
                                    original_name: "*".to_string(),
                                    specifier: spec.clone(),
                                    line: pos.row + 1,
                                    column: pos.column + 1,
                                    is_type_only: stmt_type,
                                    is_reexport: true,
                                    is_namespace: false,
                                    is_glob: true,
                                });
                            }
                        }
                        if !has_clause && node.utf8_text(source).is_ok_and(|t| t.contains('*')) {
                            let pos = node.start_position();
                            bindings.push(ParsedNamedBinding {
                                local_name: "*".to_string(),
                                original_name: "*".to_string(),
                                specifier: spec,
                                line: pos.row + 1,
                                column: pos.column + 1,
                                is_type_only: stmt_type,
                                is_reexport: true,
                                is_namespace: false,
                                is_glob: true,
                            });
                        }
                    }
                }
            }
            "formal_parameters" => {
                let mut c = node.walk();
                for child in node.children(&mut c) {
                    if let Some(pat) = child.child_by_field_name("pattern") {
                        if pat.kind() == "identifier" {
                            if let Ok(t) = pat.utf8_text(source) {
                                shadows.insert(t.to_string());
                            }
                        }
                    } else if child.kind() == "identifier" {
                        if let Ok(t) = child.utf8_text(source) {
                            shadows.insert(t.to_string());
                        }
                    }
                }
            }
            "variable_declarator" => {
                let is_exported = node
                    .parent()
                    .and_then(|p| p.parent())
                    .is_some_and(|gp| gp.kind() == "export_statement");
                if !is_exported {
                    if let Some(name_n) = node.child_by_field_name("name") {
                        if name_n.kind() == "identifier" {
                            if let Ok(t) = name_n.utf8_text(source) {
                                shadows.insert(t.to_string());
                            }
                        }
                    }
                }
            }
            "call_expression" if refs.len() < 512 => {
                if let Some(fn_node) = node.child_by_field_name("function") {
                    let pos = fn_node.start_position();
                    if fn_node.kind() == "identifier" {
                        if let Ok(name) = fn_node.utf8_text(source) {
                            if let Some(clean) = bounded_ident(name) {
                                if !shadows.contains(&clean) {
                                    refs.push(ParsedReference {
                                        name: clean,
                                        qualifier: None,
                                        line: pos.row + 1,
                                        column: pos.column + 1,
                                        is_call: true,
                                        is_type: false,
                                    });
                                }
                            }
                        }
                    } else if fn_node.kind() == "member_expression" {
                        if let (Some(obj), Some(prop)) = (
                            fn_node.child_by_field_name("object"),
                            fn_node.child_by_field_name("property"),
                        ) {
                            if obj.kind() == "identifier" {
                                if let (Ok(q), Ok(n)) =
                                    (obj.utf8_text(source), prop.utf8_text(source))
                                {
                                    if let (Some(cq), Some(cn)) =
                                        (bounded_ident(q), bounded_ident(n))
                                    {
                                        if !shadows.contains(&cq) {
                                            refs.push(ParsedReference {
                                                name: cn,
                                                qualifier: Some(cq),
                                                line: pos.row + 1,
                                                column: pos.column + 1,
                                                is_call: true,
                                                is_type: false,
                                            });
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            "jsx_opening_element" | "jsx_self_closing_element" if refs.len() < 512 => {
                if let Some(name_n) = node.child_by_field_name("name") {
                    if let Ok(name) = name_n.utf8_text(source) {
                        if name.chars().next().is_some_and(|c| c.is_ascii_uppercase()) {
                            if let Some(clean) = bounded_ident(name) {
                                if !shadows.contains(&clean) {
                                    let pos = name_n.start_position();
                                    refs.push(ParsedReference {
                                        name: clean,
                                        qualifier: None,
                                        line: pos.row + 1,
                                        column: pos.column + 1,
                                        is_call: false,
                                        is_type: false,
                                    });
                                }
                            }
                        }
                    }
                }
            }
            "type_identifier" if refs.len() < 512 => {
                if let Ok(name) = node.utf8_text(source) {
                    if let Some(clean) = bounded_ident(name) {
                        if !shadows.contains(&clean) {
                            let pos = node.start_position();
                            refs.push(ParsedReference {
                                name: clean,
                                qualifier: None,
                                line: pos.row + 1,
                                column: pos.column + 1,
                                is_call: false,
                                is_type: true,
                            });
                        }
                    }
                }
            }
            _ => {}
        }
        let mut c2 = node.walk();
        if matches!(
            node.kind(),
            "function_declaration" | "arrow_function" | "method_definition" | "statement_block"
        ) {
            let mut inner_shadows = shadows.clone();
            for child in node.children(&mut c2) {
                self.collect_ts_js_bindings_and_refs(
                    child,
                    source,
                    bindings,
                    refs,
                    &mut inner_shadows,
                    depth + 1,
                );
            }
        } else {
            for child in node.children(&mut c2) {
                self.collect_ts_js_bindings_and_refs(
                    child,
                    source,
                    bindings,
                    refs,
                    shadows,
                    depth + 1,
                );
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn collect_python_bindings_and_refs(
        &self,
        node: Node,
        source: &[u8],
        is_type_checking: bool,
        bindings: &mut Vec<ParsedNamedBinding>,
        refs: &mut Vec<ParsedReference>,
        shadows: &mut std::collections::HashSet<String>,
        depth: usize,
    ) {
        if depth > 64 {
            return;
        }
        match node.kind() {
            "if_statement" => {
                let cond_is_tc = node
                    .child_by_field_name("condition")
                    .and_then(|c| c.utf8_text(source).ok())
                    .is_some_and(|t| t == "TYPE_CHECKING" || t.ends_with(".TYPE_CHECKING"));
                let mut c = node.walk();
                for child in node.children(&mut c) {
                    self.collect_python_bindings_and_refs(
                        child,
                        source,
                        is_type_checking || cond_is_tc,
                        bindings,
                        refs,
                        shadows,
                        depth + 1,
                    );
                }
                return;
            }
            "import_statement" => {
                let mut c = node.walk();
                for child in node.children(&mut c) {
                    if child.kind() == "dotted_name" {
                        if let Ok(spec) = child.utf8_text(source) {
                            let local = spec.split('.').next().unwrap_or(spec);
                            let pos = child.start_position();
                            bindings.push(ParsedNamedBinding {
                                local_name: local.to_string(),
                                original_name: "*".to_string(),
                                specifier: spec.to_string(),
                                line: pos.row + 1,
                                column: pos.column + 1,
                                is_type_only: is_type_checking,
                                is_reexport: false,
                                is_namespace: true,
                                is_glob: false,
                            });
                        }
                    } else if child.kind() == "aliased_import" {
                        if let (Some(n), Some(a)) = (
                            child.child_by_field_name("name"),
                            child.child_by_field_name("alias"),
                        ) {
                            if let (Ok(spec), Ok(alias)) =
                                (n.utf8_text(source), a.utf8_text(source))
                            {
                                let pos = child.start_position();
                                bindings.push(ParsedNamedBinding {
                                    local_name: alias.to_string(),
                                    original_name: "*".to_string(),
                                    specifier: spec.to_string(),
                                    line: pos.row + 1,
                                    column: pos.column + 1,
                                    is_type_only: is_type_checking,
                                    is_reexport: false,
                                    is_namespace: true,
                                    is_glob: false,
                                });
                            }
                        }
                    }
                }
                return;
            }
            "import_from_statement" => {
                let mut prefix = String::new();
                let mut mod_name = String::new();
                let mut c = node.walk();
                for child in node.children(&mut c) {
                    if child.kind() == "relative_import" {
                        prefix = child.utf8_text(source).unwrap_or("").to_string();
                    } else if child.kind() == "dotted_name"
                        && mod_name.is_empty()
                        && prefix.is_empty()
                    {
                        mod_name = child.utf8_text(source).unwrap_or("").to_string();
                    }
                }
                let base_spec = if !prefix.is_empty() { prefix } else { mod_name };
                if !base_spec.is_empty() {
                    let mut c2 = node.walk();
                    let mut seen_import = false;
                    for child in node.children(&mut c2) {
                        if child.kind() == "import" {
                            seen_import = true;
                            continue;
                        }
                        if !seen_import {
                            continue;
                        }
                        if child.kind() == "dotted_name" {
                            if let Ok(orig) = child.utf8_text(source) {
                                let pos = child.start_position();
                                bindings.push(ParsedNamedBinding {
                                    local_name: orig.to_string(),
                                    original_name: orig.to_string(),
                                    specifier: format!("{base_spec}:{orig}"),
                                    line: pos.row + 1,
                                    column: pos.column + 1,
                                    is_type_only: is_type_checking,
                                    is_reexport: false,
                                    is_namespace: false,
                                    is_glob: false,
                                });
                            }
                        } else if child.kind() == "aliased_import" {
                            if let (Some(n), Some(a)) = (
                                child.child_by_field_name("name"),
                                child.child_by_field_name("alias"),
                            ) {
                                if let (Ok(orig), Ok(alias)) =
                                    (n.utf8_text(source), a.utf8_text(source))
                                {
                                    let pos = child.start_position();
                                    bindings.push(ParsedNamedBinding {
                                        local_name: alias.to_string(),
                                        original_name: orig.to_string(),
                                        specifier: format!("{base_spec}:{orig}"),
                                        line: pos.row + 1,
                                        column: pos.column + 1,
                                        is_type_only: is_type_checking,
                                        is_reexport: false,
                                        is_namespace: false,
                                        is_glob: false,
                                    });
                                }
                            }
                        }
                    }
                }
                return;
            }
            "parameters" => {
                let mut c = node.walk();
                for child in node.children(&mut c) {
                    if child.kind() == "identifier" {
                        if let Ok(t) = child.utf8_text(source) {
                            shadows.insert(t.to_string());
                        }
                    }
                }
            }
            "call" if refs.len() < 512 => {
                if let Some(fn_node) = node.child_by_field_name("function") {
                    let pos = fn_node.start_position();
                    if fn_node.kind() == "identifier" {
                        if let Ok(name) = fn_node.utf8_text(source) {
                            if let Some(clean) = bounded_ident(name) {
                                if !shadows.contains(&clean) {
                                    refs.push(ParsedReference {
                                        name: clean,
                                        qualifier: None,
                                        line: pos.row + 1,
                                        column: pos.column + 1,
                                        is_call: true,
                                        is_type: false,
                                    });
                                }
                            }
                        }
                    } else if fn_node.kind() == "attribute" {
                        if let (Some(obj), Some(attr)) = (
                            fn_node.child_by_field_name("object"),
                            fn_node.child_by_field_name("attribute"),
                        ) {
                            if obj.kind() == "identifier" {
                                if let (Ok(q), Ok(n)) =
                                    (obj.utf8_text(source), attr.utf8_text(source))
                                {
                                    if let (Some(cq), Some(cn)) =
                                        (bounded_ident(q), bounded_ident(n))
                                    {
                                        if !shadows.contains(&cq) {
                                            refs.push(ParsedReference {
                                                name: cn,
                                                qualifier: Some(cq),
                                                line: pos.row + 1,
                                                column: pos.column + 1,
                                                is_call: true,
                                                is_type: false,
                                            });
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            _ => {}
        }
        let mut c2 = node.walk();
        if matches!(node.kind(), "function_definition" | "lambda") {
            let mut inner_shadows = shadows.clone();
            for child in node.children(&mut c2) {
                self.collect_python_bindings_and_refs(
                    child,
                    source,
                    is_type_checking,
                    bindings,
                    refs,
                    &mut inner_shadows,
                    depth + 1,
                );
            }
        } else {
            for child in node.children(&mut c2) {
                self.collect_python_bindings_and_refs(
                    child,
                    source,
                    is_type_checking,
                    bindings,
                    refs,
                    shadows,
                    depth + 1,
                );
            }
        }
    }

    fn extract_single_rust_string_literal(
        &self,
        token_tree: Node,
        source: &[u8],
    ) -> Option<String> {
        let mut cursor = token_tree.walk();
        let mut string_val: Option<String> = None;
        for child in token_tree.children(&mut cursor) {
            match child.kind() {
                "(" | ")" | "[" | "]" | "{" | "}" => {}
                "string_literal" => {
                    if string_val.is_some() {
                        return None;
                    }
                    let txt = child.utf8_text(source).ok()?;
                    string_val = Some(self.strip_quotes(txt));
                }
                _ => return None,
            }
        }
        string_val.filter(|s| !s.is_empty() && s.len() <= 512)
    }

    fn collect_rust_resource_facts(
        &self,
        node: Node,
        source: &[u8],
        resources: &mut Vec<ParsedResourceLiteral>,
        signals: &mut Vec<ParsedArtifactSignal>,
        depth: usize,
    ) {
        if depth > 64 || (resources.len() >= 256 && signals.len() >= 64) {
            return;
        }
        match node.kind() {
            "macro_invocation" if resources.len() < 256 => {
                if let (Some(macro_n), Some(tt)) = (
                    node.child_by_field_name("macro"),
                    node.child_by_field_name("token_tree").or_else(|| {
                        let mut w = node.walk();
                        let found = node.children(&mut w).find(|c| c.kind() == "token_tree");
                        found
                    }),
                ) {
                    if let Ok(mname) = macro_n.utf8_text(source) {
                        let pos = node.start_position();
                        if matches!(mname, "include" | "include_str" | "include_bytes") {
                            let mechanism = match mname {
                                "include" => "rust_include",
                                "include_str" => "rust_include_str",
                                _ => "rust_include_bytes",
                            };
                            if let Some(lit) = self.extract_single_rust_string_literal(tt, source) {
                                resources.push(ParsedResourceLiteral {
                                    mechanism: mechanism.to_string(),
                                    literal: lit,
                                    line: pos.row + 1,
                                    column: pos.column + 1,
                                });
                            } else if signals.len() < 64 {
                                let raw_tt = tt.utf8_text(source).unwrap_or("");
                                signals.push(ParsedArtifactSignal {
                                    kind: ParsedArtifactSignalKind::UnsupportedMacro,
                                    literal: format!(
                                        "{mname}!{}",
                                        raw_tt.chars().take(120).collect::<String>()
                                    ),
                                    line: pos.row + 1,
                                    column: pos.column + 1,
                                });
                            }
                        } else if mname == "println" {
                            if let Some(lit) = self.extract_single_rust_string_literal(tt, source) {
                                if let Some(path_lit) = lit
                                    .strip_prefix("cargo:rerun-if-changed=")
                                    .or_else(|| lit.strip_prefix("cargo::rerun-if-changed="))
                                {
                                    let trimmed = path_lit.trim();
                                    if !trimmed.is_empty() {
                                        resources.push(ParsedResourceLiteral {
                                            mechanism: "cargo_rerun_if_changed".to_string(),
                                            literal: trimmed.to_string(),
                                            line: pos.row + 1,
                                            column: pos.column + 1,
                                        });
                                    }
                                }
                            }
                        }
                    }
                }
            }
            "source_file" | "mod_item" | "declaration_list" => {
                // Check adjacent attribute_items before struct_item for #[derive(RustEmbed)] + #[folder = "..."]
                let mut cursor = node.walk();
                let children: Vec<Node> = node.children(&mut cursor).collect();
                for (i, ch) in children.iter().enumerate() {
                    if ch.kind() == "struct_item" && signals.len() < 64 {
                        let mut has_rust_embed = false;
                        let mut folder_lit: Option<(String, usize, usize)> = None;
                        let mut back = i;
                        while back > 0 {
                            back -= 1;
                            let prev = children[back];
                            if prev.kind() != "attribute_item" {
                                break;
                            }
                            if let Ok(attr_txt) = prev.utf8_text(source) {
                                if attr_txt.contains("RustEmbed") {
                                    has_rust_embed = true;
                                }
                                if let Some(rest) = attr_txt.split("folder").nth(1) {
                                    if let Some(after_eq) = rest.trim_start().strip_prefix('=') {
                                        let trimmed = after_eq.trim();
                                        if let Some(q_start) = trimmed.find('"') {
                                            if let Some(q_end) = trimmed[q_start + 1..].find('"') {
                                                let val =
                                                    &trimmed[q_start + 1..q_start + 1 + q_end];
                                                let pos = prev.start_position();
                                                folder_lit = Some((
                                                    val.to_string(),
                                                    pos.row + 1,
                                                    pos.column + 1,
                                                ));
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        if has_rust_embed {
                            if let Some((lit, line, column)) = folder_lit {
                                signals.push(ParsedArtifactSignal {
                                    kind: ParsedArtifactSignalKind::RustEmbedFolder,
                                    literal: lit,
                                    line,
                                    column,
                                });
                            }
                        }
                    }
                }
            }
            _ => {}
        }
        let mut c2 = node.walk();
        for child in node.children(&mut c2) {
            self.collect_rust_resource_facts(child, source, resources, signals, depth + 1);
        }
    }

    fn collect_ts_js_resource_facts(
        &self,
        node: Node,
        source: &[u8],
        resources: &mut Vec<ParsedResourceLiteral>,
        signals: &mut Vec<ParsedArtifactSignal>,
        depth: usize,
    ) {
        if depth > 64 || (resources.len() >= 256 && signals.len() >= 64) {
            return;
        }
        match node.kind() {
            "new_expression" if resources.len() < 256 => {
                if let (Some(ctor), Some(args)) = (
                    node.child_by_field_name("constructor"),
                    node.child_by_field_name("arguments"),
                ) {
                    if ctor.utf8_text(source).ok() == Some("URL") {
                        let mut c = args.walk();
                        let arg_nodes: Vec<Node> = args
                            .children(&mut c)
                            .filter(|n| !matches!(n.kind(), "(" | ")" | ","))
                            .collect();
                        if arg_nodes.len() == 2
                            && arg_nodes[0].kind() == "string"
                            && arg_nodes[1].utf8_text(source).ok() == Some("import.meta.url")
                        {
                            if let Ok(raw) = arg_nodes[0].utf8_text(source) {
                                let lit = self.strip_quotes(raw);
                                if !lit.is_empty() && lit.len() <= 512 {
                                    let pos = node.start_position();
                                    resources.push(ParsedResourceLiteral {
                                        mechanism: "new_url_import_meta".to_string(),
                                        literal: lit,
                                        line: pos.row + 1,
                                        column: pos.column + 1,
                                    });
                                }
                            }
                        }
                    }
                }
            }
            "pair" if signals.len() < 64 => {
                if let (Some(key_n), Some(val_n)) = (
                    node.child_by_field_name("key"),
                    node.child_by_field_name("value"),
                ) {
                    let key_txt = key_n
                        .utf8_text(source)
                        .ok()
                        .map(|s| self.strip_quotes(s.trim()));
                    if key_txt.as_deref() == Some("outDir") {
                        let pos = node.start_position();
                        if val_n.kind() == "string" {
                            if let Ok(raw) = val_n.utf8_text(source) {
                                let lit = self.strip_quotes(raw);
                                if !lit.is_empty() && lit.len() <= 512 {
                                    signals.push(ParsedArtifactSignal {
                                        kind: ParsedArtifactSignalKind::ViteOutDir,
                                        literal: lit,
                                        line: pos.row + 1,
                                        column: pos.column + 1,
                                    });
                                }
                            }
                        } else if val_n.kind() == "call_expression" {
                            if let (Some(fn_n), Some(args_n)) = (
                                val_n.child_by_field_name("function"),
                                val_n.child_by_field_name("arguments"),
                            ) {
                                if fn_n.utf8_text(source).ok() == Some("path.resolve") {
                                    let mut c = args_n.walk();
                                    let arg_nodes: Vec<Node> = args_n
                                        .children(&mut c)
                                        .filter(|n| !matches!(n.kind(), "(" | ")" | ","))
                                        .collect();
                                    if arg_nodes.len() == 2
                                        && arg_nodes[0].utf8_text(source).ok() == Some("__dirname")
                                        && arg_nodes[1].kind() == "string"
                                    {
                                        if let Ok(raw) = arg_nodes[1].utf8_text(source) {
                                            let lit = self.strip_quotes(raw);
                                            if !lit.is_empty() && lit.len() <= 512 {
                                                signals.push(ParsedArtifactSignal {
                                                    kind: ParsedArtifactSignalKind::ViteOutDir,
                                                    literal: lit,
                                                    line: pos.row + 1,
                                                    column: pos.column + 1,
                                                });
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            _ => {}
        }
        let mut c2 = node.walk();
        for child in node.children(&mut c2) {
            self.collect_ts_js_resource_facts(child, source, resources, signals, depth + 1);
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn collect_rust_api_facts(
        &self,
        node: Node,
        source: &[u8],
        endpoints: &mut Vec<ParsedApiEndpoint>,
        mounts: &mut Vec<ParsedApiMount>,
        current_fn: Option<&str>,
        current_router_var: Option<&str>,
        depth: usize,
    ) {
        if depth > 128 || (endpoints.len() >= 256 && mounts.len() >= 128) {
            return;
        }
        match node.kind() {
            "function_item" => {
                let fn_name = node
                    .child_by_field_name("name")
                    .and_then(|n| n.utf8_text(source).ok())
                    .map(str::to_string);
                let mut c = node.walk();
                for child in node.children(&mut c) {
                    self.collect_rust_api_facts(
                        child,
                        source,
                        endpoints,
                        mounts,
                        fn_name.as_deref(),
                        None,
                        depth + 1,
                    );
                }
                return;
            }
            "let_declaration" => {
                let var_name = node
                    .child_by_field_name("pattern")
                    .and_then(|n| n.utf8_text(source).ok())
                    .map(|s| s.trim().trim_start_matches("mut ").trim().to_string())
                    .filter(|s| s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_'));
                let mut c = node.walk();
                for child in node.children(&mut c) {
                    self.collect_rust_api_facts(
                        child,
                        source,
                        endpoints,
                        mounts,
                        current_fn,
                        var_name.as_deref().or(current_router_var),
                        depth + 1,
                    );
                }
                return;
            }
            "call_expression" => {
                if let (Some(fn_n), Some(args_n)) = (
                    node.child_by_field_name("function"),
                    node.child_by_field_name("arguments"),
                ) {
                    if fn_n.kind() == "field_expression" {
                        let method_name = fn_n
                            .child_by_field_name("field")
                            .and_then(|n| n.utf8_text(source).ok())
                            .unwrap_or("");
                        let mut ac = args_n.walk();
                        let arg_nodes: Vec<Node> = args_n
                            .children(&mut ac)
                            .filter(|n| !matches!(n.kind(), "(" | ")" | ","))
                            .collect();
                        let pos = node.start_position();
                        if method_name == "route" && arg_nodes.len() >= 2 {
                            if let Some(path_lit) =
                                self.extract_rust_string_literal(arg_nodes[0], source)
                            {
                                let mut method_handlers = Vec::new();
                                self.extract_axum_method_chain(
                                    arg_nodes[1],
                                    source,
                                    &mut method_handlers,
                                );
                                for (http_method, handler_symbol) in method_handlers {
                                    endpoints.push(ParsedApiEndpoint {
                                        framework: "axum".to_string(),
                                        router_var: current_router_var.map(str::to_string),
                                        function_name: current_fn.map(str::to_string),
                                        http_method,
                                        raw_path: path_lit.clone(),
                                        handler_symbol,
                                        line: pos.row + 1,
                                        column: pos.column + 1,
                                    });
                                }
                            }
                        } else if matches!(method_name, "nest" | "nest_service")
                            && arg_nodes.len() >= 2
                        {
                            if let Some(prefix) =
                                self.extract_rust_string_literal(arg_nodes[0], source)
                            {
                                let child_target =
                                    self.extract_rust_router_target(arg_nodes[1], source);
                                if !child_target.is_empty() {
                                    mounts.push(ParsedApiMount {
                                        framework: "axum".to_string(),
                                        parent_router: current_router_var.map(str::to_string),
                                        parent_function: current_fn.map(str::to_string),
                                        prefix,
                                        child_target,
                                        mount_kind: method_name.to_string(),
                                        line: pos.row + 1,
                                        column: pos.column + 1,
                                    });
                                }
                            }
                        } else if method_name == "merge" && !arg_nodes.is_empty() {
                            let child_target =
                                self.extract_rust_router_target(arg_nodes[0], source);
                            if !child_target.is_empty() {
                                mounts.push(ParsedApiMount {
                                    framework: "axum".to_string(),
                                    parent_router: current_router_var.map(str::to_string),
                                    parent_function: current_fn.map(str::to_string),
                                    prefix: String::new(),
                                    child_target,
                                    mount_kind: "merge".to_string(),
                                    line: pos.row + 1,
                                    column: pos.column + 1,
                                });
                            }
                        }
                    }
                }
            }
            _ => {}
        }
        let mut c = node.walk();
        for child in node.children(&mut c) {
            self.collect_rust_api_facts(
                child,
                source,
                endpoints,
                mounts,
                current_fn,
                current_router_var,
                depth + 1,
            );
        }
    }

    fn extract_rust_string_literal(&self, node: Node, source: &[u8]) -> Option<String> {
        if node.kind() == "string_literal" {
            if let Ok(raw) = node.utf8_text(source) {
                let s = self.strip_quotes(raw);
                if !s.is_empty() && s.len() <= 512 {
                    return Some(s);
                }
            }
        }
        None
    }

    fn extract_rust_router_target(&self, node: Node, source: &[u8]) -> String {
        match node.kind() {
            "identifier" | "scoped_identifier" => node
                .utf8_text(source)
                .ok()
                .map(|s| s.trim().to_string())
                .unwrap_or_default(),
            "call_expression" => node
                .child_by_field_name("function")
                .and_then(|f| f.utf8_text(source).ok())
                .map(|s| s.trim().to_string())
                .unwrap_or_default(),
            _ => String::new(),
        }
    }

    fn extract_axum_method_chain(
        &self,
        node: Node,
        source: &[u8],
        out: &mut Vec<(String, Option<String>)>,
    ) {
        if node.kind() != "call_expression" {
            return;
        }
        let Some(fn_n) = node.child_by_field_name("function") else {
            return;
        };
        let args_n = node.child_by_field_name("arguments");
        let handler_sym = args_n.and_then(|a| {
            let mut ac = a.walk();
            let found = a
                .children(&mut ac)
                .find(|n| !matches!(n.kind(), "(" | ")" | ","))
                .and_then(|n| match n.kind() {
                    "identifier" | "scoped_identifier" => {
                        n.utf8_text(source).ok().map(str::to_string)
                    }
                    _ => None,
                });
            found
        });
        if fn_n.kind() == "field_expression" {
            if let Some(recv) = fn_n.child_by_field_name("value") {
                self.extract_axum_method_chain(recv, source, out);
            }
            if let Some(field) = fn_n
                .child_by_field_name("field")
                .and_then(|n| n.utf8_text(source).ok())
            {
                if let Some(http_m) = Self::axum_method_to_http(field) {
                    out.push((http_m.to_string(), handler_sym));
                }
            }
        } else {
            let raw_fn = fn_n.utf8_text(source).unwrap_or("");
            let last = raw_fn.rsplit("::").next().unwrap_or(raw_fn);
            if let Some(http_m) = Self::axum_method_to_http(last) {
                out.push((http_m.to_string(), handler_sym));
            }
        }
    }

    fn axum_method_to_http(name: &str) -> Option<&'static str> {
        match name {
            "get" => Some("GET"),
            "post" => Some("POST"),
            "put" => Some("PUT"),
            "patch" => Some("PATCH"),
            "delete" => Some("DELETE"),
            "head" => Some("HEAD"),
            "options" => Some("OPTIONS"),
            "any" => Some("ANY"),
            _ => None,
        }
    }

    fn collect_ts_js_api_facts(
        &self,
        node: Node,
        source: &[u8],
        calls: &mut Vec<ParsedApiCall>,
        shadows: &mut std::collections::HashSet<String>,
        depth: usize,
    ) {
        if depth > 128 || calls.len() >= 256 {
            return;
        }
        match node.kind() {
            "variable_declarator" => {
                if let Some(name_n) = node.child_by_field_name("name") {
                    if let Ok(name) = name_n.utf8_text(source) {
                        if matches!(name, "fetch" | "EventSource") {
                            shadows.insert(name.to_string());
                        }
                    }
                }
            }
            "function_declaration" => {
                if let Some(name_n) = node.child_by_field_name("name") {
                    if let Ok(name) = name_n.utf8_text(source) {
                        if matches!(name, "fetch" | "EventSource") {
                            shadows.insert(name.to_string());
                        }
                    }
                }
            }
            "formal_parameters" | "required_parameter" | "optional_parameter" => {
                if let Some(pat) = node.child_by_field_name("pattern") {
                    if let Ok(name) = pat.utf8_text(source) {
                        if matches!(name, "fetch" | "EventSource") {
                            shadows.insert(name.to_string());
                        }
                    }
                }
            }
            "new_expression" => {
                if let (Some(ctor), Some(args_n)) = (
                    node.child_by_field_name("constructor"),
                    node.child_by_field_name("arguments"),
                ) {
                    let ctor_text = ctor.utf8_text(source).unwrap_or("");
                    if (ctor_text == "EventSource" && !shadows.contains("EventSource"))
                        || ctor_text == "window.EventSource"
                        || ctor_text == "globalThis.EventSource"
                    {
                        if let Some(first_arg) = Self::first_call_arg(args_n) {
                            if let Some((raw_url, is_dyn, is_ext)) =
                                self.extract_ts_api_url(first_arg, source)
                            {
                                let pos = node.start_position();
                                calls.push(ParsedApiCall {
                                    framework: "eventsource".to_string(),
                                    http_method: "GET".to_string(),
                                    raw_url,
                                    is_dynamic_only: is_dyn,
                                    is_external_url: is_ext,
                                    wrapper_name: None,
                                    line: pos.row + 1,
                                    column: pos.column + 1,
                                });
                            }
                        }
                    }
                }
            }
            "call_expression" => {
                if let (Some(fn_n), Some(args_n)) = (
                    node.child_by_field_name("function"),
                    node.child_by_field_name("arguments"),
                ) {
                    let raw_fn = fn_n.utf8_text(source).unwrap_or("");
                    let fn_base = raw_fn.split('<').next().unwrap_or(raw_fn).trim();
                    let is_fetch = (fn_base == "fetch" && !shadows.contains("fetch"))
                        || fn_base == "window.fetch"
                        || fn_base == "globalThis.fetch";
                    let is_wrapper = matches!(fn_base, "request" | "aiRequest");
                    if is_fetch || is_wrapper {
                        let mut ac = args_n.walk();
                        let arg_nodes: Vec<Node> = args_n
                            .children(&mut ac)
                            .filter(|n| !matches!(n.kind(), "(" | ")" | ","))
                            .collect();
                        if let Some(&first_arg) = arg_nodes.first() {
                            if let Some((raw_url, is_dyn, is_ext)) =
                                self.extract_ts_api_url(first_arg, source)
                            {
                                let mut method = "GET".to_string();
                                if let Some(&second_arg) = arg_nodes.get(1) {
                                    if let Some(m) =
                                        self.extract_ts_options_method(second_arg, source)
                                    {
                                        method = m;
                                    }
                                }
                                let pos = node.start_position();
                                calls.push(ParsedApiCall {
                                    framework: if is_fetch {
                                        "fetch".to_string()
                                    } else {
                                        "ts_wrapper".to_string()
                                    },
                                    http_method: method,
                                    raw_url,
                                    is_dynamic_only: is_dyn,
                                    is_external_url: is_ext,
                                    wrapper_name: if is_wrapper {
                                        Some(fn_base.to_string())
                                    } else {
                                        None
                                    },
                                    line: pos.row + 1,
                                    column: pos.column + 1,
                                });
                            }
                        }
                    }
                }
            }
            _ => {}
        }
        let saved_shadows = if matches!(
            node.kind(),
            "function_declaration" | "arrow_function" | "function_expression" | "method_definition"
        ) {
            Some(shadows.clone())
        } else {
            None
        };
        let mut c = node.walk();
        for child in node.children(&mut c) {
            self.collect_ts_js_api_facts(child, source, calls, shadows, depth + 1);
        }
        if let Some(prev) = saved_shadows {
            *shadows = prev;
        }
    }

    fn first_call_arg<'a>(args_n: Node<'a>) -> Option<Node<'a>> {
        let mut ac = args_n.walk();
        let found = args_n
            .children(&mut ac)
            .find(|n| !matches!(n.kind(), "(" | ")" | ","));
        found
    }

    fn extract_ts_api_url(&self, node: Node, source: &[u8]) -> Option<(String, bool, bool)> {
        match node.kind() {
            "string" => {
                let lit = self.strip_quotes(node.utf8_text(source).ok()?);
                Some(Self::classify_extracted_url(&lit))
            }
            "template_string" => {
                let mut out = String::new();
                let mut c = node.walk();
                let mut first_was_sub = false;
                let mut saw_part = false;
                for child in node.children(&mut c) {
                    match child.kind() {
                        "string_fragment" => {
                            if let Ok(t) = child.utf8_text(source) {
                                out.push_str(t);
                                saw_part = true;
                            }
                        }
                        "template_substitution" => {
                            if !saw_part {
                                first_was_sub = true;
                            }
                            out.push_str("{param}");
                            saw_part = true;
                        }
                        _ => {}
                    }
                }
                if first_was_sub
                    && !out.starts_with("{param}/api/")
                    && !out.starts_with("{param}/ai/")
                {
                    return Some((out, true, false));
                }
                let cleaned = if let Some(rest) = out.strip_prefix("{param}") {
                    if rest.starts_with('/') {
                        rest.to_string()
                    } else {
                        out
                    }
                } else {
                    out
                };
                Some(Self::classify_extracted_url(&cleaned))
            }
            _ => Some((String::new(), true, false)),
        }
    }

    fn classify_extracted_url(raw: &str) -> (String, bool, bool) {
        let trimmed = raw.trim();
        if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
            return (trimmed.to_string(), false, true);
        }
        if !trimmed.starts_with('/') {
            return (trimmed.to_string(), true, false);
        }
        (trimmed.to_string(), false, false)
    }

    fn extract_ts_options_method(&self, node: Node, source: &[u8]) -> Option<String> {
        if node.kind() != "object" {
            return None;
        }
        let mut c = node.walk();
        for child in node.children(&mut c) {
            if child.kind() == "pair" {
                let k = child
                    .child_by_field_name("key")
                    .and_then(|n| n.utf8_text(source).ok())
                    .map(|s| self.strip_quotes(s));
                if k.as_deref() == Some("method") {
                    if let Some(val_n) = child.child_by_field_name("value") {
                        if val_n.kind() == "string" {
                            if let Ok(raw) = val_n.utf8_text(source) {
                                let m = self.strip_quotes(raw).to_ascii_uppercase();
                                if !m.is_empty() {
                                    return Some(m);
                                }
                            }
                        }
                    }
                }
            }
        }
        None
    }

    #[allow(clippy::too_many_arguments)]
    fn collect_python_api_facts(
        &self,
        node: Node,
        source: &[u8],
        endpoints: &mut Vec<ParsedApiEndpoint>,
        mounts: &mut Vec<ParsedApiMount>,
        calls: &mut Vec<ParsedApiCall>,
        router_prefixes: &mut std::collections::HashMap<String, String>,
        depth: usize,
    ) {
        if depth > 128 || (endpoints.len() >= 256 && calls.len() >= 256) {
            return;
        }
        match node.kind() {
            "assignment" => {
                if let (Some(left), Some(right)) = (
                    node.child_by_field_name("left"),
                    node.child_by_field_name("right"),
                ) {
                    if right.kind() == "call" {
                        let fn_txt = right
                            .child_by_field_name("function")
                            .and_then(|n| n.utf8_text(source).ok())
                            .unwrap_or("");
                        if fn_txt == "APIRouter" || fn_txt.ends_with(".APIRouter") {
                            if let Some(args_n) = right.child_by_field_name("arguments") {
                                if let Some(prefix) =
                                    self.extract_python_kwarg_str(args_n, "prefix", source)
                                {
                                    if let Ok(var_name) = left.utf8_text(source) {
                                        router_prefixes.insert(var_name.trim().to_string(), prefix);
                                    }
                                }
                            }
                        }
                    }
                }
            }
            "decorated_definition" => {
                let mut fn_name: Option<String> = None;
                let mut decs: Vec<Node> = Vec::new();
                let mut c = node.walk();
                for child in node.children(&mut c) {
                    if child.kind() == "decorator" {
                        decs.push(child);
                    } else if child.kind() == "function_definition" {
                        fn_name = child
                            .child_by_field_name("name")
                            .and_then(|n| n.utf8_text(source).ok())
                            .map(str::to_string);
                    }
                }
                for dec in decs {
                    let mut dc = dec.walk();
                    for inner in dec.children(&mut dc) {
                        if inner.kind() == "call" {
                            if let (Some(fn_n), Some(args_n)) = (
                                inner.child_by_field_name("function"),
                                inner.child_by_field_name("arguments"),
                            ) {
                                if fn_n.kind() == "attribute" {
                                    let obj = fn_n
                                        .child_by_field_name("object")
                                        .and_then(|n| n.utf8_text(source).ok())
                                        .unwrap_or("");
                                    let attr = fn_n
                                        .child_by_field_name("attribute")
                                        .and_then(|n| n.utf8_text(source).ok())
                                        .unwrap_or("");
                                    if let Some(http_m) = Self::axum_method_to_http(attr) {
                                        if let Some(path_str) =
                                            self.extract_python_first_str_arg(args_n, source)
                                        {
                                            let prefix = router_prefixes
                                                .get(obj)
                                                .map(String::as_str)
                                                .unwrap_or("");
                                            let full_path = if !prefix.is_empty()
                                                && path_str.starts_with('/')
                                            {
                                                format!(
                                                    "{}{}",
                                                    prefix.trim_end_matches('/'),
                                                    path_str
                                                )
                                            } else {
                                                path_str
                                            };
                                            let pos = dec.start_position();
                                            endpoints.push(ParsedApiEndpoint {
                                                framework: "fastapi".to_string(),
                                                router_var: Some(obj.to_string()),
                                                function_name: fn_name.clone(),
                                                http_method: http_m.to_string(),
                                                raw_path: full_path,
                                                handler_symbol: fn_name.clone(),
                                                line: pos.row + 1,
                                                column: pos.column + 1,
                                            });
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            "call" => {
                if let (Some(fn_n), Some(args_n)) = (
                    node.child_by_field_name("function"),
                    node.child_by_field_name("arguments"),
                ) {
                    if fn_n.kind() == "attribute" {
                        let obj = fn_n
                            .child_by_field_name("object")
                            .and_then(|n| n.utf8_text(source).ok())
                            .unwrap_or("");
                        let attr = fn_n
                            .child_by_field_name("attribute")
                            .and_then(|n| n.utf8_text(source).ok())
                            .unwrap_or("");
                        let pos = node.start_position();
                        if attr == "include_router" {
                            if let Some(child_target) =
                                Self::first_call_arg(args_n).and_then(|n| n.utf8_text(source).ok())
                            {
                                let prefix = self
                                    .extract_python_kwarg_str(args_n, "prefix", source)
                                    .unwrap_or_default();
                                mounts.push(ParsedApiMount {
                                    framework: "fastapi".to_string(),
                                    parent_router: Some(obj.to_string()),
                                    parent_function: None,
                                    prefix,
                                    child_target: child_target.trim().to_string(),
                                    mount_kind: "include_router".to_string(),
                                    line: pos.row + 1,
                                    column: pos.column + 1,
                                });
                            }
                        } else if matches!(obj, "requests" | "httpx") {
                            if let Some(http_m) = Self::axum_method_to_http(attr) {
                                if let Some(url) = self.extract_python_first_str_arg(args_n, source)
                                {
                                    let (raw_url, is_dyn, is_ext) =
                                        Self::classify_extracted_url(&url);
                                    calls.push(ParsedApiCall {
                                        framework: obj.to_string(),
                                        http_method: http_m.to_string(),
                                        raw_url,
                                        is_dynamic_only: is_dyn,
                                        is_external_url: is_ext,
                                        wrapper_name: None,
                                        line: pos.row + 1,
                                        column: pos.column + 1,
                                    });
                                }
                            }
                        }
                    }
                }
            }
            _ => {}
        }
        let mut c = node.walk();
        for child in node.children(&mut c) {
            self.collect_python_api_facts(
                child,
                source,
                endpoints,
                mounts,
                calls,
                router_prefixes,
                depth + 1,
            );
        }
    }

    fn extract_python_first_str_arg(&self, args_n: Node, source: &[u8]) -> Option<String> {
        let arg = Self::first_call_arg(args_n)?;
        if arg.kind() == "string" {
            let raw = arg.utf8_text(source).ok()?;
            let s = self.strip_quotes(raw);
            if !s.is_empty() {
                return Some(s);
            }
        }
        None
    }

    fn extract_python_kwarg_str(&self, args_n: Node, key: &str, source: &[u8]) -> Option<String> {
        let mut c = args_n.walk();
        for child in args_n.children(&mut c) {
            if child.kind() == "keyword_argument" {
                let name = child
                    .child_by_field_name("name")
                    .and_then(|n| n.utf8_text(source).ok());
                if name == Some(key) {
                    if let Some(val) = child.child_by_field_name("value") {
                        if val.kind() == "string" {
                            if let Ok(raw) = val.utf8_text(source) {
                                return Some(self.strip_quotes(raw));
                            }
                        }
                    }
                }
            }
        }
        None
    }

    fn collect_rust_inline_tests(
        &self,
        node: Node,
        source: &[u8],
        out: &mut Vec<ParsedInlineTest>,
        depth: usize,
    ) {
        if depth > 128 || out.len() >= 128 {
            return;
        }
        if node.kind() == "attribute_item" {
            if let Ok(attr_txt) = node.utf8_text(source) {
                let compact: String = attr_txt.chars().filter(|c| !c.is_whitespace()).collect();
                if compact == "#[test]" || compact == "#[tokio::test]" {
                    if let Some(next) = node.next_named_sibling() {
                        if next.kind() == "function_item" {
                            if let Some(name) = next
                                .child_by_field_name("name")
                                .and_then(|n| n.utf8_text(source).ok())
                            {
                                let pos = next.start_position();
                                out.push(ParsedInlineTest {
                                    name: name.to_string(),
                                    kind: "rust_test_fn".to_string(),
                                    line: pos.row + 1,
                                    column: pos.column + 1,
                                });
                            }
                        }
                    }
                } else if compact == "#[cfg(test)]" {
                    if let Some(next) = node.next_named_sibling() {
                        if next.kind() == "mod_item" {
                            if let Some(name) = next
                                .child_by_field_name("name")
                                .and_then(|n| n.utf8_text(source).ok())
                            {
                                let pos = next.start_position();
                                out.push(ParsedInlineTest {
                                    name: name.to_string(),
                                    kind: "rust_cfg_test_mod".to_string(),
                                    line: pos.row + 1,
                                    column: pos.column + 1,
                                });
                            }
                        }
                    }
                }
            }
        }
        let mut c = node.walk();
        for child in node.children(&mut c) {
            self.collect_rust_inline_tests(child, source, out, depth + 1);
        }
    }

    fn collect_python_inline_tests(
        &self,
        node: Node,
        source: &[u8],
        out: &mut Vec<ParsedInlineTest>,
        depth: usize,
    ) {
        if depth > 128 || out.len() >= 128 {
            return;
        }
        if node.kind() == "function_definition" {
            if let Some(name) = node
                .child_by_field_name("name")
                .and_then(|n| n.utf8_text(source).ok())
            {
                if name.starts_with("test_") {
                    let pos = node.start_position();
                    out.push(ParsedInlineTest {
                        name: name.to_string(),
                        kind: "python_test_fn".to_string(),
                        line: pos.row + 1,
                        column: pos.column + 1,
                    });
                }
            }
        }
        let mut c = node.walk();
        for child in node.children(&mut c) {
            self.collect_python_inline_tests(child, source, out, depth + 1);
        }
    }

    fn collect_ts_js_inline_tests(
        &self,
        node: Node,
        source: &[u8],
        out: &mut Vec<ParsedInlineTest>,
        depth: usize,
    ) {
        if depth > 128 || out.len() >= 128 {
            return;
        }
        if node.kind() == "call_expression" {
            if let (Some(fn_n), Some(args_n)) = (
                node.child_by_field_name("function"),
                node.child_by_field_name("arguments"),
            ) {
                if let Ok(fn_name) = fn_n.utf8_text(source) {
                    if matches!(fn_name, "describe" | "it" | "test") {
                        if let Some(arg) = Self::first_call_arg(args_n) {
                            if arg.kind() == "string" {
                                if let Ok(raw) = arg.utf8_text(source) {
                                    let title = self.strip_quotes(raw);
                                    if !title.is_empty() && title.len() <= 160 {
                                        let pos = node.start_position();
                                        out.push(ParsedInlineTest {
                                            name: title,
                                            kind: format!("js_{fn_name}"),
                                            line: pos.row + 1,
                                            column: pos.column + 1,
                                        });
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        let mut c = node.walk();
        for child in node.children(&mut c) {
            self.collect_ts_js_inline_tests(child, source, out, depth + 1);
        }
    }
}

fn extract_symbols_from_tree(
    tree: &tree_sitter::Tree,
    family_tag: u8,
    source_code: &str,
    max_symbols: usize,
) -> Vec<ExtractedSymbol> {
    let mut symbols = Vec::new();
    let mut cursor = tree.walk();
    let mut depth: usize = 0;
    let mut visited: usize = 0;
    const MAX_DEPTH: usize = 10;
    const MAX_VISITED: usize = 8_000;

    loop {
        visited += 1;
        if visited > MAX_VISITED || symbols.len() >= max_symbols {
            break;
        }

        let node = cursor.node();
        let kind = node.kind();

        let extracted = match family_tag {
            0 => extract_ts_js_symbol(node, kind, source_code),
            1 => extract_rust_symbol(node, kind, source_code),
            _ => extract_python_symbol(node, kind, source_code),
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
                return symbols;
            }
            depth -= 1;
        }
    }
    symbols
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
