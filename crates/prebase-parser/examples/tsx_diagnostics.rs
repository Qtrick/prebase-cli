//! Local parser audit: reports spans only, never source contents.
fn main() {
    let mut parser = tree_sitter::Parser::new();
    parser
        .set_language(&tree_sitter_typescript::language_tsx())
        .unwrap();
    for path in std::env::args().skip(1) {
        let source = std::fs::read(&path).unwrap();
        let tree = parser.parse(&source, None).unwrap();
        let mut stack = vec![tree.root_node()];
        let mut count = 0;
        while let Some(node) = stack.pop() {
            if node.is_error() || node.is_missing() {
                println!(
                    "{path}:{}:{}-{}:{} {}",
                    node.start_position().row + 1,
                    node.start_position().column + 1,
                    node.end_position().row + 1,
                    node.end_position().column + 1,
                    node.kind()
                );
                count += 1;
            }
            let mut cursor = node.walk();
            stack.extend(node.children(&mut cursor));
        }
        println!("{path}: {count} parser error/missing nodes");
    }
}
