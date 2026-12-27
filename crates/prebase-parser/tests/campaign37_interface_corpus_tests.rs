use std::fs;
use std::path::Path;

use prebase_core::model::{InterfaceRelationCategory, RelationshipScope};
use prebase_parser::RepositoryAnalyzer;

#[test]
fn self_repo_extracts_frontend_api_to_axum_routes_and_vite_bridge() {
    let repo_root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap();
    let analyzer = RepositoryAnalyzer::new(Default::default());
    let result = analyzer
        .analyze_path(repo_root)
        .expect("self repo analysis should succeed");

    let iface_edges = &result.snapshot.interface_edges;
    assert!(
        !iface_edges.is_empty(),
        "expected self repo to extract interface_edges"
    );

    let has_api_to_routes = iface_edges.iter().any(|e| {
        e.source_file_id == "frontend/src/transport/api.ts"
            && (e.target_file_id == "crates/prebase-server/src/routes.rs"
                || e.target_file_id == "crates/prebase-server/src/server.rs")
            && e.category == InterfaceRelationCategory::ApiCall
    });
    assert!(
        has_api_to_routes,
        "expected ApiCall edge from frontend/src/transport/api.ts to prebase-server, got: {:#?}",
        iface_edges
            .iter()
            .filter(|e| e.source_file_id.contains("api.ts"))
            .collect::<Vec<_>>()
    );

    let has_vite_bridge = iface_edges.iter().any(|e| {
        e.source_file_id == "frontend/vite.config.ts"
            && e.category == InterfaceRelationCategory::ServiceBridge
    });
    assert!(has_vite_bridge, "expected Vite /api ServiceBridge edge");

    let has_endpoint_decl = iface_edges.iter().any(|e| {
        e.source_file_id == "crates/prebase-server/src/server.rs"
            && e.target_file_id == "crates/prebase-server/src/routes.rs"
            && e.category == InterfaceRelationCategory::EndpointDeclaration
    });
    assert!(
        has_endpoint_decl,
        "expected EndpointDeclaration edge from server.rs to routes.rs"
    );
}

#[test]
fn axum_fastapi_openapi_and_negative_guards() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();

    fs::create_dir_all(root.join("backend/src")).unwrap();
    fs::create_dir_all(root.join("frontend/src")).unwrap();
    fs::create_dir_all(root.join("py_service")).unwrap();
    fs::create_dir_all(root.join("contracts")).unwrap();
    fs::create_dir_all(root.join("services/alpha")).unwrap();
    fs::create_dir_all(root.join("services/beta")).unwrap();

    // Rust Axum 0.7 with .nest + chained .get().post() + ignored .layer()
    fs::write(
        root.join("backend/src/handlers.rs"),
        "pub async fn get_user() {}\npub async fn update_user() {}\n",
    )
    .unwrap();
    fs::write(
        root.join("backend/src/main.rs"),
        r#"
use crate::handlers;
pub fn app() {
    let users = Router::new()
        .route("/:id", get(handlers::get_user).post(handlers::update_user))
        .layer(some_layer);
    let _root = Router::new()
        .nest("/api/users", users)
        .fallback(not_found);
}
"#,
    )
    .unwrap();

    // JS/TS client with template param, EventSource, shadowed fetch negative, and external/dynamic negatives
    fs::write(
        root.join("frontend/src/client.ts"),
        r#"
export async function fetchUser(id: string) {
  await fetch(`/api/users/${id}?full=1`, { method: 'POST' });
  await fetch("https://external.example.com/api/users/1");
  const dynamicUrl = getDynamic();
  await fetch(dynamicUrl);
}
export function shadowedCase(fetch: (u: string) => void) {
  fetch("/api/users/1");
}
"#,
    )
    .unwrap();

    // Python FastAPI + include_router + httpx client
    fs::write(
        root.join("py_service/items.py"),
        r#"
from fastapi import APIRouter
router = APIRouter()

@router.get("/items/{item_id}")
async def read_item(item_id: str):
    return {"id": item_id}
"#,
    )
    .unwrap();
    fs::write(
        root.join("py_service/app.py"),
        r#"
from fastapi import FastAPI
from . import items
app = FastAPI()
app.include_router(items.router, prefix="/api/v2")
"#,
    )
    .unwrap();
    fs::write(
        root.join("py_service/client.py"),
        r#"
import httpx
def call_item():
    return httpx.get("/api/v2/items/{id}")
"#,
    )
    .unwrap();

    // OpenAPI YAML + JSON Schema $ref + traversal/external negatives
    fs::write(
        root.join("contracts/user.schema.json"),
        r#"{"$schema":"http://json-schema.org/draft-07/schema#","type":"object"}"#,
    )
    .unwrap();
    fs::write(
        root.join("contracts/openapi.json"),
        r#"{
  "openapi": "3.1.0",
  "paths": {
    "/api/users/{id}": {
      "get": { "operationId": "getUser" }
    }
  },
  "components": {
    "schemas": {
      "UserRef": { "$ref": "./user.schema.json" },
      "Traversal": { "$ref": "../../etc/passwd" },
      "External": { "$ref": "https://json-schema.org/draft/2020-12/schema" }
    }
  }
}"#,
    )
    .unwrap();

    // Ambiguous multi-service duplicate route without unique bridge -> MUST NOT guess
    fs::write(
        root.join("services/alpha/app.py"),
        "@app.get('/api/ambig')\ndef a(): pass\n",
    )
    .unwrap();
    fs::write(
        root.join("services/beta/app.py"),
        "@app.get('/api/ambig')\ndef b(): pass\n",
    )
    .unwrap();
    fs::write(
        root.join("frontend/src/ambig_caller.ts"),
        "export const ping = () => fetch('/api/ambig');\n",
    )
    .unwrap();

    let analyzer = RepositoryAnalyzer::new(Default::default());
    let result = analyzer.analyze_path(root).unwrap();
    let edges = &result.snapshot.interface_edges;

    // 1. TS fetch -> Rust Axum handler
    assert!(
        edges.iter().any(|e| {
            e.source_file_id == "frontend/src/client.ts"
                && e.target_file_id == "backend/src/handlers.rs"
                && e.category == InterfaceRelationCategory::ApiCall
        }),
        "expected TS fetch to resolve to Rust Axum handler"
    );

    // 2. Python httpx -> FastAPI included router
    assert!(
        edges.iter().any(|e| {
            e.source_file_id == "py_service/client.py"
                && e.target_file_id == "py_service/items.py"
                && e.category == InterfaceRelationCategory::ApiCall
        }),
        "expected Python httpx call to resolve to FastAPI items.py"
    );

    // 3. OpenAPI -> user.schema.json and backend handler
    assert!(edges.iter().any(|e| {
        e.source_file_id == "contracts/openapi.json"
            && e.target_file_id == "contracts/user.schema.json"
            && e.category == InterfaceRelationCategory::ContractReference
    }));
    assert!(edges.iter().any(|e| {
        e.source_file_id == "contracts/openapi.json"
            && e.target_file_id == "backend/src/handlers.rs"
            && e.category == InterfaceRelationCategory::ContractReference
    }));

    // 4. Ambiguous multi-service match MUST NOT emit a guessed edge
    assert!(
        !edges
            .iter()
            .any(|e| e.source_file_id == "frontend/src/ambig_caller.ts"),
        "ambiguous multi-service match must not emit guessed edge"
    );

    // 5. Scoped path API traversal
    let path_res = result.index.find_path_with_scope(
        "frontend/src/client.ts",
        "backend/src/handlers.rs",
        prebase_core::model::PathDirection::Outgoing,
        true,
        RelationshipScope::Api,
    );
    match path_res {
        prebase_core::model::ScopedDependencyPathResult::Found { path } => {
            assert!(path.includes_api);
            assert_eq!(path.hops, 1);
        }
        other => panic!("expected Api scoped path Found, got {other:?}"),
    }

    let iface_cov = result.snapshot.coverage.interface_coverage.unwrap();
    assert!(iface_cov.ambiguous_interface_links >= 1);
    assert!(iface_cov.external_interface_links >= 2);
    assert!(iface_cov.unresolved_interface_links >= 2);
}
