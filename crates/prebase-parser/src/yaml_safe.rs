use std::collections::BTreeSet;
use yaml_rust2::parser::{Event, MarkedEventReceiver, Parser};
use yaml_rust2::scanner::Marker;

pub const MAX_YAML_BYTES: usize = 512 * 1024;
pub const MAX_YAML_EVENTS: usize = 8_192;
pub const MAX_YAML_DEPTH: usize = 48;
pub const MAX_YAML_SCALAR_BYTES: usize = 16 * 1024;
pub const MAX_YAML_COLLECTION_ITEMS: usize = 512;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct YamlLoc {
    pub line: usize,
    pub column: usize,
}

#[derive(Debug, Clone)]
pub enum YamlValue {
    Null,
    Bool(bool),
    Str(String),
    Seq(Vec<YamlNode>),
    Map(Vec<(String, YamlLoc, YamlNode)>),
}

#[derive(Debug, Clone)]
pub struct YamlNode {
    pub loc: YamlLoc,
    pub value: YamlValue,
}

impl YamlNode {
    pub fn as_str(&self) -> Option<&str> {
        match &self.value {
            YamlValue::Str(s) => Some(s.as_str()),
            _ => None,
        }
    }

    pub fn as_bool(&self) -> Option<bool> {
        match self.value {
            YamlValue::Bool(b) => Some(b),
            _ => None,
        }
    }

    pub fn as_seq(&self) -> Option<&[YamlNode]> {
        match &self.value {
            YamlValue::Seq(s) => Some(s.as_slice()),
            _ => None,
        }
    }

    pub fn as_map(&self) -> Option<&[(String, YamlLoc, YamlNode)]> {
        match &self.value {
            YamlValue::Map(m) => Some(m.as_slice()),
            _ => None,
        }
    }

    pub fn get(&self, key: &str) -> Option<&YamlNode> {
        self.as_map()?
            .iter()
            .find(|(k, _, _)| k == key)
            .map(|(_, _, v)| v)
    }

    pub fn get_entry(&self, key: &str) -> Option<(&YamlLoc, &YamlNode)> {
        self.as_map()?
            .iter()
            .find(|(k, _, _)| k == key)
            .map(|(_, loc, v)| (loc, v))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum YamlParseError {
    TooLarge,
    AliasNotAllowed,
    MultiDocumentNotSupported,
    DuplicateKey(String),
    DepthExceeded,
    EventLimitExceeded,
    CollectionLimitExceeded,
    ScalarLimitExceeded,
    Syntax(String),
}

enum Frame {
    Seq {
        loc: YamlLoc,
        items: Vec<YamlNode>,
    },
    Map {
        loc: YamlLoc,
        entries: Vec<(String, YamlLoc, YamlNode)>,
        seen_keys: BTreeSet<String>,
        pending_key: Option<(String, YamlLoc)>,
    },
}

struct BoundedYamlBuilder {
    events: usize,
    doc_count: usize,
    in_doc: bool,
    root: Option<YamlNode>,
    stack: Vec<Frame>,
    error: Option<YamlParseError>,
}

impl BoundedYamlBuilder {
    fn new() -> Self {
        Self {
            events: 0,
            doc_count: 0,
            in_doc: false,
            root: None,
            stack: Vec::new(),
            error: None,
        }
    }

    fn marker_loc(marker: Marker) -> YamlLoc {
        YamlLoc {
            line: marker.line(),
            column: marker.col() + 1,
        }
    }

    fn push_value(&mut self, node: YamlNode) {
        if self.error.is_some() {
            return;
        }
        match self.stack.last_mut() {
            None => {
                if self.root.is_none() {
                    self.root = Some(node);
                }
            }
            Some(Frame::Seq { items, .. }) => {
                if items.len() >= MAX_YAML_COLLECTION_ITEMS {
                    self.error = Some(YamlParseError::CollectionLimitExceeded);
                    return;
                }
                items.push(node);
            }
            Some(Frame::Map {
                entries,
                seen_keys,
                pending_key,
                ..
            }) => {
                if let Some((k, kloc)) = pending_key.take() {
                    if entries.len() >= MAX_YAML_COLLECTION_ITEMS {
                        self.error = Some(YamlParseError::CollectionLimitExceeded);
                        return;
                    }
                    if !seen_keys.insert(k.clone()) {
                        self.error = Some(YamlParseError::DuplicateKey(k));
                        return;
                    }
                    entries.push((k, kloc, node));
                } else {
                    let key_str = match node.value {
                        YamlValue::Str(s) => s,
                        YamlValue::Bool(b) => b.to_string(),
                        YamlValue::Null => "null".to_string(),
                        _ => {
                            self.error =
                                Some(YamlParseError::Syntax("non-scalar map key".to_string()));
                            return;
                        }
                    };
                    *pending_key = Some((key_str, node.loc));
                }
            }
        }
    }
}

impl MarkedEventReceiver for BoundedYamlBuilder {
    fn on_event(&mut self, ev: Event, marker: Marker) {
        if self.error.is_some() {
            return;
        }
        self.events += 1;
        if self.events > MAX_YAML_EVENTS {
            self.error = Some(YamlParseError::EventLimitExceeded);
            return;
        }
        let loc = Self::marker_loc(marker);
        match ev {
            Event::StreamStart | Event::StreamEnd | Event::Nothing => {}
            Event::DocumentStart => {
                self.doc_count += 1;
                if self.doc_count > 1 {
                    self.error = Some(YamlParseError::MultiDocumentNotSupported);
                    return;
                }
                self.in_doc = true;
            }
            Event::DocumentEnd => {
                self.in_doc = false;
            }
            Event::Alias(_) => {
                self.error = Some(YamlParseError::AliasNotAllowed);
            }
            Event::Scalar(val, style, _aid, _tag) => {
                if val.len() > MAX_YAML_SCALAR_BYTES {
                    self.error = Some(YamlParseError::ScalarLimitExceeded);
                    return;
                }
                // YAML 1.2 unquoted scalars: only "true"/"false" are booleans, "on"/"yes" stay strings!
                let yaml_val = if matches!(style, yaml_rust2::scanner::TScalarStyle::Plain) {
                    match val.as_str() {
                        "null" | "~" | "" => YamlValue::Null,
                        "true" => YamlValue::Bool(true),
                        "false" => YamlValue::Bool(false),
                        _ => YamlValue::Str(val),
                    }
                } else {
                    YamlValue::Str(val)
                };
                self.push_value(YamlNode {
                    loc,
                    value: yaml_val,
                });
            }
            Event::SequenceStart(_, _) => {
                if self.stack.len() >= MAX_YAML_DEPTH {
                    self.error = Some(YamlParseError::DepthExceeded);
                    return;
                }
                self.stack.push(Frame::Seq {
                    loc,
                    items: Vec::new(),
                });
            }
            Event::SequenceEnd => {
                if let Some(Frame::Seq { loc, items }) = self.stack.pop() {
                    self.push_value(YamlNode {
                        loc,
                        value: YamlValue::Seq(items),
                    });
                }
            }
            Event::MappingStart(_, _) => {
                if self.stack.len() >= MAX_YAML_DEPTH {
                    self.error = Some(YamlParseError::DepthExceeded);
                    return;
                }
                self.stack.push(Frame::Map {
                    loc,
                    entries: Vec::new(),
                    seen_keys: BTreeSet::new(),
                    pending_key: None,
                });
            }
            Event::MappingEnd => {
                if let Some(Frame::Map { loc, entries, .. }) = self.stack.pop() {
                    self.push_value(YamlNode {
                        loc,
                        value: YamlValue::Map(entries),
                    });
                }
            }
        }
    }
}

pub fn parse_yaml_safe(text: &str) -> Result<YamlNode, YamlParseError> {
    if text.len() > MAX_YAML_BYTES {
        return Err(YamlParseError::TooLarge);
    }
    let mut parser = Parser::new_from_str(text);
    let mut builder = BoundedYamlBuilder::new();
    if let Err(err) = parser.load(&mut builder, false) {
        return Err(YamlParseError::Syntax(err.to_string()));
    }
    if let Some(err) = builder.error {
        return Err(err);
    }
    Ok(builder.root.unwrap_or(YamlNode {
        loc: YamlLoc { line: 1, column: 1 },
        value: YamlValue::Null,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_alias_bombs_and_duplicate_keys_and_preserves_yaml12_on() {
        let valid = "name: ci\non:\n  push:\n    branches: [main]\n";
        let doc = parse_yaml_safe(valid).unwrap();
        assert!(
            doc.get("on").is_some(),
            "YAML 1.2 'on' must stay string key"
        );

        let alias_bomb = "a: &a [\"lol\",\"lol\"]\nb: *a\n";
        assert_eq!(
            parse_yaml_safe(alias_bomb).unwrap_err(),
            YamlParseError::AliasNotAllowed
        );

        let dup =
            "jobs:\n  test:\n    runs-on: ubuntu-latest\n  test:\n    runs-on: macos-latest\n";
        assert_eq!(
            parse_yaml_safe(dup).unwrap_err(),
            YamlParseError::DuplicateKey("test".to_string())
        );
    }
}
